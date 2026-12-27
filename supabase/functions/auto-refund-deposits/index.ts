import { safeDbErrorCode, safeLog, SafeOperationError } from '../_shared/safe-error.ts';
import {
  acquireDepositLock,
  claimNextRefundSeqOp,
  extractPaypalOrderIdFromRow,
  fetchAllStripeDepositRefunds,
  fetchPayPalDepositRefunds,
  flagDepositRefundFailedNeedsReview,
  isPaypalDepositRow,
  listDepositRefundOps,
  mapPaypalRefundStatus,
  mapStripeRefundStatus,
  mergeDepositLedger,
  readDepositLedger,
  releaseDepositLock,
  resolveStuckCreatingRefundOp,
  syncLinkedBookingForDeposit,
  verifyDepositLockOwned,
  type DepositRowLike
} from '../_shared/deposit-refund.ts';
import { transitionOp, type SupabaseCtx } from '../_shared/op-journal.ts';

// Supabase Edge Function: auto-refund-deposits
// Scheduled automatic refund runner for stay-tied refundable security deposits.
// Serialized per deposit via existing ovr_payment_events table (Findings #4, #5, #12, #14).

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-ovr-cron-secret',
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

interface DepositRow extends DepositRowLike {
  property_id: string;
  channel_source: string;
  lodgify_reservation_id: string | null;
  checkin_date: string | null;
  checkout_date: string | null;
  auto_refund_at: string | null;
  claim_hold: boolean;
  claim_hold_reason: string | null;
  refunded_amount_cents: number;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
  deposit_refund_id: string | null;
  stripe_refund_id: string | null;
}

async function assertPatchOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    safeLog('error', { op: `auto_refund_patch_${label}`, status: res.status, code: 'db_write_failed' });
    throw new SafeOperationError('auto_refund_patch', 'db_write_failed', res.status >= 500 ? res.status : 502);
  }
}

