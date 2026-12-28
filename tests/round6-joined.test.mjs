import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';
const SERVICE_KEY = 'fake-service-role-key';
const STRIPE_SECRET = 'sk_test_fake_round6';
const WEBHOOK_SECRET = 'whsec_fake_round6';
const CRON_SECRET = 'cron_fake_round6';
const LODGIFY_KEY = 'ldg_fake_round6';
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';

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
    OVR_ORDER_SIGNING_SECRET: 'sign_fake_r6',
    LODGIFY_API_KEY: LODGIFY_KEY,
    OVR_CRON_SECRET: CRON_SECRET,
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

function makeRoomQuote(url, roomRate, tax, fees = 0) {
  const u = new URL(url);
  const propId = u.pathname.split('/').pop();
  const roomTypeId = propId === '603326' ? 670117 : propId === '603323' ? 670114 : 795590;
  return makeQuoteResponse(propId, u.searchParams.get('arrival'), u.searchParams.get('departure'), Number(u.searchParams.get('guests') || 2), roomTypeId, roomRate, tax, fees);
}

function signStripeEvent(payload, secret = WEBHOOK_SECRET, ts = 1799582400) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  return { raw, header: `t=${ts},v1=${sig}` };
}

function r7Post(handler, h, data, headers = {}) {
  return handler(new Request('https://example.test/checkout', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data)
  }), h);
}

function r7Cart(deposit = false) {
  return {
    propertyId: '603326', departure: '2027-02-13', guests: 2, attemptKey: 'r7-checkout-retry',
    guestName: 'Test Guest', guestEmail: 'guest@example.com', guestPhone: '3305550101',
    ...(deposit
      ? { checkoutMode: 'security_deposit_only', lodgifyReservationId: 'RES-R7', expectedTotalCents: 10000 }
      : { checkoutMode: 'stay_with_deposit', arrival: '2027-02-10', expectedTotalCents: 43675 })
  };
}

async function r7Webhook(h, pi, status) {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const event = signStripeEvent({ id: 'evt_r7_' + status, type: 'payment_intent.' + status, data: { object: pi } });
  return handleStripeWebhook(new Request('https://example.test/stripe-webhook', {
    method: 'POST', headers: { 'stripe-signature': event.header }, body: event.raw
  }), h);
}

for (const deposit of [false, true]) {
  test('R7-A1 decline, retry same card intent and collect once, deposit only ' + deposit, async () => {
    const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
    const h = createJoinedHarness();
    const cart = r7Cart(deposit);
    const res = await r7Post(create, h, cart);
    assert.equal(res.status, 200);
    const { paymentIntentId } = await res.json();
    const pi = h.stripe.pis.get(paymentIntentId);
    const prepare = () => r7Post(create, h, { ...cart, paymentIntentId, action: 'prepare_confirm' });
    assert.equal((await prepare()).status, 200);
    assert.equal((await r7Webhook(h, pi, 'payment_failed')).status, 200);
    const { ovr_bookings: bookings, ovr_security_deposits: deposits } = h.db.tables;
    assert.equal(deposits[0].deposit_status, 'failed');
    if (!deposit) assert.equal(bookings[0].payment_status, 'failed');
    assert.equal((await prepare()).status, 200);
    Object.assign(pi, { status: 'succeeded', amount_received: pi.amount, latest_charge: 'ch_r7' });
    assert.equal((await r7Webhook(h, pi, 'succeeded')).status, 200);
    assert.equal(h.stripe.pis.size, 1);
    assert.equal(deposits.length, 1);
    assert.equal(deposits[0].deposit_status, 'collected');
    assert.equal(bookings.length, deposit ? 0 : 1);
    if (!deposit) {
      assert.equal(bookings[0].payment_status, 'paid');
      assert.equal(bookings[0].deposit_status, 'collected');
    }
  });
}

async function r7Paypal(h, cart = r7Cart(), headers = {}) {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const created = await r7Post(handlePaypalCreateOrder, h, cart, headers);
  assert.equal(created.status, 200);
  const { orderId } = await created.json();
  h.paypal.orders.get(orderId).status = 'APPROVED';
  return { orderId, capture: () => r7Post(handlePaypalCaptureOrder, h, { ...cart, orderId }, headers) };
}

test('R7-A4 preflight errors and definite refusals are distinct from uncertain captures', async () => {
  const h = createJoinedHarness();
  const { capture } = await r7Paypal(h);
  h.paypal.nextGetStatus = 503;
  const pre = await capture();
  assert.equal(pre.status, 503);
  assert.equal((await pre.json()).captureStarted, false);
  for (const issue of ['TRANSACTION_REFUSED', 'PAYER_ACTION_REQUIRED', 'PAYEE_BLOCKED_TRANSACTION',
    'COMPLIANCE_VIOLATION', 'ORDER_NOT_APPROVED', 'ORDER_EXPIRED', 'INSTRUMENT_DECLINED']) {
    h.paypal.nextCaptureStatus = issue === 'ORDER_EXPIRED' ? 404 : 422;
    h.paypal.nextCaptureBody = { details: [{ issue }] };
    const res = await capture();
    assert.equal(res.status, 422, issue);
    const data = await res.json();
    assert.match(data.error, /nothing was charged/i);
    assert.equal(data.restart, issue === 'INSTRUMENT_DECLINED');
  }
  for (const status of [401, 408, 409, 429, 500]) {
    // Independent initial attempts. Retrying an uncertain order now reconciles it.
    const fresh = createJoinedHarness();
    const attempt = await r7Paypal(fresh);
    fresh.paypal.nextCaptureStatus = status;
    assert.equal((await attempt.capture()).status, 202);
  }
});

test('R7-B9 no delayed payment options at checkout or on Stripe', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness();
  const transport = h.fetchImpl;
  let methods;
  h.fetchImpl = async (url, init) => {
    if (String(url).endsWith('/payment_intents')) methods = new URLSearchParams(init.body);
    return transport(url, init);
  };
  assert.equal((await r7Post(handleCreatePaymentIntent, h, r7Cart())).status, 200);
  const { wallets } = JSON.parse(fs.readFileSync(path.join(REPO, 'payments/payments-config.json')));
  assert.deepEqual([wallets.usBankAccount, wallets.bankTransfer], [false, false]);
  assert.equal(methods.has('automatic_payment_methods[enabled]'), false);
  assert.deepEqual(methods.getAll('payment_method_types[]'), ['card', 'link', 'cashapp', 'amazon_pay']);
});

async function r7Sweep(h, data = {}, expectedStatus = 200) {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const res = await r7Post(handleAutoRefundDeposits, h, data, { Authorization: 'Bearer ' + CRON_SECRET });
  assert.equal(res.status, expectedStatus);
  return res.json();
}

test('R7-B4 processing journal recovers the deposit of an already paid booking', async () => {
  const h = createJoinedHarness();
  const { capture, orderId } = await r7Paypal(h);
  h.hooks.onDbFetch = (url, init) => url.includes('/ovr_security_deposits') && init.method === 'PATCH'
    ? new Response('', { status: 503 }) : null;
  assert.equal((await capture()).status, 202);
  h.hooks.onDbFetch = null;
  const op = h.db.tables.ovr_payment_events.find(row => row.stripe_event_id === 'op:paypal:' + orderId);
  op.event_type = 'op_paypal:processing';
  h.advanceMs(15 * 60000);
  await r7Sweep(h);
  assert.equal(h.db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  assert.equal(h.db.tables.ovr_payment_events.find(row => row.stripe_event_id === op.stripe_event_id).event_type, 'op_paypal:paid');
});

test('R7-B5 a failed deposit lookup leaves Stripe event retryable', async () => {
  const h = createJoinedHarness();
  h.hooks.onDbFetch = url => url.includes('/ovr_security_deposits?') ? new Response('', { status: 500 }) : null;
  const pi = { id: 'pi_test_retry', currency: 'usd', amount: 10000, amount_received: 10000, metadata: {} };
  assert.equal((await r7Webhook(h, pi, 'succeeded')).status, 503);
  assert.equal(h.db.tables.ovr_payment_events.length, 0);
  const original = h.fetchImpl;
  h.fetchImpl = (url, init) => {
    if (url.includes('/ovr_security_deposits?')) throw new Error('lookup unavailable');
    return original(url, init);
  };
  assert.equal((await r7Webhook(h, pi, 'succeeded')).status, 503);
  assert.equal(h.db.tables.ovr_payment_events.length, 0);
});

test('R7-B2 filter old pending orders before the limit and close only stale 404s', async () => {
  const h = createJoinedHarness();
  const { orderId } = await r7Paypal(h);
  const events = h.db.tables.ovr_payment_events;
  const key = 'op:paypal:' + orderId;
  const op = events.find(row => row.stripe_event_id === key);
  const old = '2026-12-15T12:00:00.000Z';
  for (let i = 0; i < 25; i++) events.unshift({
    ...op, id: 'old' + i, stripe_event_id: 'op:paypal:old' + i, received_at: old, payload_summary: { started_at: old }
  });
  h.paypal.orders.delete(orderId);
  h.advanceMs(3600000);
  const first = await r7Sweep(h);
  assert.equal(first.sweep.paypalPendingChecked, 1);
  assert.equal(events.find(row => row.stripe_event_id === key).event_type, 'op_paypal:pending');
  h.advanceMs(86400000);
  await r7Sweep(h);
  assert.equal(events.find(row => row.stripe_event_id === key).event_type, 'op_paypal:closed');
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'failed');
});

