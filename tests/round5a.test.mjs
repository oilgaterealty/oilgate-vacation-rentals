import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

// ============================================================================
// Reusable browser checkout DOM harness for mountUniversalCheckout tests
// ============================================================================

function createFakeEl(tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  return {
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
    dispatchEvent: async (ev) => {
      const e = typeof ev === 'string' ? { type: ev, preventDefault: () => {} } : { preventDefault: () => {}, ...ev };
      const arr = listeners.get(e.type) || [];
      for (const fn of arr) await fn(e);
    },
    focus: () => {},
    scrollIntoView: () => {},
    closest: () => null,
    querySelector: () => createFakeEl('div'),
    querySelectorAll: () => [],
    get innerHTML() { return this._innerHTML; },
    set innerHTML(v) { this._innerHTML = String(v || ''); }
  };
}

function createFakeCheckoutEnv({ search = '', stripe = null, paypal = null, oilgateAccount = null, fetchImpl = null } = {}) {
  const bySelector = new Map();
  const ensure = (sel, tag = 'div') => {
    if (!bySelector.has(sel)) bySelector.set(sel, createFakeEl(tag));
    return bySelector.get(sel);
  };
  const fallbackLink = createFakeEl('a');
  fallbackLink.href = 'https://checkout.lodgify.com/en/ogr/603326/reservation';
  const docSelectors = new Map();
  const ensureDoc = (sel, tag = 'div') => {
    if (!docSelectors.has(sel)) docSelectors.set(sel, createFakeEl(tag));
    return docSelectors.get(sel);
  };
  const winListeners = new Map();

  for (const [sel, tag] of [
    ['[data-up-pay-btn]', 'button'],
    ['[data-up-express-wrap]', 'div'],
    ['#up-paypal-venmo-slot', 'div'],
    ['#up-paypal-btn-slot', 'div'],
    ['#up-venmo-btn-slot', 'div'],
    ['#up-payment-element', 'div'],
    ['#up-arrival', 'input'],
    ['#up-departure', 'input'],
    ['#up-stay-select', 'select'],
    ['#up-guests', 'select'],
    ['#up-reservation-id', 'input'],
    ['#up-channel-source', 'select'],
    ['#up-guest-name', 'input'],
    ['#up-guest-email', 'input'],
    ['#up-guest-phone', 'input'],
    ['#up-referral-code', 'input'],
    ['#up-redeem-rewards', 'input'],
    ['#up-save-card', 'input'],
    ['#up-terms', 'input'],
    ['[data-up-form]', 'form'],
    ['[data-up-msg]', 'p'],
    ['[data-up-preview-submit]', 'button'],
    ['[data-up-preview-box]', 'div'],
    ['[data-up-stripe-area]', 'div'],
    ['[data-up-stripe-submit-row]', 'div'],
    ['[data-up-method-grid]', 'div'],
    ['[data-up-method-hint]', 'p'],
    ['[data-up-return-status]', 'div'],
    ['[data-up-didit-card]', 'div'],
    ['[data-up-save-card-wrap]', 'div'],
    ['[data-up-rewards-box]', 'div'],
    ['[data-up-rewards-sub]', 'span'],
    ['[data-up-ogid-status]', 'span'],
    ['[data-up-ogid-signin]', 'button'],
    ['[data-up-prop-img]', 'img'],
    ['[data-up-prop-name]', 'strong'],
    ['[data-up-prop-meta]', 'span'],
    ['[data-up-rate-label]', 'dt'],
    ['[data-up-subtotal]', 'dd'],
    ['[data-up-discount-row]', 'div'],
    ['[data-up-discount-label]', 'dt'],
    ['[data-up-discount]', 'dd'],
    ['[data-up-fees-row]', 'div'],
    ['[data-up-fees-label]', 'dt'],
    ['[data-up-fees]', 'dd'],
    ['[data-up-tax]', 'dd'],
    ['[data-up-points-row]', 'div'],
    ['[data-up-points-label]', 'dt'],
    ['[data-up-points-discount]', 'dd'],
    ['[data-up-deposit-row]', 'div'],
    ['[data-up-deposit-label]', 'dt'],
    ['[data-up-deposit]', 'dd'],
    ['[data-up-deposit-card]', 'li'],
    ['[data-up-total]', 'dd'],
    ['[data-up-btn-total]', 'span'],
    ['.up-shell', 'div'],
    ['[data-up-stay-review]', 'aside'],
    ['.up-panel-head', 'div'],
    ['.up-lead', 'p']
  ]) {
    ensure(sel, tag);
  }
  const root = createFakeEl('div');
  root.querySelector = (sel) => ensure(sel);
  root.querySelectorAll = (sel) => (sel === '[data-up-fallback-link]' ? [fallbackLink] : []);

  const storage = new Map();
  const session = new Map();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  const mockWindow = {
    location: { search, href: `https://vacationrentals.oilgaterealty.com/direct/checkout.html${search}` },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) },
    addEventListener: (ev, fn) => { const arr = winListeners.get(ev) || []; arr.push(fn); winListeners.set(ev, arr); },
    dispatchEvent: async (ev) => { for (const fn of (winListeners.get(ev.type) || [])) await fn(ev); },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    matchMedia: () => ({ matches: false }),
    ...(stripe ? { Stripe: stripe } : {}),
    ...(paypal ? { paypal } : {}),
    ...(oilgateAccount ? { OilgateAccount: oilgateAccount } : {})
  };
  globalThis.window = mockWindow;
  globalThis.document = {
    querySelector: (sel) => {
      if (sel === '[data-universal-checkout]') return null;
      if (sel.startsWith('script[src=')) return createFakeEl('script');
      return ensureDoc(sel);
    },
    querySelectorAll: () => [],
    head: { appendChild: (s) => { if (typeof s?.onload === 'function') queueMicrotask(s.onload); } },
    createElement: (tag) => createFakeEl(tag)
  };
  if (fetchImpl) globalThis.fetch = fetchImpl;

  return {
    root,
    bySelector,
    storage,
    session,
    window: mockWindow,
    restore: () => {
      globalThis.window = origWindow;
      globalThis.document = origDocument;
      globalThis.fetch = origFetch;
    }
  };
}

test('R8-2 empty browser return keeps an unknown deposit absent, real money visible and only server zero waived', async () => {
  const mount = await loadMountUniversalCheckout();
  for (const depositCents of [10000, null, undefined, 0]) {
    let request;
    const env = createFakeCheckoutEnv({
      search: '?booking_ref=BR8&payment_intent_client_secret=pi_return_secret_test',
      stripe: () => ({ retrievePaymentIntent: async () => ({ paymentIntent: { status: 'succeeded', id: 'pi_return', amount: 40000 } }) }),
      fetchImpl: async (url, init) => {
        if (url.includes('didit-create-session')) {
          request = JSON.parse(init.body);
          return Response.json({ depositCents, verificationUrl: 'https://example.test/verify' });
        }
        return Response.json({ status: 'synced', depositCents });
      }
    });
    try {
      await mount({ root: env.root, pricesData: {}, config: { enabled: true, mode: 'test',
        stripePublishableKey: 'pk_test_12345', paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
        wallets: { cards: true }, securityDeposit: { enabled: true, defaultAmountCents: 10000 } } });
      const html = env.bySelector.get('[data-up-didit-card]').innerHTML;
      assert.equal(html.includes('security deposit waived'), depositCents === 0);
      assert.equal(html.includes('data-up-deposit-status'), depositCents != null);
      if (depositCents) assert.match(html, /\$100 refundable deposit/);
      assert.match(html, /example.test\/verify/);
      assert.equal(request.paymentIntentId, 'pi_return');
    } finally { env.restore(); }
  }
});

test('R8B-1 delayed paid booking retries, check resumes POST, cached PayPal sends once and privately', async () => {
  const mount = await loadMountUniversalCheckout();
  const delays = [], posts = [];
  let ready = false, button;
  const env = createFakeCheckoutEnv({
    search: '?booking_ref=BR8&payment_intent_client_secret=pi_return_secret_test',
    stripe: () => ({ retrievePaymentIntent: async () => ({ paymentIntent: { status: 'succeeded', id: 'pi_return' } }) }),
    fetchImpl: async (url, init) => {
      if (!url.includes('didit-create-session')) return Response.json({ status: 'synced' });
      posts.push([init.method, JSON.parse(init.body).paymentIntentId]);
      return ready ? Response.json({ verificationUrl: 'https://example.test/id' }) : Response.json({ status: 'pending' }, { status: 409 });
    }
  });
  const card = env.bySelector.get('[data-up-didit-card]');
  card.querySelector = () => (button = createFakeEl('button'));
  env.window.setTimeout = (fn, ms) => { delays.push(ms); fn(); };
  try {
    await mount({ root: env.root, pricesData: {}, config: { enabled: true, mode: 'test',
      stripePublishableKey: 'pk_test_12345', paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
      wallets: { cards: true } } });
    assert.deepEqual(delays.slice(-6), [1000, 2000, 4000, 8000, 15000, 30000]);
    assert.match(card.innerHTML, /Photo ID link pending/);
    assert.doesNotMatch(card.innerHTML, /texted|emailed|link sent/i);
    ready = true;
    await button.dispatchEvent('click');
    assert.match(card.innerHTML, /example.test\/id/);
    assert.deepEqual(posts, Array(8).fill(['POST', 'pi_return']));
  } finally { env.restore(); }

  const { derivePaypalRefs } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const { bookingRef } = await derivePaypalRefs('FAKEORDER');
  const oldDeno = globalThis.Deno, oldFetch = globalThis.fetch;
  const vars = { SUPABASE_URL: 'https://fake.local', SUPABASE_SERVICE_ROLE_KEY: 'fake',
    DIDIT_API_KEY: 'fake', DIDIT_WORKFLOW_ID: 'fake', RESEND_API_KEY: 'fake' };
  const sessions = [], claims = [], emails = [], requests = [];
  let handler;
  try {
    globalThis.Deno = { env: { get: k => vars[k] }, serve: fn => { handler = fn; } };
    globalThis.fetch = async (url, init) => {
      if (url.includes('/ovr_bookings?')) return Response.json([{ payment_status: 'paid', paypal_order_id: 'FAKEORDER',
        guest_email: 'payer@example.test', guest_phone: '3305550100' }]);
      if (url.includes('/ovr_payment_events')) {
        if (init.method === 'POST' && claims.length) return new Response(null, { status: 409 });
        if (init.method === 'POST') claims.push(JSON.parse(init.body));
        return Response.json(claims);
      }
      if (url.includes('/guest_id_verifications')) {
        if (init.method === 'POST') sessions.push(JSON.parse(init.body));
        return Response.json(sessions);
      }
      if (url.includes('verification.didit.me')) {
        requests.push(JSON.parse(init.body).contact_details);
        return Response.json({ session_id: 'sid', url: 'https://example.test/id' });
      }
      if (url.includes('resend.com')) emails.push(...JSON.parse(init.body).to);
      return Response.json([]);
    };
    await import('../supabase/functions/didit-create-session/index.ts?round8b');
    const post = async data => (await handler(new Request('https://fake.local', { method: 'POST',
      body: JSON.stringify({ bookingRef, ...data }) }))).json();
    const legacy = { guestEmail: 'typed@example.test', guestPhone: '3305550199' };
    assert.deepEqual(await post({}), { status: 'pending' });
    assert.deepEqual(await post({ ...legacy, bookingRef: 'OVR-603326-20270101-ABCDEF' }), { status: 'pending' });
    assert.equal(claims.length, 0);
    for (const result of await Promise.all([post(legacy), post(legacy)])) assert.deepEqual(result, { status: 'pending' });
    assert.deepEqual(await post(legacy), { status: 'pending' });
    assert.equal((await post({ orderId: 'FAKEORDER' })).verificationUrl, 'https://example.test/id');
    assert.deepEqual(emails, ['payer@example.test']);
    assert.deepEqual(requests, [{ email: 'payer@example.test', phone: '+13305550100', send_notification_emails: true }]);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = oldDeno;
  }
});

async function withDiditRetry(run) {
  const oldDeno = globalThis.Deno, oldFetch = globalThis.fetch;
  const db = createStrictFakeSupabase();
  const booking = { payment_status: 'paid', stripe_payment_intent_id: 'pi_retry', paypal_order_id: 'ORDER',
    guest_email: 'stored@example.test', guest_phone: '3305550100' };
  const state = { db, booking, sessions: [], replies: [], calls: 0, texts: 0, emails: 0 };
  let handler;
  try {
    globalThis.Deno = { env: { get: makeEnv({ DIDIT_API_KEY: 'fake', DIDIT_WORKFLOW_ID: 'fake',
      RESEND_API_KEY: 'fake', TWILIO_ACCOUNT_SID: 'fake', TWILIO_AUTH_TOKEN: 'fake', TWILIO_FROM_NUMBER: 'fake' }) },
      serve: fn => { handler = fn; } };
    globalThis.fetch = async (url, init) => {
      if (url.includes('/ovr_payment_events')) return db.handleRequest(url, init);
      if (url.includes('/ovr_bookings?')) {
        if (init.method === 'PATCH') Object.assign(booking, JSON.parse(init.body));
        return Response.json([booking]);
      }
      if (url.includes('/guest_id_verifications')) {
        if (init.method === 'POST') {
          if (state.failSave) return new Response(null, { status: 503 });
          state.sessions.unshift(JSON.parse(init.body));
        }
        return Response.json(state.sessions.slice(0, 1));
      }
      if (url.includes('verification.didit.me')) {
        const id = ++state.calls;
        if (JSON.parse(init.body).contact_details.send_notification_emails) state.emails++;
        const reply = state.replies.shift();
        return reply ? reply() : Response.json({ session_id: 'sid' + id, url: 'https://example.test/id/' + id });
      }
      if (url.includes('twilio.com')) state.texts++;
      if (url.includes('resend.com')) state.emails++;
      return Response.json([]);
    };
    await import('../supabase/functions/didit-create-session/index.ts?retry=' + crypto.randomUUID());
    state.post = async (proof = { paymentIntentId: 'pi_retry' }) => (await handler(new Request('https://fake.local', {
      method: 'POST', body: JSON.stringify({ bookingRef: 'BR8C', ...proof })
    }))).json();
    state.age = () => {
      const row = db.tables.ovr_payment_events[0];
      row.received_at = row.payload_summary.updated_at = new Date(Date.now() - 121_000).toISOString();
    };
    await run(state);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = oldDeno;
  }
}

