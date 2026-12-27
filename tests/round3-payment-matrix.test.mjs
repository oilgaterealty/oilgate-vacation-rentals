import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANONICAL_18_STAYS,
  buildLodgifyQuotePayload,
  addDaysIso
} from './fixtures/lodgify-quotes.mjs';
import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';
const NOW_ISO = '2027-01-10T12:00:00Z';

function makeEnv() {
  const map = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'srv_matrix_fake',
    STRIPE_SECRET_KEY: 'sk_test_matrix_fake',
    STRIPE_MODE: 'test',
    STRIPE_WEBHOOK_SECRET: 'whsec_matrix_fake',
    LODGIFY_API_KEY: 'ldg_matrix_fake',
    PAYPAL_CLIENT_ID: 'pp_matrix_id',
    PAYPAL_CLIENT_SECRET: 'pp_matrix_sec',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'ovr_matrix_signing_secret'
  };
  return (k) => map[k];
}

function makeLodgifyResponder(staysByKey, { unavailable = false, down = false } = {}) {
  return (url) => {
    const u = new URL(String(url));
    if (down) return new Response('lodgify down', { status: 503 });
    if (u.pathname.startsWith('/v2/availability/')) {
      const propId = Number(u.pathname.split('/').pop());
      const start = u.searchParams.get('start') || '';
      const end = u.searchParams.get('end') || '';
      return new Response(
        JSON.stringify([{ property_id: propId, periods: [{ start, end, available: unavailable ? 0 : 1 }] }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.pathname.startsWith('/v2/quote/')) {
      const propId = u.pathname.split('/').pop();
      const arrival = u.searchParams.get('arrival') || '';
      const departure = u.searchParams.get('departure') || '';
      const guests = Number(u.searchParams.get('roomTypes[0].People') || 2);
      const stay = staysByKey.get(`${propId}|${arrival}|${departure}|${guests}`);
      if (!stay) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify(buildLodgifyQuotePayload(stay)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return null;
  };
}

test('Matrix: all 54 core cells (3 homes x 6 stays x card/paypal/venmo) match exact canonical cents', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');

  const staysByKey = new Map();
  for (const s of CANONICAL_18_STAYS) {
    staysByKey.set(`${s.propertyId}|${s.arrival}|${s.departure}|${s.guests}`, s);
  }
  const env = makeEnv();
  const now = () => new Date(NOW_ISO);
  const rows = [];

  for (const stay of CANONICAL_18_STAYS) {
    const expectedTotal = stay.stayTotalCents + stay.depositCents;
    const lodgify = makeLodgifyResponder(staysByKey);

    // 1. Verify stay-quote
    const qRes = await handleStayQuote(
      new Request(
        `https://fake.local/stay-quote?propertyId=${stay.propertyId}&arrival=${stay.arrival}&departure=${stay.departure}&guests=${stay.guests}`
      ),
      { env, now, fetchImpl: async (url) => lodgify(url) || new Response('{}', { status: 404 }) }
    );
    assert.equal(qRes.status, 200);
    const qJson = await qRes.json();
    assert.equal(qJson.stayTotalCents, stay.stayTotalCents);
    assert.equal(qJson.depositAmountCents, stay.depositCents);
    assert.equal(qJson.totalCents, expectedTotal);

    // 2. CARD (create-payment-intent)
    {
      const db = createStrictFakeSupabase();
      let capturedStripeAmt = 0;
      const fetchImpl = async (url, init) => {
        const u = String(url);
        if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
        const ldg = lodgify(u);
        if (ldg) return ldg;
        if (u === 'https://api.stripe.com/v1/payment_intents' && init?.method === 'POST') {
          const f = new URLSearchParams(String(init.body || ''));
          capturedStripeAmt = Number(f.get('amount'));
          return new Response(
            JSON.stringify({ id: `pi_m_${stay.propertyId}_${stay.nights}`, client_secret: 'sec_fake', amount: capturedStripeAmt, currency: 'usd', status: 'requires_payment_method' }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected Stripe matrix fetch: ${u}`);
      };
      const res = await handleCreatePaymentIntent(
        new Request('https://fake.local/cpi', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            checkoutMode: 'stay_with_deposit',
            propertyId: stay.propertyId,
            arrival: stay.arrival,
            departure: stay.departure,
            guests: stay.guests,
            expectedTotalCents: expectedTotal
          })
        }),
        { env, now, fetchImpl }
      );
      assert.equal(res.status, 200);
      assert.equal(capturedStripeAmt, expectedTotal);
      assert.equal(db.tables.ovr_bookings[0].total_cents, expectedTotal);
      assert.equal(db.tables.ovr_security_deposits[0].deposit_amount_cents, stay.depositCents);
      rows.push(`${stay.propertyId} | ${stay.arrival} (${stay.nights}n) | card   | exp=${expectedTotal} (stay=${stay.stayTotalCents}+dep=${stay.depositCents}) | act=${capturedStripeAmt} | PASS`);
    }

    // 3. PAYPAL & VENMO (paypal-create-order + paypal-capture-order)
    for (const method of ['paypal', 'venmo']) {
      const db = createStrictFakeSupabase();
      const orders = new Map();
      let ppCapAmt = 0;
      let seq = 1;
      const fetchImpl = async (url, init) => {
        const u = String(url);
        if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
        const ldg = lodgify(u);
        if (ldg) return ldg;
        if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
        if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
          const b = JSON.parse(String(init.body));
          const ord = {
            id: `PP_${method.toUpperCase()}_${stay.propertyId}_${stay.nights}_${seq++}`,
            status: 'APPROVED',
            purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }]
          };
          orders.set(ord.id, ord);
          return new Response(JSON.stringify(ord), { status: 201 });
        }
        const getM = /\/v2\/checkout\/orders\/([^/]+)$/.exec(u);
        if (getM && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify(orders.get(decodeURIComponent(getM[1]))), { status: 200 });
        }
        const capM = /\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(u);
        if (capM && init?.method === 'POST') {
          const ord = orders.get(decodeURIComponent(capM[1]));
          const val = ord.purchase_units[0].amount.value;
          ppCapAmt = Math.round(Number(val) * 100);
          ord.status = 'COMPLETED';
          ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat@example.invalid' };
          ord.purchase_units[0].payments.captures = [{ id: `CAP_${ord.id}`, status: 'COMPLETED', amount: { currency_code: 'USD', value: val } }];
          return new Response(JSON.stringify(ord), { status: 201 });
        }
        if (u.includes('/v1/reservation/booking') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 990001 }), { status: 201 });
        }
        if (u.endsWith('/book')) return new Response(null, { status: 204 });
        throw new Error(`Unexpected ${method} matrix fetch: ${u}`);
      };

      const cr = await handlePaypalCreateOrder(
        new Request('https://fake.local/pp-create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'stay_with_deposit',
            propertyId: stay.propertyId,
            arrival: stay.arrival,
            departure: stay.departure,
            guests: stay.guests,
            fundingSource: method,
            expectedTotalCents: expectedTotal
          })
        }),
        { env, now, fetchImpl }
      );
      assert.equal(cr.status, 200);
      const { orderId } = await cr.json();

      const cap = await handlePaypalCaptureOrder(
        new Request('https://fake.local/pp-cap', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            orderId,
            mode: 'stay_with_deposit',
            propertyId: stay.propertyId,
            arrival: stay.arrival,
            departure: stay.departure,
            guests: stay.guests,
            fundingSource: method
          })
        }),
        { env, now, fetchImpl }
      );
      assert.equal(cap.status, 200);
      assert.equal(ppCapAmt, expectedTotal);
      assert.equal(db.tables.ovr_bookings[0].total_cents, expectedTotal);
      assert.equal(db.tables.ovr_security_deposits[0].deposit_amount_cents, stay.depositCents);
      rows.push(`${stay.propertyId} | ${stay.arrival} (${stay.nights}n) | ${method.padEnd(6)} | exp=${expectedTotal} (stay=${stay.stayTotalCents}+dep=${stay.depositCents}) | act=${ppCapAmt} | PASS`);
    }
  }

  assert.equal(rows.length, 54);
  console.log('\n=== 54-CELL PAYMENT MATRIX ===\n' + rows.join('\n'));
});

test('Matrix edge cases: past, taken, >6 guests, >30 nights, >90 nights, Lodgify down, 1-cent mismatch', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const env = makeEnv();
  const now = () => new Date(NOW_ISO);

  const staysByKey = new Map();
  // 45-night stay priced per Lodgify
  const stay45 = {
    propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: addDaysIso('2027-02-01', 45),
    nights: 45, guests: 2, roomRateCents: 562500, discountCents: -270000, discountName: 'Monthly discount',
    taxCents: 35831, stayTotalCents: 328331, depositCents: 100000
  };
  staysByKey.set(`${stay45.propertyId}|${stay45.arrival}|${stay45.departure}|2`, stay45);
  const baseStay = CANONICAL_18_STAYS[0];
  staysByKey.set(`${baseStay.propertyId}|${baseStay.arrival}|${baseStay.departure}|2`, baseStay);

  const okFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return createStrictFakeSupabase().handleRequest(url, init);
    return makeLodgifyResponder(staysByKey)(u) || new Response('{}', { status: 404 });
  };
  const takenFetch = async (url) => makeLodgifyResponder(staysByKey, { unavailable: true })(url);
  const downFetch = async (url) => makeLodgifyResponder(staysByKey, { down: true })(url);

  // Past dates refused
  const rPast = await handleStayQuote(new Request('https://fake.local/sq?propertyId=603326&arrival=2026-01-01&departure=2026-01-04&guests=2'), { env, now, fetchImpl: okFetch });
  assert.equal(rPast.status, 400);

  // Taken dates refused
  const rTaken = await handleStayQuote(new Request('https://fake.local/sq?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2'), { env, now, fetchImpl: takenFetch });
  assert.equal(rTaken.status, 409);

  // >6 guests refused
  const rGuests = await handleStayQuote(new Request('https://fake.local/sq?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=7'), { env, now, fetchImpl: okFetch });
  assert.equal(rGuests.status, 400);

  // >30 nights (45n) priced per Lodgify + $1,000 monthly deposit
  const r45 = await handleStayQuote(new Request(`https://fake.local/sq?propertyId=603326&arrival=2027-02-01&departure=${stay45.departure}&guests=2`), { env, now, fetchImpl: okFetch });
  assert.equal(r45.status, 200);
  const j45 = await r45.json();
  assert.equal(j45.stayTotalCents, 328331);
  assert.equal(j45.depositAmountCents, 100000);
  assert.equal(j45.totalCents, 428331);

  // >90 nights explicit: stay and deposit-only refused (400 invalid_nights, Round 5A Item 13);
  // 30n deposit-only gets $1,000 monthly_stay tier
  const dep95 = addDaysIso('2027-02-01', 95);
  const r95Stay = await handleStayQuote(new Request(`https://fake.local/sq?propertyId=603326&arrival=2027-02-01&departure=${dep95}&guests=2`), { env, now, fetchImpl: okFetch });
  assert.equal(r95Stay.status, 400);
  const r95Dep = await handleStayQuote(new Request(`https://fake.local/sq?mode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=${dep95}`), { env, now, fetchImpl: okFetch });
  assert.equal(r95Dep.status, 400);
  assert.equal((await r95Dep.json()).code, 'invalid_nights');
  const dep30 = addDaysIso('2027-02-01', 30);
  const r30Dep = await handleStayQuote(new Request(`https://fake.local/sq?mode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=${dep30}`), { env, now, fetchImpl: okFetch });
  assert.equal(r30Dep.status, 200);
  assert.equal((await r30Dep.json()).depositAmountCents, 100000);

  // Lodgify unreachable -> fails closed (5xx), zero price returned
  const rDown = await handleStayQuote(new Request('https://fake.local/sq?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2'), { env, now, fetchImpl: downFetch });
  assert.ok(rDown.status >= 500);
  const jDown = await rDown.json();
  assert.equal(jDown.quote, undefined);

  // Wrong expectedTotalCents off by 1 cent -> 409 price_changed, zero PI created
  let stripeCalled = 0;
  const rOffBy1 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: baseStay.propertyId,
        arrival: baseStay.arrival,
        departure: baseStay.departure,
        guests: baseStay.guests,
        expectedTotalCents: baseStay.stayTotalCents + baseStay.depositCents - 1
      })
    }),
    {
      env,
      now,
      fetchImpl: async (url, init) => {
        if (String(url).includes('/v1/payment_intents')) { stripeCalled += 1; return new Response('{}', { status: 200 }); }
        return okFetch(url, init);
      }
    }
  );
  assert.equal(rOffBy1.status, 409);
  assert.equal(stripeCalled, 0);
  console.log('=== EDGE CASES: past(400), taken(409), >6g(400), 45n(428331/PASS), >90n stay(400)/dep(100000), down(5xx), -1c(409) ===');
});