test('R7-B1 mark PayPal processing during capture, block card, then reopen on refusal', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness();
  const { orderId, capture } = await r7Paypal(h);
  const op = () => h.db.tables.ovr_payment_events.find(row => row.stripe_event_id === 'op:paypal:' + orderId);
  const transport = h.fetchImpl;
  let during, cardStatus;
  h.fetchImpl = async (url, init) => {
    if (String(url).endsWith('/capture')) {
      during = op().event_type;
      cardStatus = (await r7Post(handleCreatePaymentIntent, h, r7Cart())).status;
    }
    return transport(url, init);
  };
  h.paypal.nextCaptureStatus = 422;
  assert.equal((await capture()).status, 422);
  assert.equal(during, 'op_paypal:processing');
  assert.equal(cardStatus, 409);
  assert.equal(h.stripe.pis.size, 0);
  assert.equal(op().event_type, 'op_paypal:pending');
  h.paypal.nextCaptureStatus = 500;
  assert.equal((await capture()).status, 202);
  assert.equal(op().event_type, 'op_paypal:processing');
});

test('R7-B3 sync stays departing today, exclude past and cancelled refunded stays', async () => {
  const h = createJoinedHarness();
  for (const [i, departure, status] of [[1, '2027-01-09', 'confirmed'], [2, '2027-01-11', 'cancelled'],
    [3, '2027-01-11', 'refunded'], [4, '2027-01-10', 'confirmed']]) {
    h.db.tables.ovr_bookings.push({ id: 'b' + i, booking_ref: 'BR' + i, checkout_mode: 'stay_only',
      payment_status: 'paid', stripe_payment_intent_id: 'pi_' + i, departure, status, deposit_status: 'refunded_full',
      lodgify_sync_status: 'pending', updated_at: '2027-01-08T12:00:00Z', lodgify_booking_id: null });
  }
  const result = await r7Sweep(h, { dryRun: true });
  assert.equal(result.sweep.unsyncedChecked, 1);
  assert.deepEqual(result.needsPerson.map(x => x.ref), ['BR4']);
});

test('R7-B10 change request ID only after definite PayPal decline', async () => {
  const h = createJoinedHarness();
  const transport = h.fetchImpl;
  const ids = [];
  h.fetchImpl = async (url, init) => {
    if (String(url).endsWith('/capture')) ids.push(new Headers(init.headers).get('PayPal-Request-Id'));
    return transport(url, init);
  };
  const { capture } = await r7Paypal(h);
  h.paypal.nextCaptureStatus = 422;
  h.paypal.nextCaptureBody = { details: [{ issue: 'INSTRUMENT_DECLINED' }] };
  assert.equal((await capture()).status, 422);
  h.paypal.nextCaptureStatus = 500;
  assert.equal((await capture()).status, 202);
  assert.equal((await (await capture()).json()).code, 'paypal_order_closed');
  assert.equal(ids.length, 2, 'uncertain capture is read back, never POSTed again');
  assert.notEqual(ids[0], ids[1]);
});

test('R7-B11 paid deposit links stop before creating a card intent or PayPal order', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  for (const handler of [handleCreatePaymentIntent, handlePaypalCreateOrder]) {
    for (const deposit_status of ['collected', 'inspection_pending', 'held']) {
      const h = createJoinedHarness();
      h.db.tables.ovr_security_deposits.push({ property_id: '603326', lodgify_reservation_id: 'RES-R7', deposit_status });
      const res = await r7Post(handler, h, r7Cart(true));
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /already paid/i);
      assert.equal(h.stripe.pis.size + h.paypal.orders.size, 0);
      assert.equal(h.db.tables.ovr_security_deposits.length, 1);
      h.db.tables.ovr_security_deposits[0].property_id = '603323';
      assert.equal((await r7Post(handler, h, r7Cart(true))).status, 200);
    }
  }
});

test('R7-B6 temporary Lodgify outage before create retries once and uncertain POST never repeats', async () => {
  const { syncPaidBookingToLodgify } = await import('../supabase/functions/_shared/lodgify.ts');
  const h = createJoinedHarness();
  const booking = { id: 'r7', booking_ref: 'BR7', checkout_mode: 'stay_with_deposit', property_id: '603326',
    arrival: '2027-02-10', departure: '2027-02-13', guest_name: 'Test Guest', guest_email: 'guest@example.com', guests: 2 };
  h.db.tables.ovr_bookings.push(booking);
  let down = true, sends = 0, lookup = 503;
  const fake = async (url, init) => {
    if (url.includes('/availability/') && down) return new Response('', { status: 503 });
    if (url.includes('/reservation/booking') && init.method === 'POST') {
      sends++;
      return new Response('', { status: 503 });
    }
    if (url.includes('/reservation/booking?')) return new Response('[]', { status: lookup });
    return h.fetchImpl(url, init);
  };
  const sync = () => syncPaidBookingToLodgify(SUPABASE_URL, {}, booking, 'Stripe', LODGIFY_KEY, fake, { nowMs: +h.now() });
  assert.equal((await sync()).retryable, true);
  assert.equal(sends, 0);
  down = false;
  h.advanceMs(3600000);
  assert.equal((await sync()).retryable, true);
  assert.equal(sends, 1);
  h.advanceMs(3600000);
  assert.equal((await sync()).retryable, true);
  assert.notEqual(h.db.tables.ovr_bookings[0].lodgify_sync_status, 'needs_review');
  h.advanceMs(3600000);
  lookup = 200;
  assert.equal((await sync()).action, 'needs_review');
  assert.equal(sends, 1);
});

test('R7-B7 retry a definite refund refusal only after 24h and an empty live history', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness();
  const { paymentIntentId } = await (await r7Post(handleCreatePaymentIntent, h, r7Cart(true))).json();
  const pi = h.stripe.pis.get(paymentIntentId);
  Object.assign(pi, { status: 'succeeded', amount_received: pi.amount, latest_charge: 'ch_r7' });
  assert.equal((await r7Webhook(h, pi, 'succeeded')).status, 200);
  h.setNow('2027-02-18T12:00:00Z');
  const transport = h.fetchImpl;
  const keys = [];
  let lists = 0;
  h.fetchImpl = async (url, init) => {
    if (url.includes('/refunds') && init.method !== 'POST') lists++;
    if (url.endsWith('/refunds') && init.method === 'POST') {
      keys.push(new Headers(init.headers).get('Idempotency-Key'));
      if (keys.length <= 2) return new Response('{}', { status: 422 });
    }
    return transport(url, init);
  };
  const run = () => r7Post(handleAutoRefundDeposits, h, {}, { Authorization: 'Bearer ' + CRON_SECRET });
  await run();
  assert.equal(keys.length, 1);
  for (let seq = 2; seq <= 3; seq++) {
    h.advanceMs(23 * 3600000);
    await run();
    assert.equal(keys.length, seq - 1);
    h.advanceMs(3600000);
    const before = lists;
    await run();
    assert.ok(lists > before);
    assert.equal(keys.at(-1), keys[0] + '-s' + seq);
  }
  assert.equal(h.stripe.refunds.size, 1);
  assert.equal(h.db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
});

