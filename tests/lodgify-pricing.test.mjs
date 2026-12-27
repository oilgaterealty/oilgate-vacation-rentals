import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_18_STAYS,
  BOUNDARY_STAYS,
  buildAllStaysMap,
  buildLodgifyQuotePayload,
  createJsonResponse,
  stayKey
} from './fixtures/lodgify-quotes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const FIXED_NOW = new Date('2026-12-27T04:00:00Z'); // 2026-12-26 23:00 EST in Akron (America/New_York)
const TEST_ENV = {
  STRIPE_SECRET_KEY: 'sk_test_fake_local_only_000000000000',
  STRIPE_MODE: 'test',
  LODGIFY_API_KEY: 'fake-lodgify-key-local-only',
  PAYPAL_CLIENT_ID: 'fake-paypal-client-id',
  PAYPAL_CLIENT_SECRET: 'fake-paypal-client-secret-local-only',
  PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
  SUPABASE_URL: 'https://fake-supabase.local',
  SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-local-only',
  OVR_TAX_RATE: '0.1225'
};

function makeEnvGetter(overrides = {}) {
  const merged = { ...TEST_ENV, ...overrides };
  return (key) => merged[key];
}

function makeFakeBackendFetch({
  staysMap = buildAllStaysMap(),
  unavailableKeys = new Set(),
  loyaltyBalance = 0,
  quoteOverride = null,
  availabilityOverride = null,
  depositTiers = null
} = {}) {
  const calls = {
    lodgifyAvailability: [],
    lodgifyQuote: [],
    lodgifyCreateBooking: [],
    lodgifyBookConfirm: [],
    stripePaymentIntents: [],
    paypalCreateOrder: [],
    paypalGetOrder: [],
    paypalCaptureOrder: [],
    dbBookingsInsert: [],
    dbDepositsInsert: []
  };
  const paypalOrders = new Map();
  const dbBookings = new Map(); // orderId -> row
  const dbPaymentEvents = new Map(); // stripe_event_id -> row
  let ppOrderSeq = 1;
  let bookingSeq = 1;

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();

    // Lodgify Availability
    if (u.hostname === 'api.lodgify.com' && u.pathname.startsWith('/v2/availability/')) {
      const propertyId = u.pathname.split('/').pop();
      const start = u.searchParams.get('start') || '';
      const end = u.searchParams.get('end') || '';
      calls.lodgifyAvailability.push({ propertyId, start, end });
      if (availabilityOverride) return availabilityOverride({ url: u, init, propertyId, start, end });
      const blocked = unavailableKeys.has(`${propertyId}|${start}`);
      return createJsonResponse([{ property_id: Number(propertyId), periods: [{ start, end, available: blocked ? 0 : 1 }] }]);
    }

    // Lodgify Quote
    if (u.hostname === 'api.lodgify.com' && u.pathname.startsWith('/v2/quote/')) {
      const propertyId = u.pathname.split('/').pop();
      const arrival = u.searchParams.get('arrival') || '';
      const departure = u.searchParams.get('departure') || '';
      const guests = Number(u.searchParams.get('roomTypes[0].People') || 2);
      const roomTypeId = Number(u.searchParams.get('roomTypes[0].Id') || 0);
      calls.lodgifyQuote.push({ propertyId, arrival, departure, guests, roomTypeId });
      if (quoteOverride) return quoteOverride({ url: u, init, propertyId, arrival, departure, guests, roomTypeId });
      const stay = staysMap.get(stayKey(propertyId, arrival, departure, guests));
      if (!stay) return createJsonResponse([], 200);
      return createJsonResponse(buildLodgifyQuotePayload(stay));
    }

    // Lodgify Create Booking
    if (u.hostname === 'api.lodgify.com' && u.pathname === '/v1/reservation/booking' && method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      calls.lodgifyCreateBooking.push(body);
      return createJsonResponse({ id: 900000 + calls.lodgifyCreateBooking.length }, 201);
    }

    // Lodgify Confirm Booking
    if (u.hostname === 'api.lodgify.com' && u.pathname.endsWith('/book') && method === 'PUT') {
      calls.lodgifyBookConfirm.push(u.pathname);
      return new Response(null, { status: 204 });
    }

    // Oilgate ID Auth
    if (u.hostname === 'qapbcjvcslablonfpuyd.supabase.co' && u.pathname === '/auth/v1/user') {
      const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
      if (auth === 'Bearer fake-ogid-token') {
        return createJsonResponse({ id: 'og-user-1', email: 'guest@example.com', user_metadata: { full_name: 'Jane Guest' } });
      }
      return createJsonResponse({ error: 'unauthorized' }, 401);
    }

    // Stripe PaymentIntent
    if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/payment_intents' && method === 'POST') {
      const params = new URLSearchParams(String(init.body || ''));
      const amount = Number(params.get('amount'));
      calls.stripePaymentIntents.push({ amount, params, status: 'requires_payment_method' });
      return createJsonResponse({ id: `pi_fake_${calls.stripePaymentIntents.length}`, client_secret: `pi_fake_secret_${calls.stripePaymentIntents.length}`, amount });
    }

    const intent = u.pathname.match(/^\/v1\/payment_intents\/(pi_fake_(\d+))(\/cancel)?$/);
    if (u.hostname === 'api.stripe.com' && intent) {
      const pi = calls.stripePaymentIntents[Number(intent[2]) - 1];
      if (!pi) return createJsonResponse({}, 404);
      if (intent[3] && method === 'POST' && pi.status === 'requires_payment_method') pi.status = 'canceled';
      return createJsonResponse({ id: intent[1], status: pi.status });
    }

    if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/customers') {
      return createJsonResponse(method === 'POST' ? { id: 'cus_fake_1' } : { data: [{ id: 'cus_fake_1' }] });
    }

    if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/customer_sessions') {
      return createJsonResponse({ client_secret: 'cuss_fake_1' });
    }

    // PayPal OAuth
    if (u.hostname === 'api-m.sandbox.paypal.com' && u.pathname === '/v1/oauth2/token' && method === 'POST') {
      return createJsonResponse({ access_token: 'pp_fake_token' });
    }

    // PayPal Create Order
    if (u.hostname === 'api-m.sandbox.paypal.com' && u.pathname === '/v2/checkout/orders' && method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      const orderId = `PPORDER${String(ppOrderSeq++).padStart(4, '0')}`;
      const pu = body.purchase_units?.[0] || {};
      const order = {
        id: orderId,
        status: 'APPROVED',
        purchase_units: [{
          description: pu.description,
          custom_id: pu.custom_id,
          amount: pu.amount,
          payments: { captures: [] }
        }]
      };
      paypalOrders.set(orderId, order);
      calls.paypalCreateOrder.push({ orderId, body });
      return createJsonResponse(order, 201);
    }

    // PayPal Get Order
    const ppGetMatch = u.hostname === 'api-m.sandbox.paypal.com' && /^\/v2\/checkout\/orders\/([^/]+)$/.exec(u.pathname);
    if (ppGetMatch && method === 'GET') {
      const orderId = decodeURIComponent(ppGetMatch[1]);
      calls.paypalGetOrder.push(orderId);
      const order = paypalOrders.get(orderId);
      if (!order) return createJsonResponse({ error: 'not found' }, 404);
      return createJsonResponse(structuredClone(order));
    }

    // PayPal Capture Order
    const ppCapMatch = u.hostname === 'api-m.sandbox.paypal.com' && /^\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(u.pathname);
    if (ppCapMatch && method === 'POST') {
      const orderId = decodeURIComponent(ppCapMatch[1]);
      calls.paypalCaptureOrder.push(orderId);
      const order = paypalOrders.get(orderId);
      if (!order) return createJsonResponse({ error: 'not found' }, 404);
      const pu = order.purchase_units[0];
      order.status = 'COMPLETED';
      order.payer = { name: { given_name: 'Jane', surname: 'Guest' }, email_address: 'jane@example.com' };
      pu.payments = { captures: [{ id: `CAP-${orderId}`, amount: pu.amount, status: 'COMPLETED' }] };
      return createJsonResponse(structuredClone(order));
    }

    // Fake Supabase REST
    if (u.hostname === 'fake-supabase.local') {
      if (u.pathname === '/rest/v1/ovr_deposit_policy_tiers') {
        return createJsonResponse(depositTiers || [
          { tier_code: 'short_stay', min_nights: 1, max_nights: 6, deposit_cents: 10000, label: '1\u20136 nights', description: '$100 refundable security deposit', active: true },
          { tier_code: 'weekly_stay', min_nights: 7, max_nights: 27, deposit_cents: 50000, label: '7\u201327 nights', description: '$500 refundable security deposit', active: true },
          { tier_code: 'monthly_stay', min_nights: 28, max_nights: null, deposit_cents: 100000, label: '28+ nights', description: '$1,000 refundable security deposit', active: true }
        ]);
      }
      if (u.pathname === '/rest/v1/ovr_loyalty_accounts' && method === 'GET') {
        return createJsonResponse(loyaltyBalance > 0 ? [{ points_balance: loyaltyBalance }] : []);
      }
      if (u.pathname === '/rest/v1/ovr_loyalty_accounts' && method === 'PATCH') {
        const patch = JSON.parse(String(init.body || '{}'));
        return createJsonResponse([{ points_balance: Number(patch.points_balance ?? 0) }]);
      }
      if (u.pathname === '/rest/v1/ovr_loyalty_ledger') {
        return createJsonResponse([{ id: 'led-fake-1' }], method === 'POST' ? 201 : 200);
      }
      if (u.pathname === '/rest/v1/guest_payment_profiles') {
        return createJsonResponse([]);
      }
      if (u.pathname === '/rest/v1/ovr_bookings' && method === 'GET') {
        const orderEq = u.searchParams.get('paypal_order_id');
        if (orderEq && orderEq.startsWith('eq.')) {
          const oid = orderEq.slice(3);
          const row = dbBookings.get(oid);
          return createJsonResponse(row ? [row] : []);
        }
        return createJsonResponse([]);
      }
      if (u.pathname === '/rest/v1/ovr_bookings' && method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        const row = { id: `bk-${bookingSeq++}`, ...body };
        calls.dbBookingsInsert.push(row);
        if (row.paypal_order_id) dbBookings.set(row.paypal_order_id, row);
        return createJsonResponse([row], 201);
      }
      if (u.pathname === '/rest/v1/ovr_payment_events' && method === 'GET') {
        const keyEq = u.searchParams.get('stripe_event_id');
        if (keyEq && keyEq.startsWith('eq.')) {
          const row = dbPaymentEvents.get(keyEq.slice(3));
          return createJsonResponse(row ? [row] : []);
        }
        const group = u.searchParams.get('charge_id');
        return createJsonResponse([...dbPaymentEvents.values()].filter(row => !group || group === 'eq.' + row.charge_id));
      }
      if (u.pathname === '/rest/v1/ovr_payment_events' && method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        if (dbPaymentEvents.has(body.stripe_event_id)) {
          return createJsonResponse({ code: '23505', message: 'duplicate key' }, 409);
        }
        const row = { id: `ev-${dbPaymentEvents.size + 1}`, received_at: new Date().toISOString(), ...body };
        dbPaymentEvents.set(body.stripe_event_id, row);
        return createJsonResponse([row], 201);
      }
      if (u.pathname === '/rest/v1/ovr_payment_events' && method === 'PATCH') {
        const keyEq = u.searchParams.get('stripe_event_id');
        const patch = JSON.parse(String(init.body || '{}'));
        const row = keyEq && keyEq.startsWith('eq.') ? dbPaymentEvents.get(keyEq.slice(3)) : null;
        if (!row) return createJsonResponse([]);
        Object.assign(row, patch);
        return createJsonResponse([row]);
      }
      if (u.pathname === '/rest/v1/ovr_bookings' && method === 'PATCH') {
        const idEq = u.searchParams.get('id');
        const patch = JSON.parse(String(init.body || '{}'));
        const updated = [];
        if (idEq && idEq.startsWith('eq.')) {
          const targetId = idEq.slice(3);
          for (const row of dbBookings.values()) {
            if (row.id === targetId) {
              Object.assign(row, patch);
              updated.push(row);
            }
          }
        }
        return createJsonResponse(updated);
      }
      if (u.pathname === '/rest/v1/ovr_security_deposits' && method === 'PATCH') {
        const idEq = u.searchParams.get('id');
        const patch = JSON.parse(String(init.body || '{}'));
        const updated = [];
        if (idEq && idEq.startsWith('eq.')) {
          const targetId = idEq.slice(3);
          for (const row of calls.dbDepositsInsert) {
            if (row.id === targetId) {
              Object.assign(row, patch);
              updated.push(row);
            }
          }
        }
        return createJsonResponse(updated);
      }
      if (u.pathname === '/rest/v1/ovr_security_deposits' && method === 'GET') {
        const piEq = u.searchParams.get('deposit_payment_intent_id');
        if (piEq && piEq.startsWith('eq.')) {
          const targetPi = piEq.slice(3);
          const match = calls.dbDepositsInsert.find((d) => d.deposit_payment_intent_id === targetPi);
          return createJsonResponse(match ? [match] : []);
        }
        const reservation = u.searchParams.get('lodgify_reservation_id');
        if (reservation) {
          const status = u.searchParams.get('deposit_status');
          return createJsonResponse(calls.dbDepositsInsert.filter(d =>
            reservation === 'eq.' + d.lodgify_reservation_id &&
            u.searchParams.get('property_id') === 'eq.' + d.property_id &&
            (!status || status.slice(4, -1).split(',').includes(d.deposit_status))));
        }
        return createJsonResponse([]);
      }
      if (u.pathname === '/rest/v1/ovr_security_deposits' && method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        const row = { id: `dep-${calls.dbDepositsInsert.length + 1}`, ...body };
        calls.dbDepositsInsert.push(row);
        return createJsonResponse([row], 201);
      }
    }

    throw new Error(`Unexpected URL in fake backend fetch: ${method} ${u.toString()}`);
  };

  return { fetchImpl, calls, paypalOrders, dbBookings };
}

