import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';
const SERVICE_KEY = 'fake-service-role-key';
const STRIPE_SECRET = 'sk_test_fake_round5a';
const LODGIFY_KEY = 'ldg_fake_round5a';
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';

function makeEnv(overrides = {}) {
  const vars = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_MODE: 'test',
    PAYPAL_CLIENT_ID: 'pp_fake_id',
    PAYPAL_CLIENT_SECRET: 'pp_fake_secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'sign_fake_r5a',
    LODGIFY_API_KEY: LODGIFY_KEY,
    ...overrides
  };
  return (k) => vars[k];
}

function makeQuoteResponse(propertyId, arrival, departure, guests, roomTypeId, roomRate, tax, fees = 0) {
  const gross = Number((roomRate + tax + fees).toFixed(2));
  const priceTypes = [{ type: 0, subtotal: roomRate, prices: [{ amount: roomRate }] }];
  if (fees > 0) priceTypes.push({ type: 2, subtotal: fees, prices: [{ amount: fees }] });
  priceTypes.push({ type: 4, subtotal: tax, prices: [{ amount: tax }] });
  return new Response(JSON.stringify([{
    property_id: Number(propertyId),
    date_arrival: arrival,
    date_departure: departure,
    currency_code: 'USD',
    amount_gross: gross,
    room_types: [{ room_type_id: roomTypeId, people: guests, price_types: priceTypes }]
  }]), { status: 200 });
}

function makeAvailResponse(propertyId, arrival, departure) {
  const endDt = new Date(Date.parse(`${departure}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  return new Response(JSON.stringify([{
    property_id: Number(propertyId),
    periods: [{ start: arrival, end: endDt, available: 1 }]
  }]), { status: 200 });
}

// ============================================================================
// Item 13: Server-only autoRefundDelayHours + deposit-only date bounds
// ============================================================================

test('Item 13: create-payment-intent ignores browser autoRefundDelayHours and uses env or 48h', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const db = createStrictFakeSupabase();
  let lastPiBody = '';

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      lastPiBody = String(init.body || '');
      return new Response(JSON.stringify({ id: 'pi_13_def', client_secret: 'cs_13_def' }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  // Default (no env): browser passes autoRefundDelayHours: 1 -> must be ignored, 48h used!
  const r1 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        guests: 2,
        expectedTotalCents: 52094,
        autoRefundDelayHours: 1,
        auto_refund_delay_hours: 1,
        guestName: 'Delay Test',
        guestEmail: 'delay@example.invalid',
        attemptKey: 'att-item13-def'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.autoRefundDelayHours, 48, 'browser autoRefundDelayHours=1 must be ignored; default is 48h');
  assert.equal(j1.autoRefundAt, '2027-02-06T16:00:00.000Z');
  assert.ok(lastPiBody.includes('metadata%5Bauto_refund_delay_hours%5D=48'));
  assert.equal(db.tables.ovr_bookings[0].auto_refund_at, '2027-02-06T16:00:00.000Z');

  // With env OVR_AUTO_REFUND_DELAY_HOURS=72: browser passes 1 -> must use 72!
  const db2 = createStrictFakeSupabase();
  const fetchImpl2 = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db2.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'pi_13_env', client_secret: 'cs_13_env' }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const r2 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        guests: 2,
        expectedTotalCents: 52094,
        autoRefundDelayHours: 1,
        guestName: 'Delay Test',
        guestEmail: 'delay@example.invalid',
        attemptKey: 'att-item13-env'
      })
    }),
    { env: makeEnv({ OVR_AUTO_REFUND_DELAY_HOURS: '72' }), now, fetchImpl: fetchImpl2 }
  );
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.autoRefundDelayHours, 72);
  assert.equal(j2.autoRefundAt, '2027-02-07T16:00:00.000Z');
});

test('Item 13: paypal-create-order and paypal-capture-order ignore browser autoRefundDelayHours and use env or 48h', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const db = createStrictFakeSupabase();
  const orders = new Map();

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-ITEM13-ORD', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      orders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-ITEM13-ORD') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(orders.get('PP-ITEM13-ORD')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-ITEM13-ORD/capture') && init?.method === 'POST') {
      const ord = orders.get('PP-ITEM13-ORD');
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-13', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }];
      ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat@example.invalid' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking')) return new Response('81001', { status: 200 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${u}`);
  };

  const env72 = makeEnv({ OVR_AUTO_REFUND_DELAY_HOURS: '72' });
  const cRes = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        guests: 2,
        expectedTotalCents: 52094,
        autoRefundDelayHours: 1,
        auto_refund_delay_hours: 1
      })
    }),
    { env: env72, now, fetchImpl }
  );
  assert.equal(cRes.status, 200);
  const { orderId } = await cRes.json();
  assert.equal(db.tables.ovr_bookings[0].auto_refund_at, '2027-02-07T16:00:00.000Z');
  assert.equal(db.tables.ovr_security_deposits[0].auto_refund_at, '2027-02-07T16:00:00.000Z');

  // Capture with missing pending rows should also use env 72h, not browser 1h
  const dbCap = createStrictFakeSupabase();
  const fetchCap = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return dbCap.handleRequest(url, init);
    return fetchImpl(url, init);
  };
  // Seed only op:paypal so capture path creates row
  dbCap.tables.ovr_payment_events.push(...db.tables.ovr_payment_events.filter((e) => e.stripe_event_id === `op:paypal:${orderId}`));
  const capRes = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId,
        mode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        guests: 2,
        autoRefundDelayHours: 1,
        guestName: 'Pat Guest',
        guestEmail: 'pat@example.invalid'
      })
    }),
    { env: env72, now, fetchImpl: fetchCap }
  );
  assert.equal(capRes.status, 200);
  assert.equal(dbCap.tables.ovr_bookings[0].auto_refund_at, '2027-02-07T16:00:00.000Z');
  assert.equal(dbCap.tables.ovr_security_deposits[0].auto_refund_at, '2027-02-07T16:00:00.000Z');
});

