// Supabase Edge Function: refund-security-deposit
// 1-Click Damage Claim Hold & Claim Resolution endpoint for Oilgate Vacation Rentals.
//
// ZERO MANUAL REFUNDS ON CLEAN STAYS:
// Clean stays require zero host action — `auto-refund-deposits` automatically refunds
// collected deposits after checkout + configured delay.
// This endpoint ONLY handles rare stays with damage:
//   - pause_claim_hold (1-click "Pause Auto-Refund (Damage Claim)") -> sets claim_hold = true
//   - release_claim_hold (only when claim_hold = true) -> sets claim_hold = false so auto-refund resumes
//   - resolve_partial_refund (only when claim_hold = true) -> issues partial/full Stripe Refund
//   - retain (only when claim_hold = true) -> retains deposit with required damage/inspection notes
// Plain manual refunds on clean stays (claim_hold = false) are explicitly refused (HTTP 409).

import {
  getPayPalAccessToken,
  isPayPalDepositRow,
  refundPayPalCapture
} from '../_shared/paypal.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const MODIFIABLE_STATUSES = new Set(['collected', 'inspection_pending', 'refunded_partial']);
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

function normalizeClaimAction(rawAction: unknown): string {
  const normalized = String(rawAction || '').trim().toLowerCase();
  if (normalized === 'pause' || normalized === 'claim_hold' || normalized === 'pause_claim_hold') {
    return 'pause_claim_hold';
  }
  if (normalized === 'release' || normalized === 'resume' || normalized === 'release_claim_hold') {
    return 'release_claim_hold';
  }
  if (
    normalized === 'partial_refund' ||
    normalized === 'resolve_refund' ||
    normalized === 'resolve_partial_refund'
  ) {
    return 'resolve_partial_refund';
  }
  if (normalized === 'retain' || normalized === 'resolve_retain') {
    return 'retain';
  }
  return normalized;
}

interface DepositRow {
  id: string;
  deposit_ref: string;
  booking_id: string | null;
  booking_ref: string | null;
  property_id: string;
  channel_source: string;
  lodgify_reservation_id: string | null;
  auto_refund_at: string | null;
  claim_hold: boolean;
  claim_hold_reason: string | null;
  claim_hold_at: string | null;
  claim_hold_by: string | null;
  deposit_amount_cents: number;
  refunded_amount_cents: number;
  deposit_status: string;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
  deposit_refund_id: string | null;
  stripe_refund_id: string | null;
  payment_method_type?: string | null;
  paypal_order_id?: string | null;
  paypal_capture_id?: string | null;
  paypal_refund_id?: string | null;
}

function getBookingSyncFilter(row: DepositRow): string {
  if (row.deposit_payment_intent_id) {
    return `stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`;
  }
  if (row.paypal_order_id) {
    return `paypal_order_id=eq.${encodeURIComponent(row.paypal_order_id)}`;
  }
  return '';
}