test('1. All 18 Lodgify totals match identically across stay-quote, page calculateStayQuote, Stripe, PayPal, and Venmo', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { calculateStayQuote } = await import('../payments/payments-core.js');

  for (const stay of CANONICAL_18_STAYS) {
    const backend = makeFakeBackendFetch();
    const deps = { fetchImpl: backend.fetchImpl, env: makeEnvGetter(), now: () => FIXED_NOW, bypassRateLimit: true, bypassCache: true };
    const expectedTotalWithDeposit = stay.stayTotalCents + stay.depositCents;

    // 1. Read-only stay-quote
    const sqReq = new Request(
      `https://fake.local/stay-quote?propertyId=${stay.propertyId}&arrival=${stay.arrival}&departure=${stay.departure}&guests=${stay.guests}`,
      { method: 'GET', headers: { Origin: 'https://vacationrentals.oilgaterealty.com' } }
    );
    const sqRes = await handleStayQuote(sqReq, deps);
    assert.equal(sqRes.status, 200, `stay-quote failed for ${stay.propertyId} ${stay.arrival} ${stay.nights}n`);
    const sqJson = await sqRes.json();
    assert.equal(sqJson.stayTotalCents, stay.stayTotalCents);
    assert.equal(sqJson.roomRateCents, stay.roomRateCents);
    assert.equal(sqJson.discountCents, stay.discountCents);
    assert.equal(sqJson.taxCents, stay.taxCents);
    assert.equal(sqJson.depositAmountCents, stay.depositCents);
    assert.equal(sqJson.totalCents, expectedTotalWithDeposit);

    // 2. Page calculateStayQuote (using serverQuote)
    const pageQuote = calculateStayQuote({
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: stay.guests,
      includeDeposit: true,
      serverQuote: sqJson,
      now: FIXED_NOW
    });
    assert.equal(pageQuote.ok, true);
    assert.equal(pageQuote.stayTotalCents, stay.stayTotalCents);
    assert.equal(pageQuote.depositAmountCents, stay.depositCents);
    assert.equal(pageQuote.totalCents, expectedTotalWithDeposit);

    // 3. Stripe card (create-payment-intent)
    const piReq = new Request('https://fake.local/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: stay.propertyId,
        arrival: stay.arrival,
        departure: stay.departure,
        guests: stay.guests,
        guestName: 'Jane Guest',
        guestEmail: 'jane@example.com',
        guestPhone: '3305550199',
        expectedTotalCents: expectedTotalWithDeposit
      })
    });
    const piRes = await handleCreatePaymentIntent(piReq, deps);
    assert.equal(piRes.status, 200);
    const piJson = await piRes.json();
    assert.equal(piJson.quote.stayTotalCents, stay.stayTotalCents);
    assert.equal(piJson.quote.totalCents, expectedTotalWithDeposit);
    assert.equal(backend.calls.stripePaymentIntents.at(-1).amount, expectedTotalWithDeposit);

    // 4. PayPal create + capture
    const ppCreateRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: stay.propertyId,
        arrival: stay.arrival,
        departure: stay.departure,
        guests: stay.guests,
        fundingSource: 'paypal',
        expectedTotalCents: expectedTotalWithDeposit
      })
    }), deps);
    assert.equal(ppCreateRes.status, 200);
    const ppCreateJson = await ppCreateRes.json();
    assert.equal(ppCreateJson.quote.totalCents, expectedTotalWithDeposit);
    const ppOrder = backend.paypalOrders.get(ppCreateJson.orderId);
    assert.equal(ppOrder.purchase_units[0].amount.value, (expectedTotalWithDeposit / 100).toFixed(2));

    const ppCapRes = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        orderId: ppCreateJson.orderId,
        mode: 'stay_with_deposit',
        propertyId: stay.propertyId,
        arrival: stay.arrival,
        departure: stay.departure,
        guests: stay.guests,
        guestName: 'Jane Guest',
        guestEmail: 'jane@example.com',
        guestPhone: '3305550199',
        fundingSource: 'paypal'
      })
    }), deps);
    assert.equal(ppCapRes.status, 200);
    const ppCapJson = await ppCapRes.json();
    assert.equal(ppCapJson.totalCents, expectedTotalWithDeposit);

    // 5. Venmo create + capture
    const vmCreateRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: stay.propertyId,
        arrival: stay.arrival,
        departure: stay.departure,
        guests: stay.guests,
        fundingSource: 'venmo',
        expectedTotalCents: expectedTotalWithDeposit
      })
    }), deps);
    assert.equal(vmCreateRes.status, 200);
    const vmCreateJson = await vmCreateRes.json();
    assert.equal(vmCreateJson.quote.totalCents, expectedTotalWithDeposit);

    const vmCapRes = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        orderId: vmCreateJson.orderId,
        mode: 'stay_with_deposit',
        propertyId: stay.propertyId,
        arrival: stay.arrival,
        departure: stay.departure,
        guests: stay.guests,
        guestName: 'Jane Guest',
        guestEmail: 'jane@example.com',
        guestPhone: '3305550199',
        fundingSource: 'venmo'
      })
    }), deps);
    assert.equal(vmCapRes.status, 200);
    const vmCapJson = await vmCapRes.json();
    assert.equal(vmCapJson.totalCents, expectedTotalWithDeposit);
  }
});

