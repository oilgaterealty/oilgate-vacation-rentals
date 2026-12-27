// Shared serialized deposit refund engine (Findings #4, #5, #12, #14).
// Zero database schema changes: uses existing public.ovr_payment_events table:
//   - op:deposit-lock:<depositId>            per-deposit mutex (hold/auto-refund/manual refund/webhook)
//   - op:deposit-refund:<depositId>:<seq>    ordered refund op journal (charge_id='dep:<depositId>')
//   - op:deposit-ledger:<depositId>          per-refund-ID ledger (settled vs pending, monotonic)

import {
  listOpsByChargeId,
  readOp,
  transitionOp,
  tryClaimOp,
  type OpJournalRow,
  type SupabaseCtx
} from './op-journal.ts';
import { assertDbOkSafe, safeLog, SafeOperationError } from './safe-error.ts';

export const DEPOSIT_LOCK_TTL_MS = 10 * 60 * 1000;
export const STUCK_REFUND_OP_AGE_MS = 10 * 60 * 1000;
export const PROVIDER_IDEMPOTENCY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export const TEMPORARY_PROVIDER_4XX_STATUSES = new Set([401, 408, 409, 429]);

export function isDefiniteProviderRefusal(httpStatus: number): boolean {
  return httpStatus >= 400 && httpStatus < 500 && !TEMPORARY_PROVIDER_4XX_STATUSES.has(httpStatus);
}

export function isTemporaryProviderStatus(httpStatus: number): boolean {
  return httpStatus >= 500 || TEMPORARY_PROVIDER_4XX_STATUSES.has(httpStatus);
}

export function pickBestPayPalCapture(
  captures: Array<Record<string, unknown>> | null | undefined
): Record<string, unknown> | null {
  if (!Array.isArray(captures) || captures.length === 0) return null;
  const completed = captures.find((c) => String(c?.status || '').toUpperCase() === 'COMPLETED');
  if (completed) return completed;
  const pending = captures.find((c) => String(c?.status || '').toUpperCase() === 'PENDING');
  if (pending) return pending;
  return captures[captures.length - 1] || null;
}

export const DEPOSIT_REFUND_PURPOSES = new Set([
  'auto_refundable_security_deposit_refund',
  'damage_claim_resolution_refund',
  'security_deposit_refund'
]);

export interface DepositRowLike {
  id: string;
  deposit_ref: string;
  booking_id?: string | null;
  booking_ref?: string | null;
  property_id?: string;
  channel_source?: string;
  lodgify_reservation_id?: string | null;
  checkin_date?: string | null;
  checkout_date?: string | null;
  auto_refund_at?: string | null;
  claim_hold?: boolean;
  claim_hold_reason?: string | null;
  claim_hold_at?: string | null;
  claim_hold_by?: string | null;
  deposit_amount_cents: number;
  refunded_amount_cents?: number | null;
  deposit_status: string;
  deposit_payment_intent_id?: string | null;
  deposit_charge_id?: string | null;
  deposit_refund_id?: string | null;
  stripe_refund_id?: string | null;
}

export type RefundEntryState = 'settled' | 'pending' | 'failed' | 'canceled';

export interface LedgerRefundEntry {
  id: string;
  cents: number;
  state: RefundEntryState;
  source?: 'stripe' | 'paypal';
  chargeId?: string | null;
  opKey?: string | null;
  idempotencyKey?: string | null;
  claimKey?: string | null;
  invoiceId?: string | null;
  customId?: string | null;
  verifiedFromProvider?: boolean;
}

export interface DepositLedgerSummary {
  seq: number;
  refunds: Record<string, { cents: number; state: RefundEntryState; source?: string }>;
  settledCents: number;
  pendingCents: number;
  reservedCents: number;
  latestRefundId: string | null;
  latestSettledRefundId: string | null;
}

export function isPaypalDepositRow(row: DepositRowLike): boolean {
  return (
    (typeof row.deposit_charge_id === 'string' && row.deposit_charge_id.startsWith('paypal:')) ||
    (typeof row.deposit_payment_intent_id === 'string' && row.deposit_payment_intent_id.startsWith('paypal-order:'))
  );
}

export function extractPaypalOrderIdFromRow(row: DepositRowLike): string | null {
  if (typeof row.deposit_payment_intent_id === 'string' && row.deposit_payment_intent_id.startsWith('paypal-order:')) {
    const id = row.deposit_payment_intent_id.slice('paypal-order:'.length).trim();
    return id || null;
  }
  return null;
}

export function bookingFilterForRow(row: DepositRowLike): string | null {
  if (row.booking_ref) return `booking_ref=eq.${encodeURIComponent(row.booking_ref)}`;
  const ppOrd = extractPaypalOrderIdFromRow(row);
  if (ppOrd) return `paypal_order_id=eq.${encodeURIComponent(ppOrd)}`;
  if (row.deposit_payment_intent_id) {
    return `stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`;
  }
  return null;
}

export async function syncLinkedBookingForDeposit(
  sb: SupabaseCtx,
  row: DepositRowLike,
  patchBody: Record<string, unknown>
): Promise<{ updated: number }> {
  const isExplicitlyLinked = Boolean(row.booking_ref || row.booking_id);
  const bkFilter = bookingFilterForRow(row);
  if (!bkFilter) {
    if (isExplicitlyLinked) {
      throw new SafeOperationError('sync_linked_booking', 'linked_booking_not_found', 409);
    }
    return { updated: 0 };
  }

  const res = await sb.fetchImpl(`${sb.supabaseUrl}/rest/v1/ovr_bookings?${bkFilter}`, {
    method: 'PATCH',
    headers: {
      ...sb.dbHeaders,
      Prefer: 'return=representation'
    },
    body: JSON.stringify(patchBody)
  });
  await assertDbOkSafe(res, 'sync_linked_booking');
  const updatedRows = (await res.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(updatedRows)) {
    throw new SafeOperationError('sync_linked_booking', 'db_invalid_response', 502);
  }
  if (updatedRows.length === 0 && isExplicitlyLinked) {
    safeLog('error', { op: 'sync_linked_booking', status: 409, code: 'linked_booking_not_found', id: row.id });
    throw new SafeOperationError('sync_linked_booking', 'linked_booking_not_found', 409);
  }
  return { updated: updatedRows.length };
}

export function depositChargeGroupKey(depositId: string): string {
  return `dep:${depositId}`;
}

export function depositLockKey(depositId: string): string {
  return `op:deposit-lock:${depositId}`;
}

export function depositLedgerKey(depositId: string): string {
  return `op:deposit-ledger:${depositId}`;
}

export function depositRefundOpKey(depositId: string, seq: number): string {
  return `op:deposit-refund:${depositId}:${seq}`;
}

export function depositReviewKey(depositId: string): string {
  return `op:deposit-review:${depositId}`;
}

export function depositRefundAttributionKey(depositId: string, refundId: string): string {
  return `op:refund-attribution:${depositId}:${refundId}`;
}

export function depositFailedAckKey(depositId: string, refundId: string): string {
  return `op:deposit-failed-ack:${depositId}:${refundId}`;
}

export function depositPendingTrackKey(depositId: string, refundId: string): string {
  return `op:deposit-pending:${depositId}:${refundId}`;
}

export interface DepositAuxOps {
  ok: boolean;
  status: number;
  attributions: Map<string, 'stay' | 'deposit'>;
  ackedFailedIds: Set<string>;
  knownOpKeys: Set<string>;
  knownIdempotencyKeys: Set<string>;
  refundOps: OpJournalRow[];
  pendingTrackOps: OpJournalRow[];
}

export async function readDepositAuxOps(sb: SupabaseCtx, depositId: string): Promise<DepositAuxOps> {
  const res = await listOpsByChargeId(sb, depositChargeGroupKey(depositId));
  const attributions = new Map<string, 'stay' | 'deposit'>();
  const ackedFailedIds = new Set<string>();
  const knownOpKeys = new Set<string>();
  const knownIdempotencyKeys = new Set<string>();
  const refundOps: OpJournalRow[] = [];
  const pendingTrackOps: OpJournalRow[] = [];

  if (!res.ok) {
    return { ok: false, status: res.status || 503, attributions, ackedFailedIds, knownOpKeys, knownIdempotencyKeys, refundOps, pendingTrackOps };
  }

  const refundPrefix = `op:deposit-refund:${depositId}:`;
  const attrPrefix = `op:refund-attribution:${depositId}:`;
  const ackPrefix = `op:deposit-failed-ack:${depositId}:`;
  const pendingPrefix = `op:deposit-pending:${depositId}:`;

  for (const r of res.rows) {
    const key = String(r.stripe_event_id || '');
    const evType = String(r.event_type || '');
    const sum = r.payload_summary || {};
    const rid = String(r.refund_id || sum.refund_id || '').trim();

    if (key.startsWith(refundPrefix)) {
      refundOps.push(r);
      knownOpKeys.add(key);
      if (sum.idempotency_key) knownIdempotencyKeys.add(String(sum.idempotency_key));
    } else if (key.startsWith(attrPrefix)) {
      if (rid && evType === 'op_refund_attribution:stay') attributions.set(rid, 'stay');
      else if (rid && evType === 'op_refund_attribution:deposit') attributions.set(rid, 'deposit');
    } else if (key.startsWith(ackPrefix)) {
      if (rid && evType === 'op_deposit_failed_ack:acked') ackedFailedIds.add(rid);
    } else if (key.startsWith(pendingPrefix)) {
      pendingTrackOps.push(r);
    }
  }

  refundOps.sort((a, b) => Number(a.payload_summary?.seq ?? 0) - Number(b.payload_summary?.seq ?? 0));
  return { ok: true, status: 200, attributions, ackedFailedIds, knownOpKeys, knownIdempotencyKeys, refundOps, pendingTrackOps };
}

