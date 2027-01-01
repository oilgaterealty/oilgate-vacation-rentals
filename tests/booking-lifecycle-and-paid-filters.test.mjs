import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const SERVICE_KEY = 'fake-service-role-key';
const STRIPE_SECRET = 'sk_test_fake_lifecycle';
const WEBHOOK_SECRET = 'whsec_fake_lifecycle';
const CRON_SECRET = 'cron_fake_lifecycle';
const LODGIFY_KEY = 'ldg_fake_lifecycle';

function makeEnv(overrides = {}) {
  const vars = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_MODE: 'test',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYPAL_CLIENT_ID: 'pp_fake_id',
    PAYPAL_CLIENT_SECRET: 'pp_fake_secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'sign_fake_lifecycle',
    LODGIFY_API_KEY: LODGIFY_KEY,
    OVR_CRON_SECRET: CRON_SECRET,
    ...overrides
  };
  return (k) => vars[k];
}

function signStripeEvent(payload, secret = WEBHOOK_SECRET, ts = 1799582400) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  return { raw, header: `t=${ts},v1=${sig}` };
}

function makeQuoteResponse(propertyId, arrival, departure, guests, roomTypeId, roomRate, tax) {
  const gross = Number((roomRate + tax).toFixed(2));
  return new Response(JSON.stringify([{
    property_id: Number(propertyId),
    date_arrival: arrival,
    date_departure: departure,
    currency_code: 'USD',
    amount_gross: gross,
    room_types: [{
      room_type_id: roomTypeId,
      people: guests,
      price_types: [
        { type: 0, subtotal: roomRate, prices: [{ amount: roomRate }] },
        { type: 4, subtotal: tax, prices: [{ amount: tax }] }
      ]
    }]
  }]), { status: 200 });
}