test('2. Discount boundaries (6 vs 7n, 27 vs 28n), rate-change crossing, and busy dates', async () => {
  const { fetchLodgifyStayPrice } = await import('../supabase/functions/_shared/stay-price.ts');
  const backend = makeFakeBackendFetch();
  const opts = (s) => ({
    propertyId: s.propertyId,
    arrival: s.arrival,
    departure: s.departure,
    guests: s.guests,
    apiKey: TEST_ENV.LODGIFY_API_KEY,
    fetchImpl: backend.fetchImpl,
    now: FIXED_NOW
  });

  const q6 = await fetchLodgifyStayPrice(opts(BOUNDARY_STAYS.sixNights));
  assert.equal(q6.ok, true);
  assert.equal(q6.discountCents, 0);
  assert.equal(q6.stayTotalCents, 84188);

  const q7 = await fetchLodgifyStayPrice(opts(BOUNDARY_STAYS.sevenNights));
  assert.equal(q7.ok, true);
  assert.equal(q7.discountCents, -17500);
  assert.equal(q7.discountName, 'Weekly discount');
  assert.equal(q7.stayTotalCents, 78575);

  const q27 = await fetchLodgifyStayPrice(opts(BOUNDARY_STAYS.twentySevenNights));
  assert.equal(q27.ok, true);
  assert.equal(q27.discountCents, -67500);
  assert.equal(q27.stayTotalCents, 303075);

  const q28 = await fetchLodgifyStayPrice(opts(BOUNDARY_STAYS.twentyEightNights));
  assert.equal(q28.ok, true);
  assert.equal(q28.discountCents, -168000);
  assert.equal(q28.discountName, 'Monthly discount');
  assert.equal(q28.stayTotalCents, 204295);

  const qCross = await fetchLodgifyStayPrice(opts(BOUNDARY_STAYS.rateChangeCrossing));
  assert.equal(qCross.ok, true);
  assert.equal(qCross.roomRateCents, 67000);
  assert.equal(qCross.taxCents, 8208);
  assert.equal(qCross.stayTotalCents, 75208);

  const qBusy = await fetchLodgifyStayPrice(opts(BOUNDARY_STAYS.busyDateStay));
  assert.equal(qBusy.ok, true);
  assert.equal(qBusy.roomRateCents, 99000);
  assert.equal(qBusy.stayTotalCents, 111128);
});

