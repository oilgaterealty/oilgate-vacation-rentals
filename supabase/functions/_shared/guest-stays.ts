// Checkout saves a booking row before the guest pays. A guest sees a stay once money is on it, so an abandoned
// checkout stays out of My Stays. A payment that Stripe or PayPal already has, but this database has not recorded
// yet, still shows, and shows as processing. This file only reads; it never changes a booking or a payment.

export const STAYS_SHOWN = 30;
const LOOKUPS_AT_ONCE = 12;
const LOOKUP_BUDGET_MS = 6000;

const STRIPE_HAS_MONEY = new Set(['succeeded', 'processing', 'requires_capture']);
const PAYPAL_HAS_MONEY = new Set(['op_paypal:processing', 'op_paypal:finalizing', 'op_paypal:paid']);

type Row = Record<string, unknown>;
type Ctx = { supabaseUrl: string; dbHeaders: Record<string, string>; stripeSecret: string; fetchImpl?: typeof fetch; budgetMs?: number };

// "stay": show it as it is. "ask": never recorded as paid, so ask the provider. "no": a canceled checkout, which is final.
// A row that Lodgify holds always counts as a stay.
function kindOf(row: Row): 'stay' | 'ask' | 'no' {
  if (row.lodgify_booking_id || row.lodgify_reservation_id) return 'stay';
  const status = String(row.payment_status || '');
  if (status === 'canceled') return 'no';
  return status === 'pending_payment' || status === 'failed' ? 'ask' : 'stay';
}

// True when the provider may hold the guest's money. An answer that never comes counts as true, because a paid stay
// must not disappear. A payment the provider does not know (404) counts as never paid.
async function stripeMayHoldMoney(intentId: string, ctx: Ctx, signal: AbortSignal): Promise<boolean> {
  if (!ctx.stripeSecret) return true;
  const res = await (ctx.fetchImpl || fetch)(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(intentId)}`, {
    headers: { Authorization: `Bearer ${ctx.stripeSecret}` },
    signal
  });
  if (res.status === 404) return false;
  if (!res.ok) return true;
  const intent = await res.json();
  return STRIPE_HAS_MONEY.has(String(intent?.status || ''));
}

// The PayPal journal turns to "processing" the moment a capture starts. "watch" and "returned" send the money back.
async function paypalMayHoldMoney(orderId: string, ctx: Ctx, signal: AbortSignal): Promise<boolean> {
  const res = await (ctx.fetchImpl || fetch)(
    `${ctx.supabaseUrl}/rest/v1/ovr_payment_events?stripe_event_id=eq.${encodeURIComponent(`op:paypal:${orderId}`)}&select=event_type&limit=1`,
    { headers: ctx.dbHeaders, signal }
  );
  if (!res.ok) return true;
  const rows = await res.json();
  return PAYPAL_HAS_MONEY.has(String((Array.isArray(rows) && rows[0]?.event_type) || ''));
}

async function mayHoldMoney(row: Row, ctx: Ctx, signal: AbortSignal): Promise<boolean> {
  const intentId = String(row.stripe_payment_intent_id || '');
  const orderId = String(row.paypal_order_id || '');
  if (!intentId && !orderId) return false;
  if (signal.aborted) return true;
  try {
    if (intentId && await stripeMayHoldMoney(intentId, ctx, signal)) return true;
    return Boolean(orderId) && await paypalMayHoldMoney(orderId, ctx, signal);
  } catch {
    return true;
  }
}

// One read of the guest's rows goes in, newest arrival first. Every unconfirmed row is asked about, twelve at a time
// inside one time budget. What the budget does not reach stays visible as processing.
export async function visibleStays(rows: unknown, ctx: Ctx): Promise<Row[]> {
  const all: Row[] = Array.isArray(rows) ? rows : [];
  const ask = all.filter((row) => kindOf(row) === 'ask');
  const held = new Set<Row>();
  const signal = AbortSignal.timeout(ctx.budgetMs ?? LOOKUP_BUDGET_MS);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(LOOKUPS_AT_ONCE, ask.length) }, async () => {
    while (next < ask.length) {
      const row = ask[next++];
      if (await mayHoldMoney(row, ctx, signal)) held.add(row);
    }
  }));
  return all
    .filter((row) => kindOf(row) === 'stay' || held.has(row))
    .map((row) => (held.has(row) ? { ...row, payment_status: 'processing', status: 'processing' } : row))
    .slice(0, STAYS_SHOWN);
}