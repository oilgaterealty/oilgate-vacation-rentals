import { safeErrorPayload, safeLog, SafeOperationError } from '../_shared/safe-error.ts';
import { enforceEdgeRateLimit } from '../_shared/rate-limit.ts';
import {
  acquireDepositLock,
  claimNextRefundSeqOp,
  depositReviewKey,
  extractPaypalOrderIdFromRow,
  fetchAllStripeDepositRefunds,
  fetchPayPalDepositRefunds,
  findClaimOpByKey,
  flagDepositRefundFailedNeedsReview,
  isDefiniteProviderRefusal,
  isPaypalDepositRow,
  listDepositRefundOps,
  mapPaypalRefundStatus,
  mapStripeRefundStatus,
  mergeDepositLedger,
  parseMoneyToCentsStrict,
  readDepositAuxOps,
  readDepositLedger,
  reconcileDepositRefundOpsFromEntries,
  recordRefundAttribution,
  releaseDepositLock,
  resolveDepositReviewOp,
  resolveStuckCreatingRefundOp,
  syncLinkedBookingForDeposit,
  trackPendingRefundOp,
  verifyDepositLockOwned,
  verifyStripeRefundFromProvider,
  type DepositRowLike
} from '../_shared/deposit-refund.ts';
import { transitionOp, type SupabaseCtx } from '../_shared/op-journal.ts';

// Supabase Edge Function: refund-security-deposit
// 1-Click Damage Claim Hold & Claim Resolution endpoint for Oilgate Vacation Rentals.
// Serialized per deposit via existing ovr_payment_events table (Findings #4, #5, #12, #14).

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
  if (
    normalized === 'classify_refund' ||
    normalized === 'attribute_refund' ||
    normalized === 'classify_ambiguous_refund' ||
    normalized === 'settle_refund_attribution'
  ) {
    return 'classify_refund';
  }
  return normalized;
}

interface DepositRow extends DepositRowLike {
  channel_source: string;
  lodgify_reservation_id: string | null;
  auto_refund_at: string | null;
  claim_hold: boolean;
  claim_hold_reason: string | null;
  claim_hold_at: string | null;
  claim_hold_by: string | null;
  refunded_amount_cents: number;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
  deposit_refund_id: string | null;
  stripe_refund_id: string | null;
  property_id: string;
}

async function assertPatchMatchedOne(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    safeLog('error', { op: `db_patch_${label}`, status: res.status, code: 'db_write_failed' });
    throw new SafeOperationError('deposit_patch', 'db_write_failed', res.status >= 500 ? res.status : 502);
  }
  const rows = (await res.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows) || rows.length !== 1) {
    safeLog('error', { op: `db_patch_${label}`, status: 409, code: 'deposit_patch_mismatch' });
    throw new SafeOperationError('deposit_patch', 'deposit_patch_mismatch', 409);
  }
}

