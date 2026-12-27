// Atomic loyalty points reserve / finalize / release helper.
// Zero database changes required:
//   - ovr_loyalty_ledger.id is a uuid primary key -> derived deterministically per booking_ref
//   - ovr_payment_events holds op:points:<booking_ref> state machine tracking balance_done
//   - ovr_loyalty_accounts updates use guarded CAS PATCH (points_balance=eq.<read>) retried on 0 rows

import { deterministicUuid, listOpsByChargeId, readOp, transitionOp, tryClaimOp, type OpJournalRow, type SupabaseCtx } from './op-journal.ts';
import { safeLog } from './safe-error.ts';

export interface PointsOpInput {
  bookingRef: string;
  oilgateUserId: string;
  points: number;
  discountCents: number;
  paymentId?: string | null;
  provider: 'stripe' | 'paypal';
  attemptId?: string | null;
  nowIso?: string;
}

export async function findOpenAttemptPointsReservations(
  sb: SupabaseCtx,
  oilgateUserId: string,
  attemptId: string | null | undefined
): Promise<{ ok: boolean; totalPoints: number; ops: OpJournalRow[]; status: number }> {
  if (!oilgateUserId || !attemptId) return { ok: true, totalPoints: 0, ops: [], status: 200 };
  const listed = await listOpsByChargeId(sb, `ogid:${oilgateUserId}`);
  if (!listed.ok) return { ok: false, totalPoints: 0, ops: [], status: listed.status || 503 };
  const ops = listed.rows.filter(
    (r) =>
      String(r.stripe_event_id || '').startsWith('op:points:') &&
      String(r.event_type || '') === 'op_points:reserved' &&
      String(r.payload_summary?.claim_key || '') === String(attemptId)
  );
  const totalPoints = ops.reduce((sum, r) => {
    const p = Math.floor(Number(r.payload_summary?.points_redeemed || 0));
    return sum + (Number.isFinite(p) && p > 0 ? p : 0);
  }, 0);
  return { ok: true, totalPoints, ops, status: 200 };
}

export async function moveAttemptPointsReservations(
  sb: SupabaseCtx,
  opts: { oilgateUserId: string; attemptId: string | null | undefined; targetBookingRef: string; nowIso?: string }
): Promise<{ ok: boolean; releasedCount: number; status: number }> {
  if (!opts.oilgateUserId || !opts.attemptId) return { ok: true, releasedCount: 0, status: 200 };
  const found = await findOpenAttemptPointsReservations(sb, opts.oilgateUserId, opts.attemptId);
  if (!found.ok) return { ok: false, releasedCount: 0, status: found.status };
  let releasedCount = 0;
  for (const op of found.ops) {
    const ref = String(op.payload_summary?.booking_ref || '');
    if (!ref || ref === opts.targetBookingRef) continue;
    const rel = await releasePointsReservation(sb, {
      bookingRef: ref,
      oilgateUserId: opts.oilgateUserId,
      reason: 'moved_within_attempt',
      nowIso: opts.nowIso
    });
    if (!rel.ok) return { ok: false, releasedCount, status: rel.status || 503 };
    releasedCount += 1;
  }
  return { ok: true, releasedCount, status: 200 };
}

export interface PointsOpResult {
  ok: boolean;
  code: string;
  status: number;
  retryable?: boolean;
  alreadyDone?: boolean;
  ledgerId?: string;
}

export async function redemptionLedgerId(bookingRef: string): Promise<string> {
  return deterministicUuid(`ovr:loyalty:redemption:${String(bookingRef || '').trim()}`);
}