export async function recordRefundAttribution(
  sb: SupabaseCtx,
  row: DepositRowLike,
  refundId: string,
  attribution: 'stay' | 'deposit',
  provider: 'stripe' | 'paypal',
  nowIso: string
): Promise<{ ok: boolean; status: number }> {
  const key = depositRefundAttributionKey(row.id, refundId);
  const toState = `op_refund_attribution:${attribution}`;
  const summary: Record<string, unknown> = {
    deposit_id: row.id,
    deposit_ref: row.deposit_ref,
    refund_id: refundId,
    action: attribution,
    reason_code: attribution === 'stay' ? 'manual_attributed_stay' : 'manual_attributed_deposit',
    provider
  };
  const claim = await tryClaimOp(sb, {
    key,
    state: toState,
    chargeId: depositChargeGroupKey(row.id),
    refundId,
    summary,
    nowIso
  });
  if (claim.claimed) return { ok: true, status: 200 };
  if (claim.error) return { ok: false, status: claim.status || 503 };
  if (claim.row?.event_type === toState) return { ok: true, status: 200 };
  const tr = await transitionOp(sb, {
    key,
    fromStates: [String(claim.row?.event_type || 'op_refund_attribution:stay')],
    toState,
    chargeId: depositChargeGroupKey(row.id),
    refundId,
    summary,
    nowIso
  });
  return { ok: tr.ok, status: tr.status || (tr.ok ? 200 : 409) };
}

export async function ackFailedRefundId(
  sb: SupabaseCtx,
  depositId: string,
  depositRef: string,
  failedRefundId: string,
  nowIso: string
): Promise<void> {
  if (!failedRefundId) return;
  const key = depositFailedAckKey(depositId, failedRefundId);
  const summary = { deposit_id: depositId, deposit_ref: depositRef, refund_id: failedRefundId, reason_code: 'failed_refund_acknowledged' };
  const claim = await tryClaimOp(sb, {
    key,
    state: 'op_deposit_failed_ack:acked',
    chargeId: depositChargeGroupKey(depositId),
    refundId: failedRefundId,
    summary,
    nowIso
  });
  if (!claim.claimed && !claim.error && claim.row && claim.row.event_type !== 'op_deposit_failed_ack:acked') {
    await transitionOp(sb, {
      key,
      fromStates: [claim.row.event_type],
      toState: 'op_deposit_failed_ack:acked',
      chargeId: depositChargeGroupKey(depositId),
      refundId: failedRefundId,
      summary,
      nowIso
    });
  }
}

export async function trackPendingRefundOp(
  sb: SupabaseCtx,
  row: DepositRowLike,
  refundId: string,
  provider: 'stripe' | 'paypal',
  nowIso: string
): Promise<void> {
  if (!refundId) return;
  const key = depositPendingTrackKey(row.id, refundId);
  // Check if an active op:deposit-refund row already tracks this refundId as pending.
  const opsRes = await listDepositRefundOps(sb, row.id);
  if (opsRes.ok) {
    const hasPendingOp = opsRes.ops.some(
      (o) => o.event_type === 'op_deposit_refund:pending' && (o.refund_id === refundId || String(o.payload_summary?.refund_id || '') === refundId)
    );
    if (hasPendingOp) return;
  }
  await tryClaimOp(sb, {
    key,
    state: 'op_deposit_pending:active',
    chargeId: depositChargeGroupKey(row.id),
    refundId,
    summary: {
      deposit_id: row.id,
      deposit_ref: row.deposit_ref,
      refund_id: refundId,
      provider,
      started_at: nowIso
    },
    nowIso
  });
}

export async function recordDepositReviewFlag(
  sb: SupabaseCtx,
  row: DepositRowLike,
  reasonCode: string,
  refundId: string | null,
  nowIso: string
): Promise<void> {
  const revKey = depositReviewKey(row.id);
  const revSummary: Record<string, unknown> = {
    deposit_id: row.id,
    deposit_ref: row.deposit_ref,
    booking_ref: row.booking_ref || null,
    failed_refund_id: refundId,
    reason_code: reasonCode,
    needs_review_code: reasonCode
  };
  const revClaim = await tryClaimOp(sb, {
    key: revKey,
    state: 'op_deposit_review:needs_review',
    chargeId: depositChargeGroupKey(row.id),
    refundId,
    summary: revSummary,
    nowIso
  });
  if (!revClaim.claimed && !revClaim.error && revClaim.row) {
    await transitionOp(sb, {
      key: revKey,
      fromStates: [revClaim.row.event_type],
      toState: 'op_deposit_review:needs_review',
      chargeId: depositChargeGroupKey(row.id),
      refundId,
      receivedAt: nowIso,
      summary: revSummary,
      nowIso
    });
  }
}

export async function resolveDepositReviewOp(
  sb: SupabaseCtx,
  depositId: string,
  depositRef: string,
  reasonCode: string,
  nowIso: string,
  opts: { resolveRefundNeedsReview?: boolean; ackFailed?: boolean } = {}
): Promise<void> {
  const revKey = depositReviewKey(depositId);
  const revRead = await readOp(sb, revKey);
  if (revRead.ok && revRead.row) {
    if (opts.ackFailed) {
      const failedId = String(revRead.row.refund_id || revRead.row.payload_summary?.failed_refund_id || '').trim();
      if (failedId) {
        await ackFailedRefundId(sb, depositId, depositRef, failedId, nowIso);
      }
    }
    if (revRead.row.event_type === 'op_deposit_review:needs_review') {
      await transitionOp(sb, {
        key: revKey,
        fromStates: ['op_deposit_review:needs_review'],
        toState: 'op_deposit_review:resolved',
        chargeId: depositChargeGroupKey(depositId),
        summary: { deposit_id: depositId, deposit_ref: depositRef, reason_code: reasonCode },
        nowIso
      });
    }
  }

  const aux = await readDepositAuxOps(sb, depositId);
  if (!aux.ok) return;

  if (opts.resolveRefundNeedsReview) {
    for (const op of aux.refundOps) {
      if (op.event_type === 'op_deposit_refund:needs_review') {
        await transitionOp(sb, {
          key: op.stripe_event_id,
          fromStates: ['op_deposit_refund:needs_review'],
          toState: 'op_deposit_refund:resolved',
          chargeId: depositChargeGroupKey(depositId),
          summary: { ...(op.payload_summary || {}), reason_code: reasonCode },
          nowIso
        });
      }
    }
  }

  if (reasonCode === 'deposit_refunded_full' || reasonCode === 'deposit_retained') {
    for (const pOp of aux.pendingTrackOps) {
      if (pOp.event_type === 'op_deposit_pending:active') {
        await transitionOp(sb, {
          key: pOp.stripe_event_id,
          fromStates: ['op_deposit_pending:active'],
          toState: 'op_deposit_pending:resolved',
          chargeId: depositChargeGroupKey(depositId),
          summary: { ...(pOp.payload_summary || {}), reason_code: reasonCode },
          nowIso
        });
      }
    }
  }
}