test('R7-B8 paid dates conflict alerts owner immediately, exposes review status and never refunds', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  for (const paypal of [false, true]) {
    const h = createJoinedHarness();
    h.env = makeEnv({ RESEND_API_KEY: 'test-only', OVR_OWNER_EMAIL: 'owner@example.invalid' });
    const transport = h.fetchImpl;
    let taken = false;
    const notices = [];
    h.fetchImpl = async (url, init) => {
      if (url === 'https://api.resend.com/emails') {
        notices.push(JSON.parse(init.body));
        return Response.json({ id: 'test' });
      }
      const res = await transport(url, init);
      if (url.includes('/availability/') && taken) {
        const rows = await res.json();
        rows[0].periods[0].available = 0;
        return Response.json(rows);
      }
      if (url.endsWith('/capture')) taken = true;
      return res;
    };
    if (paypal) {
      const { capture } = await r7Paypal(h);
      const result = await (await capture()).json();
      assert.equal(result.lodgifySync?.action, 'needs_review');
    } else {
      const { paymentIntentId, bookingRef } = await (await r7Post(handleCreatePaymentIntent, h, r7Cart())).json();
      const pi = h.stripe.pis.get(paymentIntentId);
      Object.assign(pi, { status: 'succeeded', amount_received: pi.amount, latest_charge: 'ch_r7' });
      taken = true;
      assert.equal((await r7Webhook(h, pi, 'succeeded')).status, 200);
      const check = await r7Post(handleCreatePaymentIntent, h, { action: 'booking_status', bookingRef, paymentIntentId });
      assert.deepEqual(await check.json(), { status: 'needs_review' });
    }
    assert.equal(notices.length, 1);
    assert.doesNotMatch(JSON.stringify(notices), /guest@example|Test Guest|330555/);
    assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'paid');
    assert.equal(h.db.tables.ovr_bookings[0].lodgify_sync_error, 'lodgify_dates_unavailable');
    assert.equal(h.stripe.refunds.size, 0);
  }
});

test('R7-B14 unpaid Stripe success alerts once per day inside the age window only', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness();
  for (const [id, minutes, status] of [['fresh', 9, 'succeeded'], ['old', 10081, 'succeeded'],
    ['open', 15, 'requires_payment_method'], ['missed', 11, 'succeeded']]) {
    const piId = 'pi_' + id;
    h.stripe.pis.set(piId, { id: piId, status });
    h.db.tables.ovr_bookings.push({ id, booking_ref: 'BR-' + id, payment_status: 'pending_payment',
      stripe_payment_intent_id: piId, created_at: new Date(+h.now() - minutes * 60000).toISOString() });
  }
  const run = async () => (await r7Post(handleAutoRefundDeposits, h, {}, { Authorization: 'Bearer ' + CRON_SECRET })).json();
  const alert = [{ code: 'stripe_succeeded_booking_unpaid', ref: 'BR-missed' }];
  assert.deepEqual((await run()).needsPerson, alert);
  assert.deepEqual((await run()).needsPerson, []);
  h.stripe.pis.get('pi_fresh').status = 'canceled';
  h.advanceMs(86400000);
  assert.deepEqual((await run()).needsPerson, alert);
  assert.ok(h.db.tables.ovr_bookings.every(row => row.payment_status === 'pending_payment'));
});

test('R8-4 bounded Lodgify retries look up the reference before a single concurrent resend', async () => {
  const { syncPaidBookingToLodgify } = await import('../supabase/functions/_shared/lodgify.ts');
  for (const scenario of ['busy', 'known503', 'found', 'timeout', 'unknown503', 'limit']) {
    const h = createJoinedHarness();
    const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
    assert.equal((await r7Post(handleCreatePaymentIntent, h, r7Cart())).status, 200);
    const booking = h.db.tables.ovr_bookings[0];
    Object.assign(booking, { payment_status: 'paid', booking_ref: 'R8-REF' });
    const calls = [];
    const fake = async (url, init) => {
      if (url.includes('/reservation/booking?')) {
        calls.push('lookup');
        return Response.json(scenario === 'found' ? [{ id: 876, note: 'Ref: R8-REF' }] : []);
      }
      if (url.endsWith('/reservation/booking') && init.method === 'POST') {
        calls.push('post');
        if (scenario === 'timeout') throw new Error('timeout');
        if (scenario === 'limit' || calls.length === 1) {
          return Response.json(scenario === 'known503' ? { created: false } : {}, { status: scenario.endsWith('503') ? 503 : 429 });
        }
      }
      return h.fetchImpl(url, init);
    };
    const sync = () => syncPaidBookingToLodgify(SUPABASE_URL, {}, booking, 'Stripe', LODGIFY_KEY, fake, { nowMs: +h.now() });
    assert.equal((await sync()).retryable, true);
    for (let i = 0; i < 4; i++) {
      h.advanceMs(3600000);
      await Promise.all([sync(), sync()]);
    }
    const retry = ['busy', 'known503'].includes(scenario);
    assert.deepEqual(calls, scenario === 'limit' ? ['post','lookup','post','lookup','post']
      : retry ? ['post','lookup','post'] : ['post','lookup'], scenario);
    assert.equal(h.db.tables.ovr_bookings[0].lodgify_sync_status,
      retry || scenario === 'found' ? 'synced' : 'needs_review', scenario);
  }
});

for (const propertyId of ['603326', '603323', '728474']) {
  test('R8-6 past check-in blocks PayPal create and capture without charges ' + propertyId, async () => {
    const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
    const h = createJoinedHarness();
    const cart = { ...r7Cart(), propertyId };
    const { capture } = await r7Paypal(h, cart);
    h.setNow('2027-02-11T18:00:00Z'); // valid signed order, now one day past check-in
    let posts = 0;
    const transport = h.fetchImpl;
    h.fetchImpl = (url, init) => {
      if (url.includes('/v2/checkout/orders') && init.method === 'POST') posts++;
      return transport(url, init);
    };
    for (const res of [await r7Post(handlePaypalCreateOrder, h, { ...cart, attemptKey: 'new' }), await capture()]) {
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, 'past_checkin_date');
    }
    assert.equal(posts, 0);
    assert.equal(h.paypal.capSeq, 1);
    assert.equal(h.lodgify.bookingsCreated, 0);
  });
}

test('R8B-4 finalizing PayPal peer protects abandoned card points', async () => {
  const h = createJoinedHarness();
  const { orderId } = await r7Paypal(h);
  const events = h.db.tables.ovr_payment_events;
  const op = events.find(r => r.stripe_event_id === 'op:paypal:' + orderId);
  op.event_type = 'op_paypal:finalizing';
  h.db.tables.ovr_bookings.push({ booking_ref: 'held', payment_status: 'pending', points_redeemed: 20,
    stripe_payment_intent_id: 'pi_held' });
  events.push({ stripe_event_id: 'op:points:held', event_type: 'op_points:reserved', received_at: h.now().toISOString(),
    payload_summary: { points_redeemed: 20, claim_key: op.payload_summary.claim_key, booking_ref: 'held' } });
  h.advanceMs(25 * 3600000);
  const result = await r7Sweep(h, {}, 409);
  assert.equal(result.sweep.abandonedPointsChecked, 0);
  assert.equal(events.find(r => r.stripe_event_id === 'op:points:held').event_type, 'op_points:reserved');
});

test('R8B-5 only close watched orders after 24 hours missing without capture evidence', async () => {
  for (const captured of [false, true]) {
    const h = createJoinedHarness();
    const { orderId } = await r7Paypal(h);
    const op = () => h.db.tables.ovr_payment_events.find(r => r.stripe_event_id === 'op:paypal:' + orderId);
    op().event_type = 'op_paypal:watch';
    if (captured) {
      const caps = h.paypal.orders.get(orderId).purchase_units[0].payments.captures;
      caps.push({ id: 'seen', status: 'PENDING' });
      await r7Sweep(h, {}, 409);
      caps.pop();
      h.advanceMs(3600000);
      await r7Sweep(h);
    }
    h.paypal.orders.delete(orderId);
    for (const hours of [1, 23, 1]) {
      h.advanceMs(hours * 3600000);
      const result = await r7Sweep(h, {}, captured && hours === 23 ? 409 : 200);
      if (!captured) assert.doesNotMatch(JSON.stringify(result), /paypal_lookup_unavailable/);
      if (hours === 23) assert.equal(op().event_type, 'op_paypal:watch');
    }
    assert.equal(op().event_type, captured ? 'op_paypal:watch' : 'op_paypal:closed');
  }
});