test('3. Past date in Akron time, reversed dates, invalid guests, unavailable dates, and bad URL params', async () => {
  const { getAkronTodayIso, validateStayParams } = await import('../supabase/functions/_shared/stay-price.ts');
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { calculateStayQuote, parseCheckoutUrlMode } = await import('../payments/payments-core.js');

  // At 2026-12-27T04:00:00Z it is 2026-12-26 23:00 EST in Akron!
  assert.equal(getAkronTodayIso(FIXED_NOW), '2026-12-26');
  assert.equal(validateStayParams({ propertyId: '603326', arrival: '2026-12-26', departure: '2026-12-28', guests: 2, now: FIXED_NOW }).ok, true);
  assert.equal(validateStayParams({ propertyId: '603326', arrival: '2026-12-25', departure: '2026-12-28', guests: 2, now: FIXED_NOW }).ok, false);
  assert.equal(validateStayParams({ propertyId: '603326', arrival: '2027-02-05', departure: '2027-02-01', guests: 2, now: FIXED_NOW }).ok, false);
  assert.equal(validateStayParams({ propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-03', guests: 0, now: FIXED_NOW }).ok, false);
  assert.equal(validateStayParams({ propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-03', guests: 7, now: FIXED_NOW }).ok, false);

  // Page calculateStayQuote rejects past date & never uses averageNightly
  const past = calculateStayQuote({ propertyId: '603326', arrival: '2026-12-25', departure: '2026-12-28', guests: 2, now: FIXED_NOW });
  assert.equal(past.ok, false);
  const pricesData = JSON.parse(read('data/prices.json'));
  const noServer = calculateStayQuote({ propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, pricesData, now: FIXED_NOW });
  assert.equal(noServer.ok, false);

  // parseCheckoutUrlMode must flag bad dates/guests instead of silently rewriting them
  const badUrl = parseCheckoutUrlMode('?stay=603326&checkin=2020-01-01&checkout=2020-01-03&guests=9', { now: FIXED_NOW });
  assert.equal(badUrl.hasInvalidParams, true);
  assert.ok(badUrl.paramErrors.length >= 2);
  assert.equal(badUrl.invalidGuests, true);

  // Unavailable dates
  const blockedBackend = makeFakeBackendFetch({ unavailableKeys: new Set(['603326|2027-02-01']) });
  const res = await handleStayQuote(
    new Request('https://fake.local/stay-quote?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2'),
    { fetchImpl: blockedBackend.fetchImpl, env: makeEnvGetter(), now: () => FIXED_NOW, bypassRateLimit: true, bypassCache: true }
  );
  assert.equal(res.status, 409);
  const json = await res.json();
  assert.equal(json.code, 'dates_unavailable');
});

test('4. Lodgify failures fail closed (503 price_unavailable) with zero Stripe or PayPal order calls', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');

  const stay = CANONICAL_18_STAYS[0];
  const failureCases = [
    ['timeout', () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }],
    ['http_401', () => createJsonResponse({ error: 'unauthorized' }, 401)],
    ['http_500', () => createJsonResponse({ error: 'boom' }, 500)],
    ['empty_array', () => createJsonResponse([], 200)],
    ['wrong_currency', () => createJsonResponse(buildLodgifyQuotePayload(stay, { currency_code: 'EUR' }), 200)],
    ['bad_sum', () => createJsonResponse(buildLodgifyQuotePayload(stay, { amount_gross: 999.99 }), 200)],
    ['wrong_property', () => createJsonResponse(buildLodgifyQuotePayload(stay, { property_id: 999999 }), 200)],
    ['wrong_dates', () => createJsonResponse(buildLodgifyQuotePayload(stay, { date_departure: '2027-02-09' }), 200)]
  ];

  for (const [label, handler] of failureCases) {
    const backend = makeFakeBackendFetch({ quoteOverride: handler });
    const deps = { fetchImpl: backend.fetchImpl, env: makeEnvGetter(), now: () => FIXED_NOW, bypassRateLimit: true, bypassCache: true };

    const sqRes = await handleStayQuote(
      new Request(`https://fake.local/stay-quote?propertyId=${stay.propertyId}&arrival=${stay.arrival}&departure=${stay.departure}&guests=2`),
      deps
    );
    assert.equal(sqRes.status, 503, `${label}: stay-quote must return 503`);
    assert.equal((await sqRes.json()).code, 'price_unavailable', `${label}: stay-quote code`);

    const piRes = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
    }), deps);
    assert.equal(piRes.status, 503, `${label}: create-payment-intent must return 503`);
    assert.equal((await piRes.json()).code, 'price_unavailable', `${label}: CPI code`);
    assert.equal(backend.calls.stripePaymentIntents.length, 0, `${label}: Stripe must not be called`);

    const ppRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
    }), deps);
    assert.equal(ppRes.status, 503, `${label}: paypal-create-order must return 503`);
    assert.equal((await ppRes.json()).code, 'price_unavailable', `${label}: PP code`);
    assert.equal(backend.calls.paypalCreateOrder.length, 0, `${label}: PayPal order must not be created`);
  }
});