test('Item 13: deposit-only refuses past checkout date and >90 nights across stay-quote, card, and PayPal while keeping missing arrival & 30 nights', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z'); // Akron date 2027-01-10
  const db = createStrictFakeSupabase();
  let providerCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    providerCalls += 1;
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders')) return new Response(JSON.stringify({ id: 'PP-DEP-OK', status: 'CREATED' }), { status: 201 });
    if (u.endsWith('/v1/payment_intents')) return new Response(JSON.stringify({ id: 'pi_dep_ok', client_secret: 'cs_dep_ok' }), { status: 200 });
    throw new Error(`Unexpected: ${u}`);
  };

  // Past checkout date (2027-01-09 < 2027-01-10)
  const sqPast = await handleStayQuote(
    new Request('https://fake.local/sq?mode=security_deposit_only&propertyId=603326&departure=2027-01-09'),
    { env: makeEnv(), now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(sqPast.status, 400);
  assert.equal((await sqPast.json()).code, 'past_checkout_date');

  const cpiPast = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'security_deposit_only', propertyId: '603326', lodgifyReservationId: 'RES-P', departure: '2027-01-09', expectedTotalCents: 10000 })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(cpiPast.status, 400);
  assert.equal((await cpiPast.json()).code, 'past_checkout_date');

  const ppPast = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'security_deposit_only', propertyId: '603326', lodgifyReservationId: 'RES-P', departure: '2027-01-09', expectedTotalCents: 10000 })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(ppPast.status, 400);
  assert.equal((await ppPast.json()).code, 'past_checkout_date');

  // >90 nights (95 nights: 2027-02-01..2027-05-07)
  const sq95 = await handleStayQuote(
    new Request('https://fake.local/sq?mode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=2027-05-07'),
    { env: makeEnv(), now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(sq95.status, 400);
  assert.equal((await sq95.json()).code, 'invalid_nights');

  const cpi95 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'security_deposit_only', propertyId: '603326', lodgifyReservationId: 'RES-95', arrival: '2027-02-01', departure: '2027-05-07', expectedTotalCents: 100000 })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(cpi95.status, 400);
  assert.equal((await cpi95.json()).code, 'invalid_nights');

  const pp95 = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'security_deposit_only', propertyId: '603326', lodgifyReservationId: 'RES-95', arrival: '2027-02-01', departure: '2027-05-07', expectedTotalCents: 100000 })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(pp95.status, 400);
  assert.equal((await pp95.json()).code, 'invalid_nights');
  assert.equal(providerCalls, 0);

  // Missing arrival with future departure still works ($100)
  const sqNoArr = await handleStayQuote(
    new Request('https://fake.local/sq?mode=security_deposit_only&propertyId=603326&departure=2027-02-10'),
    { env: makeEnv(), now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(sqNoArr.status, 200);
  assert.equal((await sqNoArr.json()).depositAmountCents, 10000);

  // 30 nights still works ($1,000)
  const sq30 = await handleStayQuote(
    new Request('https://fake.local/sq?mode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=2027-03-03'),
    { env: makeEnv(), now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(sq30.status, 200);
  assert.equal((await sq30.json()).depositAmountCents, 100000);
});