for (const [reason, reply] of [
  ['HTTP 500', () => new Response(null, { status: 500 })],
  ['missing ID', () => Response.json({ url: 'missing-id' })],
  ['missing URL', () => Response.json({ session_id: 'missing-url' })]
]) {
  test(`R8C immediate retry after Didit ${reason} gives a link`, () => withDiditRetry(async s => {
    s.replies.push(reply);
    assert.equal((await s.post()).status, 'pending');
    assert.equal((await s.post()).verificationUrl, 'https://example.test/id/2');
    assert.deepEqual([s.calls, s.texts, s.emails], [2, 1, 3]);
  }));
}

test('R8C a lost reply blocks a fresh retry and only one tab takes the stale claim', () => withDiditRetry(async s => {
  s.replies.push(() => { throw new Error('timeout'); });
  await s.post();
  assert.deepEqual(await s.post(), { status: 'pending' });
  assert.equal(s.calls, 1);
  s.age();
  const tabs = await Promise.all([s.post(), s.post()]);
  assert.equal(tabs.filter(t => t.verificationUrl).length, 1);
  assert.deepEqual(s.db.writes.filter(w => w.method === 'PATCH').map(w => w.matched).sort(), [0, 1]);
  assert.deepEqual([s.calls, s.texts, s.emails], [2, 1, 3]);
}));

test('R8C recover a pre-fix claim with only a booking pointer after two minutes', () => withDiditRetry(async s => {
  s.booking.didit_session_id = 'unsaved';
  s.db.tables.ovr_payment_events.push({ stripe_event_id: 'op:didit:BR8C', event_type: 'op_didit:requested',
    payment_intent_id: null, received_at: new Date().toISOString(), payload_summary: {} });
  assert.deepEqual(await s.post(), { status: 'pending' });
  s.age();
  assert.equal((await s.post()).verificationUrl, 'https://example.test/id/1');
  assert.deepEqual([s.calls, s.texts, s.emails], [1, 1, 2]);
}));

test('R8C an unsaved session is retryable after two minutes', () => withDiditRetry(async s => {
  s.failSave = true;
  await s.post();
  assert.equal(s.booking.didit_session_id, undefined);
  s.failSave = false;
  assert.deepEqual(await s.post(), { status: 'pending' });
  s.age();
  assert.equal((await s.post()).verificationUrl, 'https://example.test/id/2');
  assert.deepEqual([s.calls, s.texts, s.emails], [2, 2, 4]);
}));

test('R8C replace expired and abandoned sessions once with matching proof, never declined or in review', () => withDiditRetry(async s => {
  await s.post();
  s.sessions[0].status = 'expired';
  for (const proof of [{ paymentIntentId: 'wrong' }, { orderId: 'wrong' }, { guestEmail: 'wrong@example.test' }]) {
    assert.deepEqual(await s.post(proof), { status: 'pending' });
  }
  assert.equal(s.calls, 1);
  const tabs = await Promise.all([s.post(), s.post({ orderId: 'ORDER' })]);
  assert.ok(tabs.some(t => t.verificationUrl === 'https://example.test/id/2'));
  assert.equal((await s.post({ orderId: 'ORDER' })).sessionId, 'sid2');
  s.sessions[0].status = 'abandoned';
  assert.deepEqual(await s.post({ guestEmail: 'STORED@example.test' }), { status: 'pending' });
  assert.equal(s.sessions[0].didit_session_id, 'sid3');
  s.age();
  for (const status of ['declined', 'in_review']) {
    s.sessions[0].status = status;
    await s.post();
  }
  assert.deepEqual([s.calls, s.texts, s.emails], [3, 3, 6]);
}));

test('R8B-8 Didit diagnostics log only the booking reference', () => {
  const source = fs.readFileSync(new URL('../supabase/functions/didit-create-session/index.ts', import.meta.url), 'utf8');
  const logs = source.match(/console\.(?:error|warn)\(.*$/gm);
  assert.ok(logs?.length);
  for (const log of logs) assert.match(log, /^console\.(?:error|warn)\('[^']+', \{ bookingRef \}\);$/);
});

test('R8-2 Didit resolves paid contact privately and returns nullable server cents', async () => {
  const oldDeno = globalThis.Deno, oldFetch = globalThis.fetch;
  let handler, sent;
  const booking = { booking_ref: 'BR8', payment_status: 'paid', stripe_payment_intent_id: 'pi_return',
    guest_email: 'stored@example.test', guest_name: 'Private Guest', guest_phone: '3305550100', deposit_amount_cents: 10000 };
  try {
    const vars = { SUPABASE_URL: 'https://fake.local', SUPABASE_SERVICE_ROLE_KEY: 'fake',
      DIDIT_API_KEY: 'fake', DIDIT_WORKFLOW_ID: 'fake', RESEND_API_KEY: 'fake' };
    globalThis.Deno = { env: { get: k => vars[k] }, serve: fn => { handler = fn; } };
    globalThis.fetch = async (url, init) => {
      if (url.includes('/ovr_bookings?')) return Response.json([booking]);
      if (url.endsWith('/ovr_payment_events')) return Response.json([JSON.parse(init.body)]);
      if (url.includes('verification.didit.me')) return Response.json({ url: 'https://example.test/id', session_id: 'sid' });
      if (url.includes('resend.com')) sent = JSON.parse(init.body).to;
      return Response.json([]);
    };
    await import('../supabase/functions/didit-create-session/index.ts?round8');
    const res = await handler(new Request('https://fake.local', { method: 'POST',
      body: JSON.stringify({ bookingRef: 'BR8', paymentIntentId: 'pi_return' }) }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).depositCents, 10000);
    assert.equal(String(sent), booking.guest_email);
    for (const cents of [10000, null, 0]) {
      booking.deposit_amount_cents = cents;
      const data = await (await handler(new Request('https://fake.local?bookingRef=BR8'))).json();
      assert.equal(data.booking.depositCents, cents);
      assert.doesNotMatch(JSON.stringify(data), /Private Guest|stored@|3305550100/);
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = oldDeno;
  }
});

test('didit-create-session rejects anonymous or invalid-token POST without bookingRef with 401 and zero provider calls', async () => {
  const oldDeno = globalThis.Deno, oldFetch = globalThis.fetch;
  let handler;
  let diditCalls = 0, resendCalls = 0, smsCalls = 0, authCalls = 0;
  try {
    const vars = {
      SUPABASE_URL: 'https://fake.local', SUPABASE_SERVICE_ROLE_KEY: 'fake',
      DIDIT_API_KEY: 'fake', DIDIT_WORKFLOW_ID: 'fake', RESEND_API_KEY: 'fake',
      TWILIO_ACCOUNT_SID: 'fake', TWILIO_AUTH_TOKEN: 'fake', TWILIO_FROM_NUMBER: '+13305550199'
    };
    globalThis.Deno = { env: { get: k => vars[k] }, serve: fn => { handler = fn; } };
    globalThis.fetch = async (url) => {
      if (url.includes('/auth/v1/user')) {
        authCalls++;
        return new Response(JSON.stringify({ error: 'invalid_jwt' }), { status: 401 });
      }
      if (url.includes('verification.didit.me')) { diditCalls++; return Response.json({ session_id: 's', url: 'https://example.test/id' }); }
      if (url.includes('resend.com')) { resendCalls++; return Response.json({ id: 'e' }); }
      if (url.includes('twilio.com')) { smsCalls++; return Response.json({ sid: 'm' }); }
      return Response.json([]);
    };
    await import('../supabase/functions/didit-create-session/index.ts?auth-reject=' + crypto.randomUUID());

    const cases = [
      { body: { guestEmail: 'victim@example.test', returnUrl: 'https://evil.example/phish' } },
      { body: { bookingRef: '', guestEmail: 'victim@example.test' } },
      { body: { bookingRef: '   ', guestEmail: 'victim@example.test' } },
      { body: { guestEmail: 'victim@example.test' }, headers: { Authorization: 'Bearer bad-token' } }
    ];
    for (const c of cases) {
      const res = await handler(new Request('https://fake.local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(c.headers || {}) },
        body: JSON.stringify(c.body)
      }));
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'Valid Oilgate ID session required.' });
    }
    assert.equal(authCalls, 1);
    assert.equal(diditCalls, 0);
    assert.equal(resendCalls, 0);
    assert.equal(smsCalls, 0);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = oldDeno;
  }
});

test('didit-create-session verifies Oilgate ID Bearer token and allowlists returnUrl when bookingRef is absent', async () => {
  const oldDeno = globalThis.Deno, oldFetch = globalThis.fetch;
  let handler;
  const diditPayloads = [], resendRecipients = [], smsTargets = [];
  const defaultReturn = 'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1';
  try {
    const vars = {
      SUPABASE_URL: 'https://fake.local', SUPABASE_SERVICE_ROLE_KEY: 'fake',
      DIDIT_API_KEY: 'fake', DIDIT_WORKFLOW_ID: 'fake', RESEND_API_KEY: 'fake',
      TWILIO_ACCOUNT_SID: 'fake', TWILIO_AUTH_TOKEN: 'fake', TWILIO_FROM_NUMBER: '+13305550199'
    };
    globalThis.Deno = { env: { get: k => vars[k] }, serve: fn => { handler = fn; } };
    globalThis.fetch = async (url, init) => {
      if (url.includes('/auth/v1/user')) {
        const auth = init?.headers?.Authorization || init?.headers?.authorization || '';
        if (auth !== 'Bearer valid-ogid-token') return new Response(null, { status: 401 });
        return Response.json({
          id: 'og-user-123',
          email: 'Verified.Guest@Example.Test',
          phone: '3305550122',
          user_metadata: { full_name: 'Verified Guest' }
        });
      }
      if (url.includes('/functions/v1/oilgate-id/me')) {
        return Response.json({ person: { name: 'Verified Guest' } });
      }
      if (url.includes('verification.didit.me')) {
        diditPayloads.push(JSON.parse(init.body));
        return Response.json({ session_id: 'sid-og-' + diditPayloads.length, url: 'https://example.test/id/' + diditPayloads.length });
      }
      if (url.includes('resend.com')) {
        resendRecipients.push(...JSON.parse(init.body).to);
        return Response.json({ id: 'email-ok' });
      }
      if (url.includes('twilio.com')) {
        smsTargets.push(new URLSearchParams(init.body).get('To'));
        return Response.json({ sid: 'sms-ok' });
      }
      return Response.json([]);
    };
    await import('../supabase/functions/didit-create-session/index.ts?auth-allow=' + crypto.randomUUID());

    const postAuth = (body) => handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-ogid-token' },
      body: JSON.stringify(body)
    }));

    // Spoofed identity fields must be overwritten by verified Oilgate ID user; evil returnUrl must fall back
    const first = await postAuth({
      guestEmail: 'spoofed@evil.example',
      guestName: 'Spoofed Name',
      guestPhone: '3305559999',
      oilgateUserId: 'spoofed-id',
      returnUrl: 'https://evil.example/phish'
    });
    assert.equal(first.status, 200);
    assert.equal(diditPayloads[0].vendor_data, 'og-user-123');
    assert.deepEqual(diditPayloads[0].metadata, {
      booking_ref: null,
      guest_email: 'verified.guest@example.test',
      oilgate_user_id: 'og-user-123'
    });
    assert.deepEqual(diditPayloads[0].contact_details, {
      email: 'verified.guest@example.test',
      send_notification_emails: true,
      phone: '+13305550122'
    });
    assert.equal(diditPayloads[0].callback, defaultReturn);
    assert.deepEqual(resendRecipients, ['verified.guest@example.test']);
    assert.deepEqual(smsTargets, ['+13305550122']);

    const disallowedUrls = [
      'https://vacationrentals.oilgaterealty.com.evil.example/phish',
      'https://evil-oilgaterealty.com/phish',
      'http://vacationrentals.oilgaterealty.com/account.html',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'not a url',
      'https://user:pass@vacationrentals.oilgaterealty.com/account.html',
      'https://oilgaterealty.github.io/account.html',
      'http://localhost:9999/account.html'
    ];
    for (const badUrl of disallowedUrls) {
      const res = await postAuth({ returnUrl: badUrl });
      assert.equal(res.status, 200);
      assert.equal(diditPayloads.at(-1).callback, defaultReturn, `Expected fallback for ${badUrl}`);
    }

    const allowedCases = [
      ['https://vacationrentals.oilgaterealty.com/account.html?didit_return=1', 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1'],
      ['https://oilgaterealty.com/verify', 'https://oilgaterealty.com/verify?didit_return=1'],
      ['http://127.0.0.1:4173/account.html?didit_return=1', 'http://127.0.0.1:4173/account.html?didit_return=1'],
      ['http://localhost:3000/account.html?didit_return=1', 'http://localhost:3000/account.html?didit_return=1']
    ];
    for (const [input, expected] of allowedCases) {
      const res = await postAuth({ returnUrl: input });
      assert.equal(res.status, 200);
      assert.equal(diditPayloads.at(-1).callback, expected, `Expected allowed URL for ${input}`);
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = oldDeno;
  }
});