test('5. Price changed (409), tampered totals, tampered PayPal order before capture, and double capture idempotency', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');

  const stay = CANONICAL_18_STAYS[0]; // stayTotal=42094, dep=10000, total=52094
  const backend = makeFakeBackendFetch();
  const deps = { fetchImpl: backend.fetchImpl, env: makeEnvGetter(), now: () => FIXED_NOW, bypassRateLimit: true, bypassCache: true };

  // Price changed / tampered page total on Stripe
  const cpiMismatch = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      expectedTotalCents: 100
    })
  }), deps);
  assert.equal(cpiMismatch.status, 409);
  const cpiBody = await cpiMismatch.json();
  assert.equal(cpiBody.code, 'price_changed');
  assert.equal(cpiBody.quote.totalCents, 52094);
  assert.equal(backend.calls.stripePaymentIntents.length, 0);

  // Price changed / tampered page total on PayPal create
  const ppMismatch = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      expectedTotalCents: 50000
    })
  }), deps);
  assert.equal(ppMismatch.status, 409);
  assert.equal((await ppMismatch.json()).code, 'price_changed');
  assert.equal(backend.calls.paypalCreateOrder.length, 0);

  // Create legitimate PayPal order then tamper amount/home/dates before capture
  const createRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      expectedTotalCents: 52094
    })
  }), deps);
  const { orderId } = await createRes.json();

  // Tamper amount
  backend.paypalOrders.get(orderId).purchase_units[0].amount.value = '1.00';
  const capTamperedAmt = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
  }), deps);
  assert.equal(capTamperedAmt.status, 400);
  assert.equal(backend.calls.paypalCaptureOrder.length, 0, 'capture MUST NEVER be called on tampered amount');

  // Restore amount, tamper home in capture request
  backend.paypalOrders.get(orderId).purchase_units[0].amount.value = '520.94';
  const capTamperedHome = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '728474', arrival: stay.arrival, departure: stay.departure, guests: 2 })
  }), deps);
  assert.equal(capTamperedHome.status, 400);
  assert.equal(backend.calls.paypalCaptureOrder.length, 0, 'capture MUST NEVER be called on tampered home');

  // Tamper dates in capture request
  const capTamperedDates = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: '2027-02-02', departure: stay.departure, guests: 2 })
  }), deps);
  assert.equal(capTamperedDates.status, 400);
  assert.equal(backend.calls.paypalCaptureOrder.length, 0, 'capture MUST NEVER be called on tampered dates');

  // Valid capture #1
  const cap1 = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2, guestName: 'Jane Guest', guestEmail: 'jane@example.com' })
  }), deps);
  assert.equal(cap1.status, 200);
  assert.equal(backend.calls.paypalCaptureOrder.length, 1);
  assert.equal(backend.calls.lodgifyCreateBooking.length, 1);

  // Duplicate capture #2 must NOT capture or book again
  const cap2 = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2, guestName: 'Jane Guest', guestEmail: 'jane@example.com' })
  }), deps);
  assert.equal(cap2.status, 200);
  assert.equal((await cap2.json()).alreadyCaptured, true);
  assert.equal(backend.calls.paypalCaptureOrder.length, 1, 'second capture must not call PayPal /capture');
  assert.equal(backend.calls.lodgifyCreateBooking.length, 1, 'second capture must not create duplicate Lodgify booking');
});

