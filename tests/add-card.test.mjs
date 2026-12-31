// Adding a card from the guest account page: Stripe saves it, nothing is charged,
// and no card number passes through our server or our page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const ID = 'og-guest-1';

async function addCard({ customer = null, late = null, recent = [], key = 'sk_test_x', stripeDown = false, me = {} } = {}) {
  const saved = { fetch: globalThis.fetch, Deno: globalThis.Deno };
  const calls = [];
  const row = { ogid_user_id: ID, stripe_customer_id: customer };
  let handler;
  const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'svc', STRIPE_SECRET_KEY: key };
  globalThis.Deno = { serve: (h) => { handler = h; }, env: { get: (k) => env[k] } };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u.endsWith('/auth/v1/user')) return init.headers.Authorization === 'Bearer guest' ? Response.json({ id: ID, email: 'guest@example.com', user_metadata: {} }) : new Response('{}', { status: 401 });
    if (u.endsWith('/oilgate-id/me')) return Response.json({ person: {}, emails: ['guest@example.com'], apps: [], ...me });
    const form = u.startsWith('https://api.stripe.com/') ? Object.fromEntries(new URLSearchParams(init.body)) : null;
    calls.push({ method, u, form, idem: init.headers?.['Idempotency-Key'] });
    if (form) {
      if (stripeDown) return new Response('{"error":{"message":"secret detail"}}', { status: 500 });
      if (u.endsWith('/v1/customers')) { if (late) row.stripe_customer_id = late; return Response.json({ id: 'cus_new' }); }
      if (u.includes('/v1/setup_intents?')) return Response.json({ data: recent });
      if (u.endsWith('/v1/setup_intents')) return Response.json({ id: 'seti_1', client_secret: 'seti_1_secret_x' });
    }
    if (u.startsWith('https://db.example/')) {
      if (method === 'PATCH') { assert.match(u, /stripe_customer_id=is\.null/); row.stripe_customer_id ||= JSON.parse(init.body).stripe_customer_id; }
      return Response.json([{ ...row }]);
    }
    throw new Error(`unexpected call ${method} ${u}`);
  };
  try {
    await import(`../supabase/functions/guest-profile/index.ts?card=${Math.random()}`);
    const ask = (token = 'guest', method = 'POST') => handler(new Request('https://fn.example/', {
      method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), origin: 'https://vacationrentals.oilgaterealty.com' }
    }));
    const res = await ask();
    return { status: res.status, body: await res.json(), calls, row, ask, stripe: calls.filter((c) => c.form), signedOut: (await ask('')).status, preflight: await ask('', 'OPTIONS') };
  } finally {
    Object.assign(globalThis, saved);
    if (!saved.Deno) delete globalThis.Deno;
  }
}

test('add card: a new guest gets one Stripe customer and a save that charges nothing', async () => {
  const r = await addCard();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { clientSecret: 'seti_1_secret_x' });
  assert.equal(r.row.stripe_customer_id, 'cus_new');
  const [customer, , intent] = r.stripe;
  assert.deepEqual(customer.form, { email: 'guest@example.com', 'metadata[ogid_user_id]': ID });
  assert.equal(customer.idem, `ovr-guest-customer-${ID}`);
  assert.deepEqual(intent.form, { customer: 'cus_new', 'payment_method_types[]': 'card', usage: 'on_session', 'metadata[ogid_user_id]': ID });
  assert.ok(!r.stripe.some((c) => /payment_intents|charges/.test(c.u)));
  assert.equal(r.signedOut, 401);
  assert.match(r.preflight.headers.get('access-control-allow-methods'), /POST/);
});

test('add card: a guest who paid before keeps the same Stripe customer', async () => {
  const r = await addCard({ customer: 'cus_old' });
  assert.ok(!r.stripe.some((c) => c.u.endsWith('/customers')));
  assert.equal(r.stripe.at(-1).form.customer, 'cus_old');
});

test('add card: a customer that checkout stored at the same moment wins', async () => {
  const r = await addCard({ late: 'cus_checkout' });
  assert.equal(r.row.stripe_customer_id, 'cus_checkout');
  assert.equal(r.stripe.at(-1).form.customer, 'cus_checkout');
});

test('add card: five tries an hour, so the page cannot be used to test stolen cards', async () => {
  const r = await addCard({ customer: 'cus_old', recent: Array(5).fill({}) });
  assert.equal(r.status, 429);
  assert.ok(!r.stripe.some((c) => c.method === 'POST'));
});

test('add card: owners are refused and Stripe trouble is said plainly', async () => {
  const owner = await addCard({ me: { apps: [{ slug: 'crew', level: 'owner' }] } });
  assert.equal(owner.status, 403);
  assert.deepEqual(owner.stripe, []);
  for (const r of [await addCard({ stripeDown: true }), await addCard({ key: '' })]) {
    assert.ok(r.status >= 500);
    assert.deepEqual(r.body, { error: 'Cards cannot be added right now. Please try again.' });
  }
});

test('saving a name never writes over the Stripe customer that a card was just saved to', () => {
  const src = fs.readFileSync(new URL('supabase/functions/guest-profile/index.ts', ROOT), 'utf8');
  const patch = src.slice(src.indexOf("req.method === 'PATCH'"), src.indexOf("req.method === 'POST'"));
  assert.doesNotMatch(patch.slice(0, patch.indexOf('if (!upsertRes.ok)')), /stripe_customer_id/);
});

test('add card: the page has no card number box of its own and tells Stripe checkout may show the card', () => {
  const js = fs.readFileSync(new URL('assets/account.js', ROOT), 'utf8');
  assert.match(js, /https:\/\/js\.stripe\.com\/v3\//);
  assert.match(js, /allow_redisplay: 'always'/);
  assert.match(js, /setupFutureUsage: 'on_session'/);
  assert.doesNotMatch(js, /cc-number|cardnumber|name="card/i);
});