test('R8-5 rewards appear on first refresh despite delayed token and reply, ignore sign-out races', async () => {
  const mount = await loadMountUniversalCheckout();
  let tokens = 0, reads = 0, finish;
  const env = createFakeCheckoutEnv({
    search: '?preview_confirmed=',
    oilgateAccount: { getState: () => ({ signedIn: true }), getToken: async () => ++tokens === 1 ? null : 'fake' },
    fetchImpl: async url => {
      if (!url.includes('guest-account')) return Response.json({});
      reads++;
      if (reads === 1) return Response.json({}, { status: 503 });
      if (reads === 2) return Response.json({ loyalty: { points_balance: 6000 } });
      return new Promise(r => { finish = r; });
    }
  });
  const box = env.bySelector.get('[data-up-rewards-box]');
  box.hidden = true;
  try {
    await mount({ root: env.root, config: { enabled: false, wallets: { cards: true } }, pricesData: {} });
    for (let i = 0; i < 30 && box.hidden; i++) await new Promise(r => setTimeout(r, 30));
    assert.equal(box.hidden, false);
    assert.equal(tokens, 3);
    assert.match(env.bySelector.get('[data-up-rewards-sub]').textContent, /6,000 pts/);
    const auth = signedIn => env.window.dispatchEvent({ type: 'og-account:changed', detail: { signedIn } });
    await auth(true);
    await auth(false);
    finish(Response.json({ loyalty: { points_balance: 9000 } }));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(box.hidden, true);
    assert.doesNotMatch(env.bySelector.get('[data-up-rewards-sub]').textContent, /9,000/);
  } finally { env.restore(); }
});

for (const status of ['succeeded', 'requires_payment_method', 'read_failed']) {
  test(`R7-B12 refresh checks the stored payment before quoting: ${status}`, async () => {
    const mount = await loadMountUniversalCheckout();
    const calls = [];
    let created;
    const env = createFakeCheckoutEnv({
      search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
      oilgateAccount: { getState: () => ({ signedIn: true }), getToken: async () => 'test' },
      stripe: () => ({
        retrievePaymentIntent: async secret => {
          calls.push(secret);
          if (status === 'read_failed') throw new Error('Payment lookup failed');
          return { paymentIntent: { id: 'pi_saved', status, amount: 51894 } };
        },
        elements: () => ({ create: () => ({ mount() {}, on() {}, unmount() {}, destroy() {} }) })
      }),
      fetchImpl: async (url, init) => {
        if (url.includes('create-payment-intent') && JSON.parse(init.body).action === 'booking_status') {
          assert.equal(JSON.parse(init.body).bookingRef, 'BR7');
          return Response.json({ status: 'synced' });
        }
        if (url.includes('create-payment-intent')) {
          created = JSON.parse(init.body);
          return Response.json({ paymentIntentId: 'pi_new', clientSecret: 'pi_new_secret_test' });
        }
        return Response.json({});
      }
    });
    const saved = { cartSig: 'stay_with_deposit|603326|2027-02-01|2027-02-04|2|', attemptKey: 'att-refresh',
      paymentIntentId: 'pi_saved', bookingRef: 'BR7', pointsRedeemed: 4000 };
    env.storage.set('ovr_checkout_attempt_v1', JSON.stringify(saved));
    env.session.set('ovr_checkout_attempt_v1', JSON.stringify({ ...saved, clientSecret: 'pi_saved_secret_test' }));
    const notice = env.bySelector.get('[data-up-return-status]');
    notice.hidden = true; // The checkout markup starts with a hidden banner.
    try {
      await mount({ root: env.root, pricesData: {}, config: {
        enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent', stayQuoteEndpoint: 'https://fake.local/stay-quote',
        securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] }, wallets: { cards: true }
      }, quoteFetcher: async () => {
        calls.push('quote');
        return Response.json({ ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01',
          departure: '2027-02-04', guests: 2, nights: 3, roomRateCents: 37500, nightlyRateCents: 12500,
          currency: 'USD', feesCents: 0, taxCents: 4594, discountCents: 0, lodgingSubtotalCents: 37500,
          stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094 });
      } });
      assert.equal(calls[0], 'pi_saved_secret_test');
      if (status === 'succeeded') {
        assert.equal(calls.length, 1);
        assert.equal(created, undefined);
        assert.equal(env.bySelector.get('[data-up-didit-card]').hidden, false);
        assert.equal(env.session.has('ovr_checkout_attempt_v1'), false);
      } else if (status === 'read_failed') {
        assert.equal(notice.hidden, false);
        assert.match(notice.textContent, /could not confirm your payment status/);
        assert.equal(calls.length, 1);
        assert.equal(created, undefined);
        assert.equal(env.session.has('ovr_checkout_attempt_v1'), true);
      } else {
        assert.equal(notice.hidden, true);
        assert.doesNotMatch(notice.textContent, /Payment was not completed/);
        assert.ok(calls.includes('quote'));
        assert.equal(created.previousPaymentIntentId, 'pi_saved');
        assert.equal(JSON.parse(env.session.get('ovr_checkout_attempt_v1')).clientSecret, 'pi_new_secret_test');
        assert.doesNotMatch(env.storage.get('ovr_checkout_attempt_v1'), /secret/);
      }
    } finally { env.restore(); }
  });
}

for (const status of ['pending', 'needs_review', 'read_failed', 'unknown', 'synced']) {
  test(`R7-B8 paid Stripe return with booking status ${status}`, async () => {
    const mount = await loadMountUniversalCheckout();
    let checks = 0;
    const idRequests = [];
    const env = createFakeCheckoutEnv({
      search: '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2&booking_ref=BR7&payment_intent_client_secret=test',
      stripe: () => ({ retrievePaymentIntent: async () => ({ paymentIntent: { id: 'pi_r7', status: 'succeeded' } }) }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/didit-create-session')) idRequests.push(JSON.parse(init.body).bookingRef);
        if (url.endsWith('/create-payment-intent') && JSON.parse(init.body).action === 'booking_status') {
          checks++;
          if (status === 'read_failed') throw new Error('Booking lookup failed');
          return Response.json({ status });
        }
        return Response.json({});
      }
    });
    try {
      await mount({ root: env.root, pricesData: {}, config: { enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent', stayQuoteEndpoint: 'https://fake.local/stay-quote',
        wallets: { cards: true } } });
      const notice = env.bySelector.get('[data-up-return-status]');
      const card = env.bySelector.get('[data-up-didit-card]');
      assert.equal(checks, status === 'pending' ? 3 : 1);
      assert.equal(env.bySelector.get('[data-up-form]').hidden, true);
      if (status === 'needs_review') {
        assert.equal(notice.hidden, false);
        assert.match(notice.textContent, /We have your payment and are checking your dates/);
        assert.doesNotMatch(card.innerHTML, /Booking confirmed/);
        assert.deepEqual(idRequests, []);
      } else {
        assert.doesNotMatch(notice.textContent, /checking your dates/);
        assert.equal(card.hidden, false);
        assert.match(card.innerHTML, /Booking confirmed/);
        assert.deepEqual(idRequests, ['BR7']);
      }
    } finally { env.restore(); }
  });
}

let cachedMountFn = null;
async function loadMountUniversalCheckout() {
  if (cachedMountFn) return cachedMountFn;
  const origDoc = globalThis.document;
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], head: { appendChild: () => {} }, createElement: (t) => createFakeEl(t) };
  try {
    const mod = await import(`../payments/universal-payments.js?t=${Date.now()}`);
    cachedMountFn = mod.mountUniversalCheckout;
    return cachedMountFn;
  } finally {
    globalThis.document = origDoc;
  }
}

// ============================================================================
// Item 11: PayPal stores verified oilgate_user_id even without points
// ============================================================================

test('Item 11: signed-in guest paying by PayPal WITHOUT points gets oilgate_user_id stored at create and kept after capture', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const db = createStrictFakeSupabase();
  const orders = new Map();

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer valid-og-token-11') {
        return new Response(JSON.stringify({ id: 'og-user-11', email: 'signed11@example.invalid' }), { status: 200 });
      }
      return new Response('{}', { status: 401 });
    }
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-ITEM11-ORD', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      orders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-ITEM11-ORD') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(orders.get('PP-ITEM11-ORD')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-ITEM11-ORD/capture') && init?.method === 'POST') {
      const ord = orders.get('PP-ITEM11-ORD');
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-11', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }];
      ord.payer = { name: { given_name: 'Signed', surname: 'Guest' }, email_address: 'signed11@example.invalid' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking')) return new Response('82011', { status: 200 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${u}`);
  };

  const cRes = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-og-token-11' },
      body: JSON.stringify({
        mode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        guests: 2,
        redeemPoints: 0,
        expectedTotalCents: 52094
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(cRes.status, 200);
  const { orderId } = await cRes.json();
  const pendingRow = db.tables.ovr_bookings.find((b) => b.paypal_order_id === orderId);
  assert.ok(pendingRow);
  assert.equal(pendingRow.oilgate_user_id, 'og-user-11', 'oilgate_user_id MUST be stored at create even without points');

  const capRes = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-og-token-11' },
      body: JSON.stringify({
        orderId,
        mode: 'stay_with_deposit',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        guests: 2,
        guestName: 'Signed Guest',
        guestEmail: 'signed11@example.invalid'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(capRes.status, 200);
  const paidRow = db.tables.ovr_bookings.find((b) => b.paypal_order_id === orderId);
  assert.equal(paidRow.payment_status, 'paid');
  assert.equal(paidRow.oilgate_user_id, 'og-user-11');
});

// ============================================================================
// Item 12: Fees row shown, ?amount= ignored, customerSessionClientSecret gated
// ============================================================================

test('Item 12a: Lodgify fee row is rendered when feesCents > 0 and hidden when 0', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  const env = createFakeCheckoutEnv({ search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2' });
  try {
    const quoteWithFee = {
      ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
      nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
      discountCents: 0, discountName: null, feesCents: 2500, taxCents: 4594,
      lodgingSubtotalCents: 37500, stayTotalCents: 44594, depositAmountCents: 10000, totalCents: 54594
    };
    const cfg = {
      enabled: true, mode: 'test', stripePublishableKey: '', paymentIntentEndpoint: '',
      stayQuoteEndpoint: 'https://fake.local/stay-quote',
      securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
      wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
      paypalVenmo: { enabled: false, clientId: '' }
    };
    await mountUniversalCheckout({
      root: env.root, config: cfg, pricesData: {},
      quoteFetcher: async () => new Response(JSON.stringify(quoteWithFee), { status: 200 })
    });
    assert.ok(env.root.innerHTML.includes('data-up-fees-row'), 'breakdown markup must include data-up-fees-row');
    assert.equal(env.bySelector.get('[data-up-fees-row]').hidden, false, 'fee row must be visible when feesCents > 0');
    assert.equal(env.bySelector.get('[data-up-fees]').textContent, '$25.00');
  } finally {
    env.restore();
  }
});

test('Item 12b: ?amount= on deposit links is ignored in favor of server stay-quote amount', async () => {
  const { parseCheckoutUrlMode } = await import('../payments/payments-core.js');
  const parsed = parseCheckoutUrlMode('?mode=deposit&stay=603326&reservation=RES-1&checkout=2027-02-10&amount=50&amountCents=5000');
  assert.equal(parsed.depositAmountCents, null, 'URL ?amount= / ?amountCents= must be ignored');

  const mountUniversalCheckout = await loadMountUniversalCheckout();
  let stayQuoteCalls = 0;
  let cpiBody = null;
  const env = createFakeCheckoutEnv({
    search: '?mode=deposit&stay=603326&reservation=RES-1&checkout=2027-02-10&amount=50',
    stripe: () => ({
      elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) })
    }),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('stay-quote')) {
        stayQuoteCalls += 1;
        return new Response(JSON.stringify({
          ok: true, available: true, source: 'db', checkoutMode: 'security_deposit_only',
          propertyId: '603326', arrival: null, departure: '2027-02-10', nights: null, currency: 'USD',
          depositAmountCents: 10000, totalCents: 10000
        }), { status: 200 });
      }
      if (u.includes('create-payment-intent')) {
        cpiBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ clientSecret: 'pi_d_secret', paymentIntentId: 'pi_d_1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    const cfg = {
      enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
      paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
      stayQuoteEndpoint: 'https://fake.local/stay-quote',
      securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
      wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
      paypalVenmo: { enabled: false, clientId: '' }
    };
    await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {} });
    assert.ok(stayQuoteCalls >= 1, 'deposit-only mount must fetch authoritative amount from stay-quote');
    assert.equal(env.bySelector.get('[data-up-total]').textContent, '$100.00');
    assert.equal(cpiBody?.expectedTotalCents, 10000);
  } finally {
    env.restore();
  }
});