test('6. Reward points redemption and deposit-only links for Airbnb, Vrbo, Booking.com', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');

  const stay = CANONICAL_18_STAYS[0]; // stay=42094, dep=10000, total=52094
  const backend = makeFakeBackendFetch({ loyaltyBalance: 20000 }); // $10 off (1000 cents)
  const deps = { fetchImpl: backend.fetchImpl, env: makeEnvGetter(), now: () => FIXED_NOW, bypassRateLimit: true, bypassCache: true };

  // Rewards on Stripe (deposit stays $100)
  const piRes = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-ogid-token' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      redeemPoints: 20000,
      expectedTotalCents: 51094
    })
  }), deps);
  assert.equal(piRes.status, 200);
  const piJson = await piRes.json();
  assert.equal(piJson.pointsDiscountCents, 1000);
  assert.equal(piJson.quote.depositAmountCents, 10000);
  assert.equal(piJson.quote.totalCents, 51094);
  assert.equal(backend.calls.stripePaymentIntents.at(-1).amount, 51094);

  // Deposit-only links for airbnb, vrbo, booking_com
  for (const [channel, depDate, expectedDep] of [
    ['airbnb', '2027-02-04', 10000],
    ['vrbo', '2027-02-10', 50000],
    ['booking_com', '2027-03-05', 100000]
  ]) {
    const depPiRes = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '728474',
        channelSource: channel,
        lodgifyReservationId: `OTA-${channel.toUpperCase()}-1`,
        arrival: '2027-02-01',
        departure: depDate,
        depositAmountCents: 100, // tampered client deposit must be ignored
        expectedTotalCents: expectedDep
      })
    }), deps);
    assert.equal(depPiRes.status, 200);
    const depPiJson = await depPiRes.json();
    assert.equal(depPiJson.quote.totalCents, expectedDep);

    const ppDepCreate = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '728474',
        channelSource: channel,
        lodgifyReservationId: `OTA-${channel.toUpperCase()}-1`,
        arrival: '2027-02-01',
        departure: depDate,
        expectedTotalCents: expectedDep
      })
    }), deps);
    assert.equal(ppDepCreate.status, 200);
    const { orderId, quote } = await ppDepCreate.json();
    assert.equal(quote.totalCents, expectedDep);

    const ppDepCap = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId,
        mode: 'security_deposit_only',
        propertyId: '728474',
        channelSource: channel,
        lodgifyReservationId: `OTA-${channel.toUpperCase()}-1`,
        arrival: '2027-02-01',
        departure: depDate
      })
    }), deps);
    assert.equal(ppDepCap.status, 200);
    assert.equal(backend.calls.stripePaymentIntents.at(-1).status, 'canceled');
    assert.equal((await ppDepCap.json()).totalCents, expectedDep);
  }
});

