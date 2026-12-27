import { isStaleOp, readOp, sha256Hex, transitionOp, tryClaimOp, type SupabaseCtx } from './op-journal.ts';

export const depositBusy = {
  code: 'deposit_in_progress', error: 'This deposit is already paid or being paid. Please do not pay again.'
};

export const depositRetry = {
  code: 'deposit_lookup_failed', retryable: true, error: 'Unable to check your deposit. Please try again in a moment.'
};
const busy = { body: depositBusy, status: 409 };
const unavailable = { body: depositRetry, status: 503 };

// Bound all I/O under the lock, including calls made after a slow provider response.
// Leave a minute between the request deadline and stale-owner takeover.
const workMs = 120_000;
export function boundedDepositFetch(transport: typeof fetch): typeof fetch {
  const deadline = Date.now() + workMs;
  const timeout = AbortSignal.timeout(workMs);
  return async (input, init) => {
    if (Date.now() >= deadline) throw new Error('Deposit checkout timed out');
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return transport(input, { ...init, signal });
  };
}

// The browser's attempt key is device-local. Serialize issuance of a card secret
// and the transition into PayPal capture on the reservation itself.
export async function lockDeposit(sb: SupabaseCtx, property: string, reservation: string, now: Date) {
  const key = 'op:deposit-checkout:' + await sha256Hex(property + ':' + reservation);
  const token = crypto.randomUUID();
  const nowIso = now.toISOString();
  const held = 'op_deposit_checkout:held';
  const free = 'op_deposit_checkout:free';
  const fields = { key, paymentIntentId: token, nowIso };
  const claim = await tryClaimOp(sb, { ...fields, state: held });
  if (!claim.claimed) {
    const old = claim.row;
    if (claim.error || !old?.payment_intent_id || ![free, held].includes(old.event_type)) return unavailable;
    if (old.event_type === held && !isStaleOp(old, +now, workMs + 60_000)) return busy;
    const take = await transitionOp(sb, {
      ...fields, fromStates: [old.event_type], toState: held, receivedAt: nowIso,
      extraFilters: { payment_intent_id: 'eq.' + old.payment_intent_id }
    });
    if (!take.ok) return take.status === 200 && take.matched === 0 ? busy : unavailable;
  }
  return () => transitionOp(sb, {
    key, fromStates: [held], toState: free, nowIso,
    extraFilters: { payment_intent_id: 'eq.' + token }
  });
}

export async function depositAvailable(sb: SupabaseCtx, property: string, reservation: string,
  stripeSecret: string, mode: 'inspect' | 'card' | 'capture', reuseId?: string) {
  const query = new URLSearchParams({
    property_id: 'eq.' + property, lodgify_reservation_id: 'eq.' + reservation,
    select: 'deposit_status,deposit_payment_intent_id', limit: '101'
  });
  const res = await sb.fetchImpl(`${sb.supabaseUrl}/rest/v1/ovr_security_deposits?${query}`,
    { headers: sb.dbHeaders }).catch(() => null);
  const rows = res?.ok ? await res.json().catch(() => null) : null;
  if (!Array.isArray(rows) || rows.length > 100) return unavailable;
  for (const row of rows) {
    if (row.deposit_status === 'refunded_full') continue;
    if (!['pending', 'failed'].includes(row.deposit_status)) return busy;
    const id = String(row.deposit_payment_intent_id || '');
    if (id.startsWith('paypal-order:')) {
      const op = await readOp(sb, 'op:paypal:' + id.slice('paypal-order:'.length));
      if (!op.ok) return unavailable;
      // A legacy deposit without an order journal cannot pass the capture gate.
      if (!op.row) continue;
      if (!['op_paypal:pending', 'op_paypal:watch', 'op_paypal:returned', 'op_paypal:closed']
        .includes(op.row.event_type)) return busy;
      continue;
    }
    if (!id.startsWith('pi_') || !stripeSecret) return unavailable;
    const url = 'https://api.stripe.com/v1/payment_intents/' + encodeURIComponent(id);
    const headers = { Authorization: 'Bearer ' + stripeSecret };
    const get = await sb.fetchImpl(url, { headers }).catch(() => null);
    const pi = get?.ok ? await get.json().catch(() => null) : null;
    if (pi?.id !== id || !pi.status) return unavailable;
    if (pi.status === 'canceled') continue;
    if (['processing', 'succeeded', 'requires_capture'].includes(pi.status)) return busy;
    if (!['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(pi.status)) return unavailable;
    if (mode === 'inspect' || (mode === 'card' && id === reuseId)) continue;
    // A previously issued client secret can still confirm. A live cancellation
    // must win against that confirmation before another attempt can proceed.
    const cancel = await sb.fetchImpl(url + '/cancel', { method: 'POST', headers }).catch(() => null);
    const result = cancel?.ok ? await cancel.json().catch(() => null) : null;
    if (result?.id !== id || result.status !== 'canceled') {
      // A confirmation can win the cancellation race. Verify before calling it paid.
      const check = await sb.fetchImpl(url, { headers }).catch(() => null);
      const current = check?.ok ? await check.json().catch(() => null) : null;
      if (current?.id !== id) return unavailable;
      if (['processing', 'succeeded', 'requires_capture'].includes(current.status)) return busy;
      if (current.status !== 'canceled') return unavailable;
    }
  }
  return true as const;
}