test('Item 12c: customerSessionClientSecret is passed to stripe.elements only for verified signed-in accounts', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  const seenOptsAnon = [];
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
    paypalVenmo: { enabled: false, clientId: '' }
  };
  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const makeFetch = () => async (url) => {
    const u = String(url);
    if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
    if (u.includes('create-payment-intent')) {
      return new Response(JSON.stringify({
        clientSecret: 'pi_cs_secret', paymentIntentId: 'pi_cs_1',
        customerSessionClientSecret: 'cuss_secret_123'
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  // Anonymous: must NOT pass customerSessionClientSecret
  const envAnon = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    stripe: () => ({
      elements: (opts) => { seenOptsAnon.push(opts); return { create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }; }
    }),
    fetchImpl: makeFetch()
  });
  try {
    await mountUniversalCheckout({ root: envAnon.root, config: cfg, pricesData: {}, quoteFetcher: makeFetch() });
    assert.ok(seenOptsAnon.length >= 1);
    assert.equal(seenOptsAnon[0].customerSessionClientSecret, undefined, 'unsigned guest must NOT pass customerSessionClientSecret');
  } finally {
    envAnon.restore();
  }

  // Signed in: MAY pass customerSessionClientSecret
  const seenOptsAuth = [];
  const envAuth = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    oilgateAccount: {
      getState: () => ({ signedIn: true, profile: { fullName: 'Signed Guest', email: 's@example.invalid', phone: '3305550100' } }),
      getToken: async () => 'valid-token'
    },
    stripe: () => ({
      elements: (opts) => { seenOptsAuth.push(opts); return { create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }; }
    }),
    fetchImpl: makeFetch()
  });
  try {
    await mountUniversalCheckout({ root: envAuth.root, config: cfg, pricesData: {}, quoteFetcher: makeFetch() });
    assert.ok(seenOptsAuth.length >= 1);
    assert.equal(seenOptsAuth[0].customerSessionClientSecret, 'cuss_secret_123');
  } finally {
    envAuth.restore();
  }
});

// ============================================================================
// Item 4: Opening DB read errors return 503 before PayPal capture + update pending row
// ============================================================================

test('Item 4: paypal-capture-order returns 503 before capture when opening DB reads fail', async () => {
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { signOrderBinding } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const customId = await signOrderBinding({
    mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, totalCents: 52094, depositAmountCents: 10000, pointsDiscountCents: 0,
    lodgifyReservationId: null, oilgateUserId: null, currency: 'USD'
  }, 'sign_fake_r5a');

  for (const failTarget of ['op', 'bookings', 'deposits']) {
    const db = createStrictFakeSupabase();
    let capturePosts = 0;
    const mode = failTarget === 'deposits' ? 'security_deposit_only' : 'stay_with_deposit';
    const orderId = `PP-ITEM4-READFAIL-${failTarget}`;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) {
        if (failTarget === 'op' && u.includes('ovr_payment_events')) return new Response('err', { status: 500 });
        if (failTarget === 'bookings' && u.includes('ovr_bookings')) return new Response('err', { status: 500 });
        if (failTarget === 'deposits' && u.includes('ovr_security_deposits')) return new Response('err', { status: 500 });
        return db.handleRequest(url, init);
      }
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith(`/v2/checkout/orders/${orderId}/capture`)) {
        capturePosts += 1;
        return new Response('{}', { status: 201 });
      }
      if (u.endsWith(`/v2/checkout/orders/${orderId}`)) {
        return new Response(JSON.stringify({
          id: orderId, status: 'APPROVED',
          purchase_units: [{ amount: { currency_code: 'USD', value: mode === 'security_deposit_only' ? '100.00' : '520.94' }, custom_id: customId }]
        }), { status: 200 });
      }
      throw new Error(`Unexpected: ${u}`);
    };
    const res = await handlePaypalCaptureOrder(
      new Request('https://fake.local/pp-cap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId, mode, propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
          guests: 2, ...(mode === 'security_deposit_only' ? { lodgifyReservationId: 'RES-4' } : {})
        })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(res.status, 503, `opening read fail (${failTarget}) must return 503`);
    assert.equal(capturePosts, 0, `opening read fail (${failTarget}) must not capture PayPal`);
  }
});

test('Item 4: pending row hit via insert 409 conflict is updated to paid with guest details and 1-row check', async () => {
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { signOrderBinding, derivePaypalRefs } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const orderId = 'PP-ITEM4-CONFLICT';
  const refs = await derivePaypalRefs(orderId);
  const customId = await signOrderBinding({
    mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, totalCents: 52094, depositAmountCents: 10000, pointsDiscountCents: 0,
    lodgifyReservationId: null, oilgateUserId: null, currency: 'USD'
  }, 'sign_fake_r5a');
  const db = createStrictFakeSupabase();
  // Seed pending row with pending@example.invalid and simulate first GET returning empty (race)
  db.tables.ovr_bookings.push({
    id: 'bk-item4-conflict',
    booking_ref: refs.bookingRef,
    property_id: '603326',
    arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2,
    guest_name: 'Pending Guest Details', guest_email: 'pending@example.invalid', guest_phone: null,
    nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, cleaning_fee_cents: 0, estimated_tax_cents: 4594,
    deposit_amount_cents: 10000, deposit_cents: 10000, deposit_status: 'pending',
    total_cents: 52094, currency: 'usd', stripe_mode: 'test',
    payment_status: 'pending_payment', payment_method_type: 'paypal', paypal_order_id: orderId
  });
  db.tables.ovr_payment_events.push({
    stripe_event_id: `op:paypal:${orderId}`,
    event_type: 'op_paypal:pending',
    payment_intent_id: `paypal-order:${orderId}`,
    payload_summary: { order_id: orderId, booking_ref: refs.bookingRef, nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, deposit_amount_cents: 10000, total_cents: 52094 }
  });
  let bookingGets = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) {
      if (u.includes('/rest/v1/ovr_bookings?paypal_order_id=') && (!init?.method || init.method === 'GET')) {
        bookingGets += 1;
        if (bookingGets === 1) return new Response('[]', { status: 200 });
      }
      return db.handleRequest(url, init);
    }
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith(`/v2/checkout/orders/${orderId}`) && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        id: orderId, status: 'APPROVED',
        purchase_units: [{ amount: { currency_code: 'USD', value: '520.94' }, custom_id: customId }]
      }), { status: 200 });
    }
    if (u.endsWith(`/v2/checkout/orders/${orderId}/capture`) && init?.method === 'POST') {
      return new Response(JSON.stringify({
        id: orderId, status: 'COMPLETED',
        payer: { name: { given_name: 'Real', surname: 'Guest' }, email_address: 'real4@example.com' },
        purchase_units: [{
          amount: { currency_code: 'USD', value: '520.94' }, custom_id: customId,
          payments: { captures: [{ id: 'CAP-4-CONFLICT', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }] }
        }]
      }), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking')) return new Response('84004', { status: 200 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${u}`);
  };
  const res = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, guestPhone: '3305550144' })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(res.status, 200);
  const row = db.tables.ovr_bookings.find((b) => b.id === 'bk-item4-conflict');
  assert.equal(row.payment_status, 'paid', 'pending row hit on insert conflict MUST be patched to paid');
  assert.equal(row.guest_email, 'real4@example.com');
  assert.equal(row.guest_name, 'Real Guest');
  assert.equal(row.guest_phone, '3305550144');
});

// ============================================================================
// Item 1: Post-capture failures return 202 + client hides all pay methods & retries same orderId
// ============================================================================

test('Item 1: paypal-capture-order returns 202 on capture network error, capture 500, and post-capture DB save failure', async () => {
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { signOrderBinding, derivePaypalRefs } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const customId = await signOrderBinding({
    mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, totalCents: 52094, depositAmountCents: 10000, pointsDiscountCents: 0,
    lodgifyReservationId: null, oilgateUserId: null, currency: 'USD'
  }, 'sign_fake_r5a');

  for (const scenario of ['cap_throw', 'cap_500', 'save_500']) {
    const orderId = `PP-ITEM1-${scenario}`;
    const refs = await derivePaypalRefs(orderId);
    const db = createStrictFakeSupabase();
    db.tables.ovr_payment_events.push({
      stripe_event_id: `op:paypal:${orderId}`,
      event_type: 'op_paypal:pending',
      payment_intent_id: `paypal-order:${orderId}`,
      payload_summary: { order_id: orderId, booking_ref: refs.bookingRef, nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, deposit_amount_cents: 10000, total_cents: 52094 }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) {
        if (scenario === 'save_500' && u.includes('/rest/v1/ovr_bookings') && init?.method === 'POST') {
          return new Response('db down', { status: 500 });
        }
        return db.handleRequest(url, init);
      }
      if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
      if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith(`/v2/checkout/orders/${orderId}`) && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          id: orderId, status: 'APPROVED',
          purchase_units: [{ amount: { currency_code: 'USD', value: '520.94' }, custom_id: customId }]
        }), { status: 200 });
      }
      if (u.endsWith(`/v2/checkout/orders/${orderId}/capture`) && init?.method === 'POST') {
        if (scenario === 'cap_throw') throw new Error('network reset');
        if (scenario === 'cap_500') return new Response('gateway timeout', { status: 500 });
        return new Response(JSON.stringify({
          id: orderId, status: 'COMPLETED',
          payer: { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat1@example.com' },
          purchase_units: [{
            amount: { currency_code: 'USD', value: '520.94' }, custom_id: customId,
            payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }] }
          }]
        }), { status: 201 });
      }
      throw new Error(`Unexpected: ${u}`);
    };
    const res = await handlePaypalCaptureOrder(
      new Request('https://fake.local/pp-cap', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(res.status, 202, `scenario ${scenario} must return 202`);
    const j = await res.json();
    assert.equal(j.pending, true);
    assert.equal(j.status, 'processing');
    assert.match(String(j.message || ''), /do not pay again/i);
  }
});

test('Item 1: PayPal onApprove hides all pay methods on 5xx/network error and retries same orderId to recovery', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  let capturedCallbacks = null;
  const captureOrderIds = [];
  let attempt = 0;

  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: '', paymentIntentEndpoint: '',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    paypalCreateOrderEndpoint: 'https://fake.local/paypal-create-order',
    paypalCaptureEndpoint: 'https://fake.local/paypal-capture-order',
    paypalCaptureRetryDelayMs: 5,
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: true, venmo: false },
    paypalVenmo: { enabled: true, clientId: 'pp_client_fake' }
  };

  // Recovery case: 1st throws network error, 2nd returns 500, 3rd returns 200
  const env = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    paypal: {
      FUNDING: { PAYPAL: 'paypal' },
      Buttons: (opts) => {
        capturedCallbacks = opts;
        return { isEligible: () => true, render: async () => {} };
      }
    },
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('paypal-capture-order')) {
        const b = JSON.parse(String(init?.body || '{}'));
        captureOrderIds.push(b.orderId);
        attempt += 1;
        if (attempt === 1) throw new Error('offline');
        if (attempt === 2) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
        return new Response(JSON.stringify({ ok: true, orderId: b.orderId, bookingRef: 'OVR-PP-REC-1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    env.bySelector.get('#up-arrival').value = '2027-02-01';
  env.bySelector.get('#up-departure').value = '2027-02-04';
    env.bySelector.get('#up-guest-name').value = 'Pat Guest';
    env.bySelector.get('#up-guest-email').value = 'pat1@example.com';
    env.bySelector.get('#up-guest-phone').value = '3305550111';
    env.bySelector.get('#up-terms').checked = true;
    await capturedCallbacks.onApprove({ orderID: 'PP-RETRY-1', paymentSource: 'paypal' }, {});
    assert.deepEqual(captureOrderIds, ['PP-RETRY-1', 'PP-RETRY-1', 'PP-RETRY-1']);
    assert.equal(env.bySelector.get('[data-up-stripe-area]').hidden, true, 'all pay methods must hide on first error');
    assert.equal(env.bySelector.get('[data-up-method-grid]').hidden, true, 'method grid must hide on pending');
    assert.equal(env.bySelector.get('[data-up-return-status]').className.includes('is-success'), true, 'should recover to success on 3rd attempt');
    assert.equal(env.bySelector.get('[data-up-msg]').textContent.toLowerCase().includes('please retry or choose another'), false);
  } finally {
    env.restore();
  }

  // Always-500 case: stays hidden and warns not to pay again
  let stuckCalls = 0;
  let stuckCb = null;
  const envStuck = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    paypal: {
      FUNDING: { PAYPAL: 'paypal' },
      Buttons: (opts) => { stuckCb = opts; return { isEligible: () => true, render: async () => {} }; }
    },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('paypal-capture-order')) {
        stuckCalls += 1;
        if (stuckCalls === 6) return Response.json({ code: 'paypal_order_closed', error: 'PayPal order closed.' }, { status: 409 });
        return new Response('err', { status: 502 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: envStuck.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    envStuck.bySelector.get('#up-guest-name').value = 'Pat Guest';
    envStuck.bySelector.get('#up-guest-email').value = 'pat1@example.com';
    envStuck.bySelector.get('#up-guest-phone').value = '3305550111';
    envStuck.bySelector.get('#up-terms').checked = true;
    await stuckCb.onApprove({ orderID: 'PP-STUCK-1', paymentSource: 'paypal' }, {});
    assert.equal(stuckCalls, 4, 'initial + 3 retries with same orderId');
    assert.equal(envStuck.bySelector.get('[data-up-stripe-area]').hidden, true);
    assert.equal(envStuck.bySelector.get('[data-up-method-grid]').hidden, true);
    assert.match(envStuck.bySelector.get('[data-up-return-status]').textContent, /do not pay again/i);
    assert.equal(envStuck.bySelector.get('[data-up-msg]').textContent.toLowerCase().includes('choose another payment method'), false);
    await stuckCb.onApprove({ orderID: 'PP-RECONCILED', paymentSource: 'paypal' }, {});
    assert.equal(stuckCalls, 6);
    assert.equal(envStuck.bySelector.get('[data-up-method-grid]').hidden, false);
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally {
    envStuck.restore();
  }
});

// ============================================================================
// Item 8: PayPal GET before reuse + INSTRUMENT_DECLINED / DECLINED / FAILED -> 422 restart
// ============================================================================

test('Item 8a: paypal-create-order GETs existing order before reuse (CREATED/APPROVED reused, VOIDED/mismatch creates new, COMPLETED refuses 409)', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');

  for (const scenario of ['reuse_approved', 'voided_new', 'mismatch_new', 'completed_409']) {
    const db = createStrictFakeSupabase();
    let getCount = 0;
    let postCount = 0;
    const reqIds = [];
    const existingStatus = scenario === 'reuse_approved' ? 'APPROVED'
      : scenario === 'voided_new' ? 'VOIDED'
      : scenario === 'mismatch_new' ? 'CREATED'
      : 'COMPLETED';
    const existingAmt = scenario === 'mismatch_new' ? '500.00' : '520.94';

    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
      if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
        postCount += 1;
        reqIds.push(new Headers(init?.headers).get('PayPal-Request-Id'));
        const id = postCount === 1 ? `PP-I8-${scenario}-1` : `PP-I8-${scenario}-2`;
        return new Response(JSON.stringify({ id, status: 'CREATED' }), { status: 201 });
      }
      if (u.endsWith(`/v2/checkout/orders/PP-I8-${scenario}-1`) && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        return new Response(JSON.stringify({
          id: `PP-I8-${scenario}-1`,
          status: existingStatus,
          purchase_units: [{ amount: { currency_code: 'USD', value: existingAmt } }]
        }), { status: 200 });
      }
      throw new Error(`Unexpected: ${u}`);
    };

    const mkReq = () => new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        guests: 2, expectedTotalCents: 52094, attemptKey: `att-item8-${scenario}`
      })
    });

    const r1 = await handlePaypalCreateOrder(mkReq(), { env: makeEnv(), now, fetchImpl });
    assert.equal(r1.status, 200);
    const r2 = await handlePaypalCreateOrder(mkReq(), { env: makeEnv(), now, fetchImpl });
    assert.equal(getCount, 1, `${scenario}: MUST GET existing order before reuse`);
    if (scenario === 'reuse_approved') {
      assert.equal(r2.status, 200);
      const j2 = await r2.json();
      assert.equal(j2.orderId, `PP-I8-${scenario}-1`);
      assert.equal(j2.replayed, true);
      assert.equal(postCount, 1);
    } else if (scenario === 'completed_409') {
      assert.equal(r2.status, 409);
      assert.equal((await r2.json()).code, 'payment_already_submitted');
      assert.equal(postCount, 1);
    } else {
      assert.equal(r2.status, 200);
      const j2 = await r2.json();
      assert.equal(j2.orderId, `PP-I8-${scenario}-2`, `${scenario}: MUST create a new order`);
      assert.equal(postCount, 2);
      assert.notEqual(reqIds[0], reqIds[1], `${scenario}: new PayPal-Request-Id required`);
      assert.match(String(reqIds[1]), /-r2$/);
    }
  }
});

