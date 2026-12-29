import { safeDbErrorCode, safeLog, SafeOperationError } from '../_shared/safe-error.ts';
import { enforceEdgeRateLimit } from '../_shared/rate-limit.ts';
import {
  acquireDepositLock,
  claimNextRefundSeqOp,
  DEPOSIT_LOCK_TTL_MS,
  extractPaypalOrderIdFromRow,
  fetchAllStripeDepositRefunds,
  fetchPayPalDepositRefunds,
  flagDepositRefundFailedNeedsReview,
  isDefiniteProviderRefusal,
  isPaypalDepositRow,
  listDepositRefundOps,
  mapPaypalRefundStatus,
  mapStripeRefundStatus,
  mergeDepositLedger,
  pickBestPayPalCapture,
  readDepositAuxOps,
  readDepositLedger,
  reconcileDepositRefundOpsFromEntries,
  recordDepositReviewFlag,
  releaseDepositLock,
  resolveDepositReviewOp,
  resolveStuckCreatingRefundOp,
  SEVEN_DAYS_MS,
  STUCK_REFUND_OP_AGE_MS,
  syncLinkedBookingForDeposit,
  trackPendingRefundOp,
  verifyDepositLockOwned,
  type DepositRowLike
} from '../_shared/deposit-refund.ts';
import {
  isStaleOp,
  listOpsByChargeId,
  listOpsByEventTypes,
  readOp,
  transitionOp,
  tryClaimOp,
  type OpJournalRow,
  type SupabaseCtx
} from '../_shared/op-journal.ts';
import { isValidGuestEmail, normalizeGuestEmail, normalizeGuestName, syncPaidBookingToLodgify, type OvrBookingRow } from '../_shared/lodgify.ts';
import { finalizePointsRedemption, releasePointsReservation } from '../_shared/loyalty-redemption.ts';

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

async function assertPatchMatchedOne(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    safeLog('error', { op: `auto_refund_patch_${label}`, status: res.status, code: 'db_write_failed' });
    throw new SafeOperationError('auto_refund_patch', 'db_write_failed', res.status >= 500 ? res.status : 502);
  }
  const rows = (await res.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows) || rows.length !== 1) {
    safeLog('error', { op: `auto_refund_patch_${label}`, status: 409, code: 'deposit_patch_mismatch' });
    throw new SafeOperationError('auto_refund_patch', 'deposit_patch_mismatch', 409);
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

const SWEEP_LOCK_KEY = 'op:sweep-lock:auto-refund';
const TEN_MINUTES_MS = 10 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export interface NeedsPersonItem {
  code: string;
  ref: string;
}

export interface SafetySweepSummary {
  skippedLocked: boolean;
  unsyncedChecked: number;
  unsyncedSynced: number;
  paypalProcessingChecked: number;
  paypalPendingChecked: number;
  paypalCompleted: number;
  paypalClosed: number;
  abandonedPointsChecked: number;
  abandonedPointsReleased: number;
  needsPersonFound: number;
  alertsNew: number;
}

function safeRef(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s.includes('@')) return 'unknown_ref';
  const cleaned = s.replace(/[^A-Za-z0-9._:\-]/g, '').slice(0, 80);
  return cleaned || 'unknown_ref';
}

function hasRealProofOfPayment(row: Record<string, unknown>): boolean {
  if (String(row.payment_status || '') !== 'paid') return false;
  return Boolean(
    (typeof row.stripe_payment_intent_id === 'string' && row.stripe_payment_intent_id.trim()) ||
    (typeof row.paypal_order_id === 'string' && row.paypal_order_id.trim())
  );
}

// Called only after a successful refund-history read. A refusal has no provider refund ID.
function retryRefusedRefundKey(key: string, ops: OpJournalRow[], nowMs: number): string | null {
  const last = ops.reduce<OpJournalRow | null>((latest, op) =>
    Number(op.payload_summary?.seq || 0) > Number(latest?.payload_summary?.seq || 0) ? op : latest, null);
  const summary = last?.payload_summary;
  const prior = String(summary?.idempotency_key || '');
  if (!last || last.event_type !== 'op_deposit_refund:failed' || last.refund_id || summary?.refund_id ||
      !isDefiniteProviderRefusal(Number(summary?.http_status)) ||
      (prior !== key && !prior.startsWith(key + '-s'))) return key;
  const lastMs = latestTsMs(last);
  if (!Number.isFinite(lastMs) || nowMs - lastMs < 86400000) return null;
  const suffix = '-s' + (Number(summary?.seq) + 1);
  return key.slice(0, 120 - suffix.length) + suffix;
}

function latestTsMs(row: OpJournalRow | null | undefined): number {
  if (!row) return NaN;
  const upd = row.payload_summary?.updated_at ? Date.parse(String(row.payload_summary.updated_at)) : NaN;
  const rec = row.received_at ? Date.parse(String(row.received_at)) : NaN;
  if (Number.isFinite(upd) && Number.isFinite(rec)) return Math.max(upd, rec);
  if (Number.isFinite(upd)) return upd;
  if (Number.isFinite(rec)) return rec;
  return NaN;
}

async function acquireSweepLock(
  sb: SupabaseCtx,
  nowIso: string
): Promise<{ locked: boolean; leaseToken?: string }> {
  const leaseToken = `lease:sweep:${crypto.randomUUID()}`;
  const nowMs = Date.parse(nowIso);
  const summary = { action: 'sweep', lease_token: leaseToken, started_at: nowIso, updated_at: nowIso };
  const claim = await tryClaimOp(sb, {
    key: SWEEP_LOCK_KEY,
    state: 'op_sweep_lock:running',
    paymentIntentId: leaseToken,
    chargeId: 'sweep:auto-refund',
    summary,
    nowIso
  });
  if (claim.claimed) return { locked: true, leaseToken };
  if (claim.error || !claim.row) return { locked: false };

  const existing = claim.row;
  const extraFilters: Record<string, string> = {};
  if (existing.received_at) extraFilters.received_at = `eq.${encodeURIComponent(String(existing.received_at))}`;
  extraFilters.payment_intent_id = existing.payment_intent_id
    ? `eq.${encodeURIComponent(String(existing.payment_intent_id))}`
    : 'is.null';

  if (existing.event_type === 'op_sweep_lock:idle') {
    const tr = await transitionOp(sb, {
      key: SWEEP_LOCK_KEY,
      fromStates: ['op_sweep_lock:idle'],
      toState: 'op_sweep_lock:running',
      paymentIntentId: leaseToken,
      chargeId: 'sweep:auto-refund',
      receivedAt: nowIso,
      extraFilters,
      summary,
      nowIso
    });
    return tr.ok ? { locked: true, leaseToken } : { locked: false };
  }

  const lastMs = latestTsMs(existing);
  if (Number.isFinite(nowMs) && Number.isFinite(lastMs) && nowMs - lastMs >= DEPOSIT_LOCK_TTL_MS) {
    const tr = await transitionOp(sb, {
      key: SWEEP_LOCK_KEY,
      fromStates: [existing.event_type],
      toState: 'op_sweep_lock:running',
      paymentIntentId: leaseToken,
      chargeId: 'sweep:auto-refund',
      receivedAt: nowIso,
      extraFilters,
      summary,
      nowIso
    });
    return tr.ok ? { locked: true, leaseToken } : { locked: false };
  }

  return { locked: false };
}

async function releaseSweepLock(sb: SupabaseCtx, leaseToken: string | undefined, nowIso: string): Promise<void> {
  if (!leaseToken) return;
  try {
    await transitionOp(sb, {
      key: SWEEP_LOCK_KEY,
      fromStates: ['op_sweep_lock:running'],
      toState: 'op_sweep_lock:idle',
      paymentIntentId: null,
      chargeId: 'sweep:auto-refund',
      receivedAt: nowIso,
      extraFilters: { payment_intent_id: `eq.${encodeURIComponent(leaseToken)}` },
      summary: { action: 'idle', updated_at: nowIso },
      nowIso
    });
  } catch {
    safeLog('error', { op: 'release_sweep_lock', status: 500, code: 'lock_release_failed' });
  }
}