async function rereadDeposit(sb: SupabaseCtx, depositId: string): Promise<DepositRow | null> {
  const res = await sb.fetchImpl(
    `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(depositId)}&limit=1`,
    { headers: sb.dbHeaders }
  );
  if (!res.ok) {
    throw new SafeOperationError('deposit_read', 'db_read_failed', res.status >= 500 ? res.status : 502);
  }
  const rows = (await res.json().catch(() => null)) as DepositRow[] | null;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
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
  const limited = await enforceEdgeRateLimit(
    req,
    { scope: 'ovr:refund-security-deposit', tier: 'strict', windowSeconds: 60, maxRequests: 15 },
    corsHeaders(origin),
    { supabaseUrl, serviceRoleKey, fetchImpl, nowMs: now.getTime() },
  );
  if (limited) return limited;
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
  const sb: SupabaseCtx = { supabaseUrl, dbHeaders, fetchImpl };

  const lookupRes = await fetchImpl(
    `${supabaseUrl}/rest/v1/ovr_security_deposits?${filterQuery}&order=created_at.desc&limit=1`,
    { headers: dbHeaders }
  );
  if (!lookupRes.ok) {
    return jsonResponse({ error: 'Unable to query security deposit ledger.' }, 502, origin);
  }

  const rows = (await lookupRes.json().catch(() => [])) as DepositRow[];
  const initialRow = Array.isArray(rows) ? rows[0] : undefined;
  if (!initialRow) {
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

  if (action === 'pause_claim_hold' || action === 'release_claim_hold' || action === 'retain') {
    const lock = await acquireDepositLock(sb, initialRow.id, 'claim_hold', nowIso);
    if (!lock.locked) {
      return jsonResponse(safeErrorPayload(lock.code, 'Deposit operation already in progress.'), lock.status, origin);
    }

    try {
      const row = (await rereadDeposit(sb, initialRow.id)) || initialRow;

      if (action === 'pause_claim_hold') {
        if (!MODIFIABLE_STATUSES.has(row.deposit_status)) {
          return jsonResponse(
            { error: `Cannot pause auto-refund for deposit in status "${row.deposit_status}".` },
            409,
            origin
          );
        }
        const patch = {
          claim_hold: true,
          claim_hold_reason: claimHoldReason || row.claim_hold_reason || null,
          claim_hold_at: nowIso,
          claim_hold_by: claimHoldBy,
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, patch);
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify(patch)
        }), 'ovr_security_deposits');

        return jsonResponse({
          ok: true,
          action: 'pause_claim_hold',
          depositId: row.id,
          depositRef: row.deposit_ref,
          claimHold: true,
          claimHoldReason: patch.claim_hold_reason,
          claimHoldAt: nowIso,
          claimHoldBy,
          autoRefundAt: row.auto_refund_at
        }, 200, origin);
      }

      if (action === 'release_claim_hold') {
        if (!row.claim_hold) {
          return jsonResponse({ error: 'Claim hold is not active on this deposit.' }, 409, origin);
        }
        if (!MODIFIABLE_STATUSES.has(row.deposit_status)) {
          return jsonResponse(
            { error: `Deposit in status "${row.deposit_status}" cannot release a claim hold.` },
            409,
            origin
          );
        }
        const bkPatch = {
          claim_hold: false,
          claim_hold_reason: null,
          inspection_notes: claimHoldReason || null,
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, bkPatch);
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ ...bkPatch, auto_refund_error: null })
        }), 'ovr_security_deposits');
        await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'claim_hold_released', nowIso, {
          resolveRefundNeedsReview: true,
          ackFailed: true
        });

        return jsonResponse({
          ok: true,
          action: 'release_claim_hold',
          depositId: row.id,
          depositRef: row.deposit_ref,
          claimHold: false,
          autoRefundAt: row.auto_refund_at
        }, 200, origin);
      }

      // action === 'retain'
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
      const bkPatch = {
        deposit_status: 'retained',
        inspection_notes: notes,
        inspected_at: nowIso,
        updated_at: nowIso
      };
      await syncLinkedBookingForDeposit(sb, row, bkPatch);
      await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({ ...bkPatch, auto_refund_error: null })
      }), 'ovr_security_deposits');
      await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_retained', nowIso, {
        resolveRefundNeedsReview: true,
        ackFailed: true
      });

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
    } catch (err) {
      if (err instanceof SafeOperationError) {
        return jsonResponse(safeErrorPayload(err.code, 'Unable to update deposit and linked booking.'), err.status, origin);
      }
      safeLog('error', { op: `deposit_${action}`, status: 500, code: 'unexpected_error', id: initialRow.id });
      return jsonResponse(safeErrorPayload('internal_error', 'Unable to update security deposit.'), 500, origin);
    } finally {
      await releaseDepositLock(sb, initialRow.id, 'claim_hold', nowIso, lock.leaseToken);
    }
  }

  if (action === 'classify_refund') {
    const refundId = String(body.refundId || body.refund_id || '').trim();
    if (!refundId || !/^[A-Za-z0-9_:\-]{1,120}$/.test(refundId)) {
      return jsonResponse({ error: 'Provide a valid refundId to classify.' }, 400, origin);
    }
    const rawAttr = String(body.attribution || body.classification || '').trim().toLowerCase();
    const attribution: 'stay' | 'deposit' | null =
      (rawAttr === 'stay' || rawAttr === 'stay_only')
        ? 'stay'
        : ((rawAttr === 'deposit' || rawAttr === 'security_deposit') ? 'deposit' : null);
    if (!attribution) {
      return jsonResponse({ error: 'Provide attribution as "stay" or "deposit".' }, 400, origin);
    }

    const lock = await acquireDepositLock(sb, initialRow.id, 'claim_hold', nowIso);
    if (!lock.locked) {
      return jsonResponse(safeErrorPayload(lock.code, 'Deposit operation already in progress.'), lock.status, origin);
    }

    try {
      const row = (await rereadDeposit(sb, initialRow.id)) || initialRow;
      const isPaypal = isPaypalDepositRow(row);
      const provider: 'stripe' | 'paypal' = isPaypal ? 'paypal' : 'stripe';
      const depositCap = Math.max(0, Number(row.deposit_amount_cents || 0));

      let refundCents = 0;
      let refundState: 'settled' | 'pending' | 'failed' | 'canceled' = 'pending';
      let resolvedChargeId: string | null = row.deposit_charge_id;

      if (isPaypal) {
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
        const orderId = extractPaypalOrderIdFromRow(row);
        const capRes = await fetchImpl(`${paypalApiBase}/v2/payments/captures/${encodeURIComponent(captureId)}`, {
          headers: { Authorization: `Bearer ${ppToken}` }
        });
        if (!capRes.ok) {
          return jsonResponse(safeErrorPayload('paypal_refund_history_unavailable', 'Unable to verify PayPal refund.'), 503, origin);
        }
        const capJson = await capRes.json().catch(() => null) as Record<string, unknown> | null;
        if (!capJson || typeof capJson !== 'object') {
          return jsonResponse(safeErrorPayload('paypal_refund_history_malformed', 'Malformed PayPal capture response.'), 502, origin);
        }
        let rawRefunds: Array<Record<string, unknown>> | null = Array.isArray(capJson.refunds)
          ? (capJson.refunds as Array<Record<string, unknown>>)
          : null;
        if (!rawRefunds && orderId) {
          const ordRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
            headers: { Authorization: `Bearer ${ppToken}` }
          });
          if (!ordRes.ok) {
            return jsonResponse(safeErrorPayload('paypal_refund_history_unavailable', 'Unable to verify PayPal order refunds.'), 503, origin);
          }
          const ordJson = await ordRes.json().catch(() => null) as Record<string, unknown> | null;
          const pus = Array.isArray(ordJson?.purchase_units) ? (ordJson!.purchase_units as Array<Record<string, unknown>>) : [];
          rawRefunds = [];
          for (const pu of pus) {
            const payments = (pu?.payments || {}) as Record<string, unknown>;
            if (Array.isArray(payments.refunds)) {
              for (const rf of payments.refunds) {
                if (rf && typeof rf === 'object') rawRefunds.push(rf as Record<string, unknown>);
              }
            }
          }
        }
        const matchedRefund = (rawRefunds || []).find((r) => String(r?.id || '').trim() === refundId);
        if (!matchedRefund) {
          return jsonResponse({ error: `PayPal refund ${refundId} not found on this capture.` }, 404, origin);
        }
        const parsedCents = parseMoneyToCentsStrict((matchedRefund.amount as Record<string, unknown> | undefined)?.value);
        if (parsedCents === null) {
          return jsonResponse(safeErrorPayload('paypal_refund_history_malformed', 'Invalid PayPal refund amount.'), 502, origin);
        }
        refundCents = parsedCents;
        refundState = mapPaypalRefundStatus(matchedRefund.status);
      } else {
        if (!stripeSecret) {
          return jsonResponse({ error: 'Stripe secret key is not configured.' }, 503, origin);
        }
        const verified = await verifyStripeRefundFromProvider(stripeSecret, refundId, fetchImpl);
        if (!verified.ok) {
          return jsonResponse(safeErrorPayload(verified.code, 'Unable to verify Stripe refund.'), verified.status, origin);
        }
        if (row.deposit_charge_id && verified.chargeId && row.deposit_charge_id !== verified.chargeId) {
          return jsonResponse(safeErrorPayload('refund_charge_mismatch', 'Refund does not belong to this deposit charge.'), 409, origin);
        }
        if (row.deposit_payment_intent_id && verified.paymentIntentId && row.deposit_payment_intent_id !== verified.paymentIntentId) {
          return jsonResponse(safeErrorPayload('refund_pi_mismatch', 'Refund does not belong to this deposit payment intent.'), 409, origin);
        }
        refundCents = verified.cents ?? 0;
        refundState = verified.state || 'pending';
        resolvedChargeId = verified.chargeId || row.deposit_charge_id;
      }

      const attrRes = await recordRefundAttribution(sb, row, refundId, attribution, provider, nowIso);
      if (!attrRes.ok) {
        return jsonResponse(safeErrorPayload('refund_attribution_failed', 'Unable to record refund attribution.'), attrRes.status, origin);
      }

      if (attribution === 'stay') {
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ auto_refund_error: null, updated_at: nowIso })
        }), 'ovr_security_deposits');
        await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'manual_attributed_stay', nowIso, {
          resolveRefundNeedsReview: true
        });
        return jsonResponse({
          ok: true,
          action: 'classify_refund',
          provider,
          attribution: 'stay',
          refundId,
          depositId: row.id,
          depositRef: row.deposit_ref,
          depositStatus: row.deposit_status,
          refundedAmountCents: Number(row.refunded_amount_cents || 0)
        }, 200, origin);
      }

      // attribution === 'deposit'
      const merged = await mergeDepositLedger(
        sb,
        row.id,
        depositCap,
        [{ id: refundId, cents: refundCents, state: refundState, source: provider, chargeId: resolvedChargeId, verifiedFromProvider: true }],
        nowIso
      );
      if (!merged.ok) {
        return jsonResponse(safeErrorPayload('refund_ledger_unavailable', 'Unable to update refund ledger.'), 503, origin);
      }
      if ((refundState === 'failed' || refundState === 'canceled') && merged.ledger.settledCents < depositCap) {
        await flagDepositRefundFailedNeedsReview(sb, row, merged.ledger, refundId, nowIso);
        return jsonResponse(safeErrorPayload('refund_failed_needs_review', 'Classified deposit refund failed and requires manual review.'), 409, origin);
      }
      const newSettled = Math.min(depositCap, merged.ledger.settledCents);
      let nextStatus = row.deposit_status;
      if (refundState === 'pending') {
        await trackPendingRefundOp(sb, row, refundId, provider, nowIso);
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ auto_refund_error: null, updated_at: nowIso })
        }), 'ovr_security_deposits');
      } else if (newSettled > 0) {
        const isFull = depositCap > 0 && newSettled >= depositCap;
        nextStatus = isFull ? 'refunded_full' : 'refunded_partial';
        const depPatch: Record<string, unknown> = {
          deposit_status: nextStatus,
          claim_hold: isFull ? false : row.claim_hold,
          deposit_refund_id: refundId,
          ...(isPaypal ? {} : { stripe_refund_id: refundId, deposit_charge_id: resolvedChargeId }),
          refunded_amount_cents: newSettled,
          refunded_at: nowIso,
          auto_refund_error: null,
          updated_at: nowIso
        };
        const bkPatch: Record<string, unknown> = {
          deposit_status: nextStatus,
          claim_hold: isFull ? false : row.claim_hold,
          deposit_refund_id: refundId,
          ...(isPaypal ? {} : { stripe_refund_id: refundId }),
          refunded_amount_cents: newSettled,
          refunded_at: nowIso,
          ...(isFull ? { deposit_released_at: nowIso } : {}),
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, bkPatch);
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify(depPatch)
        }), 'ovr_security_deposits');
      }
      await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'manual_attributed_deposit', nowIso, {
        resolveRefundNeedsReview: true,
        ackFailed: newSettled >= depositCap
      });

      return jsonResponse({
        ok: true,
        action: 'classify_refund',
        provider,
        attribution: 'deposit',
        refundId,
        depositId: row.id,
        depositRef: row.deposit_ref,
        depositStatus: nextStatus,
        refundedAmountCents: newSettled,
        depositAmountCents: depositCap
      }, 200, origin);
    } catch (err) {
      if (err instanceof SafeOperationError) {
        return jsonResponse(safeErrorPayload(err.code, 'Unable to classify refund.'), err.status, origin);
      }
      safeLog('error', { op: 'deposit_classify_refund', status: 500, code: 'unexpected_error', id: initialRow.id });
      return jsonResponse(safeErrorPayload('internal_error', 'Unable to classify refund.'), 500, origin);
    } finally {
      await releaseDepositLock(sb, initialRow.id, 'claim_hold', nowIso, lock.leaseToken);
    }
  }

  if (action !== 'resolve_partial_refund') {
    return jsonResponse(
      {
        error:
          'Unsupported action. Use "pause_claim_hold", "release_claim_hold", "resolve_partial_refund", "retain", or "classify_refund".'
      },
      400,
      origin
    );
  }

  const lock = await acquireDepositLock(sb, initialRow.id, 'refunding', nowIso);
  if (!lock.locked) {
    return jsonResponse(safeErrorPayload(lock.code, 'Another deposit refund is already in progress.'), lock.status, origin);
  }

  try {
    const row = (await rereadDeposit(sb, initialRow.id)) || initialRow;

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

    const customIdemp = typeof body.idempotencyKey === 'string'
      ? body.idempotencyKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
      : '';

    const opsRes = await listDepositRefundOps(sb, row.id);
    if (!opsRes.ok) {
      return jsonResponse(safeErrorPayload('refund_journal_unavailable', 'Refund journal unavailable.'), 503, origin);
    }

    // Check for any needs_review op BEFORE doing provider work.
    if (opsRes.ops.some((r) => r.event_type === 'op_deposit_refund:needs_review')) {
      return jsonResponse(
        safeErrorPayload('refund_needs_review', 'A previous refund attempt requires manual review before issuing another refund.'),
        409,
        origin
      );
    }

    // Sequential replay of identical claim key returns recorded result with ZERO second refund.
    if (customIdemp) {
      const priorClaim = findClaimOpByKey(opsRes.ops, customIdemp);
      if (priorClaim) {
        if (priorClaim.event_type === 'op_deposit_refund:settled' || priorClaim.event_type === 'op_deposit_refund:pending') {
          const sum = priorClaim.payload_summary || {};
          const ledgerCheck = await readDepositLedger(sb, row.id, row.deposit_amount_cents);
          return jsonResponse({
            ok: true,
            action: 'resolve_partial_refund',
            replayed: true,
            provider: sum.provider || (isPaypalDepositRow(row) ? 'paypal' : 'stripe'),
            refundId: priorClaim.refund_id || sum.refund_id || null,
            refundStatus: priorClaim.event_type === 'op_deposit_refund:settled' ? 'succeeded' : 'pending',
            depositId: row.id,
            depositRef: row.deposit_ref,
            refundedAmountCents: Number(sum.requested_cents || 0),
            totalRefundedCents: ledgerCheck.ok ? ledgerCheck.ledger.settledCents : Number(row.refunded_amount_cents || 0),
            pendingRefundCents: ledgerCheck.ok ? ledgerCheck.ledger.pendingCents : 0,
            reservedRefundCents: ledgerCheck.ok ? ledgerCheck.ledger.reservedCents : Number(row.refunded_amount_cents || 0),
            depositAmountCents: row.deposit_amount_cents,
            depositStatus: row.deposit_status,
            claimHold: row.claim_hold,
            idempotencyKey: String(sum.idempotency_key || customIdemp)
          }, 200, origin);
        }
      }
    }

    const depositCap = Math.max(0, Number(row.deposit_amount_cents || 0));
    const alreadyRefundedDb = Math.max(0, Number(row.refunded_amount_cents || 0));
    const [existingLedgerRes, auxOps] = await Promise.all([
      readDepositLedger(sb, row.id, depositCap),
      readDepositAuxOps(sb, row.id)
    ]);
    if (!existingLedgerRes.ok) {
      return jsonResponse(safeErrorPayload('refund_ledger_unavailable', 'Refund ledger unavailable.'), 503, origin);
    }
    if (!auxOps.ok) {
      return jsonResponse(safeErrorPayload('refund_journal_unavailable', 'Refund journal unavailable.'), 503, origin);
    }
    const knownDepositRefundIds = new Set<string>(Object.keys(existingLedgerRes.ledger.refunds));
    if (row.deposit_refund_id) knownDepositRefundIds.add(row.deposit_refund_id);
    if (row.stripe_refund_id) knownDepositRefundIds.add(row.stripe_refund_id);

    const isPaypalDeposit = isPaypalDepositRow(row);
    const notes = claimHoldReason || row.claim_hold_reason || '';

    if (isPaypalDeposit) {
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
      const orderId = extractPaypalOrderIdFromRow(row);
      const ppHistory = await fetchPayPalDepositRefunds(
        paypalApiBase,
        ppToken,
        captureId,
        orderId,
        row,
        fetchImpl,
        knownDepositRefundIds,
        {
          manualAttributions: auxOps.attributions,
          knownOpKeys: auxOps.knownOpKeys,
          knownIdempotencyKeys: auxOps.knownIdempotencyKeys
        }
      );
      if (!ppHistory.ok) {
        return jsonResponse(
          safeErrorPayload(ppHistory.code, 'Unable to verify existing PayPal refund history.'),
          ppHistory.status,
          origin
        );
      }

      const ppStuck = await resolveStuckCreatingRefundOp(sb, row.id, opsRes.ops, ppHistory.refunds, {
        nowMs: now.getTime(),
        nowIso
      });
      if (ppStuck.kind === 'needs_review' || ppStuck.kind === 'parked_needs_review') {
        return jsonResponse(
          safeErrorPayload('refund_needs_review', 'Previous PayPal refund attempt requires manual review.'),
          409,
          origin
        );
      }
      if (ppStuck.kind === 'in_progress') {
        return jsonResponse(safeErrorPayload('refund_in_progress', 'Another refund attempt is still in progress.'), 409, origin);
      }

      const mergedRes = await mergeDepositLedger(sb, row.id, depositCap, ppHistory.refunds, nowIso);
      if (!mergedRes.ok) {
        return jsonResponse(safeErrorPayload('refund_ledger_unavailable', 'Unable to update refund ledger.'), 503, origin);
      }
      await reconcileDepositRefundOpsFromEntries(sb, row.id, ppHistory.refunds, nowIso);
      for (const e of ppHistory.refunds) {
        if (e.state === 'pending') await trackPendingRefundOp(sb, row, e.id, 'paypal', nowIso);
      }
      const ppVerifiedFailedIds = ppHistory.refunds
        .filter((e) => e.verifiedFromProvider && (e.state === 'failed' || e.state === 'canceled'))
        .map((e) => e.id);
      const ppUnackedFailedIds = ppVerifiedFailedIds.filter((fid) => !auxOps.ackedFailedIds.has(fid));
      const ppLedgerLower = ppVerifiedFailedIds.length > 0 && mergedRes.ledger.settledCents < alreadyRefundedDb;
      const ppFailedOwed = ppUnackedFailedIds.length > 0 && mergedRes.ledger.settledCents < depositCap;
      if (mergedRes.reopenedRefundIds.length > 0 || ppLedgerLower || ppFailedOwed) {
        const failedId = mergedRes.reopenedRefundIds[0] || ppUnackedFailedIds[0] || ppVerifiedFailedIds[0];
        await flagDepositRefundFailedNeedsReview(sb, row, mergedRes.ledger, failedId, nowIso);
        return jsonResponse(
          safeErrorPayload('refund_failed_needs_review', 'A PayPal refund failed and requires manual review.'),
          409,
          origin
        );
      }
      const ledger = mergedRes.ledger;
      if (ppStuck.kind === 'found') {
        const st = ppStuck.refund.state;
        if ((st === 'failed' || st === 'canceled') && ledger.settledCents < depositCap) {
          await flagDepositRefundFailedNeedsReview(sb, row, ledger, ppStuck.refund.id, nowIso);
          return jsonResponse(
            safeErrorPayload('refund_failed_needs_review', 'Previous PayPal refund failed and requires manual review.'),
            409,
            origin
          );
        }
        const settledNow = Math.min(depositCap, ledger.settledCents);
        if (st === 'settled' && settledNow > 0 && settledNow > alreadyRefundedDb) {
          const isFull = depositCap > 0 && settledNow >= depositCap;
          const nextSt = isFull ? 'refunded_full' : 'refunded_partial';
          const bkPatch = {
            deposit_status: nextSt,
            claim_hold: !isFull,
            deposit_refund_id: ppStuck.refund.id,
            refunded_amount_cents: settledNow,
            inspection_notes: notes || null,
            inspected_at: nowIso,
            refunded_at: nowIso,
            updated_at: nowIso
          };
          await syncLinkedBookingForDeposit(sb, row, { ...bkPatch, ...(isFull ? { deposit_released_at: nowIso } : {}) });
          await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
            method: 'PATCH',
            headers: { ...dbHeaders, Prefer: 'return=representation' },
            body: JSON.stringify({ ...bkPatch, ...(isFull ? { auto_refund_error: null } : {}) })
          }), 'ovr_security_deposits');
          if (isFull) {
            await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
              resolveRefundNeedsReview: true,
              ackFailed: true
            });
          }
        }
        return jsonResponse({
          ok: st === 'settled' || st === 'pending',
          action: 'resolve_partial_refund',
          provider: 'paypal',
          recordedExisting: true,
          refundId: ppStuck.refund.id,
          refundStatus: st === 'settled' ? 'COMPLETED' : st.toUpperCase(),
          depositId: row.id,
          depositRef: row.deposit_ref,
          refundedAmountCents: ppStuck.requestedCents || ppStuck.refund.cents,
          totalRefundedCents: settledNow,
          depositAmountCents: depositCap,
          depositStatus: settledNow >= depositCap ? 'refunded_full' : (settledNow > 0 ? 'refunded_partial' : row.deposit_status),
          claimHold: settledNow >= depositCap ? false : row.claim_hold,
          idempotencyKey: ppStuck.idempotencyKey
        }, st === 'failed' || st === 'canceled' ? 409 : 200, origin);
      }

      const effectiveSettled = Math.min(depositCap, Math.max(alreadyRefundedDb, ledger.settledCents));
      const effectiveReserved = Math.min(depositCap, Math.max(effectiveSettled + ledger.pendingCents, ledger.reservedCents));
      const remainingCents = Math.max(0, depositCap - effectiveReserved);

      if (remainingCents <= 0) {
        if (effectiveSettled >= depositCap && ledger.latestSettledRefundId) {
          const bkPatch = {
            deposit_status: 'refunded_full',
            deposit_released_at: nowIso,
            claim_hold: false,
            deposit_refund_id: ledger.latestSettledRefundId,
            refunded_amount_cents: depositCap,
            refunded_at: nowIso,
            updated_at: nowIso
          };
          await syncLinkedBookingForDeposit(sb, row, bkPatch);
          const { deposit_released_at: _drop, ...depPatch } = bkPatch;
          await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
            method: 'PATCH',
            headers: { ...dbHeaders, Prefer: 'return=representation' },
            body: JSON.stringify({ ...depPatch, auto_refund_error: null })
          }), 'ovr_security_deposits');
          await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
            resolveRefundNeedsReview: true,
            ackFailed: true
          });
          return jsonResponse({
            ok: true,
            action: 'resolve_partial_refund',
            provider: 'paypal',
            recordedExisting: true,
            refundId: ledger.latestSettledRefundId,
            depositId: row.id,
            depositRef: row.deposit_ref,
            totalRefundedCents: depositCap,
            depositAmountCents: depositCap,
            depositStatus: 'refunded_full',
            claimHold: false
          }, 200, origin);
        }
        return jsonResponse(
          safeErrorPayload('refund_pending_cap_reached', 'Security deposit is already fully refunded or has pending refunds reserving the full cap.'),
          409,
          origin
        );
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

      let idempotencyKey =
        customIdemp || `ovr-pp-claim-resolve-${row.id}-${effectiveReserved + refundAmountCents}`.slice(0, 120);
      if (!customIdemp && opsRes.ops.some((o) => String(o.payload_summary?.idempotency_key || '') === idempotencyKey && (o.event_type === 'op_deposit_refund:failed' || o.event_type === 'op_deposit_refund:canceled'))) {
        const nextSeq = opsRes.ops.reduce((m, o) => Math.max(m, Number(o.payload_summary?.seq ?? 0)), 0) + 1;
        idempotencyKey = `${idempotencyKey}-s${nextSeq}`.slice(0, 120);
      }
      let claimKey = customIdemp || idempotencyKey;
      let activeOpKey: string;
      let activeSeq: number;

      if (ppStuck.kind === 'retry_same_op') {
        const matchesRetry =
          refundAmountCents === ppStuck.requestedCents &&
          (!customIdemp || customIdemp === ppStuck.claimKey || customIdemp === ppStuck.idempotencyKey);
        if (!matchesRetry) {
          return jsonResponse(
            safeErrorPayload('refund_in_progress', 'An unresolved refund attempt is awaiting retry; cannot start a different refund.'),
            409,
            origin
          );
        }
        activeOpKey = ppStuck.opKey;
        activeSeq = ppStuck.seq;
        idempotencyKey = ppStuck.idempotencyKey || idempotencyKey;
        claimKey = ppStuck.claimKey || claimKey;
      } else {
        const opClaim = await claimNextRefundSeqOp(sb, row.id, {
          depositRef: row.deposit_ref,
          claimKey,
          idempotencyKey,
          requestedCents: refundAmountCents,
          provider: 'paypal',
          paymentIntentId: row.deposit_payment_intent_id,
          nowIso
        });
        if (!opClaim.ok || !opClaim.opKey) {
          return jsonResponse(safeErrorPayload(opClaim.code, 'Unable to start refund operation.'), opClaim.status, origin);
        }
        activeOpKey = opClaim.opKey;
        activeSeq = opClaim.seq ?? 1;
      }

      const ppLockCheck = await verifyDepositLockOwned(sb, row.id, 'refunding', lock.leaseToken);
      if (!ppLockCheck.owned) {
        return jsonResponse(safeErrorPayload(ppLockCheck.code, 'Deposit lock was lost before refund submission.'), ppLockCheck.status, origin);
      }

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
          },
          invoice_id: idempotencyKey.slice(0, 127),
          custom_id: activeOpKey.slice(0, 127)
        })
      });
      const ppRefund = await ppRes.json().catch(() => null);
      if (!ppRes.ok || !ppRefund?.id) {
        if (isDefiniteProviderRefusal(ppRes.status)) {
          await transitionOp(sb, {
            key: activeOpKey,
            fromStates: ['op_deposit_refund:creating'],
            toState: 'op_deposit_refund:failed',
            chargeId: `dep:${row.id}`,
            summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: claimKey, idempotency_key: idempotencyKey, requested_cents: refundAmountCents, seq: activeSeq, provider: 'paypal', http_status: ppRes.status, error_code: 'paypal_refund_failed' },
            nowIso
          });
        }
        return jsonResponse(
          safeErrorPayload('paypal_refund_failed', 'PayPal refund execution failed.'),
          ppRes.status >= 400 ? ppRes.status : 502,
          origin
        );
      }

      const refundId = String(ppRefund.id);
      const entryState = mapPaypalRefundStatus(ppRefund.status);
      const postMerge = await mergeDepositLedger(
        sb,
        row.id,
        depositCap,
        [{ id: refundId, cents: refundAmountCents, state: entryState, source: 'paypal', verifiedFromProvider: true }],
        nowIso
      );
      if (!postMerge.ok) {
        safeLog('error', { op: 'paypal_post_refund_ledger', status: 503, code: 'ledger_write_failed', id: row.id });
        return jsonResponse(safeErrorPayload('refund_ledger_unavailable', 'Unable to persist refund ledger.'), 503, origin);
      }
      const finalLedger = postMerge.ledger;

      if (entryState === 'failed' || entryState === 'canceled') {
        await transitionOp(sb, {
          key: activeOpKey,
          fromStates: ['op_deposit_refund:creating'],
          toState: entryState === 'canceled' ? 'op_deposit_refund:canceled' : 'op_deposit_refund:failed',
          chargeId: `dep:${row.id}`,
          refundId,
          summary: {
            deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: claimKey,
            idempotency_key: idempotencyKey, requested_cents: refundAmountCents,
            refund_id: refundId, seq: activeSeq, provider: 'paypal',
            error_code: 'refund_failed_immediate', started_at: nowIso
          },
          nowIso
        });
        if (finalLedger.settledCents < depositCap) {
          await flagDepositRefundFailedNeedsReview(sb, row, finalLedger, refundId, nowIso, 'refund_failed_needs_review', 'refund_failed_immediate');
        }
        return jsonResponse(
          safeErrorPayload('refund_failed_needs_review', 'PayPal refund failed immediately and requires manual review.'),
          409,
          origin
        );
      }

      await transitionOp(sb, {
        key: activeOpKey,
        fromStates: ['op_deposit_refund:creating'],
        toState: entryState === 'settled' ? 'op_deposit_refund:settled' : 'op_deposit_refund:pending',
        chargeId: `dep:${row.id}`,
        refundId,
        summary: {
          deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: claimKey,
          idempotency_key: idempotencyKey, requested_cents: refundAmountCents,
          refund_id: refundId, seq: activeSeq, provider: 'paypal', started_at: nowIso
        },
        nowIso
      });

      const newSettled = Math.min(depositCap, finalLedger.settledCents);
      let nextStatus = row.deposit_status;
      let nextClaimHold: boolean = row.claim_hold;

      if ((entryState === 'settled' && newSettled > 0) || newSettled > alreadyRefundedDb) {
        const isFullRefund = depositCap > 0 && newSettled >= depositCap;
        nextStatus = isFullRefund ? 'refunded_full' : 'refunded_partial';
        nextClaimHold = !isFullRefund;
        const bkPatch = {
          deposit_status: nextStatus,
          claim_hold: nextClaimHold,
          deposit_refund_id: refundId,
          refunded_amount_cents: newSettled,
          inspection_notes: notes || null,
          inspected_at: nowIso,
          refunded_at: nowIso,
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, {
          ...bkPatch,
          ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {})
        });
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ ...bkPatch, ...(isFullRefund ? { auto_refund_error: null } : {}) })
        }), 'ovr_security_deposits');
        if (isFullRefund) {
          await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
            resolveRefundNeedsReview: true,
            ackFailed: true
          });
        }
      }

      return jsonResponse({
        ok: true,
        action: 'resolve_partial_refund',
        provider: 'paypal',
        refundId,
        refundStatus: String(ppRefund.status || (entryState === 'settled' ? 'COMPLETED' : 'PENDING')),
        depositId: row.id,
        depositRef: row.deposit_ref,
        chargeId: row.deposit_charge_id,
        refundedAmountCents: refundAmountCents,
        totalRefundedCents: newSettled,
        pendingRefundCents: finalLedger.pendingCents,
        reservedRefundCents: finalLedger.reservedCents,
        depositAmountCents: depositCap,
        depositStatus: nextStatus,
        claimHold: nextClaimHold,
        inspectionNotes: notes || null,
        inspectedAt: nowIso,
        refundedAt: entryState === 'settled' ? nowIso : null,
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

    const existingStripe = await fetchAllStripeDepositRefunds(stripeSecret, row, fetchImpl, knownDepositRefundIds, {
      manualAttributions: auxOps.attributions
    });
    if (!existingStripe.ok) {
      return jsonResponse(
        safeErrorPayload(existingStripe.code, 'Unable to verify existing Stripe refund history.'),
        existingStripe.status,
        origin
      );
    }

    const stStuck = await resolveStuckCreatingRefundOp(sb, row.id, opsRes.ops, existingStripe.refunds, {
      nowMs: now.getTime(),
      nowIso
    });
    if (stStuck.kind === 'needs_review' || stStuck.kind === 'parked_needs_review') {
      return jsonResponse(
        safeErrorPayload('refund_needs_review', 'Previous Stripe refund attempt requires manual review.'),
        409,
        origin
      );
    }
    if (stStuck.kind === 'in_progress') {
      return jsonResponse(safeErrorPayload('refund_in_progress', 'Another refund attempt is still in progress.'), 409, origin);
    }

    const mergedRes = await mergeDepositLedger(sb, row.id, depositCap, existingStripe.refunds, nowIso);
    if (!mergedRes.ok) {
      return jsonResponse(safeErrorPayload('refund_ledger_unavailable', 'Unable to update refund ledger.'), 503, origin);
    }
    await reconcileDepositRefundOpsFromEntries(sb, row.id, existingStripe.refunds, nowIso);
    for (const e of existingStripe.refunds) {
      if (e.state === 'pending') await trackPendingRefundOp(sb, row, e.id, 'stripe', nowIso);
    }
    const stVerifiedFailedIds = existingStripe.refunds
      .filter((e) => e.verifiedFromProvider && (e.state === 'failed' || e.state === 'canceled'))
      .map((e) => e.id);
    const stUnackedFailedIds = stVerifiedFailedIds.filter((fid) => !auxOps.ackedFailedIds.has(fid));
    const stLedgerLower = stVerifiedFailedIds.length > 0 && mergedRes.ledger.settledCents < alreadyRefundedDb;
    const stFailedOwed = stUnackedFailedIds.length > 0 && mergedRes.ledger.settledCents < depositCap;
    if (mergedRes.reopenedRefundIds.length > 0 || stLedgerLower || stFailedOwed) {
      const failedId = mergedRes.reopenedRefundIds[0] || stUnackedFailedIds[0] || stVerifiedFailedIds[0];
      await flagDepositRefundFailedNeedsReview(sb, row, mergedRes.ledger, failedId, nowIso);
      return jsonResponse(
        safeErrorPayload('refund_failed_needs_review', 'A Stripe refund failed and requires manual review.'),
        409,
        origin
      );
    }
    const ledger = mergedRes.ledger;
    if (stStuck.kind === 'found') {
      const st = stStuck.refund.state;
      if ((st === 'failed' || st === 'canceled') && ledger.settledCents < depositCap) {
        await flagDepositRefundFailedNeedsReview(sb, row, ledger, stStuck.refund.id, nowIso);
        return jsonResponse(
          safeErrorPayload('refund_failed_needs_review', 'Previous Stripe refund failed and requires manual review.'),
          409,
          origin
        );
      }
      const settledNow = Math.min(depositCap, ledger.settledCents);
      const chId = stStuck.refund.chargeId || existingStripe.latestChargeId || row.deposit_charge_id;
      if (st === 'settled' && settledNow > 0 && settledNow > alreadyRefundedDb) {
        const isFull = depositCap > 0 && settledNow >= depositCap;
        const nextSt = isFull ? 'refunded_full' : 'refunded_partial';
        const bkPatch = {
          deposit_status: nextSt,
          claim_hold: !isFull,
          deposit_charge_id: chId,
          deposit_refund_id: stStuck.refund.id,
          stripe_refund_id: stStuck.refund.id,
          refunded_amount_cents: settledNow,
          inspection_notes: notes || null,
          inspected_at: nowIso,
          refunded_at: nowIso,
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, { ...bkPatch, ...(isFull ? { deposit_released_at: nowIso } : {}) });
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ ...bkPatch, ...(isFull ? { auto_refund_error: null } : {}) })
        }), 'ovr_security_deposits');
        if (isFull) {
          await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
            resolveRefundNeedsReview: true,
            ackFailed: true
          });
        }
      }
      return jsonResponse({
        ok: st === 'settled' || st === 'pending',
        action: 'resolve_partial_refund',
        recordedExisting: true,
        refundId: stStuck.refund.id,
        refundStatus: st === 'settled' ? 'succeeded' : st,
        depositId: row.id,
        depositRef: row.deposit_ref,
        refundedAmountCents: stStuck.requestedCents || stStuck.refund.cents,
        totalRefundedCents: settledNow,
        depositAmountCents: depositCap,
        depositStatus: settledNow >= depositCap ? 'refunded_full' : (settledNow > 0 ? 'refunded_partial' : row.deposit_status),
        claimHold: settledNow >= depositCap ? false : row.claim_hold,
        idempotencyKey: stStuck.idempotencyKey
      }, st === 'failed' || st === 'canceled' ? 409 : 200, origin);
    }

    const effectiveSettled = Math.min(depositCap, Math.max(alreadyRefundedDb, ledger.settledCents));
    const effectiveReserved = Math.min(depositCap, Math.max(effectiveSettled + ledger.pendingCents, ledger.reservedCents));
    const remainingCents = Math.max(0, depositCap - effectiveReserved);

    if (remainingCents <= 0) {
      if (effectiveSettled >= depositCap && ledger.latestSettledRefundId) {
        const bkPatch = {
          deposit_status: 'refunded_full',
          claim_hold: false,
          deposit_charge_id: existingStripe.latestChargeId || row.deposit_charge_id,
          deposit_refund_id: ledger.latestSettledRefundId,
          stripe_refund_id: ledger.latestSettledRefundId,
          refunded_amount_cents: depositCap,
          refunded_at: nowIso,
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, { ...bkPatch, deposit_released_at: nowIso });
        await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ ...bkPatch, auto_refund_error: null })
        }), 'ovr_security_deposits');
        await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
          resolveRefundNeedsReview: true,
          ackFailed: true
        });
        return jsonResponse({
          ok: true,
          action: 'resolve_partial_refund',
          recordedExisting: true,
          refundId: ledger.latestSettledRefundId,
          depositId: row.id,
          depositRef: row.deposit_ref,
          totalRefundedCents: depositCap,
          depositAmountCents: depositCap,
          depositStatus: 'refunded_full',
          claimHold: false
        }, 200, origin);
      }
      return jsonResponse(
        safeErrorPayload('refund_pending_cap_reached', 'Security deposit is already fully refunded or has pending refunds reserving the full cap.'),
        409,
        origin
      );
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
    let idempotencyKey =
      customIdemp || `ovr-claim-resolve-${row.id}-${effectiveReserved + refundAmountCents}`.slice(0, 120);
    if (!customIdemp && opsRes.ops.some((o) => String(o.payload_summary?.idempotency_key || '') === idempotencyKey && (o.event_type === 'op_deposit_refund:failed' || o.event_type === 'op_deposit_refund:canceled'))) {
      const nextSeq = opsRes.ops.reduce((m, o) => Math.max(m, Number(o.payload_summary?.seq ?? 0)), 0) + 1;
      idempotencyKey = `${idempotencyKey}-s${nextSeq}`.slice(0, 120);
    }
    let claimKey = customIdemp || idempotencyKey;
    let activeOpKey: string;
    let activeSeq: number;

    if (stStuck.kind === 'retry_same_op') {
      const matchesRetry =
        refundAmountCents === stStuck.requestedCents &&
        (!customIdemp || customIdemp === stStuck.claimKey || customIdemp === stStuck.idempotencyKey);
      if (!matchesRetry) {
        return jsonResponse(
          safeErrorPayload('refund_in_progress', 'An unresolved refund attempt is awaiting retry; cannot start a different refund.'),
          409,
          origin
        );
      }
      activeOpKey = stStuck.opKey;
      activeSeq = stStuck.seq;
      idempotencyKey = stStuck.idempotencyKey || idempotencyKey;
      claimKey = stStuck.claimKey || claimKey;
    } else {
      const opClaim = await claimNextRefundSeqOp(sb, row.id, {
        depositRef: row.deposit_ref,
        claimKey,
        idempotencyKey,
        requestedCents: refundAmountCents,
        provider: 'stripe',
        paymentIntentId: row.deposit_payment_intent_id,
        nowIso
      });
      if (!opClaim.ok || !opClaim.opKey) {
        return jsonResponse(safeErrorPayload(opClaim.code, 'Unable to start refund operation.'), opClaim.status, origin);
      }
      activeOpKey = opClaim.opKey;
      activeSeq = opClaim.seq ?? 1;
    }

    const stLockCheck = await verifyDepositLockOwned(sb, row.id, 'refunding', lock.leaseToken);
    if (!stLockCheck.owned) {
      return jsonResponse(safeErrorPayload(stLockCheck.code, 'Deposit lock was lost before refund submission.'), stLockCheck.status, origin);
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
    formParams.set('metadata[op_key]', activeOpKey);
    formParams.set('metadata[idempotency_key]', idempotencyKey);
    formParams.set('metadata[claim_key]', claimKey);
    if (row.lodgify_reservation_id) {
      formParams.set('metadata[lodgify_reservation_id]', row.lodgify_reservation_id);
    }
    if (notes) {
      formParams.set('metadata[claim_notes]', notes.slice(0, 450));
    }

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
      if (isDefiniteProviderRefusal(stripeRes.status)) {
        await transitionOp(sb, {
          key: activeOpKey,
          fromStates: ['op_deposit_refund:creating'],
          toState: 'op_deposit_refund:failed',
          chargeId: `dep:${row.id}`,
          summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: claimKey, idempotency_key: idempotencyKey, requested_cents: refundAmountCents, seq: activeSeq, provider: 'stripe', http_status: stripeRes.status, error_code: 'stripe_refund_failed' },
          nowIso
        });
      }
      safeLog('error', { op: 'stripe_deposit_refund', status: stripeRes.status, code: 'stripe_refund_failed', id: row.id });
      return jsonResponse(
        safeErrorPayload('stripe_refund_failed', 'Stripe refund execution failed.'),
        stripeRes.status >= 400 ? stripeRes.status : 502,
        origin
      );
    }

    const refundId = String(stripeRefund.id);
    const entryState = mapStripeRefundStatus(stripeRefund.status);
    const resolvedChargeId =
      typeof stripeRefund.charge === 'string' ? stripeRefund.charge : row.deposit_charge_id;

    const postMerge = await mergeDepositLedger(
      sb,
      row.id,
      depositCap,
      [{ id: refundId, cents: refundAmountCents, state: entryState, source: 'stripe', chargeId: resolvedChargeId, verifiedFromProvider: true }],
      nowIso
    );
    if (!postMerge.ok) {
      safeLog('error', { op: 'stripe_post_refund_ledger', status: 503, code: 'ledger_write_failed', id: row.id });
      return jsonResponse(safeErrorPayload('refund_ledger_unavailable', 'Unable to persist refund ledger.'), 503, origin);
    }
    const finalLedger = postMerge.ledger;

    if (entryState === 'failed' || entryState === 'canceled') {
      await transitionOp(sb, {
        key: activeOpKey,
        fromStates: ['op_deposit_refund:creating'],
        toState: entryState === 'canceled' ? 'op_deposit_refund:canceled' : 'op_deposit_refund:failed',
        paymentIntentId: row.deposit_payment_intent_id,
        chargeId: `dep:${row.id}`,
        refundId,
        summary: {
          deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: claimKey,
          idempotency_key: idempotencyKey, requested_cents: refundAmountCents,
          refund_id: refundId, seq: activeSeq, provider: 'stripe',
          error_code: 'refund_failed_immediate', started_at: nowIso
        },
        nowIso
      });
      if (finalLedger.settledCents < depositCap) {
        await flagDepositRefundFailedNeedsReview(sb, row, finalLedger, refundId, nowIso, 'refund_failed_needs_review', 'refund_failed_immediate');
      }
      return jsonResponse(
        safeErrorPayload('refund_failed_needs_review', 'Stripe refund failed immediately and requires manual review.'),
        409,
        origin
      );
    }

    await transitionOp(sb, {
      key: activeOpKey,
      fromStates: ['op_deposit_refund:creating'],
      toState: entryState === 'settled' ? 'op_deposit_refund:settled' : 'op_deposit_refund:pending',
      paymentIntentId: row.deposit_payment_intent_id,
      chargeId: `dep:${row.id}`,
      refundId,
      summary: {
        deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: claimKey,
        idempotency_key: idempotencyKey, requested_cents: refundAmountCents,
        refund_id: refundId, seq: activeSeq, provider: 'stripe', started_at: nowIso
      },
      nowIso
    });

    const newSettled = Math.min(depositCap, finalLedger.settledCents);
    let nextStatus = row.deposit_status;
    let nextClaimHold: boolean = row.claim_hold;

    // Pending refunds reserve cap via op:deposit-ledger WITHOUT setting refunded_amount_cents or refunded_full/partial.
    if ((entryState === 'settled' && newSettled > 0) || newSettled > alreadyRefundedDb) {
      const isFullRefund = depositCap > 0 && newSettled >= depositCap;
      nextStatus = isFullRefund ? 'refunded_full' : 'refunded_partial';
      nextClaimHold = !isFullRefund;
      const bkPatch = {
        deposit_status: nextStatus,
        claim_hold: nextClaimHold,
        deposit_charge_id: resolvedChargeId,
        deposit_refund_id: refundId,
        stripe_refund_id: refundId,
        refunded_amount_cents: newSettled,
        inspection_notes: notes || null,
        inspected_at: nowIso,
        refunded_at: nowIso,
        updated_at: nowIso
      };
      await syncLinkedBookingForDeposit(sb, row, {
        ...bkPatch,
        ...(nextStatus === 'refunded_full' ? { deposit_released_at: nowIso } : {})
      });
      await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({ ...bkPatch, ...(isFullRefund ? { auto_refund_error: null } : {}) })
      }), 'ovr_security_deposits');
      if (isFullRefund) {
        await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
          resolveRefundNeedsReview: true,
          ackFailed: true
        });
      }
    }

    return jsonResponse({
      ok: true,
      action: 'resolve_partial_refund',
      refundId,
      refundStatus: stripeRefund.status || (entryState === 'settled' ? 'succeeded' : 'pending'),
      depositId: row.id,
      depositRef: row.deposit_ref,
      paymentIntentId: row.deposit_payment_intent_id,
      chargeId: resolvedChargeId,
      refundedAmountCents: refundAmountCents,
      totalRefundedCents: newSettled,
      pendingRefundCents: finalLedger.pendingCents,
      reservedRefundCents: finalLedger.reservedCents,
      depositAmountCents: depositCap,
      depositStatus: nextStatus,
      claimHold: nextClaimHold,
      inspectionNotes: notes || null,
      inspectedAt: nowIso,
      refundedAt: entryState === 'settled' ? nowIso : null,
      idempotencyKey,
      mode: stripeMode
    }, 200, origin);
  } catch (err) {
    if (err instanceof SafeOperationError) {
      return jsonResponse(safeErrorPayload(err.code, 'Unable to complete deposit refund.'), err.status, origin);
    }
    safeLog('error', { op: 'resolve_partial_refund', status: 500, code: 'unexpected_error', id: initialRow.id });
    return jsonResponse(safeErrorPayload('internal_error', 'Unable to complete deposit refund.'), 500, origin);
  } finally {
    await releaseDepositLock(sb, initialRow.id, 'refunding', nowIso, lock.leaseToken);
  }
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleRefundSecurityDeposit(req));
}