test('Item 8b: paypal-capture-order returns 422 instrument_declined with restart+points release on DECLINED/FAILED/INSTRUMENT_DECLINED while PENDING stays 202', async () => {
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { signOrderBinding, derivePaypalRefs } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const userId = 'og-user-item8';
  const customId = await signOrderBinding({
    mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, totalCents: 51094, depositAmountCents: 10000, pointsDiscountCents: 1000,
    lodgifyReservationId: null, oilgateUserId: userId, currency: 'USD'
  }, 'sign_fake_r5a');

  for (const scenario of ['http_422', 'cap_declined', 'cap_failed', 'cap_pending']) {
    const orderId = `PP-I8CAP-${scenario}`;
    const refs = await derivePaypalRefs(orderId);
    const db = createStrictFakeSupabase({
      seed: {
        ovr_loyalty_accounts: [{ oilgate_user_id: userId, guest_email: 'u8@example.com', referral_code: `REF8${scenario.slice(0, 4).toUpperCase()}`, points_balance: 20000 }]
      }
    });
    db.tables.ovr_payment_events.push({
      stripe_event_id: `op:paypal:${orderId}`,
      event_type: 'op_paypal:pending',
      payment_intent_id: `paypal-order:${orderId}`,
      charge_id: `ogid:${userId}`,
      payload_summary: { order_id: orderId, booking_ref: refs.bookingRef, oilgate_user_id: userId, nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, deposit_amount_cents: 10000, total_cents: 51094, points_redeemed: 20000, points_discount_cents: 1000 }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) return new Response(JSON.stringify({ id: userId, email: 'u8@example.com' }), { status: 200 });
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
      if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith(`/v2/checkout/orders/${orderId}`) && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          id: orderId, status: 'APPROVED',
          purchase_units: [{ amount: { currency_code: 'USD', value: '510.94' }, custom_id: customId }]
        }), { status: 200 });
      }
      if (u.endsWith(`/v2/checkout/orders/${orderId}/capture`) && init?.method === 'POST') {
        if (scenario === 'http_422') {
          return new Response(JSON.stringify({ details: [{ issue: 'INSTRUMENT_DECLINED' }] }), { status: 422 });
        }
        const st = scenario === 'cap_declined' ? 'DECLINED' : scenario === 'cap_failed' ? 'FAILED' : 'PENDING';
        return new Response(JSON.stringify({
          id: orderId, status: 'COMPLETED',
          purchase_units: [{
            amount: { currency_code: 'USD', value: '510.94' }, custom_id: customId,
            payments: { captures: [{ id: `CAP-8-${scenario}`, status: st, amount: { currency_code: 'USD', value: '510.94' } }] }
          }]
        }), { status: 201 });
      }
      throw new Error(`Unexpected: ${u}`);
    };
    const res = await handlePaypalCaptureOrder(
      new Request('https://fake.local/pp-cap', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-8' },
        body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    const j = await res.json();
    if (scenario === 'cap_pending') {
      assert.equal(res.status, 202);
      assert.equal(j.pending, true);
      assert.match(String(j.message || ''), /do not pay again/i);
      assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0, 'PENDING must keep points reserved');
    } else {
      assert.equal(res.status, 422, `${scenario} must return 422`);
      assert.equal(j.code, 'instrument_declined');
      assert.equal(j.restart, true);
      assert.match(String(j.error || ''), /declined.*nothing was charged/i);
      assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 20000, `${scenario} must release reserved points`);
    }
  }
});

test('Item 8c: PayPal onApprove calls actions.restart() and shows declined message without hiding pay methods', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  let cb = null;
  let restartCalls = 0;
  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: '', paymentIntentEndpoint: '',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    paypalCreateOrderEndpoint: 'https://fake.local/paypal-create-order',
    paypalCaptureEndpoint: 'https://fake.local/paypal-capture-order',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: true, venmo: false },
    paypalVenmo: { enabled: true, clientId: 'pp_client_fake' }
  };
  const env = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    paypal: {
      FUNDING: { PAYPAL: 'paypal' },
      Buttons: (opts) => { cb = opts; return { isEligible: () => true, render: async () => {} }; }
    },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('paypal-capture-order')) {
        return new Response(JSON.stringify({
          ok: false, code: 'instrument_declined', restart: true,
          error: 'Your payment method was declined. Nothing was charged. Please choose another funding source.'
        }), { status: 422 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    env.bySelector.get('#up-arrival').value = '2027-02-01';
  env.bySelector.get('#up-departure').value = '2027-02-04';
    env.bySelector.get('#up-guest-name').value = 'Pat Guest';
    env.bySelector.get('#up-guest-email').value = 'pat8@example.com';
    env.bySelector.get('#up-guest-phone').value = '3305550188';
    env.bySelector.get('#up-terms').checked = true;
    await cb.onApprove({ orderID: 'PP-DEC-1', paymentSource: 'paypal' }, { restart: () => { restartCalls += 1; } });
    assert.equal(restartCalls, 1);
    assert.equal(env.bySelector.get('[data-up-method-grid]').hidden, false, 'declined must not hide payment methods');
    assert.equal(env.bySelector.get('[data-up-return-status]').className.includes('is-error'), true);
    assert.match(env.bySelector.get('[data-up-return-status]').textContent, /declined.*nothing was charged/i);
  } finally {
    env.restore();
  }
});

// ============================================================================
// Item 7: 60s stale takeover, fail-safe attempt transitions, fresh retry seq, client retry
// ============================================================================

test('Item 7a: create-payment-intent & paypal-create-order take over creating attempt >60s old (single concurrent winner) and increment seq on retries', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { sha256Hex } = await import('../supabase/functions/_shared/op-journal.ts');

  const now = () => new Date('2027-01-10T12:02:00.000Z');
  const stale65s = new Date('2027-01-10T12:00:55.000Z').toISOString();

  // Stripe 65s stale takeover + concurrent CAS race
  const attStripe = 'att-item7-stripe-65s';
  const hashStripe = (await sha256Hex(['stripe', attStripe, 'stay_with_deposit', '603326', '2027-02-01', '2027-02-04', 2, 52094, 10000, 0, ''].join('|'))).slice(0, 24);
  const dbS = createStrictFakeSupabase({
    seed: {
      ovr_payment_events: [{
        stripe_event_id: `op:checkout:stripe:${hashStripe}`,
        event_type: 'op_checkout:creating',
        received_at: stale65s,
        payload_summary: { provider: 'stripe', attempt_hash: hashStripe, seq: 1, started_at: stale65s, updated_at: stale65s }
      }]
    }
  });
  let stripePosts = 0;
  const stripeKeys = [];
  const fetchS = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return dbS.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      stripePosts += 1;
      stripeKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
      return new Response(JSON.stringify({ id: `pi_i7_${stripePosts}`, client_secret: `cs_i7_${stripePosts}` }), { status: 200 });
    }
    if (u.includes('/v1/payment_intents/pi_i7_1') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ id: 'pi_i7_1', status: 'canceled' }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const mkReqS = () => new Request('https://fake.local/cpi', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: attStripe })
  });
  const [rs1, rs2] = await Promise.all([
    handleCreatePaymentIntent(mkReqS(), { env: makeEnv(), now, fetchImpl: fetchS }),
    handleCreatePaymentIntent(mkReqS(), { env: makeEnv(), now, fetchImpl: fetchS })
  ]);
  const statuses = [rs1.status, rs2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], 'exactly one concurrent worker should take over 65s stale creating attempt');
  assert.equal(stripePosts, 1);
  assert.match(String(stripeKeys[0]), /-r2$/);

  // Ready Stripe PI later canceled -> next request increments to -r3 with new booking_ref
  const rs3 = await handleCreatePaymentIntent(mkReqS(), { env: makeEnv(), now, fetchImpl: fetchS });
  assert.equal(rs3.status, 200);
  const j3 = await rs3.json();
  assert.equal(j3.paymentIntentId, 'pi_i7_2');
  assert.match(String(stripeKeys[1]), /-r3$/);
  const b1 = dbS.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === 'pi_i7_1');
  const b2 = dbS.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === 'pi_i7_2');
  assert.notEqual(b1.booking_ref, b2.booking_ref, 'retry after canceled PI must get a fresh booking_ref');

  // PayPal 65s stale takeover + error preserves seq so retries advance -r2 -> -r3
  const attPp = 'att-item7-pp-65s';
  const hashPp = (await sha256Hex(['paypal', attPp, 'stay_with_deposit', '603326', '2027-02-01', '2027-02-04', 2, 52094, 10000, 0, ''].join('|'))).slice(0, 24);
  const dbP = createStrictFakeSupabase({
    seed: {
      ovr_payment_events: [{
        stripe_event_id: `op:checkout:paypal:${hashPp}`,
        event_type: 'op_checkout:creating',
        received_at: stale65s,
        payload_summary: { provider: 'paypal', attempt_hash: hashPp, seq: 1, started_at: stale65s, updated_at: stale65s }
      }]
    }
  });
  let ppAttempt = 0;
  const ppReqIds = [];
  const fetchP = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return dbP.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      ppAttempt += 1;
      ppReqIds.push(new Headers(init?.headers).get('PayPal-Request-Id'));
      if (ppAttempt === 1) throw new Error('pp network blip');
      return new Response(JSON.stringify({ id: 'PP-I7-OK', status: 'CREATED' }), { status: 201 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const mkReqP = () => new Request('https://fake.local/pp-create', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: attPp })
  });
  const rp1 = await handlePaypalCreateOrder(mkReqP(), { env: makeEnv(), now, fetchImpl: fetchP });
  assert.ok(rp1.status >= 500, 'thrown PayPal POST must return 5xx, not hang');
  assert.equal(dbP.tables.ovr_payment_events[0].event_type, 'op_checkout:failed', 'error exit MUST mark attempt failed');
  const rp2 = await handlePaypalCreateOrder(mkReqP(), { env: makeEnv(), now, fetchImpl: fetchP });
  assert.equal(rp2.status, 200);
  assert.match(String(ppReqIds[0]), /-r2$/);
  assert.match(String(ppReqIds[1]), /-r3$/);
});