async function rereadDeposit(sb: SupabaseCtx, depositId: string): Promise<DepositRow | null> {
  const res = await sb.fetchImpl(
    `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(depositId)}&limit=1`,
    { headers: sb.dbHeaders }
  );
  if (!res.ok) {
    throw new SafeOperationError('auto_refund_read', 'db_read_failed', res.status >= 500 ? res.status : 502);
  }
  const rows = (await res.json().catch(() => null)) as DepositRow[] | null;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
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

export interface AutoRefundDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handleAutoRefundDeposits(req: Request, deps: AutoRefundDeps = {}): Promise<Response> {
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
  const expectedCronSecret = getEnv('OVR_CRON_SECRET') || serviceRoleKey;

  if (!expectedCronSecret) {
    return jsonResponse({ error: 'Cron authorization secret is not configured on the server.' }, 503, origin);
  }

  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearerToken = bearerMatch ? bearerMatch[1].trim() : '';
  const headerCronSecret = (req.headers.get('x-ovr-cron-secret') || '').trim();
  const presentedToken = bearerToken || headerCronSecret;

  const authorized =
    Boolean(presentedToken) &&
    (timingSafeEqual(presentedToken, expectedCronSecret) ||
      (Boolean(serviceRoleKey) && timingSafeEqual(presentedToken, serviceRoleKey)));

  if (!authorized) {
    return jsonResponse({ error: 'Unauthorized: valid cron bearer token is required.' }, 401, origin);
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

  let body: Record<string, unknown> = {};
  try {
    const rawText = await req.text();
    if (rawText.trim()) {
      body = JSON.parse(rawText);
    }
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const dryRun = body.dryRun === true || body.dryRun === 'true';
  const requestedLimit = Number(body.limit ?? 50);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(100, Math.max(1, requestedLimit))
    : 50;

  const nowMs = now.getTime();
  const nowIso = new Date(nowMs).toISOString();

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };
  const sb: SupabaseCtx = { supabaseUrl, dbHeaders, fetchImpl };

  const queryUrl =
    `${supabaseUrl}/rest/v1/ovr_security_deposits` +
    `?deposit_status=eq.collected` +
    `&stripe_refund_id=is.null` +
    `&deposit_refund_id=is.null` +
    `&auto_refund_at=not.is.null` +
    `&auto_refund_at=lte.${encodeURIComponent(nowIso)}` +
    `&order=auto_refund_at.asc` +
    `&limit=${limit}`;

  const lookupRes = await fetchImpl(queryUrl, { headers: dbHeaders });
  if (!lookupRes.ok) {
    return jsonResponse({ error: 'Unable to query scheduled security deposits.' }, 502, origin);
  }

  const rows = (await lookupRes.json().catch(() => [])) as DepositRow[];
  const candidates = Array.isArray(rows) ? rows : [];

  let checked = 0;
  let refunded = 0;
  let skippedClaimHold = 0;
  let skippedLocked = 0;
  let paypalAccessToken: string | null = null;
  const errors: Array<{ depositId: string; depositRef: string; error: string }> = [];
  const refundedDeposits: Array<{
    depositId: string;
    depositRef: string;
    amountCents: number;
    refundId?: string;
    refundStatus?: string;
    idempotencyKey: string;
    provider?: 'stripe' | 'paypal';
    recordedExisting?: boolean;
    dryRun?: boolean;
  }> = [];

  for (const initialRow of candidates) {
    checked += 1;

    if (initialRow.claim_hold === true) {
      skippedClaimHold += 1;
      continue;
    }

    if (initialRow.deposit_status !== 'collected' || initialRow.stripe_refund_id || initialRow.deposit_refund_id) {
      continue;
    }

    const scheduledMs = initialRow.auto_refund_at ? Date.parse(initialRow.auto_refund_at) : NaN;
    if (!Number.isFinite(scheduledMs) || nowMs < scheduledMs) {
      continue;
    }

    const initCap = Number(initialRow.deposit_amount_cents || 0);
    const initAlready = Math.max(0, Number(initialRow.refunded_amount_cents || 0));
    const initRemaining = initCap - initAlready;
    if (!Number.isInteger(initRemaining) || initRemaining <= 0) {
      continue;
    }

    const isPaypalInit = isPaypalDepositRow(initialRow);
    const initIdemp = isPaypalInit
      ? `ovr-pp-auto-refund-${initialRow.id}`.slice(0, 120)
      : `ovr-auto-refund-${initialRow.id}`.slice(0, 120);

    if (dryRun) {
      refundedDeposits.push({
        depositId: initialRow.id,
        depositRef: initialRow.deposit_ref,
        amountCents: initRemaining,
        idempotencyKey: initIdemp,
        provider: isPaypalInit ? 'paypal' : 'stripe',
        dryRun: true
      });
      continue;
    }

    const lock = await acquireDepositLock(sb, initialRow.id, 'auto_refund', nowIso);
    if (!lock.locked) {
      skippedLocked += 1;
      continue;
    }

    const recordError = async (row: DepositRow, errCode: string, status?: number) => {
      const safeCode = safeDbErrorCode(errCode, status);
      safeLog('error', { op: 'auto_refund_deposit', status: status || 500, code: safeCode, id: row.id });
      await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          auto_refund_attempted_at: nowIso,
          auto_refund_error: safeCode,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: safeCode });
    };

    try {
      // Re-read inside lock so a concurrent pause_claim_hold is ALWAYS respected.
      const row = (await rereadDeposit(sb, initialRow.id)) || initialRow;
      if (row.claim_hold === true) {
        skippedClaimHold += 1;
        continue;
      }
      if (row.deposit_status !== 'collected' || row.stripe_refund_id || row.deposit_refund_id) {
        continue;
      }

      const depositCap = Number(row.deposit_amount_cents || 0);
      const alreadyRefundedDb = Math.max(0, Number(row.refunded_amount_cents || 0));
      const isPaypalDeposit = isPaypalDepositRow(row);
      const idempotencyKey = isPaypalDeposit
        ? `ovr-pp-auto-refund-${row.id}`.slice(0, 120)
        : `ovr-auto-refund-${row.id}`.slice(0, 120);

      const existingLedgerRes = await readDepositLedger(sb, row.id, depositCap);
      if (!existingLedgerRes.ok) {
        await recordError(row, 'refund_ledger_unavailable', existingLedgerRes.status);
        continue;
      }
      const knownIds = new Set<string>(Object.keys(existingLedgerRes.ledger.refunds));

      if (isPaypalDeposit) {
        if (!row.deposit_charge_id || !row.deposit_charge_id.startsWith('paypal:')) {
          await recordError(row, 'missing_paypal_capture_id', 409);
          continue;
        }
        if (!paypalClientId || !paypalClientSecret) {
          await recordError(row, 'paypal_not_configured', 503);
          continue;
        }
        if (!paypalAccessToken) {
          paypalAccessToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
        }
        if (!paypalAccessToken) {
          await recordError(row, 'paypal_auth_failed', 502);
          continue;
        }

        const captureId = row.deposit_charge_id.slice('paypal:'.length).trim();
        const orderId = extractPaypalOrderIdFromRow(row);
        const ppHistory = await fetchPayPalDepositRefunds(
          paypalApiBase,
          paypalAccessToken,
          captureId,
          orderId,
          row,
          fetchImpl,
          knownIds
        );
        if (!ppHistory.ok) {
          await recordError(row, ppHistory.code, ppHistory.status);
          continue;
        }

        const opsRes = await listDepositRefundOps(sb, row.id);
        if (!opsRes.ok) {
          await recordError(row, 'refund_journal_unavailable', opsRes.status);
          continue;
        }
        const stuck = await resolveStuckCreatingRefundOp(sb, row.id, opsRes.ops, ppHistory.refunds, { nowMs, nowIso });
        if (stuck.kind === 'needs_review' || stuck.kind === 'parked_needs_review') {
          await recordError(row, 'refund_needs_review', 409);
          continue;
        }
        if (stuck.kind === 'in_progress') {
          skippedLocked += 1;
          continue;
        }

        const mergedRes = await mergeDepositLedger(sb, row.id, depositCap, ppHistory.refunds, nowIso);
        if (!mergedRes.ok) {
          await recordError(row, 'refund_ledger_unavailable', mergedRes.status);
          continue;
        }
        if (mergedRes.reopenedRefundIds.length > 0) {
          await flagDepositRefundFailedNeedsReview(sb, row, mergedRes.ledger, mergedRes.reopenedRefundIds[0], nowIso);
          errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: 'refund_failed_needs_review' });
          continue;
        }
        const ledger = mergedRes.ledger;
        const effectiveSettled = Math.min(depositCap, Math.max(alreadyRefundedDb, ledger.settledCents));
        const effectiveReserved = Math.min(depositCap, Math.max(effectiveSettled + ledger.pendingCents, ledger.reservedCents));
        const remainingCents = Math.max(0, depositCap - effectiveReserved);

        let refundId: string;
        let entryState: 'settled' | 'pending' = 'settled';
        let recordedExisting = false;
        let effectiveIdemp = idempotencyKey;
        let effectiveAmountCents = remainingCents;

        if (stuck.kind === 'found') {
          refundId = stuck.refund.id;
          effectiveIdemp = stuck.idempotencyKey || idempotencyKey;
          effectiveAmountCents = stuck.requestedCents || stuck.refund.cents;
          if (stuck.refund.state === 'settled') {
            entryState = 'settled';
            recordedExisting = true;
          } else if (stuck.refund.state === 'pending') {
            entryState = 'pending';
            recordedExisting = true;
          } else {
            // Matched refund failed/canceled; continue to next check/skip without blind resend.
            await recordError(row, 'paypal_refund_failed', 409);
            continue;
          }
        } else if (remainingCents === 0 && effectiveSettled >= depositCap && ledger.latestSettledRefundId) {
          refundId = ledger.latestSettledRefundId;
          recordedExisting = true;
        } else if (remainingCents <= 0) {
          // Full cap reserved by pending refund(s); wait for webhook/settlement.
          continue;
        } else {
          let activeOpKey: string;
          let activeSeq: number;
          let activeClaimKey: string;
          if (stuck.kind === 'retry_same_op') {
            activeOpKey = stuck.opKey;
            activeSeq = stuck.seq;
            effectiveIdemp = stuck.idempotencyKey || idempotencyKey;
            activeClaimKey = stuck.claimKey || effectiveIdemp;
            effectiveAmountCents = Math.min(remainingCents, stuck.requestedCents || remainingCents);
            if (effectiveAmountCents <= 0) continue;
          } else {
            const opClaim = await claimNextRefundSeqOp(sb, row.id, {
              depositRef: row.deposit_ref,
              claimKey: idempotencyKey,
              idempotencyKey,
              requestedCents: remainingCents,
              provider: 'paypal',
              paymentIntentId: row.deposit_payment_intent_id,
              nowIso
            });
            if (!opClaim.ok || !opClaim.opKey) {
              if (opClaim.code === 'refund_in_progress' || opClaim.code === 'claim_already_recorded') {
                skippedLocked += 1;
                continue;
              }
              await recordError(row, opClaim.code, opClaim.status);
              continue;
            }
            activeOpKey = opClaim.opKey;
            activeSeq = opClaim.seq ?? 1;
            activeClaimKey = idempotencyKey;
          }

          // Re-check lock ownership immediately before sending money.
          const lockCheck = await verifyDepositLockOwned(sb, row.id, 'auto_refund', lock.leaseToken);
          if (!lockCheck.owned) {
            skippedLocked += 1;
            continue;
          }

          const ppRes = await fetchImpl(`${paypalApiBase}/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${paypalAccessToken}`,
              'Content-Type': 'application/json',
              'PayPal-Request-Id': effectiveIdemp
            },
            body: JSON.stringify({
              amount: {
                value: (effectiveAmountCents / 100).toFixed(2),
                currency_code: 'USD'
              },
              invoice_id: effectiveIdemp.slice(0, 127),
              custom_id: activeOpKey.slice(0, 127)
            })
          });
          const ppRefund = await ppRes.json().catch(() => null);
          if (!ppRes.ok || !ppRefund?.id) {
            if (ppRes.status >= 400 && ppRes.status < 500) {
              await transitionOp(sb, {
                key: activeOpKey,
                fromStates: ['op_deposit_refund:creating'],
                toState: 'op_deposit_refund:failed',
                chargeId: `dep:${row.id}`,
                summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, seq: activeSeq, provider: 'paypal', http_status: ppRes.status, error_code: 'paypal_refund_failed' },
                nowIso
              });
            }
            await recordError(row, 'paypal_refund_failed', ppRes.status);
            continue;
          }
          refundId = String(ppRefund.id);
          const mapped = mapPaypalRefundStatus(ppRefund.status);
          entryState = mapped === 'settled' ? 'settled' : 'pending';

          await mergeDepositLedger(
            sb,
            row.id,
            depositCap,
            [{ id: refundId, cents: effectiveAmountCents, state: mapped, source: 'paypal' }],
            nowIso
          );
          await transitionOp(sb, {
            key: activeOpKey,
            fromStates: ['op_deposit_refund:creating'],
            toState: entryState === 'settled' ? 'op_deposit_refund:settled' : 'op_deposit_refund:pending',
            chargeId: `dep:${row.id}`,
            refundId,
            summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, refund_id: refundId, seq: activeSeq, provider: 'paypal' },
            nowIso
          });
        }

        if (entryState === 'settled' || recordedExisting) {
          if (entryState === 'settled') {
            const depPatch = {
              deposit_status: 'refunded_full',
              deposit_refund_id: refundId,
              refunded_amount_cents: depositCap,
              refunded_at: nowIso,
              auto_refund_attempted_at: nowIso,
              auto_refund_error: null,
              updated_at: nowIso
            };
            await syncLinkedBookingForDeposit(sb, row, {
              deposit_status: 'refunded_full',
              deposit_released_at: nowIso,
              deposit_refund_id: refundId,
              refunded_amount_cents: depositCap,
              refunded_at: nowIso,
              updated_at: nowIso
            });
            await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
              method: 'PATCH',
              headers: dbHeaders,
              body: JSON.stringify(depPatch)
            }), 'ovr_security_deposits');
          }
        }

        refunded += 1;
        refundedDeposits.push({
          depositId: row.id,
          depositRef: row.deposit_ref,
          amountCents: effectiveAmountCents,
          refundId,
          refundStatus: entryState === 'settled' ? 'COMPLETED' : 'PENDING',
          idempotencyKey: effectiveIdemp,
          provider: 'paypal',
          ...(recordedExisting ? { recordedExisting: true } : {})
        });
        continue;
      }

      // Stripe deposit path
      if (!stripeSecret) {
        await recordError(row, 'stripe_not_configured', 503);
        continue;
      }
      if (!row.deposit_payment_intent_id && !row.deposit_charge_id) {
        await recordError(row, 'missing_stripe_reference', 409);
        continue;
      }

      const existingStripe = await fetchAllStripeDepositRefunds(stripeSecret, row, fetchImpl, knownIds);
      if (!existingStripe.ok) {
        await recordError(row, existingStripe.code, existingStripe.status);
        continue;
      }

      const opsResS = await listDepositRefundOps(sb, row.id);
      if (!opsResS.ok) {
        await recordError(row, 'refund_journal_unavailable', opsResS.status);
        continue;
      }
      const stuckS = await resolveStuckCreatingRefundOp(sb, row.id, opsResS.ops, existingStripe.refunds, { nowMs, nowIso });
      if (stuckS.kind === 'needs_review' || stuckS.kind === 'parked_needs_review') {
        await recordError(row, 'refund_needs_review', 409);
        continue;
      }
      if (stuckS.kind === 'in_progress') {
        skippedLocked += 1;
        continue;
      }

      const mergedRes = await mergeDepositLedger(sb, row.id, depositCap, existingStripe.refunds, nowIso);
      if (!mergedRes.ok) {
        await recordError(row, 'refund_ledger_unavailable', mergedRes.status);
        continue;
      }
      if (mergedRes.reopenedRefundIds.length > 0) {
        await flagDepositRefundFailedNeedsReview(sb, row, mergedRes.ledger, mergedRes.reopenedRefundIds[0], nowIso);
        errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: 'refund_failed_needs_review' });
        continue;
      }
      const ledger = mergedRes.ledger;
      const effectiveSettled = Math.min(depositCap, Math.max(alreadyRefundedDb, ledger.settledCents));
      const effectiveReserved = Math.min(depositCap, Math.max(effectiveSettled + ledger.pendingCents, ledger.reservedCents));
      const remainingCents = Math.max(0, depositCap - effectiveReserved);

      let refundId: string;
      let resolvedChargeId = existingStripe.latestChargeId || row.deposit_charge_id;
      let recordedExisting = false;
      let entryState: 'settled' | 'pending' = 'settled';
      let effectiveIdemp = idempotencyKey;
      let effectiveAmountCents = remainingCents;

      if (stuckS.kind === 'found') {
        refundId = stuckS.refund.id;
        resolvedChargeId = stuckS.refund.chargeId || resolvedChargeId;
        effectiveIdemp = stuckS.idempotencyKey || idempotencyKey;
        effectiveAmountCents = stuckS.requestedCents || stuckS.refund.cents;
        if (stuckS.refund.state === 'settled') {
          entryState = 'settled';
          recordedExisting = true;
        } else if (stuckS.refund.state === 'pending') {
          entryState = 'pending';
          recordedExisting = true;
        } else {
          await recordError(row, 'stripe_refund_failed', 409);
          continue;
        }
      } else if (remainingCents === 0 && effectiveSettled >= depositCap && ledger.latestSettledRefundId) {
        refundId = ledger.latestSettledRefundId;
        recordedExisting = true;
      } else if (remainingCents <= 0) {
        // Pending refund(s) reserve the full cap; do NOT double-refund.
        continue;
      } else {
        let activeOpKey: string;
        let activeSeq: number;
        let activeClaimKey: string;
        if (stuckS.kind === 'retry_same_op') {
          activeOpKey = stuckS.opKey;
          activeSeq = stuckS.seq;
          effectiveIdemp = stuckS.idempotencyKey || idempotencyKey;
          activeClaimKey = stuckS.claimKey || effectiveIdemp;
          effectiveAmountCents = Math.min(remainingCents, stuckS.requestedCents || remainingCents);
          if (effectiveAmountCents <= 0) continue;
        } else {
          const opClaim = await claimNextRefundSeqOp(sb, row.id, {
            depositRef: row.deposit_ref,
            claimKey: idempotencyKey,
            idempotencyKey,
            requestedCents: remainingCents,
            provider: 'stripe',
            paymentIntentId: row.deposit_payment_intent_id,
            nowIso
          });
          if (!opClaim.ok || !opClaim.opKey) {
            if (opClaim.code === 'refund_in_progress' || opClaim.code === 'claim_already_recorded') {
              skippedLocked += 1;
              continue;
            }
            await recordError(row, opClaim.code, opClaim.status);
            continue;
          }
          activeOpKey = opClaim.opKey;
          activeSeq = opClaim.seq ?? 1;
          activeClaimKey = idempotencyKey;
        }

        // Re-check lock ownership immediately before sending money.
        const lockCheck = await verifyDepositLockOwned(sb, row.id, 'auto_refund', lock.leaseToken);
        if (!lockCheck.owned) {
          skippedLocked += 1;
          continue;
        }

        const formParams = new URLSearchParams();
        if (row.deposit_payment_intent_id) {
          formParams.set('payment_intent', row.deposit_payment_intent_id);
        } else if (row.deposit_charge_id) {
          formParams.set('charge', row.deposit_charge_id);
        }
        formParams.set('amount', String(effectiveAmountCents));
        formParams.set('reason', 'requested_by_customer');
        formParams.set('metadata[purpose]', 'auto_refundable_security_deposit_refund');
        formParams.set('metadata[auto_refund]', 'true');
        formParams.set('metadata[deposit_id]', row.id);
        formParams.set('metadata[deposit_ref]', row.deposit_ref);
        formParams.set('metadata[property_id]', row.property_id);
        formParams.set('metadata[op_key]', activeOpKey);
        formParams.set('metadata[idempotency_key]', effectiveIdemp);
        formParams.set('metadata[claim_key]', activeClaimKey);
        if (row.checkout_date) {
          formParams.set('metadata[checkout_date]', row.checkout_date);
        }
        if (row.lodgify_reservation_id) {
          formParams.set('metadata[lodgify_reservation_id]', row.lodgify_reservation_id);
        }

        const stripeRes = await fetchImpl('https://api.stripe.com/v1/refunds', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${stripeSecret}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Idempotency-Key': effectiveIdemp
          },
          body: formParams.toString()
        });

        const stripeRefund = await stripeRes.json().catch(() => null);
        if (!stripeRes.ok || !stripeRefund?.id) {
          if (stripeRes.status >= 400 && stripeRes.status < 500) {
            await transitionOp(sb, {
              key: activeOpKey,
              fromStates: ['op_deposit_refund:creating'],
              toState: 'op_deposit_refund:failed',
              chargeId: `dep:${row.id}`,
              summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, seq: activeSeq, provider: 'stripe', http_status: stripeRes.status, error_code: 'stripe_refund_failed' },
              nowIso
            });
          }
          await recordError(row, 'stripe_refund_failed', stripeRes.status);
          continue;
        }
        refundId = String(stripeRefund.id);
        if (typeof stripeRefund.charge === 'string') resolvedChargeId = stripeRefund.charge;
        const mapped = mapStripeRefundStatus(stripeRefund.status);
        entryState = mapped === 'settled' ? 'settled' : 'pending';

        await mergeDepositLedger(
          sb,
          row.id,
          depositCap,
          [{ id: refundId, cents: effectiveAmountCents, state: mapped, source: 'stripe', chargeId: resolvedChargeId }],
          nowIso
        );
        await transitionOp(sb, {
          key: activeOpKey,
          fromStates: ['op_deposit_refund:creating'],
          toState: entryState === 'settled' ? 'op_deposit_refund:settled' : 'op_deposit_refund:pending',
          paymentIntentId: row.deposit_payment_intent_id,
          chargeId: `dep:${row.id}`,
          refundId,
          summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, refund_id: refundId, seq: activeSeq, provider: 'stripe' },
          nowIso
        });
      }

      if (entryState === 'settled') {
        const depPatch = {
          deposit_status: 'refunded_full',
          deposit_charge_id: resolvedChargeId,
          deposit_refund_id: refundId,
          stripe_refund_id: refundId,
          refunded_amount_cents: depositCap,
          refunded_at: nowIso,
          auto_refund_attempted_at: nowIso,
          auto_refund_error: null,
          updated_at: nowIso
        };
        await syncLinkedBookingForDeposit(sb, row, {
          deposit_status: 'refunded_full',
          deposit_released_at: nowIso,
          deposit_charge_id: resolvedChargeId,
          deposit_refund_id: refundId,
          stripe_refund_id: refundId,
          refunded_amount_cents: depositCap,
          refunded_at: nowIso,
          updated_at: nowIso
        });
        await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify(depPatch)
        }), 'ovr_security_deposits');
      }

      refunded += 1;
      refundedDeposits.push({
        depositId: row.id,
        depositRef: row.deposit_ref,
        amountCents: effectiveAmountCents,
        refundId,
        refundStatus: entryState === 'settled' ? 'succeeded' : 'pending',
        idempotencyKey: effectiveIdemp,
        provider: 'stripe',
        ...(recordedExisting ? { recordedExisting: true } : {})
      });
    } catch (err) {
      const errCode = err instanceof SafeOperationError ? err.code : 'auto_refund_exception';
      const errStatus = err instanceof SafeOperationError ? err.status : 500;
      await recordError(initialRow, errCode, errStatus);
    } finally {
      await releaseDepositLock(sb, initialRow.id, 'auto_refund', nowIso, lock.leaseToken);
    }
  }

  return jsonResponse({
      ok: errors.length === 0,
      mode: stripeMode,
      dryRun,
      runAt: nowIso,
      checked,
      refunded,
      skipped_claim_hold: skippedClaimHold,
      skipped_locked: skippedLocked,
      errors,
      refundedDeposits
    },
    errors.length > 0 ? 500 : 200,
    origin
  );
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleAutoRefundDeposits(req));
}