export async function reconcileDepositRefundOpsFromEntries(
  sb: SupabaseCtx,
  depositId: string,
  entries: LedgerRefundEntry[],
  nowIso: string
): Promise<void> {
  if (!entries.length) return;
  const aux = await readDepositAuxOps(sb, depositId);
  if (!aux.ok) return;

  for (const e of entries) {
    if (!e?.id) continue;
    if (e.state === 'settled') {
      for (const op of aux.refundOps) {
        const matches = op.refund_id === e.id || String(op.payload_summary?.refund_id || '') === e.id;
        if (matches && (op.event_type === 'op_deposit_refund:pending' || op.event_type === 'op_deposit_refund:creating')) {
          await transitionOp(sb, {
            key: op.stripe_event_id,
            fromStates: [op.event_type],
            toState: 'op_deposit_refund:settled',
            chargeId: depositChargeGroupKey(depositId),
            refundId: e.id,
            summary: { ...(op.payload_summary || {}), refund_id: e.id },
            nowIso
          });
        }
      }
      const pKey = depositPendingTrackKey(depositId, e.id);
      const pOp = aux.pendingTrackOps.find((p) => p.stripe_event_id === pKey);
      if (pOp && pOp.event_type === 'op_deposit_pending:active') {
        await transitionOp(sb, {
          key: pKey,
          fromStates: ['op_deposit_pending:active'],
          toState: 'op_deposit_pending:resolved',
          chargeId: depositChargeGroupKey(depositId),
          refundId: e.id,
          summary: { ...(pOp.payload_summary || {}), reason_code: 'refund_settled' },
          nowIso
        });
      }
    } else if (e.state === 'failed' || e.state === 'canceled') {
      const pKey = depositPendingTrackKey(depositId, e.id);
      const pOp = aux.pendingTrackOps.find((p) => p.stripe_event_id === pKey);
      if (pOp && pOp.event_type === 'op_deposit_pending:active') {
        await transitionOp(sb, {
          key: pKey,
          fromStates: ['op_deposit_pending:active'],
          toState: 'op_deposit_pending:resolved',
          chargeId: depositChargeGroupKey(depositId),
          refundId: e.id,
          summary: { ...(pOp.payload_summary || {}), reason_code: `refund_${e.state}` },
          nowIso
        });
      }
    }
  }
}

function latestRowTimestampMs(row: OpJournalRow | null | undefined): number {
  if (!row) return NaN;
  const upd = row.payload_summary?.updated_at ? Date.parse(String(row.payload_summary.updated_at)) : NaN;
  const rec = row.received_at ? Date.parse(String(row.received_at)) : NaN;
  if (Number.isFinite(upd) && Number.isFinite(rec)) return Math.max(upd, rec);
  if (Number.isFinite(upd)) return upd;
  if (Number.isFinite(rec)) return rec;
  return NaN;
}

function buildLockCasFilters(existing: OpJournalRow): Record<string, string> {
  const filters: Record<string, string> = {};
  if (existing.received_at) {
    filters.received_at = `eq.${encodeURIComponent(String(existing.received_at))}`;
  }
  if (existing.payment_intent_id) {
    filters.payment_intent_id = `eq.${encodeURIComponent(String(existing.payment_intent_id))}`;
  } else {
    filters.payment_intent_id = 'is.null';
  }
  return filters;
}

export async function acquireDepositLock(
  sb: SupabaseCtx,
  depositId: string,
  holder: 'claim_hold' | 'refunding' | 'auto_refund' | 'webhook',
  nowIso: string,
  opts: { ttlMs?: number; leaseToken?: string } = {}
): Promise<{ locked: boolean; status: number; code: string; leaseToken?: string; acquiredAt?: string; tookOver?: boolean }> {
  const key = depositLockKey(depositId);
  const activeState = `op_deposit_lock:${holder}`;
  const ttlMs = opts.ttlMs ?? DEPOSIT_LOCK_TTL_MS;
  const nowMs = Date.parse(nowIso);
  const leaseToken = opts.leaseToken || `lease:${holder}:${crypto.randomUUID()}`;
  const summary = { deposit_id: depositId, action: holder, lease_token: leaseToken, started_at: nowIso, updated_at: nowIso };

  const claim = await tryClaimOp(sb, {
    key,
    state: activeState,
    paymentIntentId: leaseToken,
    chargeId: depositChargeGroupKey(depositId),
    summary,
    nowIso
  });
  if (claim.claimed) {
    return { locked: true, status: 200, code: 'acquired', leaseToken, acquiredAt: nowIso, tookOver: false };
  }
  if (claim.error) {
    return { locked: false, status: claim.status >= 500 ? claim.status : 503, code: 'lock_unavailable' };
  }

  const existing = claim.row;
  if (existing && existing.event_type === 'op_deposit_lock:idle') {
    const tr = await transitionOp(sb, {
      key,
      fromStates: ['op_deposit_lock:idle'],
      toState: activeState,
      paymentIntentId: leaseToken,
      chargeId: depositChargeGroupKey(depositId),
      receivedAt: nowIso,
      extraFilters: buildLockCasFilters(existing),
      summary,
      nowIso
    });
    if (tr.ok) {
      return { locked: true, status: 200, code: 'acquired', leaseToken, acquiredAt: nowIso, tookOver: false };
    }
    if (tr.status >= 500) {
      return { locked: false, status: tr.status, code: 'lock_unavailable' };
    }
  } else if (existing && existing.event_type.startsWith('op_deposit_lock:') && Number.isFinite(nowMs)) {
    const lastTsMs = latestRowTimestampMs(existing);
    if (Number.isFinite(lastTsMs) && nowMs - lastTsMs >= ttlMs) {
      const tr = await transitionOp(sb, {
        key,
        fromStates: [existing.event_type],
        toState: activeState,
        paymentIntentId: leaseToken,
        chargeId: depositChargeGroupKey(depositId),
        receivedAt: nowIso,
        extraFilters: buildLockCasFilters(existing),
        summary,
        nowIso
      });
      if (tr.ok) {
        safeLog('warn', { op: 'acquire_deposit_lock', status: 200, code: 'lock_taken_over_expired', id: depositId });
        return { locked: true, status: 200, code: 'acquired_takeover', leaseToken, acquiredAt: nowIso, tookOver: true };
      }
      if (tr.status >= 500) {
        return { locked: false, status: tr.status, code: 'lock_unavailable' };
      }
    }
  }

  return { locked: false, status: 409, code: 'refund_in_progress' };
}

export async function verifyDepositLockOwned(
  sb: SupabaseCtx,
  depositId: string,
  holder: 'claim_hold' | 'refunding' | 'auto_refund' | 'webhook',
  leaseToken: string | undefined
): Promise<{ owned: boolean; status: number; code: string }> {
  if (!leaseToken) {
    return { owned: false, status: 409, code: 'lock_lost' };
  }
  const res = await readOp(sb, depositLockKey(depositId));
  if (!res.ok) {
    return { owned: false, status: res.status >= 500 ? res.status : 503, code: 'lock_unavailable' };
  }
  const row = res.row;
  if (!row || row.event_type !== `op_deposit_lock:${holder}` || row.payment_intent_id !== leaseToken) {
    safeLog('warn', { op: 'verify_deposit_lock', status: 409, code: 'lock_lost', id: depositId });
    return { owned: false, status: 409, code: 'lock_lost' };
  }
  return { owned: true, status: 200, code: 'owned' };
}

export async function releaseDepositLock(
  sb: SupabaseCtx,
  depositId: string,
  holder: 'claim_hold' | 'refunding' | 'auto_refund' | 'webhook',
  nowIso: string,
  leaseToken?: string
): Promise<void> {
  try {
    await transitionOp(sb, {
      key: depositLockKey(depositId),
      fromStates: [`op_deposit_lock:${holder}`],
      toState: 'op_deposit_lock:idle',
      paymentIntentId: null,
      chargeId: depositChargeGroupKey(depositId),
      receivedAt: nowIso,
      ...(leaseToken ? { extraFilters: { payment_intent_id: `eq.${encodeURIComponent(leaseToken)}` } } : {}),
      summary: { deposit_id: depositId, action: 'idle', updated_at: nowIso },
      nowIso
    });
  } catch {
    safeLog('error', { op: 'release_deposit_lock', status: 500, code: 'lock_release_failed', id: depositId });
  }
}

export function computeLedgerTotals(
  refunds: Record<string, { cents: number; state: RefundEntryState; source?: string }>,
  depositCap: number
): Omit<DepositLedgerSummary, 'seq' | 'refunds'> {
  let settledSum = 0;
  let pendingSum = 0;
  let latestRefundId: string | null = null;
  let latestSettledRefundId: string | null = null;

  for (const [rid, entry] of Object.entries(refunds)) {
    const cents = Math.max(0, Math.round(Number(entry?.cents || 0)));
    if (entry?.state === 'settled') {
      settledSum += cents;
      latestSettledRefundId = rid;
      latestRefundId = rid;
    } else if (entry?.state === 'pending') {
      pendingSum += cents;
      if (!latestRefundId) latestRefundId = rid;
    }
  }

  const cap = Math.max(0, Math.round(Number(depositCap || 0)));
  const settledCents = Math.min(cap, settledSum);
  const pendingCents = pendingSum;
  const reservedCents = Math.min(cap, settledSum + pendingSum);
  return { settledCents, pendingCents, reservedCents, latestRefundId, latestSettledRefundId };
}