test('Item 7b: client retries 409 checkout_in_progress on both create-payment-intent and paypal-create-order', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  let cpiCalls = 0;
  let ppCalls = 0;
  let ppCb = null;
  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    paypalCreateOrderEndpoint: 'https://fake.local/paypal-create-order',
    checkoutInProgressRetryDelayMs: 5,
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: true, venmo: false },
    paypalVenmo: { enabled: true, clientId: 'pp_client_fake' }
  };
  const env = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    stripe: () => ({ elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }) }),
    paypal: { FUNDING: { PAYPAL: 'paypal' }, Buttons: (opts) => { ppCb = opts; return { isEligible: () => true, render: async () => {} }; } },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('create-payment-intent')) {
        cpiCalls += 1;
        if (cpiCalls <= 2) return new Response(JSON.stringify({ code: 'checkout_in_progress', error: 'busy' }), { status: 409 });
        return new Response(JSON.stringify({ clientSecret: 'pi_7_sec', paymentIntentId: 'pi_7_ok' }), { status: 200 });
      }
      if (u.includes('paypal-create-order')) {
        ppCalls += 1;
        if (ppCalls <= 2) return new Response(JSON.stringify({ code: 'checkout_in_progress', error: 'busy' }), { status: 409 });
        return new Response(JSON.stringify({ ok: true, orderId: 'PP-7-OK' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    const inst = await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    assert.equal(cpiCalls, 3, 'Stripe init must retry checkout_in_progress');
    assert.equal(inst.state.stripeReady, true);
    env.bySelector.get('#up-arrival').value = '2027-02-01';
  env.bySelector.get('#up-departure').value = '2027-02-04';
    env.bySelector.get('#up-guest-name').value = 'Pat Guest';
    env.bySelector.get('#up-guest-email').value = 'pat7@example.com';
    env.bySelector.get('#up-guest-phone').value = '3305550177';
    env.bySelector.get('#up-terms').checked = true;
    const oid = await ppCb.createOrder({}, {});
    assert.equal(ppCalls, 3, 'PayPal createOrder must retry checkout_in_progress');
    assert.equal(oid, 'PP-7-OK');
  } finally {
    env.restore();
  }
});

// ============================================================================
// Item 5: Loyalty points counted & moved within same attempt across card/PayPal
// ============================================================================

test('Item 5a: same-attempt open points count as available on card re-create & PayPal switch and deduct only once on PayPal capture', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const userId = 'og-user-item5';
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: userId, guest_email: 'u5@example.com', referral_code: 'REFITEM5', points_balance: 20000 }]
    }
  });
  const orders = new Map();
  let piCount = 0;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) {
      return new Response(JSON.stringify({ id: userId, email: 'u5@example.com' }), { status: 200 });
    }
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      piCount += 1;
      return new Response(JSON.stringify({ id: `pi_i5_${piCount}`, client_secret: `cs_i5_${piCount}` }), { status: 200 });
    }
    if (u.includes('/v1/payment_intents/pi_i5_') && u.endsWith('/cancel') && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'pi_i5_1', status: 'canceled' }), { status: 200 });
    }
    if (u.includes('/v1/payment_intents/pi_i5_') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ id: 'pi_i5_1', status: 'requires_payment_method', client_secret: 'cs_i5_1' }), { status: 200 });
    }
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-ITEM5-ORD', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      orders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-ITEM5-ORD') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(orders.get('PP-ITEM5-ORD')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-ITEM5-ORD/capture') && init?.method === 'POST') {
      const ord = orders.get('PP-ITEM5-ORD');
      ord.status = 'COMPLETED';
      ord.payer = { name: { given_name: 'Pts', surname: 'Guest' }, email_address: 'u5@example.com' };
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-I5', status: 'COMPLETED', amount: { currency_code: 'USD', value: '510.94' } }];
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking')) return new Response('85005', { status: 200 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${u}`);
  };

  // 1. Card reserves 20,000 pts -> DB balance drops to 0
  const c1 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-5' },
      body: JSON.stringify({
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        guests: 2, redeemPoints: 20000, expectedTotalCents: 51094, attemptKey: 'att-item5-shared'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(c1.status, 200);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // 2. Re-calling create-payment-intent (saveCard toggled) for SAME attempt sees 20,000 pts as available
  const c2 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-5' },
      body: JSON.stringify({
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        guests: 2, saveCard: true, redeemPoints: 20000, expectedTotalCents: 51094, attemptKey: 'att-item5-shared'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(c2.status, 200);
  const j2 = await c2.json();
  assert.equal(j2.pointsRedeemed, 20000, 're-calling card for same attempt must keep 20,000 pts available');
  assert.equal(j2.quote.totalCents, 51094);

  // 3. Switching to PayPal with SAME attemptKey sees 20,000 pts as available & charges $510.94
  const p1 = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-5' },
      body: JSON.stringify({
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        guests: 2, redeemPoints: 20000, expectedTotalCents: 51094, attemptKey: 'att-item5-shared'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(p1.status, 200, 'PayPal create with same attemptKey must count open card points reservation as available');
  const pj1 = await p1.json();
  assert.equal(pj1.quote.pointsRedeemed, 20000);
  assert.equal(pj1.quote.totalCents, 51094);

  // 4. Capturing PayPal moves reservation from card booking_ref -> PayPal booking_ref and finalizes ONCE (balance stays 0)
  const cap = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-5' },
      body: JSON.stringify({
        orderId: pj1.orderId, mode: 'stay_with_deposit', propertyId: '603326',
        arrival: '2027-02-01', departure: '2027-02-04', guests: 2, attemptKey: 'att-item5-shared'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(cap.status, 200, 'PayPal capture must move same-attempt open reservation instead of failing 409 insufficient');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0, 'total points deducted must be 20,000 once');
});

test('Item 5b: client shares attemptKey between card & PayPal, keeps reserved points on account event, and recreates PI when redeemRewards toggles', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  const cpiBodies = [];
  const ppBodies = [];
  let ppCb = null;
  let guestAcctBalance = 20000;
  let piSeq = 0;

  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    paypalCreateOrderEndpoint: 'https://fake.local/paypal-create-order',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: true, venmo: false },
    paypalVenmo: { enabled: true, clientId: 'pp_client_fake' }
  };
  const env = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    oilgateAccount: {
      getState: () => ({ signedIn: true, profile: { fullName: 'Pts Guest', email: 'u5@example.com', phone: '3305550155' } }),
      getToken: async () => 'tok-5b'
    },
    stripe: () => ({ elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }) }),
    paypal: { FUNDING: { PAYPAL: 'paypal' }, Buttons: (opts) => { ppCb = opts; return { isEligible: () => true, render: async () => {} }; } },
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('guest-account')) {
        return new Response(JSON.stringify({ loyalty: { points_balance: guestAcctBalance } }), { status: 200 });
      }
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('create-payment-intent')) {
        const b = JSON.parse(String(init?.body || '{}'));
        cpiBodies.push(b);
        piSeq += 1;
        const pts = Number(b.redeemPoints || 0);
        if (pts > 0) guestAcctBalance = 0; // simulate reservation dropping raw DB balance to 0
        return new Response(JSON.stringify({
          clientSecret: `cs_${piSeq}`, paymentIntentId: `pi_5b_${piSeq}`,
          pointsRedeemed: pts, pointsDiscountCents: Math.round((pts / 2000) * 100),
          quote: { ...quoteOk, pointsRedeemed: pts, pointsDiscountCents: Math.round((pts / 2000) * 100), totalCents: 52094 - Math.round((pts / 2000) * 100) }
        }), { status: 200 });
      }
      if (u.includes('paypal-create-order')) {
        const b = JSON.parse(String(init?.body || '{}'));
        ppBodies.push(b);
        return new Response(JSON.stringify({ ok: true, orderId: 'PP-5B-1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    await new Promise((r) => setTimeout(r, 30));
    env.bySelector.get('#up-arrival').value = '2027-02-01';
  env.bySelector.get('#up-departure').value = '2027-02-04';
    env.bySelector.get('#up-guest-name').value = 'Pts Guest';
    env.bySelector.get('#up-guest-email').value = 'u5@example.com';
    env.bySelector.get('#up-guest-phone').value = '3305550155';
    env.bySelector.get('#up-terms').checked = true;

    // Tick Rewards -> recreates PI with 20,000 pts and $510.94
    const toggle = env.bySelector.get('#up-redeem-rewards');
    toggle.checked = true;
    await toggle.dispatchEvent('change');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(cpiBodies.length >= 2, 'ticking redeemRewards must recreate Stripe PI');
    assert.equal(cpiBodies[cpiBodies.length - 1].expectedTotalCents, 51094);
    assert.equal(env.bySelector.get('[data-up-total]').textContent, '$510.94');

    // Account refresh event returns DB balance 0 -> must KEEP redeemRewards checked & $510.94 shown!
    await env.window.dispatchEvent({ type: 'og-account:changed', detail: { signedIn: true, profile: { fullName: 'Pts Guest', email: 'u5@example.com', phone: '3305550155' } } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(env.bySelector.get('#up-redeem-rewards').checked, true, 'account refresh with DB balance 0 must NOT untick active attempt points');
    assert.equal(env.bySelector.get('[data-up-total]').textContent, '$510.94');
    for (const balance of [20000, 0, 0]) {
      guestAcctBalance = balance;
      await env.window.dispatchEvent({ type: 'og-account:changed', detail: { signedIn: true } });
      await new Promise(r => setTimeout(r, 20));
      assert.match(env.bySelector.get('[data-up-rewards-sub]').textContent, /^20,000 pts/);
      assert.equal(env.bySelector.get('[data-up-total]').textContent, '$510.94');
    }

    // PayPal createOrder must share the SAME attemptKey as card!
    await ppCb.createOrder({}, {});
    assert.equal(ppBodies.length, 1);
    assert.equal(ppBodies[0].attemptKey, cpiBodies[cpiBodies.length - 1].attemptKey, 'card and PayPal must share the same attemptKey');
    assert.equal(ppBodies[0].expectedTotalCents, 51094);
  } finally {
    env.restore();
  }
});

// ============================================================================
// Item 6: Post-decline re-reserve, no double deduction, rapid tick/untick, keep previousPaymentIntentId
// ============================================================================

test('Item 6a: points released after decline are re-reservable for the same attempt, restore ledger row, and never deduct twice on retry', async () => {
  const { reservePoints, releasePointsReservation, finalizePointsRedemption, redemptionLedgerId } = await import('../supabase/functions/_shared/loyalty-redemption.ts');
  const userId = 'og-user-item6';
  const bookingRef = 'OVR-I6-RETRY';
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: userId, guest_email: 'u6@example.com', referral_code: 'REFITEM6', points_balance: 20000 }]
    }
  });
  const sb = {
    supabaseUrl: SUPABASE_URL,
    dbHeaders: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    fetchImpl: async (u, i) => db.handleRequest(u, i)
  };
  const nowIso = '2027-01-10T12:00:00.000Z';

  // 1. Reserve 20,000 -> balance 0
  const r1 = await reservePoints(sb, { bookingRef, oilgateUserId: userId, points: 20000, discountCents: 1000, provider: 'paypal', attemptId: 'att-6', nowIso });
  assert.equal(r1.ok, true);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // 2. Decline releases points -> balance 20,000, ledger forfeited
  const rel = await releasePointsReservation(sb, { bookingRef, oilgateUserId: userId, reason: 'instrument_declined', nowIso });
  assert.equal(rel.ok, true);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 20000);
  const ledgerId = await redemptionLedgerId(bookingRef);
  assert.equal(db.tables.ovr_loyalty_ledger.find((l) => l.id === ledgerId).status, 'forfeited');

  // 3. Re-reserve for same attempt after decline MUST succeed & restore ledger to pending_checkout
  const r2 = await reservePoints(sb, { bookingRef, oilgateUserId: userId, points: 20000, discountCents: 1000, provider: 'paypal', attemptId: 'att-6', nowIso });
  assert.equal(r2.ok, true, 'released points must be re-reservable for the same attempt');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);
  assert.equal(db.tables.ovr_loyalty_ledger.find((l) => l.id === ledgerId).status, 'pending_checkout');

  // 4. Concurrent / repeated finalize & reserve must NEVER deduct twice
  const [f1, f2] = await Promise.all([
    finalizePointsRedemption(sb, { bookingRef, oilgateUserId: userId, points: 20000, discountCents: 1000, provider: 'paypal', attemptId: 'att-6', nowIso }),
    finalizePointsRedemption(sb, { bookingRef, oilgateUserId: userId, points: 20000, discountCents: 1000, provider: 'paypal', attemptId: 'att-6', nowIso })
  ]);
  assert.equal(f1.ok, true);
  assert.equal(f2.ok, true);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);
  assert.equal(db.tables.ovr_loyalty_ledger.filter((l) => l.booking_ref === bookingRef).length, 1);
});