function createOfflineHarness({ nowMsStart = Date.parse('2027-01-10T12:00:00.000Z') } = {}) {
  const db = createStrictFakeSupabase();
  let nowMs = nowMsStart;
  let piSeq = 0;
  let ppSeq = 0;
  const stripePis = new Map();
  const paypalOrders = new Map();
  const hooks = { onDbFetch: null, onStripeFetch: null, onPaypalFetch: null };

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();

    if (u.startsWith(SUPABASE_URL)) {
      if (hooks.onDbFetch) {
        const custom = await hooks.onDbFetch(u, init);
        if (custom) return custom;
      }
      return db.handleRequest(u, init);
    }

    if (u.startsWith('https://api.lodgify.com/v2/availability/')) {
      const parsed = new URL(u);
      const propId = Number(parsed.pathname.split('/').pop());
      return new Response(JSON.stringify([{
        property_id: propId,
        periods: [{ start: parsed.searchParams.get('start'), end: parsed.searchParams.get('end'), available: 1 }]
      }]), { status: 200 });
    }

    if (u.startsWith('https://api.lodgify.com/v2/quote/')) {
      const parsed = new URL(u);
      const propId = parsed.pathname.split('/').pop();
      const roomTypeId = propId === '603326' ? 670117 : propId === '603323' ? 670114 : 795590;
      return makeQuoteResponse(
        propId,
        parsed.searchParams.get('arrival'),
        parsed.searchParams.get('departure'),
        Number(parsed.searchParams.get('guests') || 2),
        roomTypeId,
        300,
        36.75
      );
    }

    if (u.startsWith('https://api.lodgify.com/')) {
      return new Response(JSON.stringify({ id: 900001 }), { status: 200 });
    }

    if (u.startsWith('https://api.stripe.com/v1/payment_intents')) {
      if (hooks.onStripeFetch) {
        const custom = await hooks.onStripeFetch(u, init);
        if (custom) return custom;
      }
      if (method === 'POST' && u.endsWith('/payment_intents')) {
        piSeq += 1;
        const params = new URLSearchParams(String(init.body || ''));
        const id = `pi_fake_${piSeq}`;
        const metadata = {};
        for (const [k, v] of params.entries()) {
          const m = k.match(/^metadata\[(.+)\]$/);
          if (m) metadata[m[1]] = v;
        }
        const pi = {
          id,
          client_secret: `${id}_secret_fake`,
          amount: Number(params.get('amount') || 0),
          currency: params.get('currency') || 'usd',
          status: 'requires_payment_method',
          metadata
        };
        stripePis.set(id, pi);
        return new Response(JSON.stringify(pi), { status: 200 });
      }
      const cancelMatch = u.match(/\/payment_intents\/([^/?]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        const id = decodeURIComponent(cancelMatch[1]);
        const pi = stripePis.get(id) || { id, status: 'requires_payment_method' };
        pi.status = 'canceled';
        stripePis.set(id, pi);
        return new Response(JSON.stringify(pi), { status: 200 });
      }
      const getMatch = u.match(/\/payment_intents\/([^/?]+)$/);
      if (method === 'GET' && getMatch) {
        const id = decodeURIComponent(getMatch[1]);
        const pi = stripePis.get(id);
        return pi
          ? new Response(JSON.stringify(pi), { status: 200 })
          : new Response(JSON.stringify({ error: { message: 'No such payment_intent' } }), { status: 404 });
      }
    }

    if (u.startsWith('https://api-m.sandbox.paypal.com/')) {
      if (hooks.onPaypalFetch) {
        const custom = await hooks.onPaypalFetch(u, init);
        if (custom) return custom;
      }
      if (u.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_tok_fake', expires_in: 3600 }), { status: 200 });
      }
      if (method === 'POST' && u.endsWith('/v2/checkout/orders')) {
        ppSeq += 1;
        const id = `PP_ORDER_FAKE_${ppSeq}`;
        const body = JSON.parse(String(init.body || '{}'));
        const pu = body.purchase_units?.[0] || {};
        const order = {
          id,
          status: 'CREATED',
          purchase_units: [{
            reference_id: pu.reference_id || 'default',
            custom_id: pu.custom_id || '',
            amount: pu.amount
          }]
        };
        paypalOrders.set(id, order);
        return new Response(JSON.stringify({ id, status: 'CREATED' }), { status: 201 });
      }
      const capMatch = u.match(/\/v2\/checkout\/orders\/([^/?]+)\/capture$/);
      if (method === 'POST' && capMatch) {
        const id = decodeURIComponent(capMatch[1]);
        const order = paypalOrders.get(id);
        if (!order) return new Response(JSON.stringify({ name: 'RESOURCE_NOT_FOUND' }), { status: 404 });
        const amt = order.purchase_units[0].amount;
        const capId = `CAP_${id}`;
        order.status = 'COMPLETED';
        order.payment_source = { paypal: { email_address: 'fake.guest@example.com' } };
        order.payer = {
          email_address: 'fake.guest@example.com',
          name: { given_name: 'Alex', surname: 'Rivera' }
        };
        order.purchase_units[0].payments = {
          captures: [{ id: capId, status: 'COMPLETED', amount: amt }]
        };
        return new Response(JSON.stringify(order), { status: 201 });
      }
      const getOrderMatch = u.match(/\/v2\/checkout\/orders\/([^/?]+)$/);
      if (method === 'GET' && getOrderMatch) {
        const id = decodeURIComponent(getOrderMatch[1]);
        const order = paypalOrders.get(id);
        return order
          ? new Response(JSON.stringify(order), { status: 200 })
          : new Response(JSON.stringify({ name: 'RESOURCE_NOT_FOUND' }), { status: 404 });
      }
    }

    throw new Error(`Unexpected external fetch in offline test: ${method} ${u}`);
  };

  return {
    db,
    stripePis,
    paypalOrders,
    hooks,
    fetchImpl,
    env: makeEnv(),
    now: () => new Date(nowMs),
    advanceMs: (ms) => { nowMs += ms; }
  };
}

// Helper to load Deno.serve-based Edge Functions (guest-account / guest-profile) offline
const denoHandlers = new Map();
let activeGlobalFetch = null;