async function runSafetySweep(opts: {
  getEnv: (key: string) => string | undefined;
  sb: SupabaseCtx;
  dryRun: boolean;
  includeAllOpen?: boolean;
  sweepLimit: number;
  nowMs: number;
  nowIso: string;
  stripeSecret: string;
  lodgifyApiKey: string;
  paypalClientId: string;
  paypalClientSecret: string;
  paypalApiBase: string;
  getPaypalToken: () => Promise<string | null>;
  extraCandidates?: NeedsPersonItem[];
}): Promise<{ sweep: SafetySweepSummary; needsPerson: NeedsPersonItem[] }> {
  const {
    sb, dryRun, includeAllOpen = false, sweepLimit, nowMs, nowIso,
    stripeSecret, lodgifyApiKey, paypalClientId, paypalClientSecret, paypalApiBase, getPaypalToken,
    extraCandidates = []
  } = opts;
  const sweep: SafetySweepSummary = {
    skippedLocked: false,
    unsyncedChecked: 0,
    unsyncedSynced: 0,
    paypalProcessingChecked: 0,
    paypalPendingChecked: 0,
    paypalCompleted: 0,
    paypalClosed: 0,
    abandonedPointsChecked: 0,
    abandonedPointsReleased: 0,
    needsPersonFound: 0,
    alertsNew: 0
  };
  const candidateMap = new Map<string, string>();
  const addCandidate = (code: unknown, ref: unknown) => {
    const r = safeRef(ref);
    if (!candidateMap.has(r)) {
      candidateMap.set(r, safeDbErrorCode(String(code || 'needs_review')));
    }
  };
  for (const item of extraCandidates) {
    addCandidate(item.code, item.ref);
  }
  const todayUtc = nowIso.slice(0, 10);
  const dedupeAlerts = async (): Promise<NeedsPersonItem[]> => {
    sweep.needsPersonFound = candidateMap.size;
    const out: NeedsPersonItem[] = [];
    for (const [ref, code] of candidateMap.entries()) {
      const alertKey = `op:alert:${ref}:${todayUtc}`;
      if (dryRun) {
        if (includeAllOpen) {
          out.push({ code, ref });
          continue;
        }
        const existingAlert = await readOp(sb, alertKey);
        if (!existingAlert.row) {
          out.push({ code, ref });
        }
        continue;
      }
      const alertClaim = await tryClaimOp(sb, {
        key: alertKey,
        state: 'op_alert:sent',
        summary: { reason_code: code, booking_ref: ref, alert_date: todayUtc },
        nowIso
      });
      if (includeAllOpen || alertClaim.claimed || alertClaim.error) {
        out.push({ code, ref });
      }
    }
    sweep.alertsNew = out.length;
    return out;
  };

  let leaseToken: string | undefined;
  if (!dryRun) {
    const lock = await acquireSweepLock(sb, nowIso);
    if (!lock.locked) {
      sweep.skippedLocked = true;
      const needsPerson = candidateMap.size > 0 ? await dedupeAlerts() : [];
      return { sweep, needsPerson };
    }
    leaseToken = lock.leaseToken;
  }

  try {
    let budget = sweepLimit;
    const tenMinAgoIso = new Date(nowMs - TEN_MINUTES_MS).toISOString();

    // (a) Paid stay bookings not synced to Lodgify for >10 minutes (real proof of payment ONLY)
    if (budget > 0) {
      const seenBookingIds = new Set<string>();
      const unsyncedRows: Array<OvrBookingRow & Record<string, unknown>> = [];
      const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(nowMs));
      const urls = [
        `${sb.supabaseUrl}/rest/v1/ovr_bookings?payment_status=eq.paid&departure=gte.${todayLocal}&checkout_mode=in.(stay_with_deposit,stay_only)&lodgify_booking_id=is.null&updated_at=lte.${encodeURIComponent(tenMinAgoIso)}&order=updated_at.asc&limit=${sweepLimit}`,
        `${sb.supabaseUrl}/rest/v1/ovr_bookings?payment_status=eq.paid&departure=gte.${todayLocal}&checkout_mode=in.(stay_with_deposit,stay_only)&lodgify_sync_status=in.(pending,partial,failed)&updated_at=lte.${encodeURIComponent(tenMinAgoIso)}&order=updated_at.asc&limit=${sweepLimit}`
      ];
      for (const u of urls) {
        const res = await sb.fetchImpl(u, { headers: sb.dbHeaders }).catch(() => null);
        if (!res?.ok) continue;
        const rows = (await res.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (!Array.isArray(rows)) continue;
        for (const b of rows) {
          const id = String(b?.id || '');
          if (!id || seenBookingIds.has(id)) continue;
          if (!hasRealProofOfPayment(b)) continue;
          if (b.deposit_status === 'refunded_full' && ['cancelled', 'canceled', 'refunded'].includes(String(b.status))) continue;
          if (b.lodgify_sync_status === 'synced' || b.lodgify_sync_status === 'needs_review') continue;
          seenBookingIds.add(id);
          unsyncedRows.push(b);
        }
      }

      for (const b of unsyncedRows.slice(0, budget)) {
        budget -= 1;
        sweep.unsyncedChecked += 1;
        const bRef = safeRef(b.booking_ref || b.id);
        if (dryRun) {
          addCandidate('paid_booking_unsynced', bRef);
          continue;
        }
        const source = b.paypal_order_id ? 'PayPal' : 'Stripe';
        const syncRes = await syncPaidBookingToLodgify(
          sb.supabaseUrl,
          sb.dbHeaders,
          b,
          source,
          lodgifyApiKey,
          sb.fetchImpl,
          { nowMs, getEnv: opts.getEnv }
        );
        if (syncRes.action === 'synced' || syncRes.action === 'skipped_already_synced') {
          sweep.unsyncedSynced += 1;
        } else {
          addCandidate(syncRes.error || `lodgify_${syncRes.action}`, bRef);
        }
      }
    }

    // (b) PayPal orders stuck in "processing" AND "pending" (10m..7d). Never capture an order here.
    if (budget > 0) {
      const seenOrders = new Set<string>();
      const pendingOnlyOrders = new Set<string>();
      const procBookingsByOrder = new Map<string, OvrBookingRow & Record<string, unknown>>();
      const bkRes = await sb.fetchImpl(
        `${sb.supabaseUrl}/rest/v1/ovr_bookings?payment_status=eq.processing&paypal_order_id=not.is.null&order=updated_at.asc&limit=${budget}`,
        { headers: sb.dbHeaders }
      ).catch(() => null);
      if (bkRes?.ok) {
        const rows = (await bkRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (Array.isArray(rows)) {
          for (const b of rows) {
            const ord = String(b?.paypal_order_id || '').trim();
            if (!ord) continue;
            seenOrders.add(ord);
            procBookingsByOrder.set(ord, b);
          }
        }
      }
      const opProcRes = await listOpsByEventTypes(sb, ['op_paypal:processing', 'op_paypal:finalizing'], budget);
      const opByOrder = new Map<string, OpJournalRow>();
      if (opProcRes.ok) {
        for (const op of opProcRes.rows) {
          const ord = op.stripe_event_id.startsWith('op:paypal:')
            ? op.stripe_event_id.slice('op:paypal:'.length).trim()
            : String(op.payload_summary?.order_id || '').trim();
          if (!ord) continue;
          seenOrders.add(ord);
          opByOrder.set(ord, op);
        }
      }
      const opPendRes = await listOpsByEventTypes(sb, ['op_paypal:pending'], budget, new Date(nowMs - SEVEN_DAYS_MS).toISOString());
      if (opPendRes.ok) {
        for (const op of opPendRes.rows) {
          const ord = op.stripe_event_id.startsWith('op:paypal:')
            ? op.stripe_event_id.slice('op:paypal:'.length).trim()
            : String(op.payload_summary?.order_id || '').trim();
          if (!ord || seenOrders.has(ord)) continue;
          const startedRaw = String(op.payload_summary?.started_at || op.received_at || '');
          const startedMs = Date.parse(startedRaw);
          if (!Number.isFinite(startedMs)) continue;
          const ageMs = nowMs - startedMs;
          if (ageMs <= TEN_MINUTES_MS || ageMs >= SEVEN_DAYS_MS) continue;
          seenOrders.add(ord);
          pendingOnlyOrders.add(ord);
          opByOrder.set(ord, op);
        }
      }

      // Canceled locally after a provider outage. A delayed settlement is refunded, never booked.
      const watches = await listOpsByEventTypes(sb, ['op_paypal:watch'], Math.ceil(budget / 4));
      for (const row of watches.rows) {
        const oid = String(row.payload_summary?.order_id || '');
        if (!oid) continue;
        seenOrders.add(oid);
        opByOrder.set(oid, row);
      }
      for (const orderId of Array.from(seenOrders).slice(0, budget)) {
        const isPendingOnly = pendingOnlyOrders.has(orderId);
        let bk = procBookingsByOrder.get(orderId) || null;
        let opRow = opByOrder.get(orderId) || null;
        if (!opRow) {
          const current = await readOp(sb, `op:paypal:${orderId}`);
          if (!current.ok) continue;
          opRow = current.row;
        }
        if (opRow?.event_type === 'op_paypal:returned') continue;
        if (!bk) {
          const pbkRes = await sb.fetchImpl(
            `${sb.supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&limit=1`,
            { headers: sb.dbHeaders }
          ).catch(() => null);
          if (pbkRes?.ok) {
            const pbkRows = (await pbkRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
            if (pbkRows[0]) bk = pbkRows[0];
          }
        }
        const ref = safeRef(bk?.booking_ref || opRow?.payload_summary?.booking_ref || opRow?.payload_summary?.deposit_ref || orderId);
        if (dryRun) {
          if (!isPendingOnly) {
            budget -= 1;
            sweep.paypalProcessingChecked += 1;
            addCandidate('paypal_payment_processing', ref);
          }
          continue;
        }
        budget -= 1;
        if (isPendingOnly) sweep.paypalPendingChecked += 1;
        else sweep.paypalProcessingChecked += 1;

        if (!paypalClientId || !paypalClientSecret) {
          if (!isPendingOnly) addCandidate('paypal_not_configured', ref);
          continue;
        }
        const token = await getPaypalToken();
        if (!token) {
          if (!isPendingOnly) addCandidate('paypal_auth_failed', ref);
          continue;
        }
        const ordRes = await sb.fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
        }).catch(() => null);
        if (opRow?.event_type === 'op_paypal:watch' && ordRes?.status === 404 &&
            !opRow.refund_id && !opRow.payload_summary?.capture_id &&
            opRow.payload_summary?.reason_code !== 'watch_capture_seen') {
          // Measure from the first 404, not from the order date. A successful lookup resets the window.
          const missing = opRow.payload_summary?.reason_code === 'watch_missing';
          const expired = missing && nowMs - Date.parse(String(opRow.received_at)) >= TWENTY_FOUR_HOURS_MS;
          if (!missing || expired) {
            const change = await transitionOp(sb, {
              key: opRow.stripe_event_id, fromStates: ['op_paypal:watch'],
              extraFilters: { received_at: 'eq.' + encodeURIComponent(String(opRow.received_at)) },
              toState: expired ? 'op_paypal:closed' : 'op_paypal:watch', receivedAt: nowIso, nowIso,
              summary: { ...opRow.payload_summary, reason_code: expired ? 'paypal_expired' : 'watch_missing' }
            });
            if (expired && change.ok) sweep.paypalClosed += 1;
          }
          continue;
        }
        const staleMissing = isPendingOnly && ordRes?.status === 404 &&
          nowMs - Date.parse(String(opRow?.received_at || '')) > 24 * 60 * 60 * 1000;
        if (!ordRes || (!ordRes.ok && !staleMissing)) {
          if (!isPendingOnly) addCandidate('paypal_lookup_unavailable', ref);
          continue;
        }
        const ordJson: Record<string, unknown> | null = staleMissing
          ? { status: 'EXPIRED' }
          : await ordRes.json().catch(() => null);
        const ordStatus = String(ordJson?.status || '').toUpperCase();
        const pus = Array.isArray(ordJson?.purchase_units) ? (ordJson!.purchase_units as Array<Record<string, unknown>>) : [];
        const payments = (pus[0]?.payments || {}) as Record<string, unknown>;
        const captures = Array.isArray(payments.captures) ? (payments.captures as Array<Record<string, unknown>>) : [];
        const capObj = pickBestPayPalCapture(captures);
        const hasOpenOrPaidCap = captures.some((c) => {
          const st = String(c?.status || '').toUpperCase();
          return st === 'COMPLETED' || st === 'PENDING';
        });
        const capId = capObj?.id ? String(capObj.id).trim() : '';
        const capStatus = String(capObj?.status || '').toUpperCase();
        const capAmt = (capObj?.amount || {}) as Record<string, unknown>;
        const capCurrency = String(capAmt.currency_code || '').toUpperCase();
        const capVal = capAmt.value !== undefined && capAmt.value !== null && capAmt.value !== '' ? Number(capAmt.value) : NaN;
        const capCents = Number.isFinite(capVal) ? Math.round(capVal * 100) : NaN;
        const expectedCents = Number(bk?.total_cents ?? opRow?.payload_summary?.total_cents ?? 0);

        const isClosed =
          ordStatus === 'VOIDED' ||
          ordStatus === 'EXPIRED' ||
          ordStatus === 'CANCELLED' ||
          (!hasOpenOrPaidCap && (capStatus === 'DECLINED' || capStatus === 'FAILED' || capStatus === 'VOIDED'));

        if (opRow?.event_type === 'op_paypal:watch') {
          const summary = opRow.payload_summary || {};
          const seen = captures.length > 0 || ordStatus === 'COMPLETED' || summary.capture_id ||
            opRow.refund_id || summary.reason_code === 'watch_capture_seen';
          let done = isClosed && !hasOpenOrPaidCap && (!seen || Boolean(capId));
          let refundId = opRow.refund_id;
          if (ordJson?.id === orderId && pus.length === 1 && captures.length === 1 && capId &&
              capCurrency === 'USD' && capCents === Number(summary.total_cents) && capCents > 0) {
            if (capStatus === 'REFUNDED') done = true;
            else if (ordStatus === 'COMPLETED' && capStatus === 'COMPLETED') {
              // Persist the attempt before POST. A lost reply needs reconciliation,
              // never another POST, even if the sweep lease changes.
              if (!refundId) {
                const key = 'op:late-refund:' + capId;
                const claim = await tryClaimOp(sb, {
                  key, state: 'op_late_refund:submitted', nowIso,
                  summary: { order_id: orderId, capture_id: capId, total_cents: capCents }
                });
                if (!claim.claimed) {
                  addCandidate('paypal_late_refund_unconfirmed', ref);
                  await transitionOp(sb, {
                    key: opRow.stripe_event_id, fromStates: ['op_paypal:watch'], toState: 'op_paypal:watch',
                    receivedAt: nowIso, summary: { ...summary, capture_id: capId }, nowIso
                  });
                  continue;
                }
              }
              const endpoint = refundId ? `refunds/${encodeURIComponent(refundId)}` : `captures/${encodeURIComponent(capId)}/refund`;
              const response = await sb.fetchImpl(`${paypalApiBase}/v2/payments/${endpoint}`, {
                method: refundId ? 'GET' : 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
                  'PayPal-Request-Id': `ovr-late-${capId}` },
                ...(refundId ? {} : { body: '{}' })
              }).catch(() => null);
              const refund = response?.ok ? await response.json().catch(() => null) : null;
              if (refund?.id && (!refundId || refundId === refund.id)) {
                refundId = refund.id;
                done = refund.status === 'COMPLETED';
              }
            }
          }
          if (done && capId) {
            await transitionOp(sb, {
              key: 'op:late-refund:' + capId, fromStates: ['op_late_refund:submitted'],
              toState: 'op_late_refund:settled', refundId, summary: { order_id: orderId, capture_id: capId }, nowIso
            });
          }
          if (!done && (capId || ordStatus === 'COMPLETED')) addCandidate('paypal_late_capture_unresolved', ref);
          await transitionOp(sb, {
            key: opRow.stripe_event_id, fromStates: ['op_paypal:watch'],
            toState: done ? 'op_paypal:returned' : 'op_paypal:watch', refundId,
            receivedAt: nowIso, summary: { ...summary, capture_id: capId || summary.capture_id || null,
              reason_code: seen ? 'watch_capture_seen' : 'uncaptured' }, nowIso
          });
          continue;
        }
        if (isClosed) {
          if (bk?.id) {
            await sb.fetchImpl(
              `${sb.supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(String(bk.id))}&payment_status=in.(pending_payment,processing)`,
              {
                method: 'PATCH',
                headers: { ...sb.dbHeaders, Prefer: 'return=representation' },
                body: JSON.stringify({ payment_status: 'failed', updated_at: nowIso })
              }
            ).catch(() => null);
          }
          await sb.fetchImpl(
            `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(`paypal-order:${orderId}`)}&deposit_status=eq.pending`,
            {
              method: 'PATCH',
              headers: { ...sb.dbHeaders, Prefer: 'return=minimal' },
              body: JSON.stringify({ deposit_status: 'failed', updated_at: nowIso })
            }
          ).catch(() => null);
          const relRef = String(bk?.booking_ref || opRow?.payload_summary?.booking_ref || '').trim();
          const relOwner = String(bk?.oilgate_user_id || opRow?.payload_summary?.oilgate_user_id || '').trim();
          if (relRef) {
            await releasePointsReservation(sb, {
              bookingRef: relRef,
              oilgateUserId: relOwner || null,
              reason: ordStatus === 'EXPIRED' ? 'paypal_order_expired' : 'paypal_order_voided_or_declined',
              nowIso
            });
          }
          if (opRow) {
            await transitionOp(sb, {
              key: opRow.stripe_event_id,
              fromStates: ['op_paypal:processing', 'op_paypal:pending'],
              toState: 'op_paypal:closed',
              summary: {
                ...(opRow.payload_summary || {}),
                reason_code: ordStatus === 'EXPIRED' ? 'paypal_expired' : (ordStatus === 'VOIDED' ? 'paypal_voided' : 'paypal_declined')
              },
              nowIso
            });
          }
          sweep.paypalClosed += 1;
          continue;
        }

        const isVerifiedCompleted =
          ordStatus === 'COMPLETED' &&
          Boolean(capObj) &&
          Boolean(capId) &&
          capStatus === 'COMPLETED' &&
          capCurrency === 'USD' &&
          Number.isFinite(capCents) &&
          expectedCents > 0 &&
          capCents === expectedCents;

        if (isVerifiedCompleted) {
          if (opRow) {
            const fence = await transitionOp(sb, {
              key: opRow.stripe_event_id, fromStates: ['op_paypal:pending', 'op_paypal:processing', 'op_paypal:finalizing'],
              toState: 'op_paypal:finalizing', summary: { ...opRow.payload_summary, capture_id: capId }, nowIso
            });
            if (!fence.ok) continue;
          }
          const checkoutMode = String(bk?.checkout_mode || opRow?.payload_summary?.checkout_mode || '');
          const depositExpected =
            Number(bk?.deposit_amount_cents ?? bk?.deposit_cents ?? opRow?.payload_summary?.deposit_amount_cents ?? 0) > 0 ||
            checkoutMode === 'security_deposit_only';

          const payerObj = (ordJson?.payer || {}) as Record<string, unknown>;
          const payerNameObj = (payerObj.name || {}) as Record<string, unknown>;
          const ppEmail = normalizeGuestEmail(String(payerObj.email_address || ''));
          const ppName = normalizeGuestName([payerNameObj.given_name, payerNameObj.surname].filter(Boolean).join(' '));
          const hydrateEmail = !isValidGuestEmail(String(bk?.guest_email || '')) && isValidGuestEmail(ppEmail) ? ppEmail : '';
          const rawBkName = String(bk?.guest_name || '').trim();
          const isPlaceholderName = !rawBkName || /^(pending|guest checkout|paypal guest|pending guest)$/i.test(rawBkName);
          const hydrateName = isPlaceholderName && ppName ? ppName : '';

          let finalizedBk = bk;
          if (checkoutMode !== 'security_deposit_only') {
            if (!bk?.id) {
              addCandidate('paypal_booking_missing', ref);
              continue;
            }
            const pBk = await sb.fetchImpl(
              `${sb.supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(String(bk.id))}&payment_status=in.(pending_payment,processing,failed)`,
              {
                method: 'PATCH',
                headers: { ...sb.dbHeaders, Prefer: 'return=representation' },
                body: JSON.stringify({
                  payment_status: 'paid',
                  status: 'confirmed',
                  ...(hydrateEmail ? { guest_email: hydrateEmail } : {}),
                  ...(hydrateName ? { guest_name: hydrateName } : {}),
                  ...(depositExpected
                    ? { deposit_status: 'collected', deposit_charge_id: `paypal:${capId}` }
                    : {}),
                  updated_at: nowIso
                })
              }
            ).catch(() => null);
            if (!pBk?.ok) {
              addCandidate('paypal_booking_update_failed', ref);
              continue;
            }
            const pRows = (await pBk.json().catch(() => null)) as Array<OvrBookingRow & Record<string, unknown>> | null;
            if (!Array.isArray(pRows)) {
              addCandidate('paypal_booking_update_failed', ref);
              continue;
            }
            if (pRows[0]) {
              finalizedBk = pRows[0];
            } else {
              const bkCheck = await sb.fetchImpl(
                `${sb.supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(String(bk.id))}&limit=1`,
                { headers: sb.dbHeaders }
              ).catch(() => null);
              if (!bkCheck?.ok) {
                addCandidate('paypal_booking_update_failed', ref);
                continue;
              }
              const chkRows = (await bkCheck.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
              if (!chkRows[0] || !['paid', 'refunded'].includes(String(chkRows[0].payment_status || ''))) {
                addCandidate('paypal_booking_update_failed', ref);
                continue;
              }
              finalizedBk = chkRows[0];
            }
          }

          if (depositExpected) {
            const pDep = await sb.fetchImpl(
              `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(`paypal-order:${orderId}`)}&deposit_status=in.(pending,failed)`,
              {
                method: 'PATCH',
                headers: { ...sb.dbHeaders, Prefer: 'return=representation' },
                body: JSON.stringify({
                  deposit_status: 'collected',
                  deposit_charge_id: `paypal:${capId}`,
                  ...(hydrateEmail ? { guest_email: hydrateEmail } : {}),
                  ...(hydrateName ? { guest_name: hydrateName } : {}),
                  updated_at: nowIso
                })
              }
            ).catch(() => null);
            if (!pDep?.ok) {
              addCandidate('paypal_deposit_update_failed', ref);
              continue;
            }
            const depRows = (await pDep.json().catch(() => null)) as Array<Record<string, unknown>> | null;
            if (!Array.isArray(depRows)) {
              addCandidate('paypal_deposit_update_failed', ref);
              continue;
            }
            if (depRows.length === 0) {
              const dCheck = await sb.fetchImpl(
                `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(`paypal-order:${orderId}`)}&select=id,deposit_status&limit=1`,
                { headers: sb.dbHeaders }
              ).catch(() => null);
              if (!dCheck?.ok) {
                addCandidate('paypal_deposit_update_failed', ref);
                continue;
              }
              const dRows = (await dCheck.json().catch(() => [])) as Array<Record<string, unknown>>;
              const dSt = String(dRows[0]?.deposit_status || '');
              if (!dRows[0] || dSt === 'pending' || dSt === 'failed') {
                addCandidate('paypal_deposit_update_failed', ref);
                continue;
              }
            }
          }

          const pts = Math.max(0, Math.floor(Number(bk?.points_redeemed ?? opRow?.payload_summary?.points_redeemed ?? 0)));
          const ptsOwner = String(bk?.oilgate_user_id || opRow?.payload_summary?.oilgate_user_id || '').trim();
          const ptsRef = String(bk?.booking_ref || opRow?.payload_summary?.booking_ref || '').trim();
          if (pts > 0 && ptsOwner && ptsRef) {
            const ptsRes = await finalizePointsRedemption(sb, {
              bookingRef: ptsRef,
              oilgateUserId: ptsOwner,
              points: pts,
              discountCents: Math.max(0, Math.floor(Number(bk?.points_discount_cents ?? Math.round((pts / 2000) * 100)))),
              paymentId: `paypal-order:${orderId}`,
              provider: 'paypal',
              nowIso
            });
            if (!ptsRes.ok && ptsRes.retryable) {
              addCandidate('paypal_points_finalize_failed', ref);
              continue;
            }
          }

          if (opRow) {
            await transitionOp(sb, {
              key: opRow.stripe_event_id,
              fromStates: ['op_paypal:finalizing'],
              toState: 'op_paypal:paid',
              refundId: capId,
              summary: { ...(opRow.payload_summary || {}), capture_id: capId },
              nowIso
            });
          }

          if (finalizedBk && checkoutMode !== 'security_deposit_only') {
            const syncRes = await syncPaidBookingToLodgify(
              sb.supabaseUrl,
              sb.dbHeaders,
              finalizedBk,
              'PayPal',
              lodgifyApiKey,
              sb.fetchImpl,
              { nowMs, getEnv: opts.getEnv }
            );
            if (syncRes.action !== 'synced' && syncRes.action !== 'skipped_already_synced' && syncRes.action !== 'skipped_deposit_only') {
              addCandidate(syncRes.error || `lodgify_${syncRes.action}`, ref);
            }
          }
          sweep.paypalCompleted += 1;
          continue;
        }

        if (ordStatus === 'COMPLETED' && capStatus === 'COMPLETED' && capId && (capCurrency !== 'USD' || capCents !== expectedCents)) {
          addCandidate('paypal_capture_mismatch', ref);
        } else if (!isPendingOnly) {
          addCandidate('paypal_payment_processing', ref);
        }
      }
    }

    // (b2) Abandoned card checkouts with reserved points older than 24 hours
    if (budget > 0) {
      const ptsOpsRes = await listOpsByEventTypes(sb, ['op_points:reserved'], budget);
      if (ptsOpsRes.ok) {
        for (const op of ptsOpsRes.rows) {
          if (budget <= 0) break;
          const sum = op.payload_summary || {};
          if (String(sum.provider || 'stripe') === 'paypal') continue;
          const pts = Math.max(0, Math.floor(Number(sum.points_redeemed ?? 0)));
          if (pts <= 0) continue;
          const startedRaw = String(sum.started_at || op.received_at || '');
          const startedMs = Date.parse(startedRaw);
          if (!Number.isFinite(startedMs) || nowMs - startedMs <= TWENTY_FOUR_HOURS_MS) continue;

          const bRef = String(sum.booking_ref || (op.stripe_event_id.startsWith('op:points:') ? op.stripe_event_id.slice('op:points:'.length) : '')).trim();
          if (!bRef) continue;
          const bkRes = await sb.fetchImpl(
            `${sb.supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bRef)}&limit=1`,
            { headers: sb.dbHeaders }
          ).catch(() => null);
          if (!bkRes?.ok) continue;
          const bkRows = (await bkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          const bk = bkRows[0];
          if (!bk) continue;
          const bkPayStatus = String(bk.payment_status || '');
          if (bkPayStatus === 'paid' || bkPayStatus === 'processing' || bkPayStatus === 'refunded') continue;
          if (Number(bk.points_redeemed ?? pts) <= 0) continue;
          const piId = String(bk.stripe_payment_intent_id || op.payment_intent_id || sum.payment_intent_id || '').trim();
          if (!piId || piId.startsWith('paypal-order:')) continue;

          // Keep points reserved through PayPal capture and booking finalization.
          const claimKey = String(sum.claim_key || '').trim();
          if (claimKey) {
            const peerOps = await listOpsByChargeId(sb, `att:${claimKey}`);
            if (!peerOps.ok) continue;
            let peerActive = false;
            for (const peer of peerOps.rows) {
              // The attempt key normally belongs to the checkout row, not the capture row.
              const order = peer.stripe_event_id.startsWith('op:checkout:paypal:') && peer.payload_summary?.order_id;
              const current = order ? await readOp(sb, 'op:paypal:' + order) : { ok: true, row: peer };
              if (!current.ok || ['op_paypal:paid', 'op_paypal:processing', 'op_paypal:finalizing']
                  .includes(String(current.row?.event_type || ''))) {
                peerActive = true;
                break;
              }
            }
            if (peerActive) continue;
          }

          budget -= 1;
          sweep.abandonedPointsChecked += 1;
          if (dryRun || !stripeSecret) continue;

          const piRes = await sb.fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}`, {
            headers: { Authorization: `Bearer ${stripeSecret}` }
          }).catch(() => null);
          if (!piRes?.ok) continue;
          const piJson = (await piRes.json().catch(() => null)) as Record<string, unknown> | null;
          const piStatus = String(piJson?.status || '').toLowerCase();
          if (piStatus === 'succeeded' || piStatus === 'processing') continue;

          if (piStatus !== 'canceled') {
            if (!['requires_payment_method', 'requires_confirmation', 'requires_action', 'requires_capture'].includes(piStatus)) {
              continue;
            }
            const cancelRes = await sb.fetchImpl(
              `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}/cancel`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${stripeSecret}`,
                  'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: 'cancellation_reason=abandoned'
              }
            ).catch(() => null);
            if (!cancelRes?.ok) continue;
            const cancelJson = (await cancelRes.json().catch(() => null)) as Record<string, unknown> | null;
            if (String(cancelJson?.status || '').toLowerCase() !== 'canceled') continue;
          }

          await sb.fetchImpl(
            `${sb.supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bRef)}&payment_status=in.(pending_payment,failed)`,
            {
              method: 'PATCH',
              headers: { ...sb.dbHeaders, Prefer: 'return=minimal' },
              body: JSON.stringify({ payment_status: 'canceled', updated_at: nowIso })
            }
          ).catch(() => null);
          await sb.fetchImpl(
            `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(piId)}&deposit_status=eq.pending`,
            {
              method: 'PATCH',
              headers: { ...sb.dbHeaders, Prefer: 'return=minimal' },
              body: JSON.stringify({ deposit_status: 'failed', updated_at: nowIso })
            }
          ).catch(() => null);

          const ownerId = String(sum.oilgate_user_id || bk.oilgate_user_id || '').trim();
          const relRes = await releasePointsReservation(sb, {
            bookingRef: bRef,
            oilgateUserId: ownerId || null,
            reason: 'abandoned_checkout_24h',
            nowIso
          });
          if (relRes.ok) sweep.abandonedPointsReleased += 1;
        }
      }
    }

    // (c) Count parked / review items needing a person (zero PII)
    const nrRes = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_bookings?payment_status=eq.paid&checkout_mode=in.(stay_with_deposit,stay_only)&lodgify_sync_status=eq.needs_review&order=updated_at.asc&limit=${sweepLimit}`,
      { headers: sb.dbHeaders }
    ).catch(() => null);
    if (nrRes?.ok) {
      const nrRows = (await nrRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(nrRows)) {
        for (const b of nrRows) {
          if (!hasRealProofOfPayment(b)) continue;
          addCandidate(String(b.lodgify_sync_error || 'lodgify_needs_review'), b.booking_ref || b.id);
        }
      }
    }

    // Item 6: Paid bookings whose deposit row is still pending
    const paidBkRes = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_bookings?payment_status=eq.paid&order=updated_at.desc&limit=100`,
      { headers: sb.dbHeaders }
    ).catch(() => null);
    if (paidBkRes?.ok) {
      const paidRows = (await paidBkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      const paidWithDep = (Array.isArray(paidRows) ? paidRows : []).filter(
        (b) => hasRealProofOfPayment(b) && Number(b.deposit_amount_cents ?? b.deposit_cents ?? 0) > 0
      );
      if (paidWithDep.length > 0) {
        const refs = paidWithDep.map((b) => String(b.booking_ref || '').trim()).filter(Boolean);
        const piKeys = paidWithDep
          .map((b) => (b.paypal_order_id ? `paypal-order:${String(b.paypal_order_id).trim()}` : String(b.stripe_payment_intent_id || '').trim()))
          .filter(Boolean);
        const depUrls: string[] = [];
        if (refs.length > 0) {
          depUrls.push(`${sb.supabaseUrl}/rest/v1/ovr_security_deposits?deposit_status=eq.pending&booking_ref=in.(${refs.map(encodeURIComponent).join(',')})&limit=${sweepLimit}`);
        }
        if (piKeys.length > 0) {
          depUrls.push(`${sb.supabaseUrl}/rest/v1/ovr_security_deposits?deposit_status=eq.pending&deposit_payment_intent_id=in.(${piKeys.map(encodeURIComponent).join(',')})&limit=${sweepLimit}`);
        }
        for (const u of depUrls) {
          const dRes = await sb.fetchImpl(u, { headers: sb.dbHeaders }).catch(() => null);
          if (!dRes?.ok) continue;
          const dRows = (await dRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          if (!Array.isArray(dRows)) continue;
          for (const d of dRows) {
            addCandidate('paid_booking_deposit_pending', d.deposit_ref || d.booking_ref || d.id);
          }
        }
      }
    }

    const opReviewRes = await listOpsByEventTypes(
      sb,
      [
        'op_deposit_refund:needs_review',
        'op_deposit_refund:creating',
        'op_deposit_refund:pending',
        'op_deposit_pending:active',
        'op_deposit_review:needs_review',
        'op_points:needs_review'
      ],
      sweepLimit
    );
    if (opReviewRes.ok) {
      for (const ev of opReviewRes.rows) {
        const sum = ev.payload_summary || {};
        if (ev.event_type === 'op_deposit_refund:creating') {
          if (!isStaleOp(ev, nowMs, STUCK_REFUND_OP_AGE_MS)) continue;
          addCandidate('refund_creating_stuck', sum.deposit_ref || sum.deposit_id || ev.stripe_event_id);
        } else if (ev.event_type === 'op_deposit_refund:pending' || ev.event_type === 'op_deposit_pending:active') {
          const startedMs = Date.parse(String(sum.started_at || ev.received_at || ''));
          if (!Number.isFinite(startedMs) || nowMs - startedMs <= SEVEN_DAYS_MS) continue;
          addCandidate('refund_pending_over_7d', sum.deposit_ref || sum.deposit_id || ev.stripe_event_id);
        } else if (ev.event_type === 'op_deposit_refund:needs_review') {
          addCandidate(String(sum.reason_code || 'refund_needs_review'), sum.deposit_ref || sum.deposit_id || ev.stripe_event_id);
        } else if (ev.event_type === 'op_deposit_review:needs_review') {
          addCandidate(String(sum.needs_review_code || sum.reason_code || 'refund_failed_needs_review'), sum.deposit_ref || sum.deposit_id || ev.stripe_event_id);
        } else if (ev.event_type === 'op_points:needs_review') {
          addCandidate('points_needs_review', sum.booking_ref || ev.stripe_event_id);
        }
      }
    }

    const depErrRes = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?auto_refund_error=not.is.null&deposit_status=in.(collected,refunded_partial)&limit=${sweepLimit}`,
      { headers: sb.dbHeaders }
    ).catch(() => null);
    if (depErrRes?.ok) {
      const depRows = (await depErrRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(depRows)) {
        for (const d of depRows) {
          const errStr = String(d.auto_refund_error || '');
          if (/ambiguous|needs_review|refund_failed/i.test(errStr)) {
            addCandidate(errStr, d.deposit_ref || d.id);
          }
        }
      }
    }

    // Reconcile only by alert. A missing webhook is never a reason to charge or refund again.
    if (!dryRun && stripeSecret && budget > 0) {
      const range = new URLSearchParams({
        payment_status: 'in.(pending_payment,failed,processing)', stripe_payment_intent_id: 'not.is.null',
        created_at: 'gte.' + new Date(nowMs - SEVEN_DAYS_MS).toISOString(),
        select: 'booking_ref,stripe_payment_intent_id', order: 'created_at.desc', limit: String(budget)
      });
      range.append('created_at', 'lte.' + tenMinAgoIso);
      const res = await sb.fetchImpl(`${sb.supabaseUrl}/rest/v1/ovr_bookings?${range}`, { headers: sb.dbHeaders }).catch(() => null);
      const rows = res?.ok ? await res.json().catch(() => null) : null;
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const pi = String(row.stripe_payment_intent_id || '');
          if (!pi.startsWith('pi_')) continue;
          const live = await sb.fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(pi)}`, {
            headers: { Authorization: `Bearer ${stripeSecret}` }
          }).catch(() => null);
          const data = live?.ok ? await live.json().catch(() => null) : null;
          if (data?.status === 'succeeded') addCandidate('stripe_succeeded_booking_unpaid', row.booking_ref || pi);
        }
      }
    }

    const needsPerson = await dedupeAlerts();
    return { sweep, needsPerson };
  } finally {
    if (!dryRun && leaseToken) {
      await releaseSweepLock(sb, leaseToken, nowIso);
    }
  }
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
  const limited = await enforceEdgeRateLimit(
    req,
    { scope: 'ovr:auto-refund-deposits', tier: 'strict', windowSeconds: 60, maxRequests: 15 },
    corsHeaders(origin),
    { supabaseUrl, serviceRoleKey, fetchImpl, nowMs: now.getTime() },
  );
  if (limited) return limited;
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
  const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';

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
  const includeAllOpen =
    body.includeAllOpen === true ||
    body.includeAllOpen === 'true' ||
    body.allOpen === true ||
    body.allOpen === 'true';
  const requestedLimit = Number(body.limit ?? 50);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(100, Math.max(1, requestedLimit))
    : 50;
  const requestedSweepLimit = Number(body.sweepLimit ?? 25);
  const sweepLimit = Number.isInteger(requestedSweepLimit)
    ? Math.min(25, Math.max(1, requestedSweepLimit))
    : 25;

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
    `?deposit_status=in.(collected,refunded_partial)` +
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
  const depositIssues: NeedsPersonItem[] = [];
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

    if (initialRow.deposit_status !== 'collected' && initialRow.deposit_status !== 'refunded_partial') {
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

    const recordError = async (
      row: DepositRow,
      errCode: string,
      status?: number,
      opts: { reviewRefundId?: string | null; flagReview?: boolean } = {}
    ) => {
      const safeCode = safeDbErrorCode(errCode, status);
      safeLog('error', { op: 'auto_refund_deposit', status: status || 500, code: safeCode, id: row.id });
      await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({
          auto_refund_attempted_at: nowIso,
          auto_refund_error: safeCode,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      if (opts.flagReview || safeCode === 'ambiguous_refund_attribution') {
        await recordDepositReviewFlag(sb, row, safeCode, opts.reviewRefundId ?? null, nowIso);
      }
      depositIssues.push({ code: safeCode, ref: safeRef(row.deposit_ref || row.id) });
    };

    try {
      // Re-read inside lock so a concurrent pause_claim_hold is ALWAYS respected.
      const row = (await rereadDeposit(sb, initialRow.id)) || initialRow;
      if (row.claim_hold === true) {
        skippedClaimHold += 1;
        continue;
      }
      if (row.deposit_status !== 'collected' && row.deposit_status !== 'refunded_partial') {
        continue;
      }

      const depositCap = Number(row.deposit_amount_cents || 0);
      const alreadyRefundedDb = Math.max(0, Number(row.refunded_amount_cents || 0));
      const isPaypalDeposit = isPaypalDepositRow(row);
      const baseIdempotencyKey = isPaypalDeposit
        ? `ovr-pp-auto-refund-${row.id}`.slice(0, 120)
        : `ovr-auto-refund-${row.id}`.slice(0, 120);

      const [existingLedgerRes, auxOps] = await Promise.all([
        readDepositLedger(sb, row.id, depositCap),
        readDepositAuxOps(sb, row.id)
      ]);
      if (!existingLedgerRes.ok) {
        await recordError(row, 'refund_ledger_unavailable', existingLedgerRes.status);
        continue;
      }
      if (!auxOps.ok) {
        await recordError(row, 'refund_journal_unavailable', auxOps.status);
        continue;
      }
      const knownIds = new Set<string>(Object.keys(existingLedgerRes.ledger.refunds));
      if (row.deposit_refund_id) knownIds.add(row.deposit_refund_id);
      if (row.stripe_refund_id) knownIds.add(row.stripe_refund_id);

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
          knownIds,
          {
            manualAttributions: auxOps.attributions,
            knownOpKeys: auxOps.knownOpKeys,
            knownIdempotencyKeys: auxOps.knownIdempotencyKeys
          }
        );
        if (!ppHistory.ok) {
          await recordError(row, ppHistory.code, ppHistory.status, {
            flagReview: ppHistory.code === 'ambiguous_refund_attribution',
            reviewRefundId: ppHistory.ambiguousRefundId ?? null
          });
          continue;
        }

        const opsRes = await listDepositRefundOps(sb, row.id);
        if (!opsRes.ok) {
          await recordError(row, 'refund_journal_unavailable', opsRes.status);
          continue;
        }
        const stuck = await resolveStuckCreatingRefundOp(sb, row.id, opsRes.ops, ppHistory.refunds, { nowMs, nowIso });
        if (stuck.kind === 'needs_review' || stuck.kind === 'parked_needs_review') {
          await recordError(row, 'refund_needs_review', 409, { flagReview: true });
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
          depositIssues.push({ code: 'refund_failed_needs_review', ref: safeRef(row.deposit_ref || row.id) });
          continue;
        }
        const ledger = mergedRes.ledger;
        const effectiveSettled = Math.min(depositCap, ledger.settledCents);
        const effectiveReserved = Math.min(depositCap, Math.max(effectiveSettled + ledger.pendingCents, ledger.reservedCents));
        const remainingCents = Math.max(0, depositCap - effectiveReserved);

        let refundId: string;
        let entryState: 'settled' | 'pending' = 'settled';
        let recordedExisting = false;
        let finalLedger = ledger;
        let effectiveIdemp = effectiveReserved > 0
          ? `${baseIdempotencyKey}-${effectiveReserved + remainingCents}`.slice(0, 120)
          : baseIdempotencyKey;
        if (ppHistory.refunds.length === 0 && knownIds.size === 0 && stuck.kind === 'none') {
          const key = retryRefusedRefundKey(effectiveIdemp, opsRes.ops, nowMs);
          if (!key) continue;
          effectiveIdemp = key;
        }
        if (opsRes.ops.some((o) => {
          const rid = String(o.refund_id || o.payload_summary?.refund_id || '').trim();
          return (
            String(o.payload_summary?.idempotency_key || '') === effectiveIdemp &&
            (o.event_type === 'op_deposit_refund:failed' || o.event_type === 'op_deposit_refund:canceled') &&
            Boolean(rid && auxOps.ackedFailedIds.has(rid))
          );
        })) {
          const nextSeq = opsRes.ops.reduce((m, o) => Math.max(m, Number(o.payload_summary?.seq ?? 0)), 0) + 1;
          effectiveIdemp = `${effectiveIdemp}-s${nextSeq}`.slice(0, 120);
        }
        let effectiveAmountCents = remainingCents;

        if (stuck.kind === 'found') {
          refundId = stuck.refund.id;
          effectiveIdemp = stuck.idempotencyKey || effectiveIdemp;
          effectiveAmountCents = stuck.requestedCents || stuck.refund.cents;
          if (stuck.refund.state === 'settled') {
            entryState = 'settled';
            recordedExisting = true;
          } else if (stuck.refund.state === 'pending') {
            entryState = 'pending';
            recordedExisting = true;
          } else {
            if (ledger.settledCents < depositCap) {
              await flagDepositRefundFailedNeedsReview(sb, row, ledger, refundId, nowIso);
              depositIssues.push({ code: 'refund_failed_needs_review', ref: safeRef(row.deposit_ref || row.id) });
            } else {
              await recordError(row, 'paypal_refund_failed', 409);
            }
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
            effectiveIdemp = stuck.idempotencyKey || effectiveIdemp;
            activeClaimKey = stuck.claimKey || effectiveIdemp;
            effectiveAmountCents = Math.min(remainingCents, stuck.requestedCents || remainingCents);
            if (effectiveAmountCents <= 0) continue;
          } else {
            const opClaim = await claimNextRefundSeqOp(sb, row.id, {
              depositRef: row.deposit_ref,
              claimKey: effectiveIdemp,
              idempotencyKey: effectiveIdemp,
              requestedCents: remainingCents,
              provider: 'paypal',
              paymentIntentId: row.deposit_payment_intent_id,
              nowIso
            });
            if (!opClaim.ok || !opClaim.opKey) {
              if (opClaim.code === 'refund_in_progress') {
                skippedLocked += 1;
                continue;
              }
              if (opClaim.code === 'claim_already_recorded') {
                await recordError(row, 'claim_already_recorded_money_owed', 409, {
                  flagReview: true,
                  reviewRefundId: opClaim.existingOp?.refund_id || null
                });
                continue;
              }
              await recordError(row, opClaim.code, opClaim.status);
              continue;
            }
            activeOpKey = opClaim.opKey;
            activeSeq = opClaim.seq ?? 1;
            activeClaimKey = effectiveIdemp;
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
            if (isDefiniteProviderRefusal(ppRes.status) && !ppRefund?.id) {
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
          const postMerge = await mergeDepositLedger(
            sb,
            row.id,
            depositCap,
            [{ id: refundId, cents: effectiveAmountCents, state: mapped, source: 'paypal', verifiedFromProvider: true }],
            nowIso
          );
          if (!postMerge.ok) {
            await recordError(row, 'refund_ledger_unavailable', postMerge.status);
            continue;
          }
          finalLedger = postMerge.ledger;

          if (mapped === 'failed' || mapped === 'canceled') {
            await transitionOp(sb, {
              key: activeOpKey,
              fromStates: ['op_deposit_refund:creating'],
              toState: mapped === 'canceled' ? 'op_deposit_refund:canceled' : 'op_deposit_refund:failed',
              chargeId: `dep:${row.id}`,
              refundId,
              summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, refund_id: refundId, seq: activeSeq, provider: 'paypal', error_code: 'refund_failed_immediate', started_at: nowIso },
              nowIso
            });
            if (finalLedger.settledCents < depositCap) {
              await flagDepositRefundFailedNeedsReview(sb, row, finalLedger, refundId, nowIso, 'refund_failed_needs_review', 'refund_failed_immediate');
            }
            depositIssues.push({ code: 'refund_failed_needs_review', ref: safeRef(row.deposit_ref || row.id) });
            continue;
          }

          entryState = mapped === 'settled' ? 'settled' : 'pending';
          await transitionOp(sb, {
            key: activeOpKey,
            fromStates: ['op_deposit_refund:creating'],
            toState: entryState === 'settled' ? 'op_deposit_refund:settled' : 'op_deposit_refund:pending',
            chargeId: `dep:${row.id}`,
            refundId,
            summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, refund_id: refundId, seq: activeSeq, provider: 'paypal', started_at: nowIso },
            nowIso
          });
        }

        if (entryState === 'settled') {
          const settledNow = Math.min(depositCap, finalLedger.settledCents);
          if (settledNow > 0) {
            const isFull = depositCap > 0 && settledNow >= depositCap;
            const nextStatus = isFull ? 'refunded_full' : 'refunded_partial';
            const depPatch: Record<string, unknown> = {
              deposit_status: nextStatus,
              deposit_refund_id: refundId,
              refunded_amount_cents: settledNow,
              refunded_at: nowIso,
              auto_refund_attempted_at: nowIso,
              ...(isFull ? { auto_refund_error: null } : {}),
              updated_at: nowIso
            };
            await syncLinkedBookingForDeposit(sb, row, {
              deposit_status: nextStatus,
              ...(isFull ? { deposit_released_at: nowIso } : {}),
              deposit_refund_id: refundId,
              refunded_amount_cents: settledNow,
              refunded_at: nowIso,
              updated_at: nowIso
            });
            await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
              method: 'PATCH',
              headers: { ...dbHeaders, Prefer: 'return=representation' },
              body: JSON.stringify(depPatch)
            }), 'ovr_security_deposits');
            if (isFull) {
              await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
                resolveRefundNeedsReview: true,
                ackFailed: true
              });
            }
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

      const existingStripe = await fetchAllStripeDepositRefunds(stripeSecret, row, fetchImpl, knownIds, {
        manualAttributions: auxOps.attributions
      });
      if (!existingStripe.ok) {
        await recordError(row, existingStripe.code, existingStripe.status, {
          flagReview: existingStripe.code === 'ambiguous_refund_attribution',
          reviewRefundId: existingStripe.ambiguousRefundId ?? null
        });
        continue;
      }

      const opsResS = await listDepositRefundOps(sb, row.id);
      if (!opsResS.ok) {
        await recordError(row, 'refund_journal_unavailable', opsResS.status);
        continue;
      }
      const stuckS = await resolveStuckCreatingRefundOp(sb, row.id, opsResS.ops, existingStripe.refunds, { nowMs, nowIso });
      if (stuckS.kind === 'needs_review' || stuckS.kind === 'parked_needs_review') {
        await recordError(row, 'refund_needs_review', 409, { flagReview: true });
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
        depositIssues.push({ code: 'refund_failed_needs_review', ref: safeRef(row.deposit_ref || row.id) });
        continue;
      }
      const ledger = mergedRes.ledger;
      const effectiveSettled = Math.min(depositCap, ledger.settledCents);
      const effectiveReserved = Math.min(depositCap, Math.max(effectiveSettled + ledger.pendingCents, ledger.reservedCents));
      const remainingCents = Math.max(0, depositCap - effectiveReserved);

      let refundId: string;
      let resolvedChargeId = existingStripe.latestChargeId || row.deposit_charge_id;
      let recordedExisting = false;
      let finalLedger = ledger;
      let entryState: 'settled' | 'pending' = 'settled';
      let effectiveIdemp = effectiveReserved > 0
        ? `${baseIdempotencyKey}-${effectiveReserved + remainingCents}`.slice(0, 120)
        : baseIdempotencyKey;
      if (existingStripe.refunds.length === 0 && knownIds.size === 0 && stuckS.kind === 'none') {
        const key = retryRefusedRefundKey(effectiveIdemp, opsResS.ops, nowMs);
        if (!key) continue;
        effectiveIdemp = key;
      }
      if (opsResS.ops.some((o) => {
        const rid = String(o.refund_id || o.payload_summary?.refund_id || '').trim();
        return (
          String(o.payload_summary?.idempotency_key || '') === effectiveIdemp &&
          (o.event_type === 'op_deposit_refund:failed' || o.event_type === 'op_deposit_refund:canceled') &&
          Boolean(rid && auxOps.ackedFailedIds.has(rid))
        );
      })) {
        const nextSeq = opsResS.ops.reduce((m, o) => Math.max(m, Number(o.payload_summary?.seq ?? 0)), 0) + 1;
        effectiveIdemp = `${effectiveIdemp}-s${nextSeq}`.slice(0, 120);
      }
      let effectiveAmountCents = remainingCents;

      if (stuckS.kind === 'found') {
        refundId = stuckS.refund.id;
        resolvedChargeId = stuckS.refund.chargeId || resolvedChargeId;
        effectiveIdemp = stuckS.idempotencyKey || effectiveIdemp;
        effectiveAmountCents = stuckS.requestedCents || stuckS.refund.cents;
        if (stuckS.refund.state === 'settled') {
          entryState = 'settled';
          recordedExisting = true;
        } else if (stuckS.refund.state === 'pending') {
          entryState = 'pending';
          recordedExisting = true;
        } else {
          if (ledger.settledCents < depositCap) {
            await flagDepositRefundFailedNeedsReview(sb, row, ledger, refundId, nowIso);
            depositIssues.push({ code: 'refund_failed_needs_review', ref: safeRef(row.deposit_ref || row.id) });
          } else {
            await recordError(row, 'stripe_refund_failed', 409);
          }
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
          effectiveIdemp = stuckS.idempotencyKey || effectiveIdemp;
          activeClaimKey = stuckS.claimKey || effectiveIdemp;
          effectiveAmountCents = Math.min(remainingCents, stuckS.requestedCents || remainingCents);
          if (effectiveAmountCents <= 0) continue;
        } else {
          const opClaim = await claimNextRefundSeqOp(sb, row.id, {
            depositRef: row.deposit_ref,
            claimKey: effectiveIdemp,
            idempotencyKey: effectiveIdemp,
            requestedCents: remainingCents,
            provider: 'stripe',
            paymentIntentId: row.deposit_payment_intent_id,
            nowIso
          });
          if (!opClaim.ok || !opClaim.opKey) {
            if (opClaim.code === 'refund_in_progress') {
              skippedLocked += 1;
              continue;
            }
            if (opClaim.code === 'claim_already_recorded') {
              await recordError(row, 'claim_already_recorded_money_owed', 409, {
                flagReview: true,
                reviewRefundId: opClaim.existingOp?.refund_id || null
              });
              continue;
            }
            await recordError(row, opClaim.code, opClaim.status);
            continue;
          }
          activeOpKey = opClaim.opKey;
          activeSeq = opClaim.seq ?? 1;
          activeClaimKey = effectiveIdemp;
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
          if (isDefiniteProviderRefusal(stripeRes.status) && !stripeRefund?.id) {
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
        const postMerge = await mergeDepositLedger(
          sb,
          row.id,
          depositCap,
          [{ id: refundId, cents: effectiveAmountCents, state: mapped, source: 'stripe', chargeId: resolvedChargeId, verifiedFromProvider: true }],
          nowIso
        );
        if (!postMerge.ok) {
          await recordError(row, 'refund_ledger_unavailable', postMerge.status);
          continue;
        }
        finalLedger = postMerge.ledger;

        if (mapped === 'failed' || mapped === 'canceled') {
          await transitionOp(sb, {
            key: activeOpKey,
            fromStates: ['op_deposit_refund:creating'],
            toState: mapped === 'canceled' ? 'op_deposit_refund:canceled' : 'op_deposit_refund:failed',
            paymentIntentId: row.deposit_payment_intent_id,
            chargeId: `dep:${row.id}`,
            refundId,
            summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, refund_id: refundId, seq: activeSeq, provider: 'stripe', error_code: 'refund_failed_immediate', started_at: nowIso },
            nowIso
          });
          if (finalLedger.settledCents < depositCap) {
            await flagDepositRefundFailedNeedsReview(sb, row, finalLedger, refundId, nowIso, 'refund_failed_needs_review', 'refund_failed_immediate');
          }
          depositIssues.push({ code: 'refund_failed_needs_review', ref: safeRef(row.deposit_ref || row.id) });
          continue;
        }

        entryState = mapped === 'settled' ? 'settled' : 'pending';
        await transitionOp(sb, {
          key: activeOpKey,
          fromStates: ['op_deposit_refund:creating'],
          toState: entryState === 'settled' ? 'op_deposit_refund:settled' : 'op_deposit_refund:pending',
          paymentIntentId: row.deposit_payment_intent_id,
          chargeId: `dep:${row.id}`,
          refundId,
          summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, claim_key: activeClaimKey, idempotency_key: effectiveIdemp, requested_cents: effectiveAmountCents, refund_id: refundId, seq: activeSeq, provider: 'stripe', started_at: nowIso },
          nowIso
        });
      }

      if (entryState === 'settled') {
        const settledNow = Math.min(depositCap, finalLedger.settledCents);
        if (settledNow > 0) {
          const isFull = depositCap > 0 && settledNow >= depositCap;
          const nextStatus = isFull ? 'refunded_full' : 'refunded_partial';
          const depPatch: Record<string, unknown> = {
            deposit_status: nextStatus,
            deposit_charge_id: resolvedChargeId,
            deposit_refund_id: refundId,
            stripe_refund_id: refundId,
            refunded_amount_cents: settledNow,
            refunded_at: nowIso,
            auto_refund_attempted_at: nowIso,
            ...(isFull ? { auto_refund_error: null } : {}),
            updated_at: nowIso
          };
          await syncLinkedBookingForDeposit(sb, row, {
            deposit_status: nextStatus,
            ...(isFull ? { deposit_released_at: nowIso } : {}),
            deposit_charge_id: resolvedChargeId,
            deposit_refund_id: refundId,
            stripe_refund_id: refundId,
            refunded_amount_cents: settledNow,
            refunded_at: nowIso,
            updated_at: nowIso
          });
          await assertPatchMatchedOne(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
            method: 'PATCH',
            headers: { ...dbHeaders, Prefer: 'return=representation' },
            body: JSON.stringify(depPatch)
          }), 'ovr_security_deposits');
          if (isFull) {
            await resolveDepositReviewOp(sb, row.id, row.deposit_ref, 'deposit_refunded_full', nowIso, {
              resolveRefundNeedsReview: true,
              ackFailed: true
            });
          }
        }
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

  const getPaypalTokenMemo = async (): Promise<string | null> => {
    if (!paypalAccessToken && paypalClientId && paypalClientSecret) {
      paypalAccessToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
    }
    return paypalAccessToken;
  };

  const { sweep, needsPerson } = await runSafetySweep({
    getEnv,
    sb,
    dryRun,
    includeAllOpen,
    sweepLimit,
    nowMs,
    nowIso,
    stripeSecret,
    lodgifyApiKey,
    paypalClientId,
    paypalClientSecret,
    paypalApiBase,
    getPaypalToken: getPaypalTokenMemo,
    extraCandidates: depositIssues
  });

  const responsePayload = {
      ok: errors.length === 0 && (dryRun || needsPerson.length === 0),
      mode: stripeMode,
      dryRun,
      runAt: nowIso,
      checked,
      refunded,
      skipped_claim_hold: skippedClaimHold,
      skipped_locked: skippedLocked,
      errors,
      refundedDeposits,
      sweep,
      needsPerson
    };

  if (errors.length === 0 && !dryRun && needsPerson.length > 0) {
    return jsonResponse(responsePayload, 409, origin);
  }

  return jsonResponse(
    responsePayload,
    errors.length > 0 ? 500 : 200,
    origin
  );
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleAutoRefundDeposits(req));
}