test('R8-1 PayPal outage retry races card, never re-captures, refunds a late settlement once', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness();
  const { capture, orderId } = await r7Paypal(h);
  const order = h.paypal.orders.get(orderId);
  const transport = h.fetchImpl;
  let posts = 0, refunds = 0;
  h.fetchImpl = async (url, init) => {
    if (url.endsWith('/capture')) { posts++; throw new Error('timeout'); }
    if (url.endsWith('/refund')) {
      refunds++;
      assert.ok(new Headers(init.headers).get('PayPal-Request-Id'));
      return Response.json({ id: 'refund-late', status: 'COMPLETED' });
    }
    return transport(url, init);
  };
  assert.equal((await capture()).status, 202);
  const card = () => r7Post(create, h, r7Cart());
  h.paypal.nextGetStatus = 503;
  assert.equal((await card()).status, 409);
  order.purchase_units[0].payments.captures = [{ status: 'PENDING' }];
  assert.equal((await card()).status, 409);
  order.purchase_units[0].payments.captures = [];
  await Promise.all([capture(), card()]);
  assert.equal((await card()).status, 200);
  assert.equal((await (await capture()).json()).code, 'paypal_order_closed');
  assert.equal(posts, 1);
  assert.equal(h.stripe.pis.size, 1);
  order.status = 'COMPLETED';
  order.purchase_units[0].payments.captures.push({ id: 'late', status: 'COMPLETED', amount: order.purchase_units[0].amount });
  assert.notEqual((await capture()).status, 200);
  for (let i = 0; i < 2; i++) { h.advanceMs(3600000); await r7Sweep(h); }
  assert.equal(refunds, 1);
  assert.equal(h.lodgify.bookingsCreated, 0);
});

test('R8B-2 only confirmed PayPal returns reopen a completed order', async () => {
  const { handlePaypalCreateOrder: create } = await import('../supabase/functions/paypal-create-order/index.ts');
  for (const state of ['watch', 'returned', 'closed']) {
    const h = createJoinedHarness();
    const { orderId } = await r7Paypal(h);
    const order = h.paypal.orders.get(orderId);
    const op = h.db.tables.ovr_payment_events.find(r => r.stripe_event_id === 'op:paypal:' + orderId);
    op.event_type = 'op_paypal:' + state;
    const cap = { id: 'late', status: 'PENDING', amount: order.purchase_units[0].amount };
    order.status = 'COMPLETED';
    order.purchase_units[0].payments.captures.push(cap);
    const retry = () => r7Post(create, h, r7Cart());
    assert.equal((await retry()).status, 409);
    cap.status = 'COMPLETED';
    assert.equal((await retry()).status, 409);
    if (state === 'watch') continue;
    if (state === 'returned') {
      op.refund_id = 'confirmed-refund';
      op.payload_summary.capture_id = cap.id;
    } else cap.status = 'REFUNDED';
    const next = await retry();
    assert.equal(next.status, 200);
    assert.notEqual((await next.json()).orderId, orderId);
  }
});

test('R8-1 card retry recovers a completed PayPal capture instead of charging again', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness();
  const { capture } = await r7Paypal(h);
  const transport = h.fetchImpl;
  h.fetchImpl = async (url, init) => {
    const res = await transport(url, init);
    if (url.endsWith('/capture')) throw new Error('reply lost');
    return res;
  };
  assert.equal((await capture()).status, 202);
  assert.equal((await r7Post(create, h, r7Cart())).status, 409);
  assert.equal(h.stripe.pis.size, 0);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'paid');
  assert.equal(h.lodgify.bookingsCreated, 1);
});

test('R8B-3 deposit dependency errors retry, live locks block and abandoned locks expire', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder: paypal } = await import('../supabase/functions/paypal-create-order/index.ts');
  const cart = r7Cart(true), h = createJoinedHarness();
  const card = () => r7Post(create, h, cart);
  const retry = async response => {
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.retryable, true);
    assert.match(body.error, /try again in a moment/i);
  };
  const pp = await r7Paypal(h, cart);
  const transport = h.fetchImpl;
  let fail;
  h.fetchImpl = async (url, init) => fail?.(decodeURIComponent(url), init)
    ? new Response(null, { status: 503 }) : transport(url, init);
  fail = (url, init) => url.endsWith('/ovr_payment_events') && init.method === 'POST';
  await retry(await card());
  fail = url => url.includes('select=deposit_status,deposit_payment_intent_id');
  await retry(await r7Post(paypal, h, cart));
  await retry(await pp.capture());
  fail = url => url.includes('stripe_event_id=eq.op:paypal:');
  await retry(await r7Post(paypal, h, cart));
  fail = (url, init) => url.includes('op:deposit-checkout:') && init.method === 'PATCH';
  await retry(await card());
  fail = (url, init) => init.method === 'PATCH' && init.body?.includes('op_deposit_checkout:free');
  assert.equal((await card()).status, 200);
  fail = null;
  h.advanceMs(120000);
  assert.equal((await card()).status, 409);
  h.advanceMs(61000);
  h.stripe.nextGetStatus = 503;
  await retry(await card());
  assert.equal((await card()).status, 200);
  assert.equal(h.stripe.pis.size, 1);
});

test('R8B-6 a fully refunded deposit starts a fresh shared attempt, a partial refund still blocks', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness(), cart = r7Cart(true);
  const card = () => r7Post(create, h, cart);
  const first = (await (await card()).json()).paymentIntentId;
  const deposit = h.db.tables.ovr_security_deposits[0];
  h.stripe.pis.get(first).status = 'succeeded';
  deposit.deposit_status = 'refunded_partial';
  assert.equal((await card()).status, 409);
  deposit.deposit_status = 'refunded_full';
  const next = await card();
  assert.equal(next.status, 200);
  assert.notEqual((await next.json()).paymentIntentId, first);
  const pp = await r7Paypal(h, cart);
  assert.equal((await pp.capture()).status, 200);
  assert.equal((await card()).status, 409);
  h.db.tables.ovr_security_deposits.find(d => d.deposit_payment_intent_id === 'paypal-order:' + pp.orderId).deposit_status = 'refunded_full';
  assert.notEqual((await r7Paypal(h, cart)).orderId, pp.orderId);
  assert.equal((await card()).status, 200);
});

test('R8B-7 journal-less legacy PayPal deposit cannot capture or block a fresh payment', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness(), cart = r7Cart(true);
  const pp = await r7Paypal(h, cart);
  const events = h.db.tables.ovr_payment_events;
  events.splice(events.findIndex(r => r.stripe_event_id === 'op:paypal:' + pp.orderId), 1);
  assert.equal((await r7Post(create, h, cart)).status, 200);
  assert.equal((await pp.capture()).status, 409);
  assert.equal(h.paypal.capSeq, 1);
  assert.equal([...h.stripe.pis.values()][0].status, 'requires_payment_method');
  assert.notEqual((await r7Paypal(h, cart)).orderId, pp.orderId, 'do not replay the uncapturable order');
});

test('R8-3 one deposit across devices: simultaneous cards, decline, processing and abandoned attempts', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder: paypal } = await import('../supabase/functions/paypal-create-order/index.ts');
  const h = createJoinedHarness();
  const a = r7Cart(true), b = { ...a, attemptKey: 'other-device' };
  const card = cart => r7Post(create, h, cart);
  const pair = await Promise.all([card(a), card(b)]);
  assert.equal(pair.filter(r => r.status === 200).length, 1);
  assert.equal(h.stripe.pis.size, 1);
  const pi = [...h.stripe.pis.values()][0];
  assert.equal((await (await card(b)).json()).paymentIntentId, pi.id);
  assert.equal((await r7Webhook(h, pi, 'payment_failed')).status, 200);
  assert.equal((await (await card(a)).json()).paymentIntentId, pi.id);
  for (const status of ['processing', 'succeeded']) {
    pi.status = status;
    for (const handler of [create, paypal]) {
      const res = await r7Post(handler, h, b);
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /deposit.*(being paid|already paid)/i);
    }
  }
  pi.status = 'canceled';
  const retry = await card(b);
  assert.equal(retry.status, 200);
  assert.notEqual((await retry.json()).paymentIntentId, pi.id);
});