test('Item 6b: create-payment-intent action cancel_intent releases points and reports previousPaymentIntentCanceled accurately', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const userId = 'og-user-item6b';
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: userId, guest_email: 'u6b@example.com', referral_code: 'REFITEM6B', points_balance: 20000 }]
    }
  });
  const piStatus = new Map();
  let failCancelOnce = true;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) return new Response(JSON.stringify({ id: userId, email: 'u6b@example.com' }), { status: 200 });
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      const id = `pi_i6_${piStatus.size + 1}`;
      piStatus.set(id, 'requires_payment_method');
      return new Response(JSON.stringify({ id, client_secret: `cs_${id}` }), { status: 200 });
    }
    const cancelMatch = u.match(/\/v1\/payment_intents\/([^/]+)\/cancel$/);
    if (cancelMatch && init?.method === 'POST') {
      if (failCancelOnce) { failCancelOnce = false; return new Response('err', { status: 500 }); }
      piStatus.set(cancelMatch[1], 'canceled');
      return new Response(JSON.stringify({ id: cancelMatch[1], status: 'canceled' }), { status: 200 });
    }
    const getMatch = u.match(/\/v1\/payment_intents\/([^/?]+)$/);
    if (getMatch) {
      const id = getMatch[1];
      return new Response(JSON.stringify({ id, status: piStatus.get(id) || 'canceled', client_secret: `cs_${id}` }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  // Create PI 1 with 20,000 pts reserved -> balance 0
  const r1 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-6b' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 20000, expectedTotalCents: 51094, attemptKey: 'att-6b-1' })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  const j1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // Create PI 2 with previousPaymentIntentId=PI1 while cancel fails -> previousPaymentIntentCanceled MUST be false
  const r2 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-6b' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 0, expectedTotalCents: 52094, attemptKey: 'att-6b-2', previousPaymentIntentId: j1.paymentIntentId })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  const j2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(j2.previousPaymentIntentCanceled, false, 'failed cancel must be reported false so client keeps previousPaymentIntentId');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  // Explicit cancel_intent cancels PI 1 and restores ALL 20,000 points
  const rc = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-6b' },
      body: JSON.stringify({ action: 'cancel_intent', paymentIntentId: j1.paymentIntentId })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(rc.status, 200);
  assert.equal((await rc.json()).canceled, true);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 20000, 'all points must be returned after cancel_intent');
});

test('Item 6c: client keeps previousPaymentIntentId until canceled and cancels stale-gen PI on rapid tick/untick', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  let resolveSlowOn = null;
  const cancelCalls = [];
  let cpiIdx = 0;

  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
    paypalVenmo: { enabled: false, clientId: '' }
  };
  const env = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    oilgateAccount: {
      getState: () => ({ signedIn: true, profile: { fullName: 'Rapid Guest', email: 'u6c@example.com', phone: '3305550166' } }),
      getToken: async () => 'tok-6c'
    },
    stripe: () => ({ elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }) }),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('guest-account')) return new Response(JSON.stringify({ loyalty: { points_balance: 20000 } }), { status: 200 });
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('create-payment-intent')) {
        const b = JSON.parse(String(init?.body || '{}'));
        if (b.action === 'cancel_intent') {
          cancelCalls.push(b.paymentIntentId);
          return new Response(JSON.stringify({ ok: true, canceled: true, paymentIntentId: b.paymentIntentId }), { status: 200 });
        }
        cpiIdx += 1;
        if (cpiIdx === 2 && Number(b.redeemPoints || 0) > 0) {
          // Delay the ON response so it arrives AFTER the OFF response!
          return await new Promise((res) => {
            resolveSlowOn = () => res(new Response(JSON.stringify({
              clientSecret: 'cs_stale_on', paymentIntentId: 'pi_stale_on',
              pointsRedeemed: 20000, pointsDiscountCents: 1000,
              previousPaymentIntentCanceled: false
            }), { status: 200 }));
          });
        }
        return new Response(JSON.stringify({
          clientSecret: `cs_${cpiIdx}`, paymentIntentId: `pi_6c_${cpiIdx}`,
          pointsRedeemed: Number(b.redeemPoints || 0), pointsDiscountCents: 0,
          previousPaymentIntentCanceled: false
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    await new Promise((r) => setTimeout(r, 30));
    const toggle = env.bySelector.get('#up-redeem-rewards');
    // Rapid tick ON then untick OFF before ON resolves
    toggle.checked = true;
    await toggle.dispatchEvent('change');
    toggle.checked = false;
    await toggle.dispatchEvent('change');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(resolveSlowOn, 'slow ON request should be in flight');
    resolveSlowOn();
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(cancelCalls.includes('pi_stale_on'), 'out-of-order ON PI must be canceled via cancel_intent so all points return');
    const stored = JSON.parse(env.storage.get('ovr_checkout_attempt_v1') || '{}');
    assert.equal(stored.previousPaymentIntentId, 'pi_6c_1', 'previousPaymentIntentId must be kept until cancel is confirmed');
  } finally {
    env.restore();
  }
});

// ============================================================================
// Item 3: Local overlap refusal (3a), single-provider attempt lock (3b), prepare_confirm (3c)
// ============================================================================

test('Item 3a: paid or processing local ovr_bookings refuse overlapping stays (half-open dates allow checkout == next checkin)', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [
        {
          id: 'bk-3a-paid', booking_ref: 'OVR-3A-PAID', property_id: '603326',
          arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2,
          guest_name: 'Booked Guest', guest_email: 'booked@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          stripe_payment_intent_id: 'pi_3a_paid', payment_status: 'paid'
        },
        {
          id: 'bk-3a-proc', booking_ref: 'OVR-3A-PROC', property_id: '603326',
          arrival: '2027-02-10', departure: '2027-02-13', nights: 3, guests: 2,
          guest_name: 'Proc Guest', guest_email: 'proc@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          stripe_payment_intent_id: 'pi_3a_proc', payment_status: 'processing'
        }
      ]
    }
  });
  let providerCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-28');
    if (u.includes('/v2/quote/')) {
      const sp = new URL(u).searchParams;
      return makeQuoteResponse('603326', sp.get('arrival'), sp.get('departure'), 2, 670117, 375, 45.94);
    }
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      providerCalls += 1;
      return new Response(JSON.stringify({ id: `pi_3a_ok_${providerCalls}`, client_secret: 'cs_ok' }), { status: 200 });
    }
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      providerCalls += 1;
      return new Response(JSON.stringify({ id: `PP-3A-OK-${providerCalls}`, status: 'CREATED' }), { status: 201 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  // Overlapping paid (2027-02-03..06) & processing (2027-02-12..15) refused with 0 provider calls
  for (const [arr, dep] of [['2027-02-03', '2027-02-06'], ['2027-02-12', '2027-02-15']]) {
    const rs = await handleCreatePaymentIntent(
      new Request('https://fake.local/cpi', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: arr, departure: dep, guests: 2, expectedTotalCents: 52094 })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rs.status, 409, `card overlap ${arr}..${dep} must return 409`);
    assert.equal((await rs.json()).code, 'dates_unavailable');

    const rp = await handlePaypalCreateOrder(
      new Request('https://fake.local/pp-create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: arr, departure: dep, guests: 2, expectedTotalCents: 52094 })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rp.status, 409, `PayPal overlap ${arr}..${dep} must return 409`);
    assert.equal((await rp.json()).code, 'dates_unavailable');
  }
  assert.equal(providerCalls, 0);

  // Back-to-back checkout == next check-in (2027-02-04..2027-02-07) ALLOWED
  const okCard = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-04', departure: '2027-02-07', guests: 2, expectedTotalCents: 52094 })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(okCard.status, 200);
  const okPp = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-04', departure: '2027-02-07', guests: 2, expectedTotalCents: 52094 })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(okPp.status, 200);
});

test('Item 3b: same attempt allows card OR PayPal never both; PayPal capture cancels open card PI or refuses if card is paid/processing', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');

  // Case 1: open card PI -> create PayPal -> capture PayPal cancels card PI BEFORE capturing PayPal
  {
    const db = createStrictFakeSupabase();
    const events = [];
    const orders = new Map();
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
      if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
      if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'pi_3b_open', client_secret: 'cs_3b_open', status: 'requires_payment_method' }), { status: 200 });
      }
      if (u.endsWith('/v1/payment_intents/pi_3b_open') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id: 'pi_3b_open', status: 'requires_payment_method' }), { status: 200 });
      }
      if (u.endsWith('/v1/payment_intents/pi_3b_open/cancel') && init?.method === 'POST') {
        events.push('stripe_cancel');
        return new Response(JSON.stringify({ id: 'pi_3b_open', status: 'canceled' }), { status: 200 });
      }
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
        const b = JSON.parse(String(init.body));
        const ord = { id: 'PP-3B-1', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
        orders.set(ord.id, ord);
        return new Response(JSON.stringify(ord), { status: 201 });
      }
      if (u.endsWith('/v2/checkout/orders/PP-3B-1') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(orders.get('PP-3B-1')), { status: 200 });
      }
      if (u.endsWith('/v2/checkout/orders/PP-3B-1/capture') && init?.method === 'POST') {
        events.push('paypal_capture');
        const ord = orders.get('PP-3B-1');
        ord.status = 'COMPLETED';
        ord.payer = { name: { given_name: 'One', surname: 'Way' }, email_address: 'oneway@example.com' };
        ord.purchase_units[0].payments.captures = [{ id: 'CAP-3B-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }];
        return new Response(JSON.stringify(ord), { status: 201 });
      }
      if (u.includes('/v1/reservation/booking')) return new Response('83001', { status: 200 });
      if (u.endsWith('/book')) return new Response(null, { status: 204 });
      throw new Error(`Unexpected: ${u}`);
    };
    const rCard = await handleCreatePaymentIntent(
      new Request('https://fake.local/cpi', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: 'att-3b-cancel' })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rCard.status, 200);
    const rPp = await handlePaypalCreateOrder(
      new Request('https://fake.local/pp-create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: 'att-3b-cancel' })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rPp.status, 200);
    const { orderId } = await rPp.json();
    const rCap = await handlePaypalCaptureOrder(
      new Request('https://fake.local/pp-cap', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, attemptKey: 'att-3b-cancel' })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rCap.status, 200);
    assert.deepEqual(events, ['stripe_cancel', 'paypal_capture'], 'open card PI MUST be canceled before PayPal capture');
    const cardBk = db.tables.ovr_bookings.find((b) => b.stripe_payment_intent_id === 'pi_3b_open');
    assert.equal(cardBk.payment_status, 'canceled');
  }

  // Case 2: card PI already succeeded -> PayPal create & capture both refuse 409 payment_already_submitted
  {
    const db = createStrictFakeSupabase();
    let ppCapPosts = 0;
    const orders = new Map();
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
      if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
      if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'pi_3b_paid', client_secret: 'cs_3b_paid' }), { status: 200 });
      }
      if (u.endsWith('/v1/payment_intents/pi_3b_paid') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id: 'pi_3b_paid', status: 'processing' }), { status: 200 });
      }
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
        const b = JSON.parse(String(init.body));
        const ord = { id: 'PP-3B-2', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
        orders.set(ord.id, ord);
        return new Response(JSON.stringify(ord), { status: 201 });
      }
      if (u.endsWith('/v2/checkout/orders/PP-3B-2') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(orders.get('PP-3B-2')), { status: 200 });
      }
      if (u.endsWith('/v2/checkout/orders/PP-3B-2/capture')) {
        ppCapPosts += 1;
        return new Response('{}', { status: 201 });
      }
      throw new Error(`Unexpected: ${u}`);
    };
    const rCard = await handleCreatePaymentIntent(
      new Request('https://fake.local/cpi', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: 'att-3b-paid' })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rCard.status, 200);
    // Card is now processing on Stripe
    const rPpBlocked = await handlePaypalCreateOrder(
      new Request('https://fake.local/pp-create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: 'att-3b-paid' })
      }),
      { env: makeEnv(), now, fetchImpl }
    );
    assert.equal(rPpBlocked.status, 409);
    assert.equal((await rPpBlocked.json()).code, 'payment_already_submitted');
    assert.equal(ppCapPosts, 0);
  }
});

