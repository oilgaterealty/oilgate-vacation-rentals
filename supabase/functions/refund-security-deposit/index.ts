// Supabase Edge Function: refund-security-deposit
// Protected server-side admin endpoint for executing full or partial Stripe Refunds
// (/v1/refunds) after checkout inspection, or recording deposit retention with notes.
// Enforces Bearer token auth, STRIPE_MODE=live guard against sk_live_ keys, and
// per-refund Idempotency-Key.

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const REFUNDABLE_STATUSES = new Set(['collected', 'inspection_pending', 'refunded_partial']);
const VALID_REASONS = new Set(['requested_by_customer', 'duplicate', 'fraudulent']);

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin)
    }
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface DepositRow {
  id: string;
  deposit_ref: string;
  booking_id: string | null;
  booking_ref: string | null;
  property_id: string;
  channel_source: string;
  lodgify_reservation_id: string | null;
  deposit_amount_cents: number;
  refunded_amount_cents: number;
  deposit_status: string;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
  deposit_refund_id: string | null;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const expectedAdminToken = Deno.env.get('OVR_ADMIN_REFUND_TOKEN') || serviceRoleKey;

  if (!expectedAdminToken) {
    return jsonResponse({ error: 'Admin refund token is not configured on the server.' }, 503, origin);
  }

  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const presentedToken = bearerMatch ? bearerMatch[1].trim() : '';
  if (!presentedToken || !timingSafeEqual(presentedToken, expectedAdminToken)) {
    return jsonResponse({ error: 'Unauthorized: valid admin bearer token is required.' }, 401, origin);
  }

  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  const stripeMode = Deno.env.get('STRIPE_MODE') === 'live' ? 'live' : 'test';
  if (!stripeSecret) {
    return jsonResponse({ error: 'Stripe secret key is not configured.' }, 503, origin);
  }
  if (stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
    return jsonResponse({ error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' }, 500, origin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Supabase service configuration is missing.' }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const depositId = typeof body.depositId === 'string' ? body.depositId.trim() : '';
  const depositRef = typeof body.depositRef === 'string' ? body.depositRef.trim() : '';
  const paymentIntentId = typeof body.paymentIntentId === 'string' ? body.paymentIntentId.trim() : '';
  const lodgifyReservationId = typeof body.lodgifyReservationId === 'string' ? body.lodgifyReservationId.trim() : '';

  let filterQuery = '';
  if (depositId) filterQuery = `id=eq.${encodeURIComponent(depositId)}`;
  else if (depositRef) filterQuery = `deposit_ref=eq.${encodeURIComponent(depositRef)}`;
  else if (paymentIntentId) filterQuery = `deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`;
  else if (lodgifyReservationId) filterQuery = `lodgify_reservation_id=eq.${encodeURIComponent(lodgifyReservationId)}`;
  else {
    return jsonResponse(
      { error: 'Provide depositId, depositRef, paymentIntentId, or lodgifyReservationId.' },
      400,
      origin
    );
  }

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  const lookupRes = await fetch(
    `${supabaseUrl}/rest/v1/ovr_security_deposits?${filterQuery}&order=created_at.desc&limit=1`,
    { headers: dbHeaders }
  );
  if (!lookupRes.ok) {
    return jsonResponse({ error: 'Unable to query security deposit ledger.' }, 502, origin);
  }

  const rows = (await lookupRes.json().catch(() => [])) as DepositRow[];
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row) {
    return jsonResponse({ error: 'Security deposit record not found.' }, 404, origin);
  }

  const action = String(body.action || 'refund').trim().toLowerCase();
  const inspectionNotes = String(body.inspectionNotes || '').trim().slice(0, 1000);
  const nowIso = new Date().toISOString();

  if (action === 'retain') {
    if (!REFUNDABLE_STATUSES.has(row.deposit_status)) {
      return jsonResponse(
        { error: `Deposit in status "${row.deposit_status}" cannot be retained.` },
        409,
        origin
      );
    }
    if (!inspectionNotes) {
      return jsonResponse({ error: 'Inspection notes are required when retaining a security deposit.' }, 400, origin);
    }

    await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        deposit_status: 'retained',
        inspection_notes: inspectionNotes,
        inspected_at: nowIso,
        updated_at: nowIso
      })
    });

    if (row.deposit_payment_intent_id) {
      await fetch(
        `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`,
        {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            deposit_status: 'retained',
            inspection_notes: inspectionNotes,
            inspected_at: nowIso,
            updated_at: nowIso
          })
        }
      );
    }

    return jsonResponse({
      ok: true,
      action: 'retain',
      depositRef: row.deposit_ref,
      depositStatus: 'retained',
      inspectionNotes,
      inspectedAt: nowIso
    }, 200, origin);
  }

  if (action !== 'refund') {
    return jsonResponse({ error: 'Unsupported action. Use "refund" or "retain".' }, 400, origin);
  }

  if (!REFUNDABLE_STATUSES.has(row.deposit_status)) {
    return jsonResponse(
      { error: `Deposit in status "${row.deposit_status}" is not eligible for refund.` },
      409,
      origin
    );
  }

  const alreadyRefunded = Number(row.refunded_amount_cents || 0);
  const remainingCents = row.deposit_amount_cents - alreadyRefunded;
  if (remainingCents <= 0) {
    return jsonResponse({ error: 'Security deposit has already been refunded in full.' }, 409, origin);
  }

  const refundAmountCents =
    body.refundAmountCents == null ? remainingCents : Number(body.refundAmountCents);

  if (!Number.isInteger(refundAmountCents) || refundAmountCents <= 0) {
    return jsonResponse({ error: 'Refund amount must be a positive integer in cents.' }, 400, origin);
  }
  if (refundAmountCents > remainingCents) {
    return jsonResponse(
      {
        error: `Refund amount (${refundAmountCents} cents) cannot exceed remaining collected deposit (${remainingCents} cents).`
      },
      400,
      origin
    );
  }

  if (!row.deposit_payment_intent_id && !row.deposit_charge_id) {
    return jsonResponse(
      { error: 'Deposit record is missing a Stripe PaymentIntent or Charge ID.' },
      409,
      origin
    );
  }

  const reasonRaw = String(body.reason || 'requested_by_customer').trim();
  const reason = VALID_REASONS.has(reasonRaw) ? reasonRaw : 'requested_by_customer';

  const formParams = new URLSearchParams();
  if (row.deposit_payment_intent_id) {
    formParams.set('payment_intent', row.deposit_payment_intent_id);
  } else if (row.deposit_charge_id) {
    formParams.set('charge', row.deposit_charge_id);
  }
  formParams.set('amount', String(refundAmountCents));
  formParams.set('reason', reason);
  formParams.set('metadata[purpose]', 'refundable_security_deposit_refund');
  formParams.set('metadata[deposit_ref]', row.deposit_ref);
  formParams.set('metadata[property_id]', row.property_id);
  if (row.lodgify_reservation_id) {
    formParams.set('metadata[lodgify_reservation_id]', row.lodgify_reservation_id);
  }
  if (inspectionNotes) {
    formParams.set('metadata[inspection_notes]', inspectionNotes.slice(0, 450));
  }

  const customIdemp = typeof body.idempotencyKey === 'string'
    ? body.idempotencyKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
    : '';
  const idempotencyKey =
    customIdemp || `ovr-dep-refund-${row.deposit_ref}-${alreadyRefunded + refundAmountCents}`.slice(0, 120);

  const stripeRes = await fetch('https://api.stripe.com/v1/refunds', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${stripeSecret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': idempotencyKey
    },
    body: formParams.toString()
  });

  const stripeRefund = await stripeRes.json();
  if (!stripeRes.ok || !stripeRefund?.id) {
    return jsonResponse(
      { error: stripeRefund?.error?.message || 'Stripe refund execution failed.' },
      stripeRes.status >= 400 ? stripeRes.status : 502,
      origin
    );
  }

  const newTotalRefunded = alreadyRefunded + refundAmountCents;
  const nextStatus = newTotalRefunded >= row.deposit_amount_cents ? 'refunded_full' : 'refunded_partial';
  const resolvedChargeId =
    typeof stripeRefund.charge === 'string' ? stripeRefund.charge : row.deposit_charge_id;

  await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
    method: 'PATCH',
    headers: dbHeaders,
    body: JSON.stringify({
      deposit_status: nextStatus,
      deposit_charge_id: resolvedChargeId,
      deposit_refund_id: stripeRefund.id,
      refunded_amount_cents: newTotalRefunded,
      inspection_notes: inspectionNotes || null,
      inspected_at: nowIso,
      refunded_at: nowIso,
      updated_at: nowIso
    })
  });

  if (row.deposit_payment_intent_id) {
    await fetch(
      `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`,
      {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: nextStatus,
          deposit_charge_id: resolvedChargeId,
          deposit_refund_id: stripeRefund.id,
          refunded_amount_cents: newTotalRefunded,
          inspection_notes: inspectionNotes || null,
          inspected_at: nowIso,
          refunded_at: nowIso,
          updated_at: nowIso
        })
      }
    );
  }

  return jsonResponse({
    ok: true,
    action: 'refund',
    refundId: stripeRefund.id,
    refundStatus: stripeRefund.status || 'succeeded',
    depositRef: row.deposit_ref,
    paymentIntentId: row.deposit_payment_intent_id,
    chargeId: resolvedChargeId,
    refundedAmountCents: refundAmountCents,
    totalRefundedCents: newTotalRefunded,
    depositAmountCents: row.deposit_amount_cents,
    depositStatus: nextStatus,
    inspectionNotes: inspectionNotes || null,
    inspectedAt: nowIso,
    refundedAt: nowIso,
    idempotencyKey,
    mode: stripeMode
  }, 200, origin);
});