async function loadDenoServeHandler(relPath) {
  if (denoHandlers.has(relPath)) return denoHandlers.get(relPath);
  let captured = null;
  const prevDeno = globalThis.Deno;
  const prevFetch = globalThis.fetch;
  globalThis.Deno = {
    env: { get: makeEnv() },
    serve: (fn) => { captured = fn; }
  };
  globalThis.fetch = (...args) => {
    if (!activeGlobalFetch) throw new Error('activeGlobalFetch not set');
    return activeGlobalFetch(...args);
  };
  try {
    await import(`../${relPath}`);
  } finally {
    if (prevDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = prevDeno;
    // Keep globalThis.fetch delegated to activeGlobalFetch only during handler calls
    globalThis.fetch = prevFetch;
  }
  assert.equal(typeof captured, 'function', `Expected Deno.serve handler in ${relPath}`);
  denoHandlers.set(relPath, captured);
  return captured;
}

async function callDenoHandler(relPath, req, mockFetch) {
  const handler = await loadDenoServeHandler(relPath);
  const prevDeno = globalThis.Deno;
  const prevFetch = globalThis.fetch;
  globalThis.Deno = {
    env: { get: makeEnv() },
    serve: () => {}
  };
  activeGlobalFetch = mockFetch;
  globalThis.fetch = (...args) => activeGlobalFetch(...args);
  try {
    return await handler(req);
  } finally {
    activeGlobalFetch = null;
    globalThis.fetch = prevFetch;
    if (prevDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = prevDeno;
  }
}

function makeFakeGuestAccountFetch({ bookingsRows, ignoreQueryFilter = false, recordedUrls = [] }) {
  return async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    recordedUrls.push({ method, url: u });

    if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) {
      return new Response(JSON.stringify({
        id: 'og-user-fake-1',
        email: 'alex.rivera@example.com',
        user_metadata: { full_name: 'Alex Rivera' }
      }), { status: 200 });
    }
    if (u === `${OGID_SUPABASE_URL}/functions/v1/oilgate-id/me`) {
      return new Response(JSON.stringify({ person: { name: 'Alex Rivera' } }), { status: 200 });
    }
    if (u.startsWith(`${SUPABASE_URL}/rest/v1/guest_payment_profiles`)) {
      return new Response(JSON.stringify([{
        ogid_user_id: 'og-user-fake-1',
        email: 'alex.rivera@example.com',
        full_name: 'Alex Rivera',
        id_verified: true,
        id_verified_at: '2027-01-01T00:00:00Z'
      }]), { status: 200 });
    }
    if (u.startsWith(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts`)) {
      return new Response(JSON.stringify([{
        oilgate_user_id: 'og-user-fake-1',
        points_balance: 0,
        lifetime_points_earned: 0,
        pending_welcome_bonus_cents: 2500,
        welcome_bonus_unlocked: false,
        referral_code: 'OG-FAKE12',
        tier: 'Member'
      }]), { status: 200 });
    }
    if (u.startsWith(`${SUPABASE_URL}/rest/v1/ovr_bookings`)) {
      if (method === 'PATCH') return new Response(null, { status: 204 });
      const parsed = new URL(u);
      let rows = bookingsRows;
      if (!ignoreQueryFilter && parsed.searchParams.get('payment_status') === 'eq.paid') {
        rows = rows.filter((r) => r.payment_status === 'paid');
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (u.startsWith(`${SUPABASE_URL}/rest/v1/guest_id_verifications`)) {
      if (method === 'PATCH') return new Response(null, { status: 204 });
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.startsWith(`${SUPABASE_URL}/rest/v1/ovr_loyalty_ledger`)) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.startsWith(`${SUPABASE_URL}/rest/v1/ovr_referrals`)) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    throw new Error(`Unexpected fetch in fake guest-account/profile test: ${method} ${u}`);
  };
}

test('guest-account hides abandoned unpaid stays via visibleStays and never leaks property_address on unpaid rows', async () => {
  const unpaidWithLegacyDefaultStatus = {
    booking_ref: 'OVR-UNPAID-1',
    property_id: '603326',
    unit_name: 'Oakdale / Unit 1',
    property_address: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
    arrival: '2027-03-10',
    departure: '2027-03-13',
    check_in: '2027-03-10',
    check_out: '2027-03-13',
    nights: 3,
    guests: 2,
    total_cents: 43675,
    deposit_amount_cents: 10000,
    deposit_cents: 10000,
    deposit_status: 'pending',
    payment_status: 'pending_payment',
    status: 'confirmed', // simulates legacy DB default 'confirmed'
    id_verified: true,
    id_verification_status: 'approved',
    door_code_eligible: true
  };
  const paidRow = {
    ...unpaidWithLegacyDefaultStatus,
    booking_ref: 'OVR-PAID-1',
    payment_status: 'paid',
    status: 'confirmed',
    deposit_status: 'collected'
  };

  // 1) Normal guest-account path: abandoned unpaid row is filtered out by visibleStays, leaving only paid stay
  const recordedUrls = [];
  const res1 = await callDenoHandler(
    'supabase/functions/guest-account/index.ts',
    new Request('https://example.test/guest-account', {
      method: 'GET',
      headers: { Authorization: 'Bearer fake-jwt-token' }
    }),
    makeFakeGuestAccountFetch({ bookingsRows: [unpaidWithLegacyDefaultStatus, paidRow], recordedUrls })
  );
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  const bookingsGet = recordedUrls.find((r) => r.method === 'GET' && r.url.includes('/rest/v1/ovr_bookings?'));
  assert.ok(bookingsGet, 'guest-account must query ovr_bookings');
  const allStays1 = [...(body1.stays?.upcoming || []), ...(body1.stays?.past || [])];
  assert.equal(allStays1.length, 1, 'only paid stay should be returned');
  assert.equal(allStays1[0].booking_ref, 'OVR-PAID-1');
  assert.equal(allStays1[0].property_address, '205 Oakdale Ave, Unit 1, Akron, OH 44302');

  // 2) Defense-in-depth mapper path: even if an unpaid row with status='confirmed' passes visibleStays
  //    (e.g. a Lodgify-linked row whose payment_status is not 'paid'), isPaid must be false and property_address must be null.
  const unpaidVisibleRow = {
    ...unpaidWithLegacyDefaultStatus,
    booking_ref: 'OVR-UNPAID-VISIBLE-1',
    lodgify_booking_id: 'LDG-UNPAID-1'
  };
  const res2 = await callDenoHandler(
    'supabase/functions/guest-account/index.ts',
    new Request('https://example.test/guest-account', {
      method: 'GET',
      headers: { Authorization: 'Bearer fake-jwt-token' }
    }),
    makeFakeGuestAccountFetch({ bookingsRows: [unpaidVisibleRow], ignoreQueryFilter: true })
  );
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  const leakedStay = [...(body2.stays?.upcoming || []), ...(body2.stays?.past || [])][0];
  assert.ok(leakedStay, 'expected single visible unpaid row');
  assert.equal(
    leakedStay.property_address,
    null,
    'unpaid row with status=confirmed must never expose property_address even when idVerified=true'
  );
});

test('guest-profile requests payment_status=eq.paid and hides unpaid stays', async () => {
  const unpaidRow = {
    booking_ref: 'OVR-UNPAID-2',
    property_id: '603326',
    arrival: '2027-03-10',
    departure: '2027-03-13',
    nights: 3,
    guests: 2,
    total_cents: 43675,
    payment_status: 'pending_payment',
    deposit_status: 'pending'
  };
  const paidRow = {
    ...unpaidRow,
    booking_ref: 'OVR-PAID-2',
    payment_status: 'paid',
    deposit_status: 'collected'
  };

  const recordedUrls = [];
  const res = await callDenoHandler(
    'supabase/functions/guest-profile/index.ts',
    new Request('https://example.test/guest-profile', {
      method: 'GET',
      headers: { Authorization: 'Bearer fake-jwt-token' }
    }),
    makeFakeGuestAccountFetch({ bookingsRows: [unpaidRow, paidRow], recordedUrls })
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  const bookingsGet = recordedUrls.find((r) => r.method === 'GET' && r.url.includes('/rest/v1/ovr_bookings?'));
  assert.ok(bookingsGet, 'guest-profile must query ovr_bookings');
  assert.ok(
    bookingsGet.url.includes('payment_status=eq.paid'),
    `guest-profile ovr_bookings query must include payment_status=eq.paid; got: ${bookingsGet.url}`
  );
  assert.equal(body.stays.length, 1);
  assert.equal(body.stays[0].booking_ref, 'OVR-PAID-2');
});

test('create-payment-intent inserts status=pending and cancels with status=canceled on persist failure', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createOfflineHarness();

  const res = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603326',
        arrival: '2027-02-10',
        departure: '2027-02-13',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-stripe-1',
        expectedTotalCents: 43675,
        guestName: 'Alex Rivera',
        guestEmail: 'alex.rivera@example.com',
        guestPhone: '3305550101'
      })
    }),
    h
  );
  assert.equal(res.status, 200);
  assert.equal(h.db.tables.ovr_bookings.length, 1);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'pending_payment');
  assert.equal(
    h.db.tables.ovr_bookings[0].status,
    'pending',
    'create-payment-intent must explicitly insert status=pending (not rely on DB default confirmed)'
  );

  // Simulate DB persist failure on ovr_security_deposits so cancelStripeIntentBestEffort runs
  const h2 = createOfflineHarness();
  h2.hooks.onDbFetch = (url, init) => {
    if (url.includes('/rest/v1/ovr_security_deposits') && (init.method || 'GET').toUpperCase() === 'POST') {
      return new Response('db error', { status: 503 });
    }
    return null;
  };
  const res2 = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603326',
        arrival: '2027-02-15',
        departure: '2027-02-18',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-stripe-cancel-1',
        expectedTotalCents: 43675,
        guestName: 'Alex Rivera',
        guestEmail: 'alex.rivera@example.com',
        guestPhone: '3305550101'
      })
    }),
    h2
  );
  assert.equal(res2.status, 503);
  assert.equal(h2.db.tables.ovr_bookings.length, 1);
  assert.equal(h2.db.tables.ovr_bookings[0].payment_status, 'canceled');
  assert.equal(
    h2.db.tables.ovr_bookings[0].status,
    'canceled',
    'cancelStripeIntentBestEffort must set status=canceled alongside payment_status=canceled'
  );
});

test('paypal-create-order inserts status=pending explicitly', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const h = createOfflineHarness();

  const res = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603326',
        arrival: '2027-02-20',
        departure: '2027-02-23',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-pp-1',
        expectedTotalCents: 43675
      })
    }),
    h
  );
  assert.equal(res.status, 200);
  assert.equal(h.db.tables.ovr_bookings.length, 1);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'pending_payment');
  assert.equal(
    h.db.tables.ovr_bookings[0].status,
    'pending',
    'paypal-create-order must explicitly insert status=pending'
  );
});

test('stripe-webhook sets status on failed/canceled, keeps paid rows monotonic, and sets confirmed on succeeded', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const h = createOfflineHarness();

  const createRes = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603326',
        arrival: '2027-03-01',
        departure: '2027-03-04',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-wh-1',
        expectedTotalCents: 43675,
        guestName: 'Alex Rivera',
        guestEmail: 'alex.rivera@example.com',
        guestPhone: '3305550101'
      })
    }),
    h
  );
  assert.equal(createRes.status, 200);
  const { paymentIntentId } = await createRes.json();
  const pi = h.stripePis.get(paymentIntentId);

  // 1) payment_intent.payment_failed -> payment_status='failed', status='failed'
  const failEv = signStripeEvent({ id: 'evt_fail_1', type: 'payment_intent.payment_failed', data: { object: pi } });
  const failRes = await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': failEv.header },
      body: failEv.raw
    }),
    h
  );
  assert.equal(failRes.status, 200);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'failed');
  assert.equal(h.db.tables.ovr_bookings[0].status, 'failed');

  // 2) payment_intent.canceled -> payment_status='canceled', status='canceled'
  const cancelEv = signStripeEvent({ id: 'evt_cancel_1', type: 'payment_intent.canceled', data: { object: pi } });
  const cancelRes = await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': cancelEv.header },
      body: cancelEv.raw
    }),
    h
  );
  assert.equal(cancelRes.status, 200);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'canceled');
  assert.equal(h.db.tables.ovr_bookings[0].status, 'canceled');

  // 3) New checkout -> payment_intent.succeeded -> paid + confirmed; late cancel MUST NOT overwrite paid/confirmed
  const createRes2 = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603326',
        arrival: '2027-03-10',
        departure: '2027-03-13',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-wh-2',
        expectedTotalCents: 43675,
        guestName: 'Alex Rivera',
        guestEmail: 'alex.rivera@example.com',
        guestPhone: '3305550101'
      })
    }),
    h
  );
  assert.equal(createRes2.status, 200);
  const { paymentIntentId: piId2 } = await createRes2.json();
  const pi2 = h.stripePis.get(piId2);
  Object.assign(pi2, { status: 'succeeded', amount_received: pi2.amount, latest_charge: 'ch_fake_2' });

  const okEv = signStripeEvent({ id: 'evt_ok_2', type: 'payment_intent.succeeded', data: { object: pi2 } });
  assert.equal((await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': okEv.header },
      body: okEv.raw
    }),
    h
  )).status, 200);

  const paidBk = h.db.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === piId2);
  assert.equal(paidBk.payment_status, 'paid');
  assert.equal(paidBk.status, 'confirmed');

  // Late failure/cancel on already-paid PI must not downgrade payment_status or status
  const lateCancelEv = signStripeEvent({ id: 'evt_late_cancel_2', type: 'payment_intent.canceled', data: { object: pi2 } });
  assert.equal((await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': lateCancelEv.header },
      body: lateCancelEv.raw
    }),
    h
  )).status, 200);
  assert.equal(paidBk.payment_status, 'paid');
  assert.equal(paidBk.status, 'confirmed');
});

test('paypal-capture cancels peer Stripe booking with status=canceled and confirms captured PayPal booking', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/_shared/paypal-capture.ts');
  const h = createOfflineHarness();

  const sharedAttempt = {
    propertyId: '603326',
    arrival: '2027-04-01',
    departure: '2027-04-04',
    guests: 2,
    checkoutMode: 'stay_with_deposit',
    attemptKey: 'lifecycle-switch-to-pp',
    expectedTotalCents: 43675,
    guestName: 'Alex Rivera',
    guestEmail: 'alex.rivera@example.com',
    guestPhone: '3305550101'
  };

  // Start Stripe checkout
  const sRes = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sharedAttempt)
    }),
    h
  );
  assert.equal(sRes.status, 200);
  const { paymentIntentId } = await sRes.json();

  // Switch to PayPal with same attemptKey
  const ppCreate = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sharedAttempt)
    }),
    h
  );
  assert.equal(ppCreate.status, 200);
  const ppData = await ppCreate.json();

  h.paypalOrders.get(ppData.orderId).status = 'APPROVED';

  const ppCapture = await handlePaypalCaptureOrder(
    new Request('https://example.test/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...sharedAttempt,
        orderId: ppData.orderId,
        orderToken: ppData.orderToken,
        agreedTerms: true
      })
    }),
    h
  );
  assert.equal(ppCapture.status, 200);

  const stripeBk = h.db.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === paymentIntentId);
  const paypalBk = h.db.tables.ovr_bookings.find((b) => b.paypal_order_id === ppData.orderId);
  assert.ok(stripeBk && paypalBk);
  assert.equal(stripeBk.payment_status, 'canceled');
  assert.equal(stripeBk.status, 'canceled', 'peer Stripe booking must be marked status=canceled');
  assert.equal(paypalBk.payment_status, 'paid');
  assert.equal(paypalBk.status, 'confirmed', 'captured PayPal booking must be marked status=confirmed');
});

test('auto-refund-deposits sets status=failed on closed PayPal orders and status=canceled on abandoned Stripe intents', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createOfflineHarness();

  // 1) Create a PayPal order, then delete it from PayPal so it closes as expired/404 after 24h+
  const ppCreate = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603326',
        arrival: '2027-05-01',
        departure: '2027-05-04',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-sweep-pp',
        expectedTotalCents: 43675
      })
    }),
    h
  );
  assert.equal(ppCreate.status, 200);
  const { orderId } = await ppCreate.json();
  h.paypalOrders.delete(orderId);

  // 2) Create a Stripe intent that will be abandoned after 24h+
  const sCreate = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: '603323',
        arrival: '2027-05-10',
        departure: '2027-05-13',
        guests: 2,
        checkoutMode: 'stay_with_deposit',
        attemptKey: 'lifecycle-sweep-stripe',
        expectedTotalCents: 43675,
        guestName: 'Alex Rivera',
        guestEmail: 'alex.rivera@example.com',
        guestPhone: '3305550101'
      })
    }),
    h
  );
  assert.equal(sCreate.status, 200);
  const { paymentIntentId } = await sCreate.json();
  const stBkInitial = h.db.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === paymentIntentId);
  stBkInitial.points_redeemed = 2000;
  h.db.tables.ovr_payment_events.push({
    id: crypto.randomUUID(),
    stripe_event_id: `op:points:${stBkInitial.booking_ref}`,
    event_type: 'op_points:reserved',
    payment_intent_id: paymentIntentId,
    received_at: h.now().toISOString(),
    payload_summary: {
      provider: 'stripe',
      booking_ref: stBkInitial.booking_ref,
      payment_intent_id: paymentIntentId,
      points_redeemed: 2000,
      started_at: h.now().toISOString()
    }
  });

  // Also seed a paid booking to verify sweep never downgrades paid rows
  h.db.tables.ovr_bookings.push({
    id: crypto.randomUUID(),
    booking_ref: 'OVR-PAID-GUARD',
    property_id: '728474',
    arrival: '2027-06-01',
    departure: '2027-06-04',
    nights: 3,
    guests: 2,
    guest_name: 'Alex Rivera',
    guest_email: 'alex.rivera@example.com',
    nightly_rate_cents: 10000,
    lodging_subtotal_cents: 30000,
    total_cents: 43675,
    payment_status: 'paid',
    status: 'confirmed',
    stripe_payment_intent_id: 'pi_already_paid_guard',
    deposit_status: 'collected',
    lodgify_sync_status: 'synced'
  });

  // Advance clock by 26 hours and run sweep
  h.advanceMs(26 * 3600 * 1000);
  const sweepRes = await handleAutoRefundDeposits(
    new Request('https://example.test/auto-refund-deposits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
      body: JSON.stringify({})
    }),
    h
  );
  assert.equal(sweepRes.status, 200);

  const ppBk = h.db.tables.ovr_bookings.find((b) => b.paypal_order_id === orderId);
  const stBk = h.db.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === paymentIntentId);
  const paidGuardBk = h.db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-PAID-GUARD');
  assert.equal(ppBk.payment_status, 'failed');
  assert.equal(ppBk.status, 'failed', 'closed PayPal order sweep must set status=failed');
  assert.equal(stBk.payment_status, 'canceled');
  assert.equal(stBk.status, 'canceled', 'abandoned Stripe sweep must set status=canceled');
  assert.equal(paidGuardBk.payment_status, 'paid');
  assert.equal(paidGuardBk.status, 'confirmed', 'sweep must never downgrade paid bookings');
});

test('forward and rollback SQL migrations exist for ovr_bookings.status default pending', () => {
  const fwdPath = path.join(REPO, 'supabase/migrations/20261228_ovr_bookings_status_default_pending.sql');
  const rbPath = path.join(REPO, 'supabase/rollbacks/20261228_ovr_bookings_status_default_pending_rollback.sql');
  assert.ok(fs.existsSync(fwdPath), 'forward migration SQL file must exist');
  assert.ok(fs.existsSync(rbPath), 'rollback migration SQL file must exist');
  const fwd = fs.readFileSync(fwdPath, 'utf8');
  const rb = fs.readFileSync(rbPath, 'utf8');
  assert.match(fwd, /alter\s+table\s+public\.ovr_bookings\s+alter\s+column\s+status\s+set\s+default\s+'pending'/i);
  assert.match(fwd, /update\s+public\.ovr_bookings/i);
  assert.match(fwd, /payment_status/i);
  assert.match(rb, /alter\s+table\s+public\.ovr_bookings\s+alter\s+column\s+status\s+set\s+default\s+'confirmed'/i);
});