test('Item 3c: prepare_confirm checks dates+total & saves guest details/referral before confirmPayment; refused = no confirm', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const db = createStrictFakeSupabase();
  let lastPiUpdate = '';
  let availOpen = true;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) {
      if (!availOpen) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 0 }] }]), { status: 200 });
      return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    }
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'pi_3c_1', client_secret: 'cs_3c_1', amount: 52094, status: 'requires_payment_method' }), { status: 200 });
    }
    if (u.endsWith('/v1/payment_intents/pi_3c_1') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ id: 'pi_3c_1', amount: 52094, status: 'requires_payment_method' }), { status: 200 });
    }
    if (u.endsWith('/v1/payment_intents/pi_3c_1') && init?.method === 'POST') {
      lastPiUpdate = String(init.body || '');
      return new Response(JSON.stringify({ id: 'pi_3c_1', amount: 52094, status: 'requires_payment_method' }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const cRes = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094, attemptKey: 'att-3c' })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(cRes.status, 200);

  // prepare_confirm saves real name, email, phone, referralCode on PI, booking, and deposit
  const prepOk = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'prepare_confirm', paymentIntentId: 'pi_3c_1',
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2,
        guestName: 'Final Guest', guestEmail: 'final3c@example.com', guestPhone: '3305550133', referralCode: 'OG-FRIEND9',
        saveCard: false, expectedTotalCents: 52094, attemptKey: 'att-3c'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(prepOk.status, 200);
  assert.ok(lastPiUpdate.includes('receipt_email=final3c%40example.com'));
  assert.ok(lastPiUpdate.includes('OG-FRIEND9'));
  assert.equal(db.tables.ovr_bookings[0].guest_name, 'Final Guest');
  assert.equal(db.tables.ovr_bookings[0].guest_email, 'final3c@example.com');
  assert.equal(db.tables.ovr_bookings[0].referral_code, 'OG-FRIEND9');
  assert.equal(db.tables.ovr_security_deposits[0].guest_name, 'Final Guest');
  assert.equal(db.tables.ovr_security_deposits[0].guest_email, 'final3c@example.com');

  // Dates gone right before pay -> prepare_confirm returns 409 dates_unavailable
  availOpen = false;
  const prepBad = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'prepare_confirm', paymentIntentId: 'pi_3c_1',
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2,
        guestName: 'Final Guest', guestEmail: 'final3c@example.com', guestPhone: '3305550133',
        saveCard: false, expectedTotalCents: 52094, attemptKey: 'att-3c'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(prepBad.status, 409);
  assert.equal((await prepBad.json()).code, 'dates_unavailable');

  // Client check: refused prepare_confirm => stripe.confirmPayment NEVER called
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  let confirmCalled = 0;
  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
    paypalVenmo: { enabled: false, clientId: '' }
  };
  const envCli = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    stripe: () => ({
      elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }),
      confirmPayment: async () => { confirmCalled += 1; return {}; }
    }),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('create-payment-intent')) {
        const b = JSON.parse(String(init?.body || '{}'));
        if (b.action === 'prepare_confirm') {
          return new Response(JSON.stringify({ code: 'dates_unavailable', error: 'Selected dates are no longer available.' }), { status: 409 });
        }
        return new Response(JSON.stringify({ clientSecret: 'cs_3c_cli', paymentIntentId: 'pi_3c_cli' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: envCli.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    envCli.bySelector.get('#up-arrival').value = '2027-02-01';
  envCli.bySelector.get('#up-departure').value = '2027-02-04';
    envCli.bySelector.get('#up-guest-name').value = 'Pat Guest';
    envCli.bySelector.get('#up-guest-email').value = 'pat3c@example.com';
    envCli.bySelector.get('#up-guest-phone').value = '3305550133';
    envCli.bySelector.get('#up-terms').checked = true;
    await envCli.bySelector.get('[data-up-form]').dispatchEvent('submit');
    assert.equal(confirmCalled, 0, 'confirmPayment MUST NOT be called when prepare_confirm refuses');
    assert.match(envCli.bySelector.get('[data-up-msg]').textContent, /no longer available/i);
  } finally {
    envCli.restore();
  }
});

// ============================================================================
// Item 9: Save-card consent honored on reuse and prepare_confirm
// ============================================================================

test('Item 9: unticking or ticking Save card updates setup_future_usage on reuse and prepare_confirm, or cancels & returns consent_rebuild_required when Stripe rejects', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const userId = 'og-user-item9';
  const db = createStrictFakeSupabase({
    seed: {
      guest_payment_profiles: [{ ogid_user_id: userId, email: 'u9@example.com', stripe_customer_id: 'cus_i9' }]
    }
  });
  let piState = { id: 'pi_i9_1', amount: 52094, status: 'requires_payment_method', client_secret: 'cs_i9_1', setup_future_usage: 'off_session' };
  const updateBodies = [];
  let rejectUnset = false;
  let canceledIds = [];
  let postCount = 0;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) return new Response(JSON.stringify({ id: userId, email: 'u9@example.com' }), { status: 200 });
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    if (u.includes('/v2/quote/')) return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    if (u.endsWith('/v1/customer_sessions')) return new Response(JSON.stringify({ client_secret: 'cuss_9' }), { status: 200 });
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      postCount += 1;
      const bodyStr = String(init.body || '');
      const hasSfu = bodyStr.includes('setup_future_usage=off_session');
      piState = { id: `pi_i9_${postCount}`, amount: 52094, status: 'requires_payment_method', client_secret: `cs_i9_${postCount}`, setup_future_usage: hasSfu ? 'off_session' : null };
      return new Response(JSON.stringify(piState), { status: 200 });
    }
    if (u.endsWith(`/v1/payment_intents/${piState.id}/cancel`) && init?.method === 'POST') {
      canceledIds.push(piState.id);
      piState.status = 'canceled';
      return new Response(JSON.stringify(piState), { status: 200 });
    }
    if (u.endsWith(`/v1/payment_intents/${piState.id}`) && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(piState), { status: 200 });
    }
    if (u.endsWith(`/v1/payment_intents/${piState.id}`) && init?.method === 'POST') {
      const b = String(init.body || '');
      updateBodies.push(b);
      if (rejectUnset && b.includes('setup_future_usage=')) {
        return new Response(JSON.stringify({ error: { message: 'cannot change setup_future_usage' } }), { status: 400 });
      }
      if (b.includes('setup_future_usage=off_session')) piState.setup_future_usage = 'off_session';
      else if (b.includes('setup_future_usage=')) piState.setup_future_usage = null;
      return new Response(JSON.stringify(piState), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  // 1. Create PI with saveCard: true -> setup_future_usage=off_session
  const r1 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-9' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, saveCard: true, expectedTotalCents: 52094, attemptKey: 'att-item9' })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(r1.status, 200);
  assert.equal(piState.setup_future_usage, 'off_session');

  // 2. Re-calling create with saveCard: false syncs setup_future_usage off on reused PI
  const rReuse = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-9' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, saveCard: false, expectedTotalCents: 52094, attemptKey: 'att-item9' })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(rReuse.status, 200);
  assert.equal(piState.setup_future_usage, null, 'reused PI must clear setup_future_usage when saveCard is false');

  // 3. Toggling saveCard false -> true in prepare_confirm turns setup_future_usage ON
  const pOn = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-9' },
      body: JSON.stringify({
        action: 'prepare_confirm', paymentIntentId: piState.id,
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2,
        guestName: 'Consent Guest', guestEmail: 'u9@example.com', guestPhone: '3305550199',
        saveCard: true, expectedTotalCents: 52094, attemptKey: 'att-item9'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(pOn.status, 200);
  assert.equal(piState.setup_future_usage, 'off_session');
  assert.ok(updateBodies.some((b) => b.includes('customer=cus_i9')));

  // 4. Stripe rejects clearing setup_future_usage -> cancels PI & returns 409 consent_rebuild_required
  rejectUnset = true;
  const pRej = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-9' },
      body: JSON.stringify({
        action: 'prepare_confirm', paymentIntentId: piState.id,
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2,
        guestName: 'Consent Guest', guestEmail: 'u9@example.com', guestPhone: '3305550199',
        saveCard: false, expectedTotalCents: 52094, attemptKey: 'att-item9'
      })
    }),
    { env: makeEnv(), now, fetchImpl }
  );
  assert.equal(pRej.status, 409);
  assert.equal((await pRej.json()).code, 'consent_rebuild_required');
  assert.deepEqual(canceledIds, ['pi_i9_1']);
});

// ============================================================================
// Item 2: Check payment_intent_client_secret FIRST before any quote or new payment
// ============================================================================

test('Item 2: Stripe return checks payment_intent_client_secret first and stops on succeeded/processing with 0 quote or create calls', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    paypalCreateOrderEndpoint: 'https://fake.local/paypal-create-order',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: true, venmo: false },
    paypalVenmo: { enabled: true, clientId: 'pp_client_fake' }
  };

  for (const status of ['succeeded', 'processing']) {
    let quoteCalls = 0;
    let createCalls = 0;
    let retrieveCalls = 0;
    const env = createFakeCheckoutEnv({
      search: `?payment_intent=pi_ret_${status}&payment_intent_client_secret=pi_ret_${status}_secret_abc&redirect_status=${status}`,
      stripe: () => ({
        retrievePaymentIntent: async () => {
          retrieveCalls += 1;
          return { paymentIntent: { id: `pi_ret_${status}`, status } };
        },
        elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) })
      }),
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('stay-quote')) { quoteCalls += 1; return new Response('boom', { status: 500 }); }
        if (u.includes('create-payment-intent') || u.includes('paypal-create-order')) { createCalls += 1; return new Response('boom', { status: 500 }); }
        return new Response('{}', { status: 200 });
      }
    });
    env.storage.set('ovr_checkout_attempt_v1', JSON.stringify({ attemptKey: 'att-stale-2', paymentIntentId: `pi_ret_${status}` }));
    try {
      await mountUniversalCheckout({
        root: env.root, config: cfg, pricesData: {},
        quoteFetcher: async () => { quoteCalls += 1; return new Response('boom', { status: 500 }); }
      });
      assert.equal(retrieveCalls, 1, `${status}: must call retrievePaymentIntent first`);
      assert.equal(quoteCalls, 0, `${status}: must NOT call stay-quote on Stripe return`);
      assert.equal(createCalls, 0, `${status}: must NOT create any new payment on Stripe return`);
      assert.equal(env.storage.get('ovr_checkout_attempt_v1') || null, null, `${status}: must clear checkout attempt`);
      if (status === 'succeeded') {
        assert.equal(env.bySelector.get('[data-up-return-status]').className.includes('is-success'), true);
        assert.equal(env.bySelector.get('[data-up-didit-card]').hidden, false, 'succeeded return must display confirmed card');
        assert.equal(env.bySelector.get('[data-up-form]').hidden, true, 'succeeded return must hide checkout form');
      } else {
        assert.equal(env.bySelector.get('[data-up-return-status]').hidden, false);
        assert.equal(env.bySelector.get('[data-up-return-status]').className.includes('is-info'), true);
        assert.match(env.bySelector.get('[data-up-return-status]').textContent, /do not pay again/i);
      }
    } finally {
      env.restore();
    }
  }

  // Failed redirect (requires_payment_method): shows error banner and proceeds to load quote normally
  let quoteCallsFail = 0;
  const envFail = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2&payment_intent=pi_ret_fail&payment_intent_client_secret=pi_ret_fail_sec',
    stripe: () => ({
      retrievePaymentIntent: async () => ({ paymentIntent: { id: 'pi_ret_fail', status: 'requires_payment_method' } }),
      elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) })
    }),
    paypal: { FUNDING: { PAYPAL: 'paypal' }, Buttons: () => ({ isEligible: () => true, render: async () => {} }) },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('stay-quote')) {
        quoteCallsFail += 1;
        return new Response(JSON.stringify({ ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500, discountCents: 0, feesCents: 0, taxCents: 4594, lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094 }), { status: 200 });
      }
      if (u.includes('create-payment-intent')) return new Response(JSON.stringify({ clientSecret: 'cs_retry_2', paymentIntentId: 'pi_retry_2' }), { status: 200 });
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({
      root: envFail.root, config: cfg, pricesData: {},
      quoteFetcher: async () => {
        quoteCallsFail += 1;
        return new Response(JSON.stringify({ ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500, discountCents: 0, feesCents: 0, taxCents: 4594, lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094 }), { status: 200 });
      }
    });
    assert.equal(envFail.bySelector.get('[data-up-return-status]').className.includes('is-error'), true);
    assert.ok(quoteCallsFail >= 1, 'failed redirect must fall through to load checkout normally');
  } finally {
    envFail.restore();
  }
});

// ============================================================================
// Item 10: Two tabs: Stripe canceled PI clears attempt & rebuilds form cleanly
// ============================================================================

test('Item 10: Stripe confirmPayment canceled error hides raw message, clears attempt, and rebuilds with a new attemptKey', async () => {
  const mountUniversalCheckout = await loadMountUniversalCheckout();
  const cpiKeys = [];
  let confirmCount = 0;

  const quoteOk = {
    ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    nights: 3, guests: 2, currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500,
    discountCents: 0, discountName: null, feesCents: 0, taxCents: 4594,
    lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
  };
  const cfg = {
    enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345',
    paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
    stayQuoteEndpoint: 'https://fake.local/stay-quote',
    securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] },
    wallets: { cards: true, applePay: false, googlePay: false, paypal: false, venmo: false },
    paypalVenmo: { enabled: false, clientId: '' }
  };
  const env = createFakeCheckoutEnv({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-04&guests=2',
    stripe: () => ({
      elements: () => ({ create: () => ({ mount: () => {}, on: () => {}, unmount: () => {}, destroy: () => {} }) }),
      confirmPayment: async () => {
        confirmCount += 1;
        return {
          error: {
            code: 'payment_intent_unexpected_state',
            message: 'You cannot confirm this PaymentIntent because it has status canceled.',
            payment_intent: { status: 'canceled' }
          }
        };
      }
    }),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('stay-quote')) return new Response(JSON.stringify(quoteOk), { status: 200 });
      if (u.includes('create-payment-intent')) {
        const b = JSON.parse(String(init?.body || '{}'));
        if (b.action === 'prepare_confirm') return new Response(JSON.stringify({ ok: true }), { status: 200 });
        cpiKeys.push(b.attemptKey);
        return new Response(JSON.stringify({ clientSecret: `cs_10_${cpiKeys.length}`, paymentIntentId: `pi_10_${cpiKeys.length}` }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
  });
  try {
    await mountUniversalCheckout({ root: env.root, config: cfg, pricesData: {}, quoteFetcher: async () => new Response(JSON.stringify(quoteOk), { status: 200 }) });
    env.bySelector.get('#up-arrival').value = '2027-02-01';
  env.bySelector.get('#up-departure').value = '2027-02-04';
    env.bySelector.get('#up-guest-name').value = 'Pat Guest';
    env.bySelector.get('#up-guest-email').value = 'pat10@example.com';
    env.bySelector.get('#up-guest-phone').value = '3305550110';
    env.bySelector.get('#up-terms').checked = true;
    await env.bySelector.get('[data-up-form]').dispatchEvent('submit');

    assert.equal(confirmCount, 1);
    assert.equal(cpiKeys.length, 2, 'must rebuild form with a new create-payment-intent call');
    assert.notEqual(cpiKeys[0], cpiKeys[1], 'rebuilt form must use a NEW attemptKey');
    const shown = env.bySelector.get('[data-up-msg]').textContent;
    assert.equal(shown.toLowerCase().includes('you cannot confirm this paymentintent'), false, 'raw Stripe message must NOT be shown');
    assert.match(shown, /refreshed your payment form/i);
  } finally {
    env.restore();
  }
});