function mergeRefundEntry(
  existing: { cents: number; state: RefundEntryState; source?: string } | undefined,
  incoming: LedgerRefundEntry
): { entry: { cents: number; state: RefundEntryState; source?: string }; reopened: boolean } {
  const cleanCents = Math.max(0, Math.round(Number(incoming.cents || 0)));
  if (!existing) {
    return {
      entry: {
        cents: cleanCents,
        state: incoming.state,
        ...(incoming.source ? { source: incoming.source } : {})
      },
      reopened: false
    };
  }
  // Never downgrade a settled refund back to pending on an out-of-order event.
  if (existing.state === 'settled' && incoming.state === 'pending') {
    return { entry: existing, reopened: false };
  }
  // Reopen a settled refund ONLY when the failed/canceled state was verified live from the provider.
  if (existing.state === 'settled' && (incoming.state === 'failed' || incoming.state === 'canceled')) {
    if (incoming.verifiedFromProvider !== true) {
      return { entry: existing, reopened: false };
    }
    return {
      entry: {
        cents: cleanCents > 0 ? cleanCents : existing.cents,
        state: incoming.state,
        ...(incoming.source || existing.source ? { source: incoming.source || existing.source } : {})
      },
      reopened: true
    };
  }
  return {
    entry: {
      cents: cleanCents > 0 ? cleanCents : existing.cents,
      state: incoming.state,
      ...(incoming.source || existing.source ? { source: incoming.source || existing.source } : {})
    },
    reopened: false
  };
}

function parseLedgerRow(row: OpJournalRow | null, depositCap: number): DepositLedgerSummary {
  const rawSeq = Number(row?.payload_summary?.seq ?? 0);
  const seq = Number.isInteger(rawSeq) && rawSeq > 0 ? rawSeq : (row ? 1 : 0);
  const rawMap = (row?.payload_summary?.refunds && typeof row.payload_summary.refunds === 'object' && !Array.isArray(row.payload_summary.refunds))
    ? (row.payload_summary.refunds as Record<string, { cents: number; state: RefundEntryState; source?: string }>)
    : {};
  const refunds: Record<string, { cents: number; state: RefundEntryState; source?: string }> = {};
  for (const [rid, entry] of Object.entries(rawMap)) {
    if (!entry || typeof entry !== 'object') continue;
    const st = String(entry.state || '') as RefundEntryState;
    if (!['settled', 'pending', 'failed', 'canceled'].includes(st)) continue;
    const cents = Math.max(0, Math.round(Number(entry.cents || 0)));
    refunds[rid] = { cents, state: st, ...(entry.source ? { source: entry.source } : {}) };
  }
  return {
    seq,
    refunds,
    ...computeLedgerTotals(refunds, depositCap)
  };
}

export async function readDepositLedger(
  sb: SupabaseCtx,
  depositId: string,
  depositCap: number
): Promise<{ ok: boolean; ledger: DepositLedgerSummary; status: number }> {
  const res = await readOp(sb, depositLedgerKey(depositId));
  if (!res.ok) {
    return { ok: false, ledger: parseLedgerRow(null, depositCap), status: res.status || 503 };
  }
  return { ok: true, ledger: parseLedgerRow(res.row, depositCap), status: 200 };
}

export async function mergeDepositLedger(
  sb: SupabaseCtx,
  depositId: string,
  depositCap: number,
  incoming: LedgerRefundEntry[],
  nowIso: string
): Promise<{ ok: boolean; ledger: DepositLedgerSummary; status: number; reopenedRefundIds: string[] }> {
  const key = depositLedgerKey(depositId);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existingRes = await readOp(sb, key);
    if (!existingRes.ok) {
      return { ok: false, ledger: parseLedgerRow(null, depositCap), status: existingRes.status || 503, reopenedRefundIds: [] };
    }
    const current = parseLedgerRow(existingRes.row, depositCap);
    const merged: Record<string, { cents: number; state: RefundEntryState; source?: string }> = { ...current.refunds };
    const reopenedRefundIds: string[] = [];
    for (const item of incoming) {
      if (!item?.id || !/^[A-Za-z0-9_:\-]{1,120}$/.test(item.id)) continue;
      const res = mergeRefundEntry(merged[item.id], item);
      merged[item.id] = res.entry;
      if (res.reopened && !reopenedRefundIds.includes(item.id)) {
        reopenedRefundIds.push(item.id);
      }
    }
    const totals = computeLedgerTotals(merged, depositCap);
    const nextSeq = current.seq + 1;
    const summary: Record<string, unknown> = {
      deposit_id: depositId,
      seq: nextSeq,
      settled_cents: totals.settledCents,
      pending_cents: totals.pendingCents,
      reserved_cents: totals.reservedCents,
      refunds: merged,
      updated_at: nowIso
    };
    if (totals.latestRefundId) summary.refund_id = totals.latestRefundId;

    if (!existingRes.row) {
      const claim = await tryClaimOp(sb, {
        key,
        state: `op_deposit_ledger:${nextSeq}`,
        chargeId: depositChargeGroupKey(depositId),
        refundId: totals.latestRefundId,
        summary,
        nowIso
      });
      if (claim.claimed) {
        return { ok: true, ledger: { seq: nextSeq, refunds: merged, ...totals }, status: 200, reopenedRefundIds };
      }
      if (claim.error) {
        return { ok: false, ledger: current, status: claim.status || 503, reopenedRefundIds: [] };
      }
      continue;
    }

    const tr = await transitionOp(sb, {
      key,
      fromStates: [existingRes.row.event_type],
      toState: `op_deposit_ledger:${nextSeq}`,
      chargeId: depositChargeGroupKey(depositId),
      refundId: totals.latestRefundId,
      summary,
      nowIso
    });
    if (tr.ok) {
      return { ok: true, ledger: { seq: nextSeq, refunds: merged, ...totals }, status: 200, reopenedRefundIds };
    }
    if (tr.status >= 500) {
      return { ok: false, ledger: current, status: tr.status, reopenedRefundIds: [] };
    }
  }

  return { ok: false, ledger: parseLedgerRow(null, depositCap), status: 409, reopenedRefundIds: [] };
}

export async function verifyStripeRefundFromProvider(
  stripeSecret: string,
  refundId: string,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; status: number; code: string; state?: RefundEntryState; cents?: number; chargeId?: string | null; paymentIntentId?: string | null }> {
  if (!stripeSecret) {
    return { ok: false, status: 503, code: 'stripe_not_configured' };
  }
  if (!refundId) {
    return { ok: false, status: 400, code: 'missing_refund_id' };
  }
  let res: Response;
  try {
    res = await fetchImpl(`https://api.stripe.com/v1/refunds/${encodeURIComponent(refundId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${stripeSecret}` }
    });
  } catch {
    safeLog('error', { op: 'stripe_get_refund', status: 503, code: 'stripe_unreachable', id: refundId });
    return { ok: false, status: 503, code: 'stripe_refund_verify_unavailable' };
  }
  if (!res.ok) {
    safeLog('error', { op: 'stripe_get_refund', status: res.status, code: 'stripe_refund_verify_unavailable', id: refundId });
    return { ok: false, status: 503, code: 'stripe_refund_verify_unavailable' };
  }
  const json = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!json || typeof json !== 'object' || String(json.id || '') !== refundId) {
    return { ok: false, status: 503, code: 'stripe_refund_verify_malformed' };
  }
  const rawAmt = Number(json.amount);
  const cents = Number.isInteger(rawAmt) && rawAmt >= 0 ? rawAmt : undefined;
  return {
    ok: true,
    status: 200,
    code: 'ok',
    state: mapStripeRefundStatus(json.status),
    cents,
    chargeId: typeof json.charge === 'string' ? json.charge : null,
    paymentIntentId: typeof json.payment_intent === 'string' ? json.payment_intent : null
  };
}