async function readBalance(
  sb: SupabaseCtx,
  oilgateUserId: string
): Promise<{ ok: boolean; balance: number | null; status: number }> {
  try {
    const res = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(oilgateUserId)}&select=points_balance&limit=1`,
      { headers: sb.dbHeaders }
    );
    if (!res.ok) return { ok: false, balance: null, status: res.status };
    const rows = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (!Array.isArray(rows) || !rows[0]) return { ok: true, balance: null, status: 404 };
    const bal = Math.floor(Number(rows[0].points_balance ?? 0));
    return { ok: true, balance: Number.isFinite(bal) ? bal : 0, status: 200 };
  } catch {
    return { ok: false, balance: null, status: 503 };
  }
}

async function casAdjustBalance(
  sb: SupabaseCtx,
  oilgateUserId: string,
  delta: number,
  nowIso: string
): Promise<{ ok: boolean; insufficient?: boolean; notFound?: boolean; status: number }> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const cur = await readBalance(sb, oilgateUserId);
    if (!cur.ok) return { ok: false, status: cur.status || 503 };
    if (cur.balance === null) return { ok: false, notFound: true, status: 404 };
    const nextBal = cur.balance + delta;
    if (nextBal < 0) return { ok: false, insufficient: true, status: 409 };

    try {
      const patchRes = await sb.fetchImpl(
        `${sb.supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(oilgateUserId)}&points_balance=eq.${cur.balance}`,
        {
          method: 'PATCH',
          headers: { ...sb.dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ points_balance: nextBal, updated_at: nowIso })
        }
      );
      if (!patchRes.ok) {
        safeLog('error', { op: 'points_cas_balance', status: patchRes.status, code: 'db_unavailable' });
        return { ok: false, status: patchRes.status };
      }
      const rows = (await patchRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(rows) && rows.length === 1) {
        return { ok: true, status: 200 };
      }
      // 0 rows matched -> concurrent balance change; retry CAS loop.
    } catch {
      return { ok: false, status: 503 };
    }
  }
  return { ok: false, status: 409 };
}

export async function reservePoints(
  sb: SupabaseCtx,
  input: PointsOpInput,
  opts: { allowFromReleased?: boolean } = {}
): Promise<PointsOpResult> {
  const pts = Math.max(0, Math.floor(Number(input.points) || 0));
  if (pts <= 0 || !input.bookingRef || !input.oilgateUserId) {
    return { ok: true, code: 'no_points', status: 200, alreadyDone: true };
  }
  const nowIso = input.nowIso || new Date().toISOString();
  const opKey = `op:points:${input.bookingRef}`;
  const ledgerId = await redemptionLedgerId(input.bookingRef);

  const claim = await tryClaimOp(sb, {
    key: opKey,
    state: 'op_points:reserving',
    paymentIntentId: input.paymentId || null,
    chargeId: `ogid:${input.oilgateUserId}`,
    summary: {
      provider: input.provider,
      booking_ref: input.bookingRef,
      oilgate_user_id: input.oilgateUserId,
      points_redeemed: pts,
      points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
      ledger_id: ledgerId,
      balance_done: false,
      ...(input.attemptId ? { claim_key: input.attemptId } : {})
    },
    nowIso
  });

  if (claim.error) {
    return { ok: false, code: 'op_journal_unavailable', status: 503, retryable: true };
  }

  let canDoBalance = claim.claimed;
  if (!claim.claimed) {
    const existing = claim.row;
    const state = String(existing?.event_type || '');
    const storedOwner = String(existing?.payload_summary?.oilgate_user_id || '');
    if (storedOwner && storedOwner !== input.oilgateUserId) {
      return { ok: false, code: 'points_account_mismatch', status: 403 };
    }
    if (state === 'op_points:reserved' || state === 'op_points:deducted') {
      return { ok: true, code: 'already_reserved', status: 200, alreadyDone: true, ledgerId };
    }
    if (state === 'op_points:insufficient') {
      return { ok: false, code: 'insufficient_points', status: 409 };
    }
    if (state === 'op_points:balance_failed' || (opts.allowFromReleased !== false && state === 'op_points:released')) {
      // Only take over balance_failed or released (post-decline / same-attempt retry) atomically via CAS (Item 6).
      const take = await transitionOp(sb, {
        key: opKey,
        fromStates: [state],
        toState: 'op_points:reserving',
        summary: {
          ...(existing?.payload_summary || {}),
          ledger_id: ledgerId,
          balance_done: false,
          started_at: nowIso,
          ...(input.attemptId ? { claim_key: input.attemptId } : {})
        },
        nowIso
      });
      if (!take.ok) {
        return { ok: false, code: 'points_busy', status: 503, retryable: true };
      }
      canDoBalance = true;
    } else if (state === 'op_points:released') {
      return { ok: false, code: 'points_released', status: 409, retryable: false };
    } else {
      return { ok: false, code: 'points_busy', status: 503, retryable: true };
    }
  }

  if (!canDoBalance) {
    return { ok: false, code: 'points_busy', status: 503, retryable: true };
  }

  // Insert deterministic ledger row first (idempotent on deterministic UUID).
  try {
    const ledRes = await sb.fetchImpl(`${sb.supabaseUrl}/rest/v1/ovr_loyalty_ledger?on_conflict=id`, {
      method: 'POST',
      headers: { ...sb.dbHeaders, Prefer: 'return=representation,resolution=ignore-duplicates' },
      body: JSON.stringify({
        id: ledgerId,
        oilgate_user_id: input.oilgateUserId,
        booking_ref: input.bookingRef,
        entry_type: 'redemption',
        points_delta: -pts,
        usd_value_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
        status: 'pending_checkout',
        note: `Reserved for ${input.bookingRef}`
      })
    });
    if (!ledRes.ok) {
      await transitionOp(sb, {
        key: opKey,
        fromStates: ['op_points:reserving'],
        toState: 'op_points:balance_failed',
        summary: {
          provider: input.provider,
          booking_ref: input.bookingRef,
          oilgate_user_id: input.oilgateUserId,
          points_redeemed: pts,
          points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
          ledger_id: ledgerId,
          balance_done: false
        },
        nowIso
      });
      return { ok: false, code: 'ledger_insert_failed', status: 503, retryable: true };
    }
    // Restore a previously forfeited ledger row (from a declined/released try) back to pending_checkout (Item 6).
    const existingLedRows = ledRes.ok ? ((await ledRes.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
    if (!Array.isArray(existingLedRows) || existingLedRows.length === 0 || existingLedRows[0]?.status === 'forfeited') {
      await sb.fetchImpl(
        `${sb.supabaseUrl}/rest/v1/ovr_loyalty_ledger?id=eq.${encodeURIComponent(ledgerId)}&status=eq.forfeited`,
        {
          method: 'PATCH',
          headers: sb.dbHeaders,
          body: JSON.stringify({ status: 'pending_checkout', note: `Re-reserved for ${input.bookingRef}` })
        }
      ).catch(() => undefined);
    }
  } catch {
    await transitionOp(sb, {
      key: opKey,
      fromStates: ['op_points:reserving'],
      toState: 'op_points:balance_failed',
      summary: {
        provider: input.provider,
        booking_ref: input.bookingRef,
        oilgate_user_id: input.oilgateUserId,
        points_redeemed: pts,
        points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
        ledger_id: ledgerId,
        balance_done: false,
        ...(input.attemptId ? { claim_key: input.attemptId } : {})
      },
      nowIso
    }).catch(() => undefined);
    return { ok: false, code: 'ledger_insert_exception', status: 503, retryable: true };
  }

  // Atomically decrement account balance using guarded CAS PATCH.
  const balRes = await casAdjustBalance(sb, input.oilgateUserId, -pts, nowIso);
  if (!balRes.ok) {
    const failState = balRes.insufficient || balRes.notFound ? 'op_points:insufficient' : 'op_points:balance_failed';
    await transitionOp(sb, {
      key: opKey,
      fromStates: ['op_points:reserving'],
      toState: failState,
      summary: {
        provider: input.provider,
        booking_ref: input.bookingRef,
        oilgate_user_id: input.oilgateUserId,
        points_redeemed: pts,
        points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
        ledger_id: ledgerId,
        balance_done: false
      },
      nowIso
    });
    if (balRes.insufficient || balRes.notFound) {
      await sb.fetchImpl(`${sb.supabaseUrl}/rest/v1/ovr_loyalty_ledger?id=eq.${encodeURIComponent(ledgerId)}&status=eq.pending_checkout`, {
        method: 'PATCH',
        headers: sb.dbHeaders,
        body: JSON.stringify({ status: 'forfeited', note: `Insufficient balance for ${input.bookingRef}` })
      }).catch(() => undefined);
      return { ok: false, code: 'insufficient_points', status: 409 };
    }
    return { ok: false, code: 'points_balance_failed', status: 503, retryable: true };
  }

  const done = await transitionOp(sb, {
    key: opKey,
    fromStates: ['op_points:reserving'],
    toState: 'op_points:reserved',
    summary: {
      provider: input.provider,
      booking_ref: input.bookingRef,
      oilgate_user_id: input.oilgateUserId,
      points_redeemed: pts,
      points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
      ledger_id: ledgerId,
      balance_done: true,
      started_at: nowIso,
      ...(input.attemptId ? { claim_key: input.attemptId } : {})
    },
    nowIso
  });
  if (!done.ok) {
    return { ok: false, code: 'points_op_commit_failed', status: 503, retryable: true };
  }
  return { ok: true, code: 'reserved', status: 200, ledgerId };
}

export async function finalizePointsRedemption(sb: SupabaseCtx, input: PointsOpInput): Promise<PointsOpResult> {
  const pts = Math.max(0, Math.floor(Number(input.points) || 0));
  if (pts <= 0 || !input.bookingRef || !input.oilgateUserId) {
    return { ok: true, code: 'no_points', status: 200, alreadyDone: true };
  }
  const nowIso = input.nowIso || new Date().toISOString();
  const opKey = `op:points:${input.bookingRef}`;
  const ledgerId = await redemptionLedgerId(input.bookingRef);

  const cur = await readOp(sb, opKey);
  if (!cur.ok) {
    return { ok: false, code: 'op_journal_unavailable', status: 503, retryable: true };
  }

  if (cur.row?.event_type === 'op_points:deducted') {
    return { ok: true, code: 'already_deducted', status: 200, alreadyDone: true, ledgerId };
  }
  if (cur.row?.event_type === 'op_points:needs_review') {
    return { ok: true, code: 'points_needs_review', status: 200, alreadyDone: true, ledgerId };
  }

  // Pre-release legacy guard: check for any existing redeemed ledger row by booking_ref (random UUID)
  // before deducting points so old bookings never double-deduct.
  if (!cur.row) {
    try {
      const legRes = await sb.fetchImpl(
        `${sb.supabaseUrl}/rest/v1/ovr_loyalty_ledger?booking_ref=eq.${encodeURIComponent(input.bookingRef)}&entry_type=eq.redemption&status=eq.redeemed&select=id&limit=1`,
        { headers: sb.dbHeaders }
      );
      if (!legRes.ok) {
        return { ok: false, code: 'ledger_check_failed', status: 503, retryable: true };
      }
      const legRows = (await legRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(legRows) && legRows[0]?.id) {
        await tryClaimOp(sb, {
          key: opKey,
          state: 'op_points:deducted',
          paymentIntentId: input.paymentId || null,
          chargeId: `ogid:${input.oilgateUserId}`,
          summary: {
            provider: input.provider,
            booking_ref: input.bookingRef,
            oilgate_user_id: input.oilgateUserId,
            points_redeemed: pts,
            points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
            ledger_id: String(legRows[0].id),
            balance_done: true
          },
          nowIso
        });
        return { ok: true, code: 'already_deducted', status: 200, alreadyDone: true, ledgerId: String(legRows[0].id) };
      }
    } catch {
      return { ok: false, code: 'ledger_check_exception', status: 503, retryable: true };
    }
  }

  if (cur.row?.event_type === 'op_points:released') {
    const rsv = await reservePoints(sb, input, { allowFromReleased: true });
    if (!rsv.ok) {
      if (rsv.code === 'insufficient_points') {
        await transitionOp(sb, {
          key: opKey,
          fromStates: ['op_points:insufficient', 'op_points:released'],
          toState: 'op_points:needs_review',
          chargeId: `ogid:${input.oilgateUserId}`,
          summary: {
            provider: input.provider,
            booking_ref: input.bookingRef,
            oilgate_user_id: input.oilgateUserId,
            points_redeemed: pts,
            points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
            ledger_id: ledgerId,
            balance_done: false,
            reason_code: 'points_insufficient_after_payment'
          },
          nowIso
        });
        safeLog('error', { op: 'points_finalize', status: 409, code: 'points_needs_review', id: input.bookingRef });
        return { ok: true, code: 'points_needs_review', status: 200, ledgerId };
      }
      return rsv;
    }
  } else if (!cur.row || cur.row.event_type === 'op_points:balance_failed' || cur.row.event_type === 'op_points:reserving') {
    // Either legacy checkout without pre-reservation or crashed balance decrement -> reserve & complete atomically.
    const res = await reservePoints(sb, input);
    if (!res.ok) return res;
  }

  // Mark ledger redeemed and op deducted.
  try {
    const patchLed = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_loyalty_ledger?id=eq.${encodeURIComponent(ledgerId)}`,
      {
        method: 'PATCH',
        headers: { ...sb.dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({ status: 'redeemed', note: `Redeemed for ${input.bookingRef}` })
      }
    );
    if (!patchLed.ok) {
      return { ok: false, code: 'ledger_finalize_failed', status: 503, retryable: true };
    }
  } catch {
    return { ok: false, code: 'ledger_finalize_exception', status: 503, retryable: true };
  }

  const fin = await transitionOp(sb, {
    key: opKey,
    fromStates: ['op_points:reserved', 'op_points:deducted'],
    toState: 'op_points:deducted',
    summary: {
      provider: input.provider,
      booking_ref: input.bookingRef,
      oilgate_user_id: input.oilgateUserId,
      points_redeemed: pts,
      points_discount_cents: Math.max(0, Math.floor(Number(input.discountCents) || 0)),
      ledger_id: ledgerId,
      balance_done: true,
      ...(input.attemptId || cur.row?.payload_summary?.claim_key
        ? { claim_key: String(input.attemptId || cur.row?.payload_summary?.claim_key) }
        : {})
    },
    nowIso
  });
  if (!fin.ok) {
    return { ok: false, code: 'points_finalize_conflict', status: 503, retryable: true };
  }
  return { ok: true, code: 'deducted', status: 200, ledgerId };
}