test('7. Confirmation & photo ID screens render without error (model.guestName regression)', async () => {
  const up = read('payments/universal-payments.js');
  const renderBlock = up.slice(up.indexOf('function renderStaySummaryBlock'), up.indexOf('function renderCheckinGrid'));
  assert.equal(/model\.guestName/.test(renderBlock), false, 'renderStaySummaryBlock must not reference undeclared model.guestName');
  assert.match(up, /guestName:\s*normalizeGuestName\(model\.guestName\s*\|\|\s*saved\.guestName/);
  assert.match(up, /Booking confirmed &middot; Photo ID Verified/);
  assert.match(up, /1 quick step before check-in: Verify your photo ID \(30 sec\)/);
  assert.doesNotMatch(up, /actions\.order\.create\(/, 'browser must not create PayPal order amount directly');
  assert.match(up, /We can't load your price right now\. Please try again\./);

  // Runtime harness for mountUniversalCheckout (confirmation, photo ID, cleared date, late quote, failure)
  function createFakeEl(tag = 'div') {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      min: '',
      href: '',
      src: '',
      alt: '',
      textContent: '',
      dataset: {},
      style: {},
      _innerHTML: '',
      children: [],
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (x) => classes.has(x),
        toggle: (x, force) => (force === undefined ? (classes.has(x) ? classes.delete(x) : classes.add(x)) : (force ? classes.add(x) : classes.delete(x)))
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)); },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (ev, fn) => { const arr = listeners.get(ev) || []; arr.push(fn); listeners.set(ev, arr); },
      dispatchEvent: (ev) => { (listeners.get(ev.type || ev) || []).forEach((fn) => fn(ev)); },
      focus: () => {},
      scrollIntoView: () => {},
      closest: () => null,
      querySelector: () => createFakeEl('div'),
      querySelectorAll: () => [],
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) { this._innerHTML = String(v || ''); }
    };
    return el;
  }

  function createFakeRoot(search = '') {
    const bySelector = new Map();
    const ensure = (sel, tag = 'div') => {
      if (!bySelector.has(sel)) bySelector.set(sel, createFakeEl(tag));
      return bySelector.get(sel);
    };
    const fallbackLink = createFakeEl('a');
    fallbackLink.href = 'https://checkout.lodgify.com/en/ogr/603326/reservation';
    ensure('[data-up-pay-btn]', 'button');
    ensure('[data-up-express-wrap]', 'div');
    ensure('#up-paypal-venmo-slot', 'div');
    ensure('#up-arrival', 'input');
    ensure('#up-departure', 'input');
    ensure('#up-stay-select', 'select');
    ensure('#up-guests', 'select');
    ensure('#up-guest-name', 'input');
    ensure('#up-guest-email', 'input');
    ensure('#up-guest-phone', 'input');
    ensure('#up-terms', 'input');
    ensure('[data-up-form]', 'form');
    ensure('[data-up-msg]', 'p');
    ensure('[data-up-preview-btn]', 'button');
    ensure('[data-up-preview-box]', 'div');
    ensure('[data-up-stripe-area]', 'div');
    ensure('[data-up-stripe-submit-row]', 'div');
    ensure('[data-up-return-status]', 'div');
    ensure('[data-up-didit-card]', 'div');
    ensure('[data-up-prop-img]', 'img');
    ensure('[data-up-prop-name]', 'strong');
    ensure('[data-up-prop-meta]', 'span');
    ensure('[data-up-rate-label]', 'dt');
    ensure('[data-up-subtotal]', 'dd');
    ensure('[data-up-discount-row]', 'div');
    ensure('[data-up-discount-label]', 'dt');
    ensure('[data-up-discount]', 'dd');
    ensure('[data-up-tax]', 'dd');
    ensure('[data-up-deposit-row]', 'div');
    ensure('[data-up-deposit-label]', 'dt');
    ensure('[data-up-deposit]', 'dd');
    ensure('[data-up-deposit-card]', 'li');
    ensure('[data-up-total]', 'dd');
    ensure('[data-up-btn-total]', 'span');

    const root = createFakeEl('div');
    root.querySelector = (sel) => ensure(sel);
    root.querySelectorAll = (sel) => (sel === '[data-up-fallback-link]' ? [fallbackLink] : []);

    const storage = new Map();
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    globalThis.window = {
      location: { search, href: `https://vacationrentals.oilgaterealty.com/direct/checkout.html${search}` },
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
      sessionStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
      addEventListener: () => {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      matchMedia: () => ({ matches: false })
    };
    globalThis.document = {
      querySelector: (sel) => (sel === '[data-universal-checkout]' ? null : createFakeEl('div')),
      querySelectorAll: () => [],
      head: { appendChild: () => {} },
      createElement: (tag) => createFakeEl(tag)
    };

    return {
      root,
      fallbackLink,
      bySelector,
      restore: () => { globalThis.window = origWindow; globalThis.document = origDocument; }
    };
  }

  const baseCfg = {
    enabled: true,
    mode: 'test',
    stripePublishableKey: '',
    paymentIntentEndpoint: '',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
    paypalVenmo: { enabled: false, clientId: '' }
  };

  // Install a minimal stub document before importing universal-payments.js
  // (its module tail checks document.querySelector('[data-universal-checkout]')).
  const origDocForImport = globalThis.document;
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], head: { appendChild: () => {} }, createElement: (tag) => createFakeEl(tag) };
  let mountUniversalCheckout;
  try {
    ({ mountUniversalCheckout } = await import('../payments/universal-payments.js'));
  } finally {
    globalThis.document = origDocForImport;
  }

  // 7a. Confirmation & photo ID pending screen
  const hPending = createFakeRoot('?preview_confirmed=pending&stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2&guest_name=Jane+Guest');
  try {
    await mountUniversalCheckout({ root: hPending.root, config: baseCfg, pricesData: {} });
    const cardHtml = hPending.root.querySelector('[data-up-didit-card]').innerHTML;
    assert.match(cardHtml, /Booking confirmed/);
    assert.match(cardHtml, /Jane Guest/);
    assert.match(cardHtml, /2027-02-01/);
    assert.match(cardHtml, /Verify your photo ID/);
    assert.match(cardHtml, /Verify Photo ID Now/);
  } finally {
    hPending.restore();
  }

  // 7b. Confirmation & photo ID verified screen
  const hVerified = createFakeRoot('?preview_confirmed=verified&stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2&guest_name=Jane+Guest');
  try {
    await mountUniversalCheckout({ root: hVerified.root, config: baseCfg, pricesData: {} });
    const cardHtml = hVerified.root.querySelector('[data-up-didit-card]').innerHTML;
    assert.match(cardHtml, /Booking confirmed &middot; Photo ID Verified/);
    assert.match(cardHtml, /Jane Guest/);
  } finally {
    hVerified.restore();
  }

  // 7c. Failure (503 price_unavailable) shows exact message, disables pay buttons, keeps partner link
  const hFail = createFakeRoot('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');
  try {
    await mountUniversalCheckout({
      root: hFail.root,
      config: baseCfg,
      pricesData: {},
      quoteFetcher: async () => createJsonResponse({ ok: false, code: 'price_unavailable', error: "We can't load your price right now. Please try again." }, 503)
    });
    assert.equal(hFail.root.querySelector('[data-up-total]').textContent, '\u2014');
    assert.equal(hFail.root.querySelector('[data-up-pay-btn]').disabled, true);
    assert.equal(hFail.root.querySelector('[data-up-express-wrap]').style.pointerEvents, 'none');
    assert.equal(hFail.root.querySelector('#up-paypal-venmo-slot').style.pointerEvents, 'none');
    assert.equal(hFail.root.querySelector('[data-up-msg]').textContent, "We can't load your price right now. Please try again.");
    assert.match(hFail.fallbackLink.href, /checkout\.lodgify\.com\/en\/ogr\/603326\/reservation/);
  } finally {
    hFail.restore();
  }

  // 7d. Clearing check-in date clears old total to — and disables pay buttons
  const hClear = createFakeRoot('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');
  try {
    const stay = CANONICAL_18_STAYS[0];
    const mounted = await mountUniversalCheckout({
      root: hClear.root,
      config: baseCfg,
      pricesData: {},
      quoteFetcher: async () => createJsonResponse({ ok: true, ...stay, totalCents: stay.stayTotalCents + stay.depositCents, depositAmountCents: stay.depositCents, currency: 'USD' }, 200)
    });
    assert.equal(hClear.root.querySelector('[data-up-total]').textContent, '$520.94');
    const arrEl = hClear.root.querySelector('#up-arrival');
    arrEl.value = '';
    arrEl.dispatchEvent({ type: 'change' });
    await mounted.fetchStayQuote();
    assert.equal(mounted.state.arrival, '');
    assert.equal(hClear.root.querySelector('[data-up-total]').textContent, '\u2014');
    assert.equal(hClear.root.querySelector('[data-up-pay-btn]').disabled, true);
  } finally {
    hClear.restore();
  }

  // 7e. Late response for old dates is ignored when newer date selection resolves first
  const hRace = createFakeRoot('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');
  try {
    const sOld = CANONICAL_18_STAYS[0]; // 3n = 42094 + 10000 = 52094
    const sNew = CANONICAL_18_STAYS[1]; // 7n = 78575 + 50000 = 128575
    let resolveOld;
    const oldPromise = new Promise((r) => { resolveOld = r; });
    let callIdx = 0;
    const mounted = await mountUniversalCheckout({
      root: hRace.root,
      config: baseCfg,
      pricesData: {},
      quoteFetcher: async (url) => {
        callIdx += 1;
        if (callIdx === 1) return createJsonResponse({ ok: true, ...sOld, totalCents: sOld.stayTotalCents + sOld.depositCents, depositAmountCents: sOld.depositCents, currency: 'USD' }, 200);
        if (String(url).includes('departure=2027-02-05')) return oldPromise;
        return createJsonResponse({ ok: true, ...sNew, totalCents: sNew.stayTotalCents + sNew.depositCents, depositAmountCents: sNew.depositCents, currency: 'USD' }, 200);
      }
    });
    mounted.state.departure = '2027-02-05';
    const pSlow = mounted.fetchStayQuote();
    mounted.state.departure = '2027-02-08';
    await mounted.fetchStayQuote();
    assert.equal(hRace.root.querySelector('[data-up-total]').textContent, '$1,285.75');
    // Now resolve the stale older response — total MUST stay $1,285.75
    resolveOld(createJsonResponse({ ok: true, ...sOld, departure: '2027-02-05', totalCents: 99999, depositAmountCents: 10000, currency: 'USD' }, 200));
    await pSlow;
    assert.equal(hRace.root.querySelector('[data-up-total]').textContent, '$1,285.75');
  } finally {
    hRace.restore();
  }
});

