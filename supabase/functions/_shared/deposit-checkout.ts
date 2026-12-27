import { isStaleOp, readOp, sha256Hex, transitionOp, tryClaimOp, type SupabaseCtx } from './op-journal.ts';

export const depositBusy = {
  code: 'deposit_in_progress', error: 'This deposit is already paid or being paid. Please do not pay again.'
};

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
    if (!old?.payment_intent_id || (old.event_type !== free && !isStaleOp(old, +now, 300_000))) return null;
    const take = await transitionOp(sb, {
      ...fields, fromStates: [old.event_type], toState: held, receivedAt: nowIso,
      extraFilters: { payment_intent_id: 'eq.' + old.payment_intent_id }
    });
    if (!take.ok) return null;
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
  if (!Array.isArray(rows) || rows.length > 100) return false;
  for (const row of rows) {
    if (!['pending', 'failed'].includes(row.deposit_status)) return false;
    const id = String(row.deposit_payment_intent_id || '');
    if (id.startsWith('paypal-order:')) {
      const op = await readOp(sb, 'op:paypal:' + id.slice('paypal-order:'.length));
      if (!op.ok || !['op_paypal:pending', 'op_paypal:watch', 'op_paypal:returned', 'op_paypal:closed']
        .includes(op.row?.event_type || '')) return false;
      continue;
    }
    if (!id.startsWith('pi_') || !stripeSecret) return false;
    const url = 'https://api.stripe.com/v1/payment_intents/' + encodeURIComponent(id);
    const headers = { Authorization: 'Bearer ' + stripeSecret };
    const get = await sb.fetchImpl(url, { headers }).catch(() => null);
    const pi = get?.ok ? await get.json().catch(() => null) : null;
    if (pi?.id !== id) return false;
    if (pi.status === 'canceled') continue;
    if (!['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(pi.status)) return false;
    if (mode === 'inspect' || (mode === 'card' && id === reuseId)) continue;
    // A previously issued client secret can still confirm. A live cancellation
    // must win against that confirmation before another attempt can proceed.
    const cancel = await sb.fetchImpl(url + '/cancel', { method: 'POST', headers }).catch(() => null);
    const result = cancel?.ok ? await cancel.json().catch(() => null) : null;
    if (result?.id !== id || result.status !== 'canceled') return false;
  }
  return true;
}
