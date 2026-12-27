import { safeErrorPayload, safeLog } from '../_shared/safe-error.ts';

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
const DEPOSIT_REFUND_PURPOSES = new Set([
  'auto_refundable_security_deposit_refund',
  'damage_claim_resolution_refund',
  'security_deposit_refund'
]);

function isDepositAttributedStripeRefund(r: Record<string, unknown>, row: DepositRow): boolean {
  const meta = (r?.metadata || {}) as Record<string, unknown>;
  const purpose = String(meta.purpose || '').trim();
  if (meta.deposit_id && String(meta.deposit_id) === String(row.id)) return true;
  if (meta.deposit_ref && String(meta.deposit_ref) === String(row.deposit_ref)) return true;
  if (DEPOSIT_REFUND_PURPOSES.has(purpose)) return true;
  if (purpose) return false;
  return !row.booking_ref && !row.booking_id;
}

async function findExistingStripeDepositRefunds(
  stripeSecret: string,
  row: DepositRow,
  fetchImpl: typeof fetch
): Promise<{ totalCents: number; latestRefundId: string | null; latestChargeId: string | null }> {
  const queryParam = row.deposit_payment_intent_id
    ? `payment_intent=${encodeURIComponent(row.deposit_payment_intent_id)}`
    : (row.deposit_charge_id ? `charge=${encodeURIComponent(row.deposit_charge_id)}` : '');
  if (!queryParam) return { totalCents: 0, latestRefundId: null, latestChargeId: null };

  const res = await fetchImpl(`https://api.stripe.com/v1/refunds?${queryParam}&limit=100`, {
    headers: { 'Authorization': `Bearer ${stripeSecret}` }
  });
  if (!res.ok) return { totalCents: 0, latestRefundId: null, latestChargeId: null };
  const json = await res.json().catch(() => null);
  const items = Array.isArray(json?.data) ? (json.data as Array<Record<string, unknown>>) : [];
  let sum = 0;
  let latestRefundId: string | null = null;
  let latestChargeId: string | null = null;
  for (const r of items) {
    const st = String(r?.status || '').toLowerCase();
    if (st === 'failed' || st === 'canceled') continue;
    if (!isDepositAttributedStripeRefund(r, row)) continue;
    sum += Math.max(0, Math.round(Number(r?.amount || 0)));
    if (!latestRefundId && typeof r?.id === 'string') latestRefundId = r.id;
    if (!latestChargeId && typeof r?.charge === 'string') latestChargeId = r.charge;
  }
  return {
    totalCents: Math.min(Number(row.deposit_amount_cents || 0), sum),
    latestRefundId,
    latestChargeId
  };
}