test('8. direct/index.html ellipsis fix, Pepper pricing rule, Parkgate ramp wording, and 7 to 10 days deposit wording', async () => {
  const directHtml = read('direct/index.html');
  assert.doesNotMatch(directHtml, /Redirecting\?/);
  assert.match(directHtml, /Redirecting(?:\u2026|&hellip;)/);

  const { buildStayReply } = await import('../v5-preview/assets/pepper-booking.js');
  const reply = buildStayReply({ checkin: '2027-02-01', checkout: '2027-02-04', nights: 3, guests: 2, unitId: '603326', unitName: 'Oakdale / Unit 1', unitSlug: 'unit-1-at-oilgate-at-oakdale' }, { directAvg: '115.41', byProperty: { '603326': 112.76 } });
  assert.doesNotMatch(reply.text, /115\.41|112\.76|338\.28|346\.23|average \$/i, 'Pepper must not quote stay total from average');
  assert.match(reply.text, /exact price shows at Reserve/i);

  const pk = read('v5-preview/assets/pepper-knowledge.json');
  assert.doesNotMatch(pk, /Parkgate (?:is the home listed|is listed) as wheelchair accessible/i);
  assert.match(pk, /ramp at the front/i);
  assert.match(pk, /one bedroom/i);
  assert.match(pk, /7 to 10 days, depending on your card/i);

  const props = read('data/properties.json');
  assert.doesNotMatch(props, /Wheelchair accessible/i);
  assert.doesNotMatch(props, /7[–\-]10 business days depending on your bank/i);
  assert.match(props, /7 to 10 days, depending on your card/i);

  const depHtml = read('deposit.html');
  assert.doesNotMatch(depHtml, /7&ndash;10 business days depending on your bank/i);
  assert.match(depHtml, /7 to 10 days, depending on your card/i);

  const cfg = read('payments/payments-config.json');
  assert.doesNotMatch(cfg, /7[–\-]10 business days depending on your bank/i);
  assert.match(cfg, /7 to 10 days, depending on your card/i);

  const up = read('payments/universal-payments.js');
  assert.doesNotMatch(up, /7[–\-]10 business days depending on your bank/i);
  assert.match(up, /7 to 10 days, depending on your card/i);
});