test('R8-3 PayPal and Venmo race for the same deposit, card cannot slip through capture', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness();
  const cart = r7Cart(true);
  const first = await r7Paypal(h, cart);
  const second = await r7Paypal(h, { ...cart, fundingSource: 'venmo', attemptKey: 'venmo' });
  const original = h.fetchImpl;
  let during;
  h.fetchImpl = async (url, init) => {
    if (url.endsWith('/capture')) during = await r7Post(create, h, { ...cart, attemptKey: 'mobile' });
    return original(url, init);
  };
  const pair = await Promise.all([first.capture(), second.capture()]);
  assert.equal(pair.filter(r => r.status === 200).length, 1);
  assert.equal(h.paypal.capSeq, 2);
  assert.equal(during.status, 409);
  assert.equal(h.stripe.pis.size, 0);
  assert.equal((await second.capture()).status, pair[1].status);
});

test('R8-3 PayPal cannot capture if the other device submitted its card during cancellation', async () => {
  const { handleCreatePaymentIntent: create } = await import('../supabase/functions/create-payment-intent/index.ts');
  const h = createJoinedHarness(), cart = r7Cart(true);
  const pp = await r7Paypal(h, cart);
  const card = await r7Post(create, h, { ...cart, attemptKey: 'different' });
  const pi = h.stripe.pis.get((await card.json()).paymentIntentId);
  h.hooks.onStripeCancelAttempt = () => { pi.status = 'processing'; };
  assert.equal((await pp.capture()).status, 409);
  assert.equal(h.paypal.capSeq, 1);
  pi.status = 'requires_payment_method';
  h.hooks.onStripeCancelAttempt = null;
  h.paypal.nextCaptureStatus = 422;
  assert.equal((await pp.capture()).status, 422);
  assert.equal(pi.status, 'canceled');
  assert.equal((await r7Post(create, h, cart)).status, 200);
});

test('R8-1 lost late-refund reply is never submitted twice', async () => {
  const h = createJoinedHarness();
  const { capture, orderId } = await r7Paypal(h);
  h.paypal.nextCaptureStatus = 503;
  assert.equal((await capture()).status, 202);
  assert.equal((await (await capture()).json()).code, 'paypal_order_closed');
  const order = h.paypal.orders.get(orderId);
  order.status = 'COMPLETED';
  const unit = order.purchase_units[0];
  unit.payments.captures.push({ id: 'uncertain', status: 'COMPLETED', amount: unit.amount });
  const transport = h.fetchImpl;
  let attempts = 0;
  h.fetchImpl = (url, init) => {
    if (url.endsWith('/refund')) { attempts++; return Promise.reject(new Error('reply lost')); }
    return transport(url, init);
  };
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  for (let i = 0; i < 2; i++) {
    h.advanceMs(86400000);
    const result = await r7Post(handleAutoRefundDeposits, h, {}, { Authorization: 'Bearer ' + CRON_SECRET });
    assert.equal(result.status, 409);
    assert.match(await result.text(), /paypal_late_(capture_unresolved|refund_unconfirmed)/);
  }
  assert.equal(attempts, 1);
  assert.equal(h.lodgify.bookingsCreated, 0);
});