async function assertPatchOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`DB PATCH failed [${label}] HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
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
  const expectedAdminToken =
    Deno.env.get('OVR_ADMIN_CLAIM_TOKEN') ||
    Deno.env.get('OVR_ADMIN_REFUND_TOKEN') ||
    serviceRoleKey;

  if (!expectedAdminToken) {
    return jsonResponse({ error: 'Admin claim token is not configured on the server.' }, 503, origin);
  }

  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const presentedToken = bearerMatch ? bearerMatch[1].trim() : '';
  if (!presentedToken || !timingSafeEqual(presentedToken, expectedAdminToken)) {
    return jsonResponse({ error: 'Unauthorized: valid admin bearer token is required.' }, 401, origin);
  }

  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  const stripeMode = Deno.env.get('STRIPE_MODE') === 'live' ? 'live' : 'test';
  const paypalClientId = Deno.env.get('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = Deno.env.get('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = Deno.env.get('PAYPAL_API_BASE') || 'https://api-m.paypal.com';
  const hasPayPalConfig = Boolean(paypalClientId && paypalClientSecret);

  if (!stripeSecret && !hasPayPalConfig) {
    return jsonResponse({ error: 'Neither Stripe nor PayPal refund credentials are configured.' }, 503, origin);
  }
  if (stripeSecret && stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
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
  const paypalOrderId = typeof body.paypalOrderId === 'string' ? body.paypalOrderId.trim() : '';
  const lodgifyReservationId = typeof body.lodgifyReservationId === 'string' ? body.lodgifyReservationId.trim() : '';

  let filterQuery = '';
  if (depositId) filterQuery = `id=eq.${encodeURIComponent(depositId)}`;
  else if (depositRef) filterQuery = `deposit_ref=eq.${encodeURIComponent(depositRef)}`;
  else if (paymentIntentId) filterQuery = `deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`;
  else if (paypalOrderId) filterQuery = `paypal_order_id=eq.${encodeURIComponent(paypalOrderId)}`;
  else if (lodgifyReservationId) filterQuery = `lodgify_reservation_id=eq.${encodeURIComponent(lodgifyReservationId)}`;
  else {
    return jsonResponse(
      { error: 'Provide depositId, depositRef, paymentIntentId, paypalOrderId, or lodgifyReservationId.' },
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

  const action = normalizeClaimAction(body.action);
  const claimHoldReason = String(body.claimHoldReason || body.reasonText || body.inspectionNotes || '')
    .trim()
    .slice(0, 1000);
  const claimHoldBy = String(body.claimHoldBy || body.actor || 'host').trim().slice(0, 120) || 'host';
  const nowIso = new Date().toISOString();

  if (action === 'refund') {
    return jsonResponse(
      {
        error:
          'Manual refunds on clean stays are eliminated. Clean stays auto-refund after checkout; use pause_claim_hold for damage claims and resolve_partial_refund when claim_hold is active.'
      },
      409,
      origin
    );
  }

  if (action === 'pause_claim_hold') {
    if (row.deposit_status !== 'collected') {
      return jsonResponse(
        { error: `Cannot pause auto-refund for deposit in status "${row.deposit_status}".` },
        409,
        origin
      );
    }

    await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        claim_hold: true,
        claim_hold_reason: claimHoldReason || row.claim_hold_reason || null,
        claim_hold_at: nowIso,
        claim_hold_by: claimHoldBy,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    const bookingFilter = getBookingSyncFilter(row);
    if (bookingFilter) {
      await fetch(
        `${supabaseUrl}/rest/v1/ovr_bookings?${bookingFilter}`,
        {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            claim_hold: true,
            claim_hold_reason: claimHoldReason || row.claim_hold_reason || null,
            claim_hold_at: nowIso,
            claim_hold_by: claimHoldBy,
            updated_at: nowIso
          })
        }
      );
    }

    return jsonResponse({
      ok: true,
      action: 'pause_claim_hold',
      depositId: row.id,
      depositRef: row.deposit_ref,
      claimHold: true,
      claimHoldReason: claimHoldReason || row.claim_hold_reason || null,
      claimHoldAt: nowIso,
      claimHoldBy,
      autoRefundAt: row.auto_refund_at
    }, 200, origin);
  }

  if (action === 'release_claim_hold') {
    if (!row.claim_hold) {
      return jsonResponse(
        { error: 'Claim hold is not active on this deposit.' },
        409,
        origin
      );
    }
    if (!MODIFIABLE_STATUSES.has(row.deposit_status)) {
      return jsonResponse(
        { error: `Deposit in status "${row.deposit_status}" cannot release a claim hold.` },
        409,
        origin
      );
    }

    await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        claim_hold: false,
        claim_hold_reason: null,
        inspection_notes: claimHoldReason || null,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    const bookingFilter = getBookingSyncFilter(row);
    if (bookingFilter) {
      await fetch(
        `${supabaseUrl}/rest/v1/ovr_bookings?${bookingFilter}`,
        {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            claim_hold: false,
            claim_hold_reason: null,
            inspection_notes: claimHoldReason || null,
            updated_at: nowIso
          })
        }
      );
    }

    return jsonResponse({
      ok: true,
      action: 'release_claim_hold',
      depositId: row.id,
      depositRef: row.deposit_ref,
      claimHold: false,
      autoRefundAt: row.auto_refund_at
    }, 200, origin);
  }

  if (action === 'retain') {
    if (!row.claim_hold) {
      return jsonResponse(
        { error: 'Pause Auto-Refund (Damage Claim) must be active before retaining a deposit.' },
        409,
        origin
      );
    }
    if (!MODIFIABLE_STATUSES.has(row.deposit_status)) {
      return jsonResponse(
        { error: `Deposit in status "${row.deposit_status}" cannot be retained.` },
        409,
        origin
      );
    }
    const notes = claimHoldReason || row.claim_hold_reason || '';
    if (!notes) {
      return jsonResponse({ error: 'Damage claim notes are required when retaining a security deposit.' }, 400, origin);
    }

    await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        deposit_status: 'retained',
        inspection_notes: notes,
        inspected_at: nowIso,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    const bookingFilter = getBookingSyncFilter(row);
    if (bookingFilter) {
      await fetch(
        `${supabaseUrl}/rest/v1/ovr_bookings?${bookingFilter}`,
        {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            deposit_status: 'retained',
            inspection_notes: notes,
            inspected_at: nowIso,
            updated_at: nowIso
          })
        }
      );
    }

    return jsonResponse({
      ok: true,
      action: 'retain',
      depositId: row.id,
      depositRef: row.deposit_ref,
      depositStatus: 'retained',
      claimHold: true,
      inspectionNotes: notes,
      inspectedAt: nowIso
    }, 200, origin);
  }

  if (action !== 'resolve_partial_refund') {
    return jsonResponse(
      {
        error:
          'Unsupported action. Use "pause_claim_hold", "release_claim_hold", "resolve_partial_refund", or "retain".'
      },
      400,
      origin
    );
  }

  if (!row.claim_hold) {
    return jsonResponse(
      {
        error:
          'Claim hold must be active (pause_claim_hold) before resolving a damage claim refund. Clean stays auto-refund without manual steps.'
      },
      409,
      origin
    );
  }

  if (!MODIFIABLE_STATUSES.has(row.deposit_status)) {
    return jsonResponse(
      { error: `Deposit in status "${row.deposit_status}" is not eligible for claim resolution.` },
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

  const reasonRaw = String(body.reason || 'requested_by_customer').trim();
  const reason = VALID_REASONS.has(reasonRaw) ? reasonRaw : 'requested_by_customer';
  const notes = claimHoldReason || row.claim_hold_reason || '';

  const customIdemp = typeof body.idempotencyKey === 'string'
    ? body.idempotencyKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
    : '';
  const idempotencyKey =
    customIdemp || `ovr-claim-resolve-${row.id}-${alreadyRefunded + refundAmountCents}`.slice(0, 120);

  const newTotalRefunded = alreadyRefunded + refundAmountCents;
  const isFullRefund = newTotalRefunded >= row.deposit_amount_cents;
  const nextStatus = isFullRefund ? 'refunded_full' : 'refunded_partial';
  const nextClaimHold = isFullRefund ? false : true;
  const bookingFilter = getBookingSyncFilter(row);

  if (isPayPalDepositRow(row)) {
    const captureId = String(row.paypal_capture_id || '').trim();
    if (!captureId) {
      return jsonResponse(
        { error: 'PayPal/Venmo deposit record is missing a paypal_capture_id.' },
        409,
        origin
      );
    }
    if (!hasPayPalConfig) {
      return jsonResponse(
        { error: 'PayPal server credentials are not configured.' },
        503,
        origin
      );
    }

    const accessToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase);
    if (!accessToken) {
      return jsonResponse({ error: 'Failed to authenticate with PayPal OAuth API.' }, 502, origin);
    }

    const ppRefund = await refundPayPalCapture({
      apiBase: paypalApiBase,
      accessToken,
      captureId,
      amountCents: refundAmountCents,
      requestId: idempotencyKey,
      noteToPayer: notes ? `Security deposit refund: ${notes.slice(0, 200)}` : `Security deposit refund (${row.deposit_ref})`
    });

    if (!ppRefund.ok || !ppRefund.refundId) {
      return jsonResponse(
        { error: ppRefund.error || 'PayPal refund execution failed.' },
        ppRefund.status >= 400 ? ppRefund.status : 502,
        origin
      );
    }

    await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        deposit_status: nextStatus,
        ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {}),
        claim_hold: nextClaimHold,
        deposit_refund_id: ppRefund.refundId,
        paypal_refund_id: ppRefund.refundId,
        refunded_amount_cents: newTotalRefunded,
        inspection_notes: notes || null,
        inspected_at: nowIso,
        refunded_at: nowIso,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    if (bookingFilter) {
      await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?${bookingFilter}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: nextStatus,
          ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {}),
          claim_hold: nextClaimHold,
          deposit_refund_id: ppRefund.refundId,
          paypal_refund_id: ppRefund.refundId,
          refunded_amount_cents: newTotalRefunded,
          inspection_notes: notes || null,
          inspected_at: nowIso,
          refunded_at: nowIso,
          updated_at: nowIso
        })
      });
    }

    return jsonResponse({
      ok: true,
      action: 'resolve_partial_refund',
      provider: 'paypal',
      refundId: ppRefund.refundId,
      paypalRefundId: ppRefund.refundId,
      refundStatus: ppRefund.refundStatus || 'COMPLETED',
      depositId: row.id,
      depositRef: row.deposit_ref,
      paypalOrderId: row.paypal_order_id || null,
      paypalCaptureId: captureId,
      refundedAmountCents: refundAmountCents,
      totalRefundedCents: newTotalRefunded,
      depositAmountCents: row.deposit_amount_cents,
      depositStatus: nextStatus,
      claimHold: nextClaimHold,
      inspectionNotes: notes || null,
      inspectedAt: nowIso,
      refundedAt: nowIso,
      idempotencyKey,
      mode: paypalApiBase.toLowerCase().includes('sandbox') ? 'test' : 'live'
    }, 200, origin);
  }

  if (!stripeSecret) {
    return jsonResponse({ error: 'Stripe secret key is not configured.' }, 503, origin);
  }

  if (!row.deposit_payment_intent_id && !row.deposit_charge_id) {
    return jsonResponse(
      { error: 'Deposit record is missing a Stripe PaymentIntent or Charge ID.' },
      409,
      origin
    );
  }

  const formParams = new URLSearchParams();
  if (row.deposit_payment_intent_id) {
    formParams.set('payment_intent', row.deposit_payment_intent_id);
  } else if (row.deposit_charge_id) {
    formParams.set('charge', row.deposit_charge_id);
  }
  formParams.set('amount', String(refundAmountCents));
  formParams.set('reason', reason);
  formParams.set('metadata[purpose]', 'damage_claim_resolution_refund');
  formParams.set('metadata[deposit_id]', row.id);
  formParams.set('metadata[deposit_ref]', row.deposit_ref);
  formParams.set('metadata[property_id]', row.property_id);
  if (row.lodgify_reservation_id) {
    formParams.set('metadata[lodgify_reservation_id]', row.lodgify_reservation_id);
  }
  if (notes) {
    formParams.set('metadata[claim_notes]', notes.slice(0, 450));
  }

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

  const resolvedChargeId =
    typeof stripeRefund.charge === 'string' ? stripeRefund.charge : row.deposit_charge_id;

  await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
    method: 'PATCH',
    headers: dbHeaders,
    body: JSON.stringify({
      deposit_status: nextStatus,
      ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {}),
      claim_hold: nextClaimHold,
      deposit_charge_id: resolvedChargeId,
      deposit_refund_id: stripeRefund.id,
      stripe_refund_id: stripeRefund.id,
      refunded_amount_cents: newTotalRefunded,
      inspection_notes: notes || null,
      inspected_at: nowIso,
      refunded_at: nowIso,
      updated_at: nowIso
    })
  }), 'ovr_security_deposits');

  if (bookingFilter) {
    await fetch(
      `${supabaseUrl}/rest/v1/ovr_bookings?${bookingFilter}`,
      {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: nextStatus,
          ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {}),
          claim_hold: nextClaimHold,
          deposit_charge_id: resolvedChargeId,
          deposit_refund_id: stripeRefund.id,
          stripe_refund_id: stripeRefund.id,
          refunded_amount_cents: newTotalRefunded,
          inspection_notes: notes || null,
          inspected_at: nowIso,
          refunded_at: nowIso,
          updated_at: nowIso
        })
      }
    );
  }

  return jsonResponse({
    ok: true,
    action: 'resolve_partial_refund',
    refundId: stripeRefund.id,
    refundStatus: stripeRefund.status || 'succeeded',
    depositId: row.id,
    depositRef: row.deposit_ref,
    paymentIntentId: row.deposit_payment_intent_id,
    chargeId: resolvedChargeId,
    refundedAmountCents: refundAmountCents,
    totalRefundedCents: newTotalRefunded,
    depositAmountCents: row.deposit_amount_cents,
    depositStatus: nextStatus,
    claimHold: nextClaimHold,
    inspectionNotes: notes || null,
    inspectedAt: nowIso,
    refundedAt: nowIso,
    idempotencyKey,
    mode: stripeMode
  }, 200, origin);
});