export async function flagDepositRefundFailedNeedsReview(
  sb: SupabaseCtx,
  row: DepositRowLike,
  ledger: DepositLedgerSummary,
  failedRefundId: string,
  nowIso: string,
  reasonCode: string = 'refund_failed_needs_review',
  opReasonCode: string = 'refund_failed_after_settled'
): Promise<{ newStatus: string; settledCents: number }> {
  const depositCap = Math.max(0, Math.round(Number(row.deposit_amount_cents || 0)));
  const newSettled = Math.min(depositCap, Math.max(0, ledger.settledCents));
  const newStatus = newSettled <= 0
    ? 'collected'
    : (depositCap > 0 && newSettled >= depositCap ? 'refunded_full' : 'refunded_partial');
  const nextRefundId = newSettled > 0 ? (ledger.latestSettledRefundId || null) : null;
  const isPaypal = isPaypalDepositRow(row);

  const depPatch: Record<string, unknown> = {
    deposit_status: newStatus,
    refunded_amount_cents: newSettled,
    deposit_refund_id: nextRefundId,
    ...(isPaypal ? {} : { stripe_refund_id: nextRefundId }),
    refunded_at: newSettled > 0 ? nowIso : null,
    claim_hold: true,
    claim_hold_reason: reasonCode,
    claim_hold_at: nowIso,
    claim_hold_by: 'system_refund_failed',
    auto_refund_error: reasonCode,
    updated_at: nowIso
  };

  const depRes = await sb.fetchImpl(
    `${sb.supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`,
    {
      method: 'PATCH',
      headers: { ...sb.dbHeaders, Prefer: 'return=representation' },
      body: JSON.stringify(depPatch)
    }
  );
  await assertDbOkSafe(depRes, 'reopen_deposit_refund_failed');
  const updatedDepRows = (await depRes.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(updatedDepRows) || updatedDepRows.length !== 1) {
    throw new SafeOperationError('reopen_deposit_refund_failed', 'deposit_patch_mismatch', 503);
  }

  const bkPatch: Record<string, unknown> = {
    deposit_status: newStatus,
    refunded_amount_cents: newSettled,
    deposit_refund_id: nextRefundId,
    ...(isPaypal ? {} : { stripe_refund_id: nextRefundId }),
    refunded_at: newSettled > 0 ? nowIso : null,
    claim_hold: true,
    claim_hold_reason: reasonCode,
    claim_hold_at: nowIso,
    claim_hold_by: 'system_refund_failed',
    deposit_released_at: newStatus === 'refunded_full' ? nowIso : null,
    updated_at: nowIso
  };
  await syncLinkedBookingForDeposit(sb, row, bkPatch);

  // Mark matching op:deposit-refund row as failed & close pending tracker if any.
  const opsRes = await listDepositRefundOps(sb, row.id);
  if (opsRes.ok) {
    for (const op of opsRes.ops) {
      if (op.refund_id === failedRefundId || String(op.payload_summary?.refund_id || '') === failedRefundId) {
        if (op.event_type === 'op_deposit_refund:settled' || op.event_type === 'op_deposit_refund:pending' || op.event_type === 'op_deposit_refund:creating') {
          await transitionOp(sb, {
            key: op.stripe_event_id,
            fromStates: [op.event_type],
            toState: 'op_deposit_refund:failed',
            chargeId: depositChargeGroupKey(row.id),
            refundId: failedRefundId,
            summary: { ...(op.payload_summary || {}), error_code: opReasonCode },
            nowIso
          });
        }
      }
    }
  }
  if (failedRefundId) {
    await transitionOp(sb, {
      key: depositPendingTrackKey(row.id, failedRefundId),
      fromStates: ['op_deposit_pending:active'],
      toState: 'op_deposit_pending:resolved',
      chargeId: depositChargeGroupKey(row.id),
      refundId: failedRefundId,
      summary: { deposit_id: row.id, deposit_ref: row.deposit_ref, refund_id: failedRefundId, reason_code: opReasonCode },
      nowIso
    });
  }

  // Record review flag in op-journal for safety sweep alerting.
  const revKey = depositReviewKey(row.id);
  const revSummary: Record<string, unknown> = {
    deposit_id: row.id,
    deposit_ref: row.deposit_ref,
    booking_ref: row.booking_ref || null,
    failed_refund_id: failedRefundId,
    reason_code: opReasonCode,
    needs_review_code: reasonCode,
    settled_cents: newSettled
  };
  const revClaim = await tryClaimOp(sb, {
    key: revKey,
    state: 'op_deposit_review:needs_review',
    chargeId: depositChargeGroupKey(row.id),
    refundId: failedRefundId,
    summary: revSummary,
    nowIso
  });
  if (!revClaim.claimed && !revClaim.error && revClaim.row) {
    await transitionOp(sb, {
      key: revKey,
      fromStates: [revClaim.row.event_type],
      toState: 'op_deposit_review:needs_review',
      chargeId: depositChargeGroupKey(row.id),
      refundId: failedRefundId,
      receivedAt: nowIso,
      summary: revSummary,
      nowIso
    });
  }

  safeLog('error', { op: 'deposit_refund_failed_reopen', status: 409, code: reasonCode, id: row.deposit_ref || row.id });
  return { newStatus, settledCents: newSettled };
}

export async function listDepositRefundOps(
  sb: SupabaseCtx,
  depositId: string
): Promise<{ ok: boolean; ops: OpJournalRow[]; status: number }> {
  const res = await listOpsByChargeId(sb, depositChargeGroupKey(depositId));
  if (!res.ok) return { ok: false, ops: [], status: res.status || 503 };
  const prefix = `op:deposit-refund:${depositId}:`;
  const ops = res.rows.filter((r) => r.stripe_event_id.startsWith(prefix));
  ops.sort((a, b) => Number(a.payload_summary?.seq ?? 0) - Number(b.payload_summary?.seq ?? 0));
  return { ok: true, ops, status: 200 };
}

export function findClaimOpByKey(ops: OpJournalRow[], claimKey: string): OpJournalRow | null {
  if (!claimKey) return null;
  return ops.find((r) => String(r.payload_summary?.claim_key || '') === claimKey) || null;
}

export type StuckRefundResolution =
  | { kind: 'none' }
  | { kind: 'needs_review'; op: OpJournalRow; reasonCode: string }
  | { kind: 'parked_needs_review'; op: OpJournalRow; reasonCode: string }
  | { kind: 'in_progress'; op: OpJournalRow }
  | { kind: 'found'; op: OpJournalRow; refund: LedgerRefundEntry; seq: number; requestedCents: number; idempotencyKey: string; claimKey: string }
  | { kind: 'retry_same_op'; opKey: string; seq: number; idempotencyKey: string; claimKey: string; requestedCents: number; provider: 'stripe' | 'paypal'; startedAt: string };

export async function resolveStuckCreatingRefundOp(
  sb: SupabaseCtx,
  depositId: string,
  ops: OpJournalRow[],
  providerRefunds: LedgerRefundEntry[],
  opts: {
    nowMs: number;
    nowIso: string;
    staleAfterMs?: number;
    providerIdempMaxAgeMs?: number;
  }
): Promise<StuckRefundResolution> {
  const needsReviewOp = ops.find((r) => r.event_type === 'op_deposit_refund:needs_review');
  if (needsReviewOp) {
    return {
      kind: 'needs_review',
      op: needsReviewOp,
      reasonCode: String(needsReviewOp.payload_summary?.reason_code || 'refund_needs_review')
    };
  }

  const creatingOp = ops.find((r) => r.event_type === 'op_deposit_refund:creating');
  if (!creatingOp) {
    return { kind: 'none' };
  }

  const staleAfterMs = opts.staleAfterMs ?? STUCK_REFUND_OP_AGE_MS;
  const maxIdempAgeMs = opts.providerIdempMaxAgeMs ?? PROVIDER_IDEMPOTENCY_MAX_AGE_MS;
  const sum = creatingOp.payload_summary || {};
  const lastMs = latestRowTimestampMs(creatingOp);
  if (!Number.isFinite(lastMs) || opts.nowMs - lastMs < staleAfterMs) {
    return { kind: 'in_progress', op: creatingOp };
  }

  const opKey = creatingOp.stripe_event_id;
  const seq = Number(sum.seq ?? 1);
  const idempotencyKey = String(sum.idempotency_key || '').trim();
  const claimKey = String(sum.claim_key || idempotencyKey).trim();
  const requestedCents = Math.max(0, Math.round(Number(sum.requested_cents || 0)));
  const provider = String(sum.provider || 'stripe') === 'paypal' ? 'paypal' : 'stripe';
  const startedAtRaw = String(sum.started_at || creatingOp.received_at || opts.nowIso);
  const startedAtMs = Date.parse(startedAtRaw);

  // 1. Exact match by metadata/op_key/idempotency_key/claim_key/invoice_id/custom_id
  let matched: LedgerRefundEntry | null = null;
  for (const r of providerRefunds) {
    if (
      (r.opKey && r.opKey === opKey) ||
      (idempotencyKey && r.idempotencyKey && r.idempotencyKey === idempotencyKey) ||
      (claimKey && r.claimKey && r.claimKey === claimKey) ||
      (idempotencyKey && r.invoiceId && r.invoiceId === idempotencyKey) ||
      (r.customId && (r.customId === opKey || (idempotencyKey && r.customId === idempotencyKey)))
    ) {
      matched = r;
      break;
    }
  }

  // 2. Fallback for refunds created before metadata tagging: unrecorded refund with exact same amount & provider
  if (!matched && requestedCents > 0) {
    const referencedIds = new Set<string>();
    for (const o of ops) {
      if (o.stripe_event_id === opKey) continue;
      if (o.refund_id) referencedIds.add(String(o.refund_id));
      if (o.payload_summary?.refund_id) referencedIds.add(String(o.payload_summary.refund_id));
    }
    const candidates = providerRefunds.filter(
      (r) => !referencedIds.has(r.id) && r.cents === requestedCents && (!r.source || r.source === provider)
    );
    if (candidates.length === 1) {
      matched = candidates[0];
    } else if (candidates.length > 1) {
      const reasonCode = 'stuck_refund_ambiguous';
      await transitionOp(sb, {
        key: opKey,
        fromStates: ['op_deposit_refund:creating'],
        toState: 'op_deposit_refund:needs_review',
        chargeId: depositChargeGroupKey(depositId),
        receivedAt: opts.nowIso,
        summary: { ...sum, reason_code: reasonCode, error_code: reasonCode },
        nowIso: opts.nowIso
      });
      return { kind: 'parked_needs_review', op: creatingOp, reasonCode };
    }
  }

  if (matched) {
    const nextState =
      matched.state === 'settled'
        ? 'op_deposit_refund:settled'
        : matched.state === 'failed'
        ? 'op_deposit_refund:failed'
        : matched.state === 'canceled'
        ? 'op_deposit_refund:canceled'
        : 'op_deposit_refund:pending';
    await transitionOp(sb, {
      key: opKey,
      fromStates: ['op_deposit_refund:creating'],
      toState: nextState,
      chargeId: depositChargeGroupKey(depositId),
      refundId: matched.id,
      receivedAt: opts.nowIso,
      summary: { ...sum, refund_id: matched.id },
      nowIso: opts.nowIso
    });
    return { kind: 'found', op: creatingOp, refund: matched, seq, requestedCents, idempotencyKey, claimKey };
  }

  // Not found on provider: if idempotency window (24h) expired, park as needs_review and send nothing!
  if (Number.isFinite(startedAtMs) && opts.nowMs - startedAtMs >= maxIdempAgeMs) {
    const reasonCode = 'stuck_refund_idempotency_expired';
    await transitionOp(sb, {
      key: opKey,
      fromStates: ['op_deposit_refund:creating'],
      toState: 'op_deposit_refund:needs_review',
      chargeId: depositChargeGroupKey(depositId),
      receivedAt: opts.nowIso,
      summary: { ...sum, reason_code: reasonCode, error_code: reasonCode },
      nowIso: opts.nowIso
    });
    safeLog('warn', { op: 'resolve_stuck_refund', status: 409, code: reasonCode, id: depositId });
    return { kind: 'parked_needs_review', op: creatingOp, reasonCode };
  }

  // Within 24h idempotency window: touch timestamp with CAS and retry SAME op & SAME idempotency key.
  const casFilters: Record<string, string> = {};
  if (creatingOp.received_at) {
    casFilters.received_at = `eq.${encodeURIComponent(String(creatingOp.received_at))}`;
  }
  const touch = await transitionOp(sb, {
    key: opKey,
    fromStates: ['op_deposit_refund:creating'],
    toState: 'op_deposit_refund:creating',
    chargeId: depositChargeGroupKey(depositId),
    receivedAt: opts.nowIso,
    extraFilters: casFilters,
    summary: { ...sum, started_at: startedAtRaw },
    nowIso: opts.nowIso
  });
  if (!touch.ok) {
    return { kind: 'in_progress', op: creatingOp };
  }
  return {
    kind: 'retry_same_op',
    opKey,
    seq,
    idempotencyKey,
    claimKey,
    requestedCents,
    provider,
    startedAt: startedAtRaw
  };
}