export async function releasePointsReservation(
  sb: SupabaseCtx,
  opts: { bookingRef: string; oilgateUserId?: string | null; reason?: string; nowIso?: string }
): Promise<PointsOpResult> {
  if (!opts.bookingRef) return { ok: true, code: 'no_booking_ref', status: 200, alreadyDone: true };
  const nowIso = opts.nowIso || new Date().toISOString();
  const opKey = `op:points:${opts.bookingRef}`;
  const cur = await readOp(sb, opKey);
  if (!cur.ok) return { ok: false, code: 'op_journal_unavailable', status: 503, retryable: true };
  if (!cur.row) return { ok: true, code: 'no_reservation', status: 200, alreadyDone: true };

  const state = String(cur.row.event_type || '');
  if (state === 'op_points:released' || state === 'op_points:insufficient' || state === 'op_points:deducted') {
    return { ok: true, code: `already_${state.split(':')[1]}`, status: 200, alreadyDone: true };
  }

  const pts = Math.max(0, Math.floor(Number(cur.row.payload_summary?.points_redeemed || 0)));
  const ownerId = String(cur.row.payload_summary?.oilgate_user_id || opts.oilgateUserId || '');
  const ledgerId = String(cur.row.payload_summary?.ledger_id || (await redemptionLedgerId(opts.bookingRef)));

  // CAS lock transition reserved -> releasing so two cancels never double-refund points!
  const lock = await transitionOp(sb, {
    key: opKey,
    fromStates: ['op_points:reserved'],
    toState: 'op_points:releasing',
    summary: { ...(cur.row.payload_summary || {}), reason_code: opts.reason || 'released' },
    nowIso
  });
  if (!lock.ok) {
    return { ok: true, code: 'not_reserved', status: 200, alreadyDone: true };
  }

  if (pts > 0 && ownerId) {
    const addRes = await casAdjustBalance(sb, ownerId, pts, nowIso);
    if (!addRes.ok) {
      await transitionOp(sb, {
        key: opKey,
        fromStates: ['op_points:releasing'],
        toState: 'op_points:reserved',
        summary: { ...(cur.row.payload_summary || {}) },
        nowIso
      });
      return { ok: false, code: 'points_release_failed', status: 503, retryable: true };
    }
  }

  await sb.fetchImpl(
    `${sb.supabaseUrl}/rest/v1/ovr_loyalty_ledger?id=eq.${encodeURIComponent(ledgerId)}&status=eq.pending_checkout`,
    {
      method: 'PATCH',
      headers: sb.dbHeaders,
      body: JSON.stringify({ status: 'forfeited', note: `Released for ${opts.bookingRef}` })
    }
  ).catch(() => undefined);

  await transitionOp(sb, {
    key: opKey,
    fromStates: ['op_points:releasing'],
    toState: 'op_points:released',
    summary: { ...(cur.row.payload_summary || {}), balance_done: false, reason_code: opts.reason || 'released' },
    nowIso
  });
  return { ok: true, code: 'released', status: 200, ledgerId };
}