async function getPayPalAccessToken(
  clientId: string,
  clientSecret: string,
  apiBase: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetchImpl(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

function bookingFilterForRow(row: DepositRow): string | null {
  if (row.booking_ref) return `booking_ref=eq.${encodeURIComponent(row.booking_ref)}`;
  if (row.deposit_payment_intent_id?.startsWith('paypal-order:')) {
    const ordId = row.deposit_payment_intent_id.slice('paypal-order:'.length);
    return `paypal_order_id=eq.${encodeURIComponent(ordId)}`;
  }
  if (row.deposit_payment_intent_id) {
    return `stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`;
  }
  return null;
}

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
}

async function assertPatchOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`DB PATCH failed [${label}] HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
}

export interface RefundDepositDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handleRefundSecurityDeposit(req: Request, deps: RefundDepositDeps = {}): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now ? deps.now() : new Date();
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  const expectedAdminToken =
    getEnv('OVR_ADMIN_CLAIM_TOKEN') ||
    getEnv('OVR_ADMIN_REFUND_TOKEN') ||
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

  const stripeSecret = getEnv('STRIPE_SECRET_KEY') || '';
  const stripeMode = getEnv('STRIPE_MODE') === 'live' ? 'live' : 'test';
  if (stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
    return jsonResponse({ error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' }, 500, origin);
  }
  const paypalClientId = getEnv('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = getEnv('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = getEnv('PAYPAL_API_BASE') || 'https://api-m.paypal.com';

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

  const lookupRes = await fetchImpl(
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
  const nowIso = now.toISOString();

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

    await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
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

    if (row.deposit_payment_intent_id) {
      await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`,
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

    await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        claim_hold: false,
        claim_hold_reason: null,
        inspection_notes: claimHoldReason || null,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    if (row.deposit_payment_intent_id) {
      await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`,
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

    await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        deposit_status: 'retained',
        inspection_notes: notes,
        inspected_at: nowIso,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    if (row.deposit_payment_intent_id) {
      await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`,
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

  const alreadyRefundedDb = Math.max(0, Number(row.refunded_amount_cents || 0));
  const isPaypalDeposit =
    (typeof row.deposit_charge_id === 'string' && row.deposit_charge_id.startsWith('paypal:')) ||
    (typeof row.deposit_payment_intent_id === 'string' && row.deposit_payment_intent_id.startsWith('paypal-order:'));

  const notes = claimHoldReason || row.claim_hold_reason || '';
  const bkFilter = bookingFilterForRow(row);
  const customIdemp = typeof body.idempotencyKey === 'string'
    ? body.idempotencyKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
    : '';

  if (isPaypalDeposit) {
    const remainingCents = row.deposit_amount_cents - alreadyRefundedDb;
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
        { error: `Refund amount (${refundAmountCents} cents) cannot exceed remaining collected deposit (${remainingCents} cents).` },
        400,
        origin
      );
    }
    if (!row.deposit_charge_id || !row.deposit_charge_id.startsWith('paypal:')) {
      return jsonResponse({ error: 'PayPal deposit is missing its capture ID (paypal:<captureId>).' }, 409, origin);
    }
    if (!paypalClientId || !paypalClientSecret) {
      return jsonResponse({ error: 'PayPal credentials are not configured.' }, 503, origin);
    }
    const ppToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
    if (!ppToken) {
      return jsonResponse({ error: 'Failed to authenticate with PayPal API.' }, 502, origin);
    }
    const captureId = row.deposit_charge_id.slice('paypal:'.length).trim();
    const idempotencyKey =
      customIdemp || `ovr-pp-claim-resolve-${row.id}-${alreadyRefundedDb + refundAmountCents}`.slice(0, 120);

    const ppRes = await fetchImpl(`${paypalApiBase}/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${ppToken}`,
        'Content-Type': 'application/json',
        'PayPal-Request-Id': idempotencyKey
      },
      body: JSON.stringify({
        amount: {
          value: (refundAmountCents / 100).toFixed(2),
          currency_code: 'USD'
        }
      })
    });
    const ppRefund = await ppRes.json().catch(() => ({}));
    if (!ppRes.ok || !ppRefund?.id) {
      return jsonResponse(
        { error: String(ppRefund?.message || 'PayPal refund execution failed.') },
        ppRes.status >= 400 ? ppRes.status : 502,
        origin
      );
    }

    const newTotalRefunded = Math.min(row.deposit_amount_cents, alreadyRefundedDb + refundAmountCents);
    const isFullRefund = newTotalRefunded >= row.deposit_amount_cents;
    const nextStatus = isFullRefund ? 'refunded_full' : 'refunded_partial';
    const nextClaimHold = isFullRefund ? false : true;

    await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        deposit_status: nextStatus,
        claim_hold: nextClaimHold,
        deposit_refund_id: String(ppRefund.id),
        refunded_amount_cents: newTotalRefunded,
        inspection_notes: notes || null,
        inspected_at: nowIso,
        refunded_at: nowIso,
        updated_at: nowIso
      })
    }), 'ovr_security_deposits');

    if (bkFilter) {
      await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?${bkFilter}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: nextStatus,
          ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {}),
          claim_hold: nextClaimHold,
          deposit_refund_id: String(ppRefund.id),
          refunded_amount_cents: newTotalRefunded,
          inspection_notes: notes || null,
          inspected_at: nowIso,
          refunded_at: nowIso,
          updated_at: nowIso
        })
      }), 'ovr_bookings');
    }

    return jsonResponse({
      ok: true,
      action: 'resolve_partial_refund',
      provider: 'paypal',
      refundId: String(ppRefund.id),
      refundStatus: String(ppRefund.status || 'COMPLETED'),
      depositId: row.id,
      depositRef: row.deposit_ref,
      chargeId: row.deposit_charge_id,
      refundedAmountCents: refundAmountCents,
      totalRefundedCents: newTotalRefunded,
      depositAmountCents: row.deposit_amount_cents,
      depositStatus: nextStatus,
      claimHold: nextClaimHold,
      inspectionNotes: notes || null,
      inspectedAt: nowIso,
      refundedAt: nowIso,
      idempotencyKey
    }, 200, origin);
  }

  // Stripe deposit path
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

  // FIX 2: Check Stripe for existing deposit refunds BEFORE issuing a new refund.
  const existingStripe = await findExistingStripeDepositRefunds(stripeSecret, row, fetchImpl);
  const effectiveAlready = Math.min(row.deposit_amount_cents, Math.max(alreadyRefundedDb, existingStripe.totalCents));
  const remainingCents = Math.max(0, row.deposit_amount_cents - effectiveAlready);

  if (remainingCents <= 0) {
    if (existingStripe.latestRefundId) {
      await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: 'refunded_full',
          claim_hold: false,
          deposit_charge_id: existingStripe.latestChargeId || row.deposit_charge_id,
          deposit_refund_id: existingStripe.latestRefundId,
          stripe_refund_id: existingStripe.latestRefundId,
          refunded_amount_cents: row.deposit_amount_cents,
          refunded_at: nowIso,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      if (bkFilter) {
        await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?${bkFilter}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            deposit_status: 'refunded_full',
            deposit_released_at: nowIso,
            claim_hold: false,
            deposit_charge_id: existingStripe.latestChargeId || row.deposit_charge_id,
            deposit_refund_id: existingStripe.latestRefundId,
            stripe_refund_id: existingStripe.latestRefundId,
            refunded_amount_cents: row.deposit_amount_cents,
            refunded_at: nowIso,
            updated_at: nowIso
          })
        }), 'ovr_bookings');
      }
      return jsonResponse({
        ok: true,
        action: 'resolve_partial_refund',
        recordedExisting: true,
        refundId: existingStripe.latestRefundId,
        depositId: row.id,
        depositRef: row.deposit_ref,
        totalRefundedCents: row.deposit_amount_cents,
        depositAmountCents: row.deposit_amount_cents,
        depositStatus: 'refunded_full',
        claimHold: false
      }, 200, origin);
    }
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

  const idempotencyKey =
    customIdemp || `ovr-claim-resolve-${row.id}-${effectiveAlready + refundAmountCents}`.slice(0, 120);

  const stripeRes = await fetchImpl('https://api.stripe.com/v1/refunds', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${stripeSecret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': idempotencyKey
    },
    body: formParams.toString()
  });

  const stripeRefund = await stripeRes.json().catch(() => null);
  if (!stripeRes.ok || !stripeRefund?.id) {
    safeLog('error', { op: 'stripe_deposit_refund', status: stripeRes.status, code: 'stripe_refund_failed', id: row.id });
    return jsonResponse(
      safeErrorPayload('stripe_refund_failed', 'Stripe refund execution failed.'),
      stripeRes.status >= 400 ? stripeRes.status : 502,
      origin
    );
  }

  const newTotalRefunded = Math.min(row.deposit_amount_cents, effectiveAlready + refundAmountCents);
  const isFullRefund = newTotalRefunded >= row.deposit_amount_cents;
  const nextStatus = isFullRefund ? 'refunded_full' : 'refunded_partial';
  const nextClaimHold = isFullRefund ? false : true;
  const resolvedChargeId =
    typeof stripeRefund.charge === 'string' ? stripeRefund.charge : row.deposit_charge_id;

  await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
    method: 'PATCH',
    headers: dbHeaders,
    body: JSON.stringify({
      deposit_status: nextStatus,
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

  if (bkFilter) {
    await assertPatchOk(await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_bookings?${bkFilter}`,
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
    ), 'ovr_bookings');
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
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleRefundSecurityDeposit(req));
}