export async function claimNextRefundSeqOp(
  sb: SupabaseCtx,
  depositId: string,
  opts: {
    depositRef: string;
    claimKey: string;
    idempotencyKey: string;
    requestedCents: number;
    provider: 'stripe' | 'paypal';
    paymentIntentId?: string | null;
    nowIso: string;
  }
): Promise<{ ok: boolean; status: number; code: string; opKey?: string; seq?: number; existingOp?: OpJournalRow | null }> {
  const listRes = await listDepositRefundOps(sb, depositId);
  if (!listRes.ok) {
    return { ok: false, status: listRes.status || 503, code: 'refund_journal_unavailable' };
  }

  const needsReviewOp = listRes.ops.find((r) => r.event_type === 'op_deposit_refund:needs_review');
  if (needsReviewOp) {
    return { ok: false, status: 409, code: 'refund_needs_review', existingOp: needsReviewOp };
  }

  const sameClaim = findClaimOpByKey(listRes.ops, opts.claimKey);
  if (sameClaim) {
    return {
      ok: false,
      status: sameClaim.event_type === 'op_deposit_refund:creating' ? 409 : 200,
      code: sameClaim.event_type === 'op_deposit_refund:creating' ? 'refund_in_progress' : 'claim_already_recorded',
      existingOp: sameClaim
    };
  }

  const activeOp = listRes.ops.find((r) => r.event_type === 'op_deposit_refund:creating');
  if (activeOp) {
    return { ok: false, status: 409, code: 'refund_in_progress', existingOp: activeOp };
  }

  let maxSeq = 0;
  for (const op of listRes.ops) {
    const s = Number(op.payload_summary?.seq ?? 0);
    if (Number.isInteger(s) && s > maxSeq) maxSeq = s;
  }
  const nextSeq = maxSeq + 1;
  const opKey = depositRefundOpKey(depositId, nextSeq);

  const claim = await tryClaimOp(sb, {
    key: opKey,
    state: 'op_deposit_refund:creating',
    paymentIntentId: opts.paymentIntentId ?? null,
    chargeId: depositChargeGroupKey(depositId),
    summary: {
      deposit_id: depositId,
      deposit_ref: opts.depositRef,
      claim_key: opts.claimKey,
      idempotency_key: opts.idempotencyKey,
      requested_cents: opts.requestedCents,
      seq: nextSeq,
      provider: opts.provider,
      started_at: opts.nowIso,
      updated_at: opts.nowIso
    },
    nowIso: opts.nowIso
  });

  if (claim.claimed) {
    return { ok: true, status: 200, code: 'claimed', opKey, seq: nextSeq };
  }
  if (claim.error) {
    return { ok: false, status: claim.status || 503, code: 'refund_journal_unavailable' };
  }
  return { ok: false, status: 409, code: 'refund_in_progress', existingOp: claim.row };
}

export function classifyStripeRefundAttribution(
  r: Record<string, unknown>,
  row: DepositRowLike,
  knownDepositRefundIds: Set<string> = new Set(),
  manualAttributions?: Map<string, 'stay' | 'deposit'>
): 'deposit' | 'other' | 'ambiguous' {
  const meta = (r?.metadata || {}) as Record<string, unknown>;
  const purpose = String(meta.purpose || '').trim();
  const rid = typeof r?.id === 'string' ? r.id.trim() : '';
  if (rid && manualAttributions?.has(rid)) {
    return manualAttributions.get(rid) === 'stay' ? 'other' : 'deposit';
  }
  if (rid && knownDepositRefundIds.has(rid)) return 'deposit';
  if (meta.deposit_id && String(meta.deposit_id) === String(row.id)) return 'deposit';
  if (meta.deposit_ref && String(meta.deposit_ref) === String(row.deposit_ref)) return 'deposit';
  if (DEPOSIT_REFUND_PURPOSES.has(purpose)) return 'deposit';
  if (purpose) return 'other';
  const isLinkedCombined = Boolean(row.booking_ref || row.booking_id);
  return isLinkedCombined ? 'ambiguous' : 'deposit';
}

export function mapStripeRefundStatus(rawStatus: unknown): RefundEntryState {
  const st = String(rawStatus || '').toLowerCase();
  if (st === 'succeeded') return 'settled';
  if (st === 'failed') return 'failed';
  if (st === 'canceled' || st === 'cancelled') return 'canceled';
  return 'pending';
}

export function mapPaypalRefundStatus(rawStatus: unknown): RefundEntryState {
  const st = String(rawStatus || '').toUpperCase();
  if (st === 'COMPLETED') return 'settled';
  if (st === 'FAILED') return 'failed';
  if (st === 'CANCELLED' || st === 'CANCELED') return 'canceled';
  return 'pending';
}

export function parseMoneyToCentsStrict(val: unknown): number | null {
  const s = String(val ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const num = Number(s);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}

async function isStripeChargeFullyRefunded(
  stripeSecret: string,
  row: DepositRowLike,
  ambChargeObj: Record<string, unknown> | null,
  ambChargeId: string | null,
  fetchImpl: typeof fetch
): Promise<boolean> {
  if (ambChargeObj) {
    const chAmt = Number(ambChargeObj.amount || 0);
    const chRef = Number(ambChargeObj.amount_refunded || 0);
    if (ambChargeObj.refunded === true || (chAmt > 0 && chRef >= chAmt)) return true;
    return false;
  }
  const chId = ambChargeId || (typeof row.deposit_charge_id === 'string' && !row.deposit_charge_id.startsWith('paypal:') ? row.deposit_charge_id : null);
  try {
    if (chId) {
      const chRes = await fetchImpl(`https://api.stripe.com/v1/charges/${encodeURIComponent(chId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${stripeSecret}` }
      });
      if (!chRes.ok) return false;
      const chJson = (await chRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!chJson) return false;
      const chAmt = Number(chJson.amount || 0);
      const chRef = Number(chJson.amount_refunded || 0);
      return chJson.refunded === true || (chAmt > 0 && chRef >= chAmt);
    }
    if (row.deposit_payment_intent_id) {
      const piRes = await fetchImpl(
        `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(row.deposit_payment_intent_id)}?expand[]=latest_charge`,
        { method: 'GET', headers: { Authorization: `Bearer ${stripeSecret}` } }
      );
      if (!piRes.ok) return false;
      const piJson = (await piRes.json().catch(() => null)) as Record<string, unknown> | null;
      const lc = piJson?.latest_charge && typeof piJson.latest_charge === 'object'
        ? (piJson.latest_charge as Record<string, unknown>)
        : null;
      if (!lc) return false;
      const chAmt = Number(lc.amount || 0);
      const chRef = Number(lc.amount_refunded || 0);
      return lc.refunded === true || (chAmt > 0 && chRef >= chAmt);
    }
  } catch {
    return false;
  }
  return false;
}