function createJoinedHarness({ nowMsStart = Date.parse('2027-01-10T12:00:00.000Z'), loyaltyAccounts = [] } = {}) {
  let currentMs = nowMsStart;
  const now = () => new Date(currentMs);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: loyaltyAccounts.map((a) => ({ ...a }))
    }
  });

  const stripe = {
    pis: new Map(),
    refunds: new Map(),
    piSeq: 1,
    rfSeq: 1,
    nextCreateStatus: null,
    nextGetStatus: null,
    nextCancelStatus: null,
    nextUpdateStatus: null
  };

  const paypal = {
    orders: new Map(),
    ordSeq: 1,
    capSeq: 1,
    rfSeq: 1,
    nextGetStatus: null,
    nextCreateStatus: null,
    nextCaptureStatus: null,
    nextCaptureBody: null
  };

  const lodgify = {
    roomRate: 300,
    tax: 36.75,
    fees: 0,
    bookingsCreated: 0,
    calls: []
  };

  const hooks = {
    onDbFetch: null,
    onStripeCancelAttempt: null,
    onPaypalOrderGet: null
  };

  const fetchImpl = async (urlRaw, init = {}) => {
    const url = String(urlRaw);
    const method = String(init.method || 'GET').toUpperCase();

    if (url.startsWith(`${OGID_SUPABASE_URL}/auth/v1/user`)) {
      const auth = new Headers(init.headers).get('authorization') || '';
      const token = auth.replace(/^Bearer\s+/i, '');
      if (token.startsWith('user:')) {
        const uid = token.slice(5);
        return new Response(JSON.stringify({ id: uid, email: `${uid}@example.com` }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'invalid' }), { status: 401 });
    }

    if (url.startsWith(SUPABASE_URL)) {
      if (hooks.onDbFetch) {
        const override = await hooks.onDbFetch(url, init, db);
        if (override) return override;
      }
      return db.handleRequest(url, init);
    }

    if (url.startsWith('https://api.lodgify.com/')) {
      lodgify.calls.push({ method, url });
      if (url.includes('/v2/quote/')) {
        return makeRoomQuote(url, lodgify.roomRate, lodgify.tax, lodgify.fees);
      }
      if (url.includes('/v2/availability/')) {
        const u = new URL(url);
        const propId = u.pathname.split('/').pop();
        return new Response(JSON.stringify([{
          property_id: Number(propId),
          periods: [{ start: u.searchParams.get('start'), end: u.searchParams.get('end'), available: 1 }]
        }]), { status: 200 });
      }
      if (url.includes('/v1/reservation/booking') && method === 'POST') {
        lodgify.bookingsCreated += 1;
        return new Response(JSON.stringify(9000 + lodgify.bookingsCreated), { status: 201 });
      }
      if (url.includes('/v1/reservation/booking') && method === 'GET') {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (url.startsWith('https://api.stripe.com/v1/')) {
      const form = typeof init.body === 'string' ? new URLSearchParams(init.body) : new URLSearchParams();
      if (url.includes('/payment_intents') && !url.includes('/payment_intents/') && method === 'POST') {
        if (stripe.nextCreateStatus) {
          const st = stripe.nextCreateStatus;
          stripe.nextCreateStatus = null;
          return new Response(JSON.stringify({ error: { message: `fake stripe ${st}` } }), { status: st });
        }
        const id = `pi_r6_${stripe.piSeq++}`;
        const metadata = {};
        for (const [k, v] of form.entries()) {
          const m = k.match(/^metadata\[(.+)\]$/);
          if (m) metadata[m[1]] = v;
        }
        const pi = {
          id,
          object: 'payment_intent',
          client_secret: `${id}_secret_fake`,
          amount: Number(form.get('amount') || 0),
          currency: 'usd',
          status: 'requires_payment_method',
          metadata,
          latest_charge: null,
          setup_future_usage: form.get('setup_future_usage') || null
        };
        stripe.pis.set(id, pi);
        return new Response(JSON.stringify(pi), { status: 200 });
      }

      const cancelMatch = url.match(/\/payment_intents\/([^/?]+)\/cancel$/);
      if (cancelMatch && method === 'POST') {
        const id = decodeURIComponent(cancelMatch[1]);
        if (hooks.onStripeCancelAttempt) await hooks.onStripeCancelAttempt(id, stripe);
        if (stripe.nextCancelStatus) {
          const st = stripe.nextCancelStatus;
          stripe.nextCancelStatus = null;
          return new Response(JSON.stringify({ error: { message: `fake cancel ${st}` } }), { status: st });
        }
        const pi = stripe.pis.get(id);
        if (!pi) return new Response(JSON.stringify({ error: { code: 'resource_missing' } }), { status: 404 });
        if (pi.status === 'succeeded' || pi.status === 'processing') {
          return new Response(JSON.stringify({ error: { code: 'payment_intent_unexpected_state', message: 'cannot cancel paid PI' } }), { status: 400 });
        }
        pi.status = 'canceled';
        return new Response(JSON.stringify(pi), { status: 200 });
      }

      const getPiMatch = url.match(/\/payment_intents\/([^/?]+)$/);
      if (getPiMatch && method === 'GET') {
        if (stripe.nextGetStatus) {
          const st = stripe.nextGetStatus;
          stripe.nextGetStatus = null;
          return new Response(JSON.stringify({ error: { message: `fake get ${st}` } }), { status: st });
        }
        const pi = stripe.pis.get(decodeURIComponent(getPiMatch[1]));
        if (!pi) return new Response(JSON.stringify({ error: { code: 'resource_missing' } }), { status: 404 });
        return new Response(JSON.stringify(pi), { status: 200 });
      }
      if (getPiMatch && method === 'POST') {
        if (stripe.nextUpdateStatus) {
          const st = stripe.nextUpdateStatus;
          stripe.nextUpdateStatus = null;
          return new Response(JSON.stringify({ error: { message: `fake update ${st}` } }), { status: st });
        }
        const pi = stripe.pis.get(decodeURIComponent(getPiMatch[1]));
        if (!pi) return new Response(JSON.stringify({ error: { code: 'resource_missing' } }), { status: 404 });
        for (const [k, v] of form.entries()) {
          const m = k.match(/^metadata\[(.+)\]$/);
          if (m) pi.metadata[m[1]] = v;
        }
        if (form.has('setup_future_usage')) pi.setup_future_usage = form.get('setup_future_usage') || null;
        return new Response(JSON.stringify(pi), { status: 200 });
      }

      if (url.includes('/refunds') && method === 'GET') {
        const u = new URL(url);
        const ch = u.searchParams.get('charge');
        const list = [...stripe.refunds.values()].filter((r) => !ch || r.charge === ch);
        return new Response(JSON.stringify({ data: list, has_more: false }), { status: 200 });
      }
      if (url.includes('/refunds') && method === 'POST') {
        const id = `re_r6_${stripe.rfSeq++}`;
        const rf = {
          id,
          object: 'refund',
          charge: form.get('charge'),
          payment_intent: form.get('payment_intent') || null,
          amount: Number(form.get('amount') || 0),
          currency: 'usd',
          status: 'succeeded',
          metadata: Object.fromEntries([...form.entries()].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v]))
        };
        stripe.refunds.set(id, rf);
        return new Response(JSON.stringify(rf), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (url.includes('paypal.com/')) {
      if (url.includes('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_tok_r6', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/v2/checkout/orders') && method === 'POST' && !url.includes('/capture')) {
        if (paypal.nextCreateStatus) {
          const st = paypal.nextCreateStatus;
          paypal.nextCreateStatus = null;
          return new Response(JSON.stringify({ name: 'TEMP_ERR' }), { status: st });
        }
        const body = JSON.parse(init.body || '{}');
        const id = `PPORD_R6_${paypal.ordSeq++}`;
        const pu = body.purchase_units?.[0] || {};
        const order = {
          id,
          status: 'CREATED',
          purchase_units: [{
            custom_id: pu.custom_id,
            amount: pu.amount,
            payments: { captures: [] }
          }],
          payer: { name: { given_name: 'Riley', surname: 'Guest' }, email_address: 'riley@example.com' }
        };
        paypal.orders.set(id, order);
        return new Response(JSON.stringify(order), { status: 201 });
      }
      const capMatch = url.match(/\/v2\/checkout\/orders\/([^/?]+)\/capture$/);
      if (capMatch && method === 'POST') {
        const id = decodeURIComponent(capMatch[1]);
        if (paypal.nextCaptureStatus) {
          const st = paypal.nextCaptureStatus;
          const b = paypal.nextCaptureBody || { name: 'CAPTURE_ERR' };
          paypal.nextCaptureStatus = null;
          paypal.nextCaptureBody = null;
          return new Response(JSON.stringify(b), { status: st });
        }
        const order = paypal.orders.get(id);
        if (!order) return new Response(JSON.stringify({ name: 'RESOURCE_NOT_FOUND' }), { status: 404 });
        const capId = `PPCAP_R6_${paypal.capSeq++}`;
        order.status = 'COMPLETED';
        order.purchase_units[0].payments.captures.push({
          id: capId,
          status: 'COMPLETED',
          amount: order.purchase_units[0].amount
        });
        return new Response(JSON.stringify(order), { status: 201 });
      }
      const ordMatch = url.match(/\/v2\/checkout\/orders\/([^/?]+)$/);
      if (ordMatch && method === 'GET') {
        const id = decodeURIComponent(ordMatch[1]);
        if (hooks.onPaypalOrderGet) await hooks.onPaypalOrderGet(id, paypal);
        if (paypal.nextGetStatus) {
          const st = paypal.nextGetStatus;
          paypal.nextGetStatus = null;
          return new Response(JSON.stringify({ name: 'TEMP_ERR' }), { status: st });
        }
        const order = paypal.orders.get(id);
        if (!order) return new Response(JSON.stringify({ name: 'RESOURCE_NOT_FOUND' }), { status: 404 });
        return new Response(JSON.stringify(order), { status: 200 });
      }
      const getCapMatch = url.match(/\/v2\/payments\/captures\/([^/?]+)$/);
      if (getCapMatch && method === 'GET') {
        const capId = decodeURIComponent(getCapMatch[1]);
        return new Response(JSON.stringify({ id: capId, status: 'COMPLETED', seller_receivable_breakdown: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }

    return new Response(JSON.stringify({ error: `unexpected fetch ${url}` }), { status: 500 });
  };

  return {
    db,
    stripe,
    paypal,
    lodgify,
    hooks,
    fetchImpl,
    env: makeEnv(),
    now,
    setNow: (isoOrMs) => { currentMs = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs); },
    advanceMs: (ms) => { currentMs += ms; }
  };
}

// ============================================================================
// 1. Joined lifecycle: Card stay WITHOUT points (create -> prepare_confirm -> webhook processing -> succeeded -> sweep)
// ============================================================================
test('R6-1: Card stay without points runs create -> prepare_confirm -> processing -> succeeded -> sweep', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness();

  const createRes = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-10',
        departure: '2027-02-13',
        guests: 2,
        expectedTotalCents: 43675,
        attemptKey: 'r6-card-nopoints-1',
        guestName: 'Pending Guest',
        guestEmail: 'pending@example.invalid'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(createRes.status, 200);
  const cData = await createRes.json();
  const piId = cData.paymentIntentId;
  assert.ok(piId);

  const prepRes = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'prepare_confirm',
        paymentIntentId: piId,
        attemptKey: 'r6-card-nopoints-1',
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-10',
        departure: '2027-02-13',
        guests: 2,
        expectedTotalCents: 43675,
        guestName: 'Jordan Taylor',
        guestEmail: 'jordan@example.com',
        guestPhone: '3305550101',
        referralCode: 'FRIEND10'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(prepRes.status, 200);

  const pi = h.stripe.pis.get(piId);
  pi.status = 'processing';
  const evProc = signStripeEvent({
    id: 'evt_r6_proc_1',
    type: 'payment_intent.processing',
    data: { object: { id: piId, amount: 43675, currency: 'usd', metadata: pi.metadata } }
  });
  const whProc = await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': evProc.header },
      body: evProc.raw
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(whProc.status, 200);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'processing');
  assert.equal(h.lodgify.bookingsCreated, 0);

  pi.status = 'succeeded';
  pi.latest_charge = 'ch_r6_1';
  const evPaid = signStripeEvent({
    id: 'evt_r6_paid_1',
    type: 'payment_intent.succeeded',
    data: { object: { id: piId, amount: 43675, amount_received: 43675, currency: 'usd', latest_charge: 'ch_r6_1', metadata: pi.metadata } }
  });
  const whPaid = await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': evPaid.header },
      body: evPaid.raw
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(whPaid.status, 200);
  const bk = h.db.tables.ovr_bookings[0];
  assert.equal(bk.payment_status, 'paid');
  assert.equal(bk.guest_name, 'Jordan Taylor');
  assert.equal(bk.guest_email, 'jordan@example.com');
  assert.equal(bk.referral_code, 'FRIEND10');
  assert.equal(h.db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  assert.equal(h.lodgify.bookingsCreated, 1);

  h.setNow('2027-02-16T12:00:00.000Z');
  const swRes = await handleAutoRefundDeposits(
    new Request('https://example.test/auto-refund-deposits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(swRes.status, 200);
  assert.equal(h.db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(h.stripe.refunds.size, 1);
  assert.equal([...h.stripe.refunds.values()][0].amount, 10000);
});

// ============================================================================
// 2. Card decline -> cancel releases points, retry re-reserves with fresh started_at & deducts once
// ============================================================================
test('R6-2: Card decline -> payment_intent.canceled transitions failed->canceled, releases points, retry refreshes started_at', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness({
    loyaltyAccounts: [{ id: 'acc-1', oilgate_user_id: 'user-r6', guest_email: 'user-r6@example.com', referral_code: 'REFR6A', points_balance: 4000 }]
  });

  const c1 = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-r6' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-20',
        departure: '2027-02-23',
        guests: 2,
        redeemPoints: true,
        pointsToRedeem: 4000,
        expectedTotalCents: 43475,
        attemptKey: 'r6-card-pts-retry'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(c1.status, 200);
  const d1 = await c1.json();
  assert.equal(h.db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // Decline keeps points reserved
  const pi1 = h.stripe.pis.get(d1.paymentIntentId);
  const evFail = signStripeEvent({
    id: 'evt_r6_fail_1',
    type: 'payment_intent.payment_failed',
    data: { object: { id: pi1.id, metadata: pi1.metadata } }
  });
  await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': evFail.header }, body: evFail.raw }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'failed');
  assert.equal(h.db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // Cancel after decline MUST transition failed -> canceled and release reserved points!
  const evCancel = signStripeEvent({
    id: 'evt_r6_cancel_1',
    type: 'payment_intent.canceled',
    data: { object: { id: pi1.id, metadata: pi1.metadata } }
  });
  await handleStripeWebhook(
    new Request('https://example.test/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': evCancel.header }, body: evCancel.raw }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'canceled', 'declined booking must transition failed -> canceled on payment_intent.canceled');
  assert.equal(h.db.tables.ovr_loyalty_accounts[0].points_balance, 4000, 'points must be released when declined PI is canceled');

  // Re-reserve >24h later with the SAME booking_ref via reservePoints directly should stamp fresh started_at
  h.advanceMs(30 * 60 * 60 * 1000);
  const { reservePoints } = await import('../supabase/functions/_shared/loyalty-redemption.ts');
  const rsvAgain = await reservePoints(
    { supabaseUrl: SUPABASE_URL, dbHeaders: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' }, fetchImpl: h.fetchImpl },
    { bookingRef: d1.bookingRef, oilgateUserId: 'user-r6', points: 4000, discountCents: 200, provider: 'stripe', attemptId: 'r6-card-pts-retry', nowIso: h.now().toISOString() }
  );
  assert.equal(rsvAgain.ok, true);
  const ptsOp = h.db.tables.ovr_payment_events.find((r) => r.stripe_event_id === `op:points:${d1.bookingRef}`);
  assert.equal(ptsOp.event_type, 'op_points:reserved');
  assert.equal(ptsOp.payload_summary.started_at, h.now().toISOString(), 're-reserve from released must refresh started_at so sweep does not immediately expire it');

  // Running sweep right now must NOT cancel it because started_at is fresh
  h.db.tables.ovr_bookings[0].payment_status = 'pending_payment';
  const sw = await handleAutoRefundDeposits(
    new Request('https://example.test/auto-refund-deposits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(sw.status, 200);
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'pending_payment');
  assert.equal(h.db.tables.ovr_loyalty_accounts[0].points_balance, 0);
});

// ============================================================================
// 3. PayPal deposit write verification before op_paypal:paid (For 5A #1)
// ============================================================================
test('R6-3: paypal-capture-order keeps op:paypal out of op_paypal:paid if deposit write returns 0 rows or fails', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness();

  const cr = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-03-05',
        departure: '2027-03-08',
        guests: 2,
        expectedTotalCents: 43675,
        attemptKey: 'r6-pp-dep-verify'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(cr.status, 200);
  const { orderId } = await cr.json();
  h.paypal.orders.get(orderId).status = 'APPROVED';

  // Fail ONLY the deposit PATCH to collected (return 500) during capture
  let failDepOnce = true;
  h.hooks.onDbFetch = async (url, init) => {
    if (failDepOnce && url.includes('/rest/v1/ovr_security_deposits') && (init.method === 'PATCH' || init.method === 'POST')) {
      failDepOnce = false;
      return new Response(JSON.stringify({ message: 'simulated deposit write error' }), { status: 500 });
    }
    return null;
  };

  const cap1 = await handlePaypalCaptureOrder(
    new Request('https://example.test/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId,
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-03-05',
        departure: '2027-03-08',
        guests: 2,
        expectedTotalCents: 43675,
        attemptKey: 'r6-pp-dep-verify'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  const cap1Body = await cap1.json().catch(() => ({}));
  assert.equal(cap1.status, 202, `deposit write failure post-capture must return 202 processing (got ${cap1.status}: ${JSON.stringify(cap1Body)})`);
  const opAfterFail = h.db.tables.ovr_payment_events.find((r) => r.stripe_event_id === `op:paypal:${orderId}`);
  assert.notEqual(opAfterFail?.event_type, 'op_paypal:paid', 'op:paypal must NOT become paid before deposit row is verified collected');

  // Sweep recovers the deposit and transitions op:paypal -> op_paypal:paid cleanly
  h.hooks.onDbFetch = null;
  h.advanceMs(15 * 60 * 1000);
  const sw = await handleAutoRefundDeposits(
    new Request('https://example.test/auto-refund-deposits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(sw.status, 200);
  assert.equal(h.db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  assert.equal(h.db.tables.ovr_payment_events.find((r) => r.stripe_event_id === `op:paypal:${orderId}`).event_type, 'op_paypal:paid');
});

// ============================================================================
// 4. PayPal INSTRUMENT_DECLINED + restart retry (captures[0]=DECLINED, captures[1]=COMPLETED)
// ============================================================================
test('R6-4: PayPal retry with captures[0]=DECLINED and captures[1]=COMPLETED is treated as COMPLETED by both capture and sweep', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness({
    loyaltyAccounts: [{ id: 'acc-pp', oilgate_user_id: 'user-pp', guest_email: 'user-pp@example.com', referral_code: 'REFR6B', points_balance: 4000 }]
  });

  const cr = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-pp' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-03-12',
        departure: '2027-03-15',
        guests: 2,
        redeemPoints: true,
        pointsToRedeem: 4000,
        expectedTotalCents: 43475,
        attemptKey: 'r6-pp-retry-cap'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(cr.status, 200);
  const { orderId } = await cr.json();

  // First capture fails INSTRUMENT_DECLINED, then second succeeds with captures[0]=DECLINED, captures[1]=COMPLETED
  const ord = h.paypal.orders.get(orderId);
  ord.status = 'COMPLETED';
  ord.purchase_units[0].payments.captures = [
    { id: 'CAP_DECL_1', status: 'DECLINED', amount: { currency_code: 'USD', value: '434.75' } },
    { id: 'CAP_OK_2', status: 'COMPLETED', amount: { currency_code: 'USD', value: '434.75' } }
  ];

  const cap = await handlePaypalCaptureOrder(
    new Request('https://example.test/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-pp' },
      body: JSON.stringify({
        orderId,
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-03-12',
        departure: '2027-03-15',
        guests: 2,
        expectedTotalCents: 43475,
        attemptKey: 'r6-pp-retry-cap'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(cap.status, 200, 'captures[1]=COMPLETED must succeed even when captures[0]=DECLINED');
  assert.equal(h.db.tables.ovr_bookings[0].payment_status, 'paid');
  assert.equal(h.db.tables.ovr_security_deposits[0].deposit_charge_id, 'paypal:CAP_OK_2');
  assert.equal(h.db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // Also test sweep on another order with captures[0]=DECLINED, captures[1]=COMPLETED
  const cr2 = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-03-18',
        departure: '2027-03-21',
        guests: 2,
        expectedTotalCents: 43675,
        attemptKey: 'r6-pp-retry-sweep'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  const { orderId: ordId2 } = await cr2.json();
  const ord2 = h.paypal.orders.get(ordId2);
  ord2.status = 'COMPLETED';
  ord2.purchase_units[0].payments.captures = [
    { id: 'CAP2_DECL_1', status: 'DECLINED', amount: { currency_code: 'USD', value: '436.75' } },
    { id: 'CAP2_OK_2', status: 'COMPLETED', amount: { currency_code: 'USD', value: '436.75' } }
  ];
  h.advanceMs(20 * 60 * 1000);
  const sw = await handleAutoRefundDeposits(
    new Request('https://example.test/auto-refund-deposits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(sw.status, 200, `sweep returned ${sw.status}: ${await sw.clone().text()}`);
  const op2 = h.db.tables.ovr_payment_events.find((r) => r.stripe_event_id === `op:paypal:${ordId2}`);
  assert.equal(op2.event_type, 'op_paypal:paid', 'sweep must pick COMPLETED capture over earlier DECLINED capture');
});

// ============================================================================
// 5. Temporary provider 4xx (401/408/409/429) fail closed (For 5A #2)
// ============================================================================
test('R6-5: Temporary 4xx (401/408/409/429) fail closed with 503 instead of creating duplicate PayPal order or wrong 4xx', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const h = createJoinedHarness();

  // First create a valid PayPal order for attemptKey
  const cr1 = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-04-01',
        departure: '2027-04-04',
        guests: 2,
        expectedTotalCents: 43675,
        attemptKey: 'r6-pp-temp-4xx'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(cr1.status, 200);
  const { orderId } = await cr1.json();

  // Now GET /v2/checkout/orders/{orderId} returns 401/408/409/429 -> MUST return 503 retryable, NEVER create a second order!
  for (const st of [401, 408, 409, 429]) {
    h.paypal.nextGetStatus = st;
    const retry = await handlePaypalCreateOrder(
      new Request('https://example.test/paypal-create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          checkoutMode: 'stay_with_deposit',
          propertyId: '603326',
          arrival: '2027-04-01',
          departure: '2027-04-04',
          guests: 2,
          expectedTotalCents: 43675,
          attemptKey: 'r6-pp-temp-4xx'
        })
      }),
      { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
    );
    assert.equal(retry.status, 503, `GET order ${st} must fail closed with 503 instead of creating duplicate order`);
    assert.equal(h.paypal.orders.size, 1, `must still have only 1 PayPal order after GET ${st} (had ${orderId})`);
  }

  // Stripe POST returning 401/408/409/429 in create-payment-intent MUST return 503 retryable
  for (const st of [401, 408, 409, 429]) {
    h.stripe.nextCreateStatus = st;
    const sr = await handleCreatePaymentIntent(
      new Request('https://example.test/create-payment-intent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          checkoutMode: 'stay_with_deposit',
          propertyId: '603326',
          arrival: '2027-04-10',
          departure: '2027-04-13',
          guests: 2,
          expectedTotalCents: 43675,
          attemptKey: `r6-st-temp-${st}`
        })
      }),
      { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
    );
    assert.equal(sr.status, 503, `Stripe POST ${st} must map to 503 temporary/retryable`);
  }
});

// ============================================================================
// 6. Card -> PayPal switch on shared attemptKey & cart paid while sweep runs
// ============================================================================
test('R6-6: Card->PayPal switch cancels open card PI & deducts points once; cart paid while sweep runs stays paid', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const h = createJoinedHarness({
    loyaltyAccounts: [{ id: 'acc-sw', oilgate_user_id: 'user-sw', guest_email: 'user-sw@example.com', referral_code: 'REFR6C', points_balance: 4000 }]
  });

  // Card create reserves points
  const cCard = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-sw' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-05-01',
        departure: '2027-05-04',
        guests: 2,
        redeemPoints: true,
        pointsToRedeem: 4000,
        expectedTotalCents: 43475,
        attemptKey: 'r6-switch-attempt'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  const { paymentIntentId: cardPi } = await cCard.json();

  // Switch to PayPal on same attemptKey
  const cPp = await handlePaypalCreateOrder(
    new Request('https://example.test/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-sw' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-05-01',
        departure: '2027-05-04',
        guests: 2,
        redeemPoints: true,
        pointsToRedeem: 4000,
        expectedTotalCents: 43475,
        attemptKey: 'r6-switch-attempt'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(cPp.status, 200);
  const { orderId } = await cPp.json();
  h.paypal.orders.get(orderId).status = 'APPROVED';

  const capPp = await handlePaypalCaptureOrder(
    new Request('https://example.test/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-sw' },
      body: JSON.stringify({
        orderId,
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-05-01',
        departure: '2027-05-04',
        guests: 2,
        expectedTotalCents: 43475,
        attemptKey: 'r6-switch-attempt'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(capPp.status, 200);
  assert.equal(h.stripe.pis.get(cardPi).status, 'canceled');
  assert.equal(h.db.tables.ovr_loyalty_accounts[0].points_balance, 0, 'points deducted once after card->PayPal switch');

  // Cart paid while sweep runs: create another >24h card cart whose PI succeeds right as sweep tries to cancel
  h.db.tables.ovr_loyalty_accounts.push({ id: 'acc-race', oilgate_user_id: 'user-race', guest_email: 'user-race@example.com', referral_code: 'REFR6D', points_balance: 4000 });
  const cRace = await handleCreatePaymentIntent(
    new Request('https://example.test/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user:user-race' },
      body: JSON.stringify({
        checkoutMode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-05-10',
        departure: '2027-05-13',
        guests: 2,
        redeemPoints: true,
        pointsToRedeem: 4000,
        expectedTotalCents: 43475,
        attemptKey: 'r6-race-card'
      })
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  const { paymentIntentId: racePi, bookingRef: raceRef } = await cRace.json();

  // Advance >24h; simulate guest paying PI right as sweep calls /cancel
  h.advanceMs(25 * 60 * 60 * 1000);
  h.hooks.onStripeCancelAttempt = async (id, stripe) => {
    if (id === racePi) {
      stripe.pis.get(id).status = 'succeeded';
      stripe.pis.get(id).latest_charge = 'ch_race_paid';
    }
  };
  const swRace = await handleAutoRefundDeposits(
    new Request('https://example.test/auto-refund-deposits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }),
    { fetchImpl: h.fetchImpl, env: h.env, now: h.now }
  );
  assert.equal(swRace.status, 200);
  const raceBk = h.db.tables.ovr_bookings.find((b) => b.booking_ref === raceRef);
  assert.notEqual(raceBk.payment_status, 'canceled', 'cart paid while sweep ran must NEVER be marked canceled');
  assert.equal(h.db.tables.ovr_loyalty_accounts.find((a) => a.id === 'acc-race').points_balance, 0, 'points must NOT be released when PI paid during sweep');
});

// ============================================================================
// 7. Inline confirmPayment processing UI check (For 5A #4)
// ============================================================================
test('R6-7: universal-payments.js handles inline paymentIntent.status === processing cleanly', () => {
  const src = fs.readFileSync(path.join(REPO, 'payments/universal-payments.js'), 'utf8');
  const expressIdx = src.indexOf('const { error, paymentIntent } = await stripe.confirmPayment(');
  assert.ok(expressIdx > -1);
  const expressSlice = src.slice(expressIdx, expressIdx + 1400);
  assert.match(expressSlice, /paymentIntent\?\.status === 'processing'/, 'Express checkout confirm must handle inline processing status');

  const submitIdx = src.indexOf('const { error, paymentIntent } = await state.stripeInstance.confirmPayment(');
  assert.ok(submitIdx > -1);
  const submitSlice = src.slice(submitIdx, submitIdx + 1400);
  assert.match(submitSlice, /paymentIntent\?\.status === 'processing'/, 'Form submit confirm must handle inline processing status');
});