export async function fetchAllStripeDepositRefunds(
  stripeSecret: string,
  row: DepositRowLike,
  fetchImpl: typeof fetch,
  knownDepositRefundIds: Set<string> = new Set(),
  opts: { manualAttributions?: Map<string, 'stay' | 'deposit'>; chargeFullRefunded?: boolean } = {}
): Promise<{
  ok: boolean;
  status: number;
  code: string;
  ambiguousRefundId?: string | null;
  refunds: LedgerRefundEntry[];
  settledCents: number;
  pendingCents: number;
  reservedCents: number;
  latestRefundId: string | null;
  latestSettledRefundId: string | null;
  latestChargeId: string | null;
}> {
  const queryParam = row.deposit_payment_intent_id
    ? `payment_intent=${encodeURIComponent(row.deposit_payment_intent_id)}`
    : (row.deposit_charge_id ? `charge=${encodeURIComponent(row.deposit_charge_id)}` : '');

  if (!queryParam) {
    return {
      ok: false,
      status: 409,
      code: 'missing_stripe_reference',
      refunds: [],
      settledCents: 0,
      pendingCents: 0,
      reservedCents: 0,
      latestRefundId: null,
      latestSettledRefundId: null,
      latestChargeId: null
    };
  }

  const allEntries: LedgerRefundEntry[] = [];
  const ambiguousEntries: Array<LedgerRefundEntry & { chargeObj: Record<string, unknown> | null }> = [];
  let latestChargeId: string | null = null;
  let startingAfter: string | null = null;
  const seenIds = new Set<string>();

  for (let page = 0; page < 50; page += 1) {
    const url =
      `https://api.stripe.com/v1/refunds?${queryParam}&limit=100` +
      (startingAfter ? `&starting_after=${encodeURIComponent(startingAfter)}` : '');
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${stripeSecret}` }
      });
    } catch {
      safeLog('error', { op: 'stripe_list_refunds', status: 503, code: 'stripe_unreachable', id: row.id });
      return {
        ok: false, status: 503, code: 'stripe_refund_history_unavailable',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
      };
    }

    if (!res.ok) {
      safeLog('error', { op: 'stripe_list_refunds', status: res.status, code: 'stripe_refund_history_unavailable', id: row.id });
      return {
        ok: false, status: 503, code: 'stripe_refund_history_unavailable',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
      };
    }

    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object' || !Array.isArray(json.data)) {
      safeLog('error', { op: 'stripe_list_refunds', status: 502, code: 'stripe_refund_history_malformed', id: row.id });
      return {
        ok: false, status: 502, code: 'stripe_refund_history_malformed',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
      };
    }

    const items = json.data as Array<Record<string, unknown>>;
    const hasMore = json.has_more === true;
    if (hasMore && items.length === 0) {
      return {
        ok: false, status: 502, code: 'stripe_refund_history_incomplete',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
      };
    }

    for (const r of items) {
      const rid = typeof r?.id === 'string' ? r.id.trim() : '';
      const rawAmt = Number(r?.amount);
      if (!rid || !Number.isInteger(rawAmt) || rawAmt < 0) {
        return {
          ok: false, status: 502, code: 'stripe_refund_history_malformed',
          refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
          latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
        };
      }
      if (seenIds.has(rid)) continue;
      seenIds.add(rid);

      const attribution = classifyStripeRefundAttribution(r, row, knownDepositRefundIds, opts.manualAttributions);
      const chargeObj = r?.charge && typeof r.charge === 'object' ? (r.charge as Record<string, unknown>) : null;
      const chargeId = typeof r?.charge === 'string'
        ? r.charge
        : (typeof chargeObj?.id === 'string' ? chargeObj.id : null);
      if (!latestChargeId && chargeId) latestChargeId = chargeId;
      const meta = (r?.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>;
      const entryState = mapStripeRefundStatus(r?.status);

      if (attribution === 'ambiguous') {
        if (entryState === 'settled' || entryState === 'pending') {
          ambiguousEntries.push({
            id: rid,
            cents: rawAmt,
            state: entryState,
            source: 'stripe',
            chargeId,
            chargeObj,
            opKey: typeof meta.op_key === 'string' ? meta.op_key : null,
            idempotencyKey: typeof meta.idempotency_key === 'string' ? meta.idempotency_key : null,
            claimKey: typeof meta.claim_key === 'string' ? meta.claim_key : null,
            verifiedFromProvider: true
          });
        }
        continue;
      }
      if (attribution !== 'deposit') continue;

      allEntries.push({
        id: rid,
        cents: rawAmt,
        state: entryState,
        source: 'stripe',
        chargeId,
        opKey: typeof meta.op_key === 'string' ? meta.op_key : null,
        idempotencyKey: typeof meta.idempotency_key === 'string' ? meta.idempotency_key : null,
        claimKey: typeof meta.claim_key === 'string' ? meta.claim_key : null,
        verifiedFromProvider: true
      });
    }

    if (!hasMore) {
      if (ambiguousEntries.length > 0) {
        const firstAmb = ambiguousEntries[0];
        const fullRefunded = opts.chargeFullRefunded === true || await isStripeChargeFullyRefunded(
          stripeSecret,
          row,
          firstAmb.chargeObj,
          firstAmb.chargeId || latestChargeId,
          fetchImpl
        );
        const hasSettledAmb = ambiguousEntries.some((e) => e.state === 'settled');
        if (fullRefunded && hasSettledAmb) {
          const cap = Math.max(0, Math.round(Number(row.deposit_amount_cents || 0)));
          let settledSum = allEntries.reduce((s, e) => s + (e.state === 'settled' ? e.cents : 0), 0);
          let lastAmbIdx = -1;
          for (const ae of ambiguousEntries) {
            if (ae.state !== 'settled') continue;
            const { chargeObj: _drop, ...clean } = ae;
            const amt = Math.min(clean.cents, cap);
            allEntries.push({ ...clean, cents: amt });
            settledSum += amt;
            lastAmbIdx = allEntries.length - 1;
          }
          if (lastAmbIdx >= 0 && settledSum < cap) {
            allEntries[lastAmbIdx] = { ...allEntries[lastAmbIdx], cents: cap };
          }
        } else {
          safeLog('error', { op: 'stripe_list_refunds', status: 409, code: 'ambiguous_refund_attribution', id: row.id });
          return {
            ok: false, status: 409, code: 'ambiguous_refund_attribution',
            ambiguousRefundId: firstAmb.id,
            refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
            latestRefundId: null, latestSettledRefundId: null, latestChargeId
          };
        }
      }

      const map: Record<string, { cents: number; state: RefundEntryState; source?: string }> = {};
      for (const e of allEntries) map[e.id] = { cents: e.cents, state: e.state, source: e.source };
      const totals = computeLedgerTotals(map, row.deposit_amount_cents);
      return {
        ok: true,
        status: 200,
        code: 'ok',
        refunds: allEntries,
        ...totals,
        latestChargeId
      };
    }

    const lastItem = items[items.length - 1];
    const nextCursor = typeof lastItem?.id === 'string' ? lastItem.id.trim() : '';
    if (!nextCursor || nextCursor === startingAfter) {
      return {
        ok: false, status: 502, code: 'stripe_refund_history_incomplete',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
      };
    }
    startingAfter = nextCursor;
  }

  return {
    ok: false, status: 502, code: 'stripe_refund_history_incomplete',
    refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
    latestRefundId: null, latestSettledRefundId: null, latestChargeId: null
  };
}

export function classifyPaypalRefundAttribution(
  r: Record<string, unknown>,
  row: DepositRowLike,
  knownDepositRefundIds: Set<string> = new Set(),
  opts: { manualAttributions?: Map<string, 'stay' | 'deposit'>; knownOpKeys?: Set<string>; knownIdempotencyKeys?: Set<string> } = {}
): 'deposit' | 'other' | 'ambiguous' {
  const rid = typeof r?.id === 'string' ? r.id.trim() : '';
  if (rid && opts.manualAttributions?.has(rid)) {
    return opts.manualAttributions.get(rid) === 'stay' ? 'other' : 'deposit';
  }
  if (rid && knownDepositRefundIds.has(rid)) return 'deposit';

  const custom = String(r?.custom_id || '').trim();
  const invoice = String(r?.invoice_id || '').trim();
  const isOurs =
    (custom && opts.knownOpKeys?.has(custom)) ||
    (invoice && opts.knownIdempotencyKeys?.has(invoice)) ||
    custom.startsWith(`op:deposit-refund:${row.id}:`) ||
    invoice.startsWith(`ovr-pp-auto-refund-${row.id}`) ||
    invoice.startsWith(`ovr-pp-claim-resolve-${row.id}`) ||
    (Boolean(row.deposit_ref) && (custom.includes(row.deposit_ref) || invoice.includes(row.deposit_ref))) ||
    custom.includes('security_deposit_refund') ||
    custom.includes('damage_claim_resolution_refund') ||
    custom.includes('auto_refundable_security_deposit_refund');
  if (isOurs) return 'deposit';

  if (isStayOnlyPaypalRefund(r)) return 'other';
  const isLinkedCombined = Boolean(row.booking_ref || row.booking_id);
  return isLinkedCombined ? 'ambiguous' : 'deposit';
}

function isStayOnlyPaypalRefund(r: Record<string, unknown>): boolean {
  const custom = String(r?.custom_id || '').toLowerCase();
  const invoice = String(r?.invoice_id || '').toLowerCase();
  return (
    custom.includes('purpose=stay_refund') ||
    custom.includes('stay_only') ||
    invoice.includes('stay_refund') ||
    invoice.includes('stay_only')
  );
}

export async function fetchPayPalDepositRefunds(
  paypalApiBase: string,
  accessToken: string,
  captureId: string,
  orderId: string | null,
  row: DepositRowLike,
  fetchImpl: typeof fetch,
  knownDepositRefundIds: Set<string> = new Set(),
  opts: { manualAttributions?: Map<string, 'stay' | 'deposit'>; knownOpKeys?: Set<string>; knownIdempotencyKeys?: Set<string> } = {}
): Promise<{
  ok: boolean;
  status: number;
  code: string;
  ambiguousRefundId?: string | null;
  refunds: LedgerRefundEntry[];
  settledCents: number;
  pendingCents: number;
  reservedCents: number;
  latestRefundId: string | null;
  latestSettledRefundId: string | null;
}> {
  let capRes: Response;
  try {
    capRes = await fetchImpl(`${paypalApiBase}/v2/payments/captures/${encodeURIComponent(captureId)}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
  } catch {
    safeLog('error', { op: 'paypal_get_capture', status: 503, code: 'paypal_history_unavailable', id: row.id });
    return {
      ok: false, status: 503, code: 'paypal_refund_history_unavailable',
      refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
      latestRefundId: null, latestSettledRefundId: null
    };
  }

  if (!capRes.ok) {
    safeLog('error', { op: 'paypal_get_capture', status: capRes.status, code: 'paypal_history_unavailable', id: row.id });
    return {
      ok: false, status: 503, code: 'paypal_refund_history_unavailable',
      refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
      latestRefundId: null, latestSettledRefundId: null
    };
  }

  const capJson = await capRes.json().catch(() => null);
  if (!capJson || typeof capJson !== 'object') {
    safeLog('error', { op: 'paypal_get_capture', status: 502, code: 'paypal_history_malformed', id: row.id });
    return {
      ok: false, status: 502, code: 'paypal_refund_history_malformed',
      refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
      latestRefundId: null, latestSettledRefundId: null
    };
  }

  let rawRefunds: Array<Record<string, unknown>> | null = Array.isArray((capJson as Record<string, unknown>).refunds)
    ? ((capJson as Record<string, unknown>).refunds as Array<Record<string, unknown>>)
    : null;

  if (!rawRefunds && orderId) {
    let ordRes: Response;
    try {
      ordRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
    } catch {
      return {
        ok: false, status: 503, code: 'paypal_refund_history_unavailable',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null
      };
    }
    if (!ordRes.ok) {
      return {
        ok: false, status: 503, code: 'paypal_refund_history_unavailable',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null
      };
    }
    const ordJson = await ordRes.json().catch(() => null);
    if (!ordJson || typeof ordJson !== 'object') {
      return {
        ok: false, status: 502, code: 'paypal_refund_history_malformed',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null
      };
    }
    const pus = Array.isArray((ordJson as Record<string, unknown>).purchase_units)
      ? ((ordJson as Record<string, unknown>).purchase_units as Array<Record<string, unknown>>)
      : [];
    const extracted: Array<Record<string, unknown>> = [];
    for (const pu of pus) {
      const payments = (pu?.payments || {}) as Record<string, unknown>;
      if (Array.isArray(payments.refunds)) {
        for (const rf of payments.refunds) {
          if (rf && typeof rf === 'object') extracted.push(rf as Record<string, unknown>);
        }
      }
    }
    rawRefunds = extracted;
  }

  const capStatus = String((capJson as Record<string, unknown>).status || '').toUpperCase();
  const capAmountObj = ((capJson as Record<string, unknown>).amount || {}) as Record<string, unknown>;
  const capAmountCents = parseMoneyToCentsStrict(capAmountObj.value);
  const list = rawRefunds || [];
  if ((capStatus === 'REFUNDED' || capStatus === 'PARTIALLY_REFUNDED') && list.length === 0) {
    safeLog('error', { op: 'paypal_get_capture', status: 502, code: 'paypal_refund_history_incomplete', id: row.id });
    return {
      ok: false, status: 502, code: 'paypal_refund_history_incomplete',
      refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
      latestRefundId: null, latestSettledRefundId: null
    };
  }

  const entries: LedgerRefundEntry[] = [];
  const ambiguousEntries: LedgerRefundEntry[] = [];
  let totalAllSettledCents = 0;

  for (const r of list) {
    const rid = typeof r?.id === 'string' ? r.id.trim() : '';
    const amountObj = (r?.amount || {}) as Record<string, unknown>;
    const cents = parseMoneyToCentsStrict(amountObj.value);
    if (!rid || cents === null) {
      return {
        ok: false, status: 502, code: 'paypal_refund_history_malformed',
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null
      };
    }
    const rState = mapPaypalRefundStatus(r?.status);
    if (rState === 'settled') totalAllSettledCents += cents;

    const attribution = classifyPaypalRefundAttribution(r, row, knownDepositRefundIds, opts);
    if (attribution === 'other') continue;

    const entry: LedgerRefundEntry = {
      id: rid,
      cents,
      state: rState,
      source: 'paypal',
      invoiceId: typeof r?.invoice_id === 'string' ? r.invoice_id : null,
      customId: typeof r?.custom_id === 'string' ? r.custom_id : null,
      verifiedFromProvider: true
    };
    if (attribution === 'ambiguous') {
      if (rState === 'settled' || rState === 'pending') {
        ambiguousEntries.push(entry);
      }
      continue;
    }
    entries.push(entry);
  }

  if (ambiguousEntries.length > 0) {
    const isFullCaptureRefund =
      capStatus === 'REFUNDED' &&
      capAmountCents !== null &&
      capAmountCents > 0 &&
      totalAllSettledCents >= capAmountCents;
    const hasSettledAmb = ambiguousEntries.some((e) => e.state === 'settled');
    if (isFullCaptureRefund && hasSettledAmb) {
      const cap = Math.max(0, Math.round(Number(row.deposit_amount_cents || 0)));
      let settledSum = entries.reduce((s, e) => s + (e.state === 'settled' ? e.cents : 0), 0);
      let lastAmbIdx = -1;
      for (const ae of ambiguousEntries) {
        if (ae.state !== 'settled') continue;
        const amt = Math.min(ae.cents, cap);
        entries.push({ ...ae, cents: amt });
        settledSum += amt;
        lastAmbIdx = entries.length - 1;
      }
      if (lastAmbIdx >= 0 && settledSum < cap) {
        entries[lastAmbIdx] = { ...entries[lastAmbIdx], cents: cap };
      }
    } else {
      safeLog('error', { op: 'paypal_get_capture', status: 409, code: 'ambiguous_refund_attribution', id: row.id });
      return {
        ok: false, status: 409, code: 'ambiguous_refund_attribution',
        ambiguousRefundId: ambiguousEntries[0].id,
        refunds: [], settledCents: 0, pendingCents: 0, reservedCents: 0,
        latestRefundId: null, latestSettledRefundId: null
      };
    }
  }

  const map: Record<string, { cents: number; state: RefundEntryState; source?: string }> = {};
  for (const e of entries) map[e.id] = { cents: e.cents, state: e.state, source: e.source };
  const totals = computeLedgerTotals(map, row.deposit_amount_cents);
  return {
    ok: true,
    status: 200,
    code: 'ok',
    refunds: entries,
    ...totals
  };
}
