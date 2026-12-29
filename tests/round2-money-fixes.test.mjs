import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';
import {
  CANONICAL_18_STAYS,
  buildAllStaysMap,
  buildLodgifyQuotePayload,
  createJsonResponse,
  stayKey
} from './fixtures/lodgify-quotes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OLD_SITE = new URL('./fixtures/old-3bf5f15/', import.meta.url);
const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';
const SERVICE_KEY = 'fake-service-role-key';
const WEBHOOK_SECRET = 'whsec_fake_round2_secret';
const STRIPE_SECRET = 'sk_test_fake_round2_secret';
const PAYPAL_SECRET = 'pp_fake_round2_secret';
const CRON_SECRET = 'fake-cron-secret';
const ADMIN_TOKEN = 'fake-admin-token';
const FIXED_NOW = new Date('2026-12-27T04:00:00Z'); // 2026-12-26 23:00 EST in Akron

const PRODUCTION_ALLOWED_ORIGINS = [
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io'
];

const LOCAL_DEV_ORIGINS = [
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
];

const DISALLOWED_ORIGINS = [
  'https://www.oilgaterealty.com',
  'https://oilgaterealty.com',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'https://evil.example'
];

function makeEnv(overrides = {}) {
  const vars = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    LODGIFY_API_KEY: 'fake-lodgify-key',
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_MODE: 'test',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYPAL_CLIENT_ID: 'pp_fake_client_id',
    PAYPAL_CLIENT_SECRET: PAYPAL_SECRET,
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'fake-order-signing-secret',
    OVR_CRON_SECRET: CRON_SECRET,
    OVR_ADMIN_CLAIM_TOKEN: ADMIN_TOKEN,
    ...overrides
  };
  return (key) => vars[key];
}

function signStripeEvent(bodyStr, secret = WEBHOOK_SECRET, ts = Math.floor(FIXED_NOW.getTime() / 1000)) {
  const mac = crypto.createHmac('sha256', secret).update(`${ts}.${bodyStr}`).digest('hex');
  return `t=${ts},v1=${mac}`;
}

function makeFakeStack({
  dbSeed = {},
  dbFailOnce = [],
  staysMap = buildAllStaysMap(),
  unavailableKeys = new Set(),
  quoteOverride = null,
  stripeRefundsList = [],
  stripeRefundCreate = null,
  paypalRefundCreate = null,
  ogUser = { id: 'og-user-1', email: 'guest@example.com', user_metadata: { full_name: 'Pat Guest' }, phone: '330-555-0199' },
  lodgifyCreateStatus = 200,
  lodgifyBookStatus = 200
} = {}) {
  const db = createStrictFakeSupabase({ seed: dbSeed, failOnce: dbFailOnce });
  const calls = {
    stripePiCreate: [],
    stripeRefundList: [],
    stripeRefundCreate: [],
    paypalOrderCreate: [],
    paypalOrderCapture: [],
    paypalRefundCreate: [],
    lodgifyCreateBooking: [],
    lodgifyBookConfirm: [],
    lodgifyQuote: [],
    lodgifyAvail: []
  };
  const paypalOrders = new Map();
  let nextPi = 1;
  let nextRef = 1;
  let nextPpOrd = 1;
  let nextPpCap = 1;
  let nextPpRef = 1;
  let nextLodgifyId = 910001;

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});

    if (u.origin === SUPABASE_URL && u.pathname.startsWith('/rest/v1/')) {
      return db.handleRequest(url, init);
    }

    // Oilgate ID auth
    if (u.hostname === 'qapbcjvcslablonfpuyd.supabase.co' && u.pathname === '/auth/v1/user') {
      const auth = headers.get('authorization') || '';
      if (auth === 'Bearer fake-ogid-token' && ogUser) {
        return createJsonResponse(ogUser, 200);
      }
      return createJsonResponse({ error: 'unauthorized' }, 401);
    }

    // Lodgify
    if (u.hostname === 'api.lodgify.com') {
      if (u.pathname.startsWith('/v2/availability/')) {
        const propertyId = u.pathname.split('/').pop();
        const start = u.searchParams.get('start') || '';
        const end = u.searchParams.get('end') || '';
        calls.lodgifyAvail.push({ propertyId, start, end });
        const dep = new Date(Date.parse(`${end}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
        const blocked = unavailableKeys.has(`${propertyId}|${start}|${dep}`) || unavailableKeys.has(`${propertyId}|${start}`);
        return createJsonResponse([{ property_id: Number(propertyId), periods: [{ start, end, available: blocked ? 0 : 1 }] }]);
      }
      if (u.pathname.startsWith('/v2/quote/')) {
        const propertyId = u.pathname.split('/').pop();
        const arrival = u.searchParams.get('arrival') || '';
        const departure = u.searchParams.get('departure') || '';
        const guests = Number(u.searchParams.get('roomTypes[0].People') || 2);
        calls.lodgifyQuote.push({ propertyId, arrival, departure, guests });
        if (quoteOverride) return quoteOverride({ propertyId, arrival, departure, guests });
        const stay = staysMap.get(stayKey(propertyId, arrival, departure, guests));
        if (!stay) return createJsonResponse([], 200);
        return createJsonResponse(buildLodgifyQuotePayload(stay));
      }
      if (u.pathname === '/v1/reservation/booking' && method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        calls.lodgifyCreateBooking.push(body);
        if (lodgifyCreateStatus !== 200) return createJsonResponse({ error: 'lodgify fail' }, lodgifyCreateStatus);
        const id = String(nextLodgifyId++);
        return createJsonResponse({ id });
      }
      if (u.pathname.startsWith('/v1/reservation/booking/') && u.pathname.endsWith('/book') && method === 'PUT') {
        calls.lodgifyBookConfirm.push(u.pathname);
        return lodgifyBookStatus === 200 ? new Response(null, { status: 204 }) : createJsonResponse({ error: 'book fail' }, lodgifyBookStatus);
      }
    }

    // Stripe
    if (u.hostname === 'api.stripe.com') {
      if (u.pathname === '/v1/payment_intents' && method === 'POST') {
        const form = new URLSearchParams(String(init.body || ''));
        const id = `pi_fake_${nextPi++}`;
        const rec = {
          id,
          amount: Number(form.get('amount')),
          currency: form.get('currency'),
          metadata: Object.fromEntries([...form.entries()].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v])),
          idempotencyKey: headers.get('idempotency-key')
        };
        calls.stripePiCreate.push(rec);
        return createJsonResponse({ id, client_secret: `${id}_secret_fake`, amount: rec.amount, currency: rec.currency });
      }
      if (u.pathname === '/v1/refunds' && method === 'GET') {
        calls.stripeRefundList.push({ search: u.search });
        const pi = u.searchParams.get('payment_intent');
        const ch = u.searchParams.get('charge');
        const filtered = stripeRefundsList.filter((r) => (pi && r.payment_intent === pi) || (ch && r.charge === ch));
        return createJsonResponse({ object: 'list', data: filtered });
      }
      if (u.pathname === '/v1/refunds' && method === 'POST') {
        const form = new URLSearchParams(String(init.body || ''));
        const rec = {
          amount: Number(form.get('amount')),
          payment_intent: form.get('payment_intent'),
          charge: form.get('charge'),
          metadata: Object.fromEntries([...form.entries()].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v])),
          idempotencyKey: headers.get('idempotency-key')
        };
        calls.stripeRefundCreate.push(rec);
        if (stripeRefundCreate) return stripeRefundCreate(rec);
        const id = `re_fake_${nextRef++}`;
        const created = { id, status: 'succeeded', amount: rec.amount, payment_intent: rec.payment_intent, charge: rec.charge || `ch_fake_${nextRef}`, metadata: rec.metadata };
        stripeRefundsList.push(created);
        return createJsonResponse(created);
      }
      if (u.pathname.startsWith('/v1/charges/') && method === 'GET') {
        return createJsonResponse({ billing_details: { name: 'Pat Guest', email: 'pat@example.com', phone: '330-555-0142' } });
      }
      if (u.pathname.startsWith('/v1/payment_intents/') && method === 'GET') {
        return createJsonResponse({ latest_charge: { billing_details: { name: 'Pat Guest', email: 'pat@example.com', phone: '330-555-0142' } } });
      }
    }

    // PayPal
    if (u.hostname.endsWith('paypal.com')) {
      if (u.pathname === '/v1/oauth2/token' && method === 'POST') {
        return createJsonResponse({ access_token: 'pp_access_fake' });
      }
      if (u.pathname === '/v2/checkout/orders' && method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        const id = `PPORD${nextPpOrd++}`;
        const pu = body.purchase_units?.[0] || {};
        const stored = {
          id,
          status: 'APPROVED',
          purchase_units: [{ description: pu.description, custom_id: pu.custom_id, amount: pu.amount, payments: { captures: [] } }],
          payer: { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat@example.com' }
        };
        paypalOrders.set(id, stored);
        calls.paypalOrderCreate.push({ body, id });
        return createJsonResponse(stored, 201);
      }
      const orderGetMatch = u.pathname.match(/^\/v2\/checkout\/orders\/([^/]+)$/);
      if (orderGetMatch && method === 'GET') {
        const stored = paypalOrders.get(decodeURIComponent(orderGetMatch[1]));
        return stored ? createJsonResponse(stored) : createJsonResponse({ error: 'not found' }, 404);
      }
      const orderCapMatch = u.pathname.match(/^\/v2\/checkout\/orders\/([^/]+)\/capture$/);
      if (orderCapMatch && method === 'POST') {
        const id = decodeURIComponent(orderCapMatch[1]);
        const stored = paypalOrders.get(id);
        calls.paypalOrderCapture.push({ orderId: id, requestId: headers.get('paypal-request-id') });
        if (!stored) return createJsonResponse({ error: 'not found' }, 404);
        if (stored.status === 'COMPLETED') {
          return createJsonResponse({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, 422);
        }
        const capId = `CAP${nextPpCap++}`;
        stored.status = 'COMPLETED';
        stored.purchase_units[0].payments = {
          captures: [{ id: capId, status: 'COMPLETED', amount: stored.purchase_units[0].amount }]
        };
        return createJsonResponse(stored);
      }
      const capGetMatch = u.pathname.match(/^\/v2\/payments\/captures\/([^/]+)$/);
      if (capGetMatch && method === 'GET') {
        const captureId = decodeURIComponent(capGetMatch[1]);
        for (const ord of paypalOrders.values()) {
          const caps = ord.purchase_units?.[0]?.payments?.captures || [];
          const found = caps.find((c) => c.id === captureId);
          if (found) {
            return createJsonResponse({
              ...found,
              refunds: ord.purchase_units?.[0]?.payments?.refunds || []
            });
          }
        }
        return createJsonResponse({ id: captureId, status: 'COMPLETED', amount: { currency_code: 'USD', value: '100.00' }, refunds: [] });
      }
      const capRefMatch = u.pathname.match(/^\/v2\/payments\/captures\/([^/]+)\/refund$/);
      if (capRefMatch && method === 'POST') {
        const captureId = decodeURIComponent(capRefMatch[1]);
        const body = JSON.parse(String(init.body || '{}'));
        const rec = { captureId, body, requestId: headers.get('paypal-request-id') };
        calls.paypalRefundCreate.push(rec);
        if (paypalRefundCreate) return paypalRefundCreate(rec);
        const created = { id: `PPREF${nextPpRef++}`, status: 'COMPLETED', amount: body.amount };
        for (const ord of paypalOrders.values()) {
          const payments = ord.purchase_units?.[0]?.payments;
          if (payments?.captures?.some((c) => c.id === captureId)) {
            payments.refunds = payments.refunds || [];
            payments.refunds.push(created);
          }
        }
        return createJsonResponse(created, 201);
      }
    }

    throw new Error(`Unhandled fetch in fake stack: ${method} ${u.toString()}`);
  };

  return { db, calls, paypalOrders, fetchImpl, env: makeEnv() };
}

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
    dispatchEvent: (ev) => {
      const type = typeof ev === 'string' ? ev : ev.type;
      const evtObj = typeof ev === 'string' ? { type, preventDefault: () => {} } : { preventDefault: () => {}, ...ev };
      const results = [];
      for (const fn of (listeners.get(type) || [])) results.push(fn(evtObj));
      return results;
    },
    focus: () => {},
    scrollIntoView: () => {},
    closest: () => null,
    appendChild: () => {},
    querySelector: () => createFakeEl('div'),
    querySelectorAll: () => [],
    get innerHTML() { return this._innerHTML; },
    set innerHTML(v) { this._innerHTML = String(v || ''); }
  };
}

function createFakeCheckoutDom(search = '') {
  const bySelector = new Map();
  const ensure = (sel, tag = 'div') => {
    if (!bySelector.has(sel)) bySelector.set(sel, createFakeEl(tag));
    return bySelector.get(sel);
  };
  const fallbackLink = createFakeEl('a');
  const required = [
    ['[data-up-pay-btn]', 'button'],
    ['[data-up-express-wrap]', 'div'],
    ['#up-paypal-venmo-slot', 'div'],
    ['#up-payment-element', 'div'],
    ['#up-arrival', 'input'],
    ['#up-departure', 'input'],
    ['#up-stay-select', 'select'],
    ['#up-guests', 'select'],
    ['#up-guest-name', 'input'],
    ['#up-guest-email', 'input'],
    ['#up-guest-phone', 'input'],
    ['#up-terms', 'input'],
    ['#up-reservation-id', 'input'],
    ['#up-channel-source', 'select'],
    ['#up-redeem-rewards', 'input'],
    ['#up-referral-code', 'input'],
    ['[data-up-rewards-box]', 'div'],
    ['[data-up-rewards-sub]', 'p'],
    ['[data-up-points-row]', 'div'],
    ['[data-up-points-label]', 'dt'],
    ['[data-up-points-discount]', 'dd'],
    ['[data-up-form]', 'form'],
    ['[data-up-msg]', 'p'],
    ['[data-up-preview-submit]', 'button'],
    ['[data-up-preview-box]', 'div'],
    ['[data-up-stripe-area]', 'div'],
    ['[data-up-stripe-submit-row]', 'div'],
    ['[data-up-return-status]', 'div'],
    ['[data-up-didit-card]', 'div'],
    ['[data-up-prop-img]', 'img'],
    ['[data-up-prop-name]', 'strong'],
    ['[data-up-prop-meta]', 'span'],
    ['[data-up-rate-label]', 'dt'],
    ['[data-up-subtotal]', 'dd'],
    ['[data-up-discount-row]', 'div'],
    ['[data-up-discount-label]', 'dt'],
    ['[data-up-discount]', 'dd'],
    ['[data-up-tax]', 'dd'],
    ['[data-up-deposit-row]', 'div'],
    ['[data-up-deposit-label]', 'dt'],
    ['[data-up-deposit]', 'dd'],
    ['[data-up-deposit-card]', 'li'],
    ['[data-up-total]', 'dd'],
    ['[data-up-btn-total]', 'span'],
    ['[data-up-method-grid]', 'div'],
    ['[data-up-method-hint]', 'p']
  ];
  for (const [sel, tag] of required) ensure(sel, tag);

  const root = createFakeEl('div');
  root.querySelector = (sel) => ensure(sel);
  root.querySelectorAll = (sel) => (sel === '[data-up-fallback-link]' ? [fallbackLink] : []);
  return { root, ensure };
}

function withFakeGlobals({ search, fetchImpl, stripeCtor = null, stripeScriptError = false, paypalObj = null, oilgateAccount = null }, fn) {
  const storage = new Map();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  const head = {
    appendChild: (script) => {
      queueMicrotask(() => {
        if (String(script.src).includes('js.stripe.com')) {
          if (stripeScriptError) {
            script.onerror?.(new Error('Stripe failed to load'));
          } else {
            globalThis.window.Stripe = stripeCtor;
            script.onload?.();
          }
        } else if (String(script.src).includes('paypal.com/sdk/js')) {
          globalThis.window.paypal = paypalObj;
          script.onload?.();
        } else {
          script.onload?.();
        }
      });
    }
  };

  globalThis.window = {
    location: { search, href: `https://vacationrentals.oilgaterealty.com/direct/checkout.html${search}` },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
    sessionStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
    addEventListener: () => {},
    dispatchEvent: () => {},
    setTimeout,
    clearTimeout,
    OilgateAccount: oilgateAccount || { getToken: async () => null, getState: () => ({ signedIn: false }) }
  };
  globalThis.document = {
    head,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createFakeEl(tag),
    addEventListener: () => {}
  };
  globalThis.fetch = fetchImpl;

  return Promise.resolve().then(fn).finally(() => {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    globalThis.fetch = origFetch;
  });
}

function makeFakeStripeCtor() {
  return () => ({
    elements: () => ({
      create: () => ({ mount: () => {}, unmount: () => {}, destroy: () => {}, on: () => {}, focus: () => {} })
    }),
    confirmPayment: async () => ({ error: null }),
    retrievePaymentIntent: async () => ({ paymentIntent: null })
  });
}

// ---------------------------------------------------------------------------
// FIX 1: Card E2E + ovr_payment_events real schema + zero PII + retry recovery
// ---------------------------------------------------------------------------
test('FIX 1: Full card E2E through strict DB, real ovr_payment_events columns, no PII, and retry after mid-event failure', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');

  const stay = CANONICAL_18_STAYS[0]; // 603326, 2027-02-01..04, 3n, stay=42094, dep=10000, total=52094
  const stack = makeFakeStack({
    dbFailOnce: [{ method: 'PATCH', table: 'ovr_security_deposits', status: 500, message: 'transient deposit patch error' }]
  });
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW, bypassRateLimit: true, bypassCache: true };

  // 1. Quote
  const sqRes = await handleStayQuote(
    new Request(`https://fake.local/stay-quote?propertyId=${stay.propertyId}&arrival=${stay.arrival}&departure=${stay.departure}&guests=2`),
    deps
  );
  assert.equal(sqRes.status, 200);
  const sq = await sqRes.json();
  assert.equal(sq.totalCents, 52094);

  // 2. Create PaymentIntent (with placeholder guest details, hydrated later by webhook)
  const cpiRes = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      guestName: 'Pending Guest Details',
      guestEmail: 'pending@example.invalid',
      expectedTotalCents: 52094
    })
  }), deps);
  assert.equal(cpiRes.status, 200);
  const cpi = await cpiRes.json();
  assert.equal(stack.db.tables.ovr_bookings.length, 1);
  assert.equal(stack.db.tables.ovr_security_deposits.length, 1);

  const eventPayload = JSON.stringify({
    id: 'evt_card_e2e_1',
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: cpi.paymentIntentId,
        amount_received: 52094,
        currency: 'usd',
        latest_charge: 'ch_card_e2e_1',
        receipt_email: 'pat.secret@example.com',
        charges: { data: [{ billing_details: { name: 'Pat SecretName', email: 'pat.secret@example.com', phone: '330-555-0188' } }] },
        metadata: { booking_ref: cpi.bookingRef, deposit_ref: cpi.depositRef }
      }
    }
  });

  // 3. First webhook delivery fails mid-event on ovr_security_deposits -> HTTP 500, NO event row persisted
  const wh1 = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(eventPayload) },
    body: eventPayload
  }), deps);
  assert.equal(wh1.status, 500, 'mid-event failure must return 500 so Stripe retries');
  assert.equal(stack.db.tables.ovr_payment_events.length, 0, 'failed event must not be marked complete in ovr_payment_events');
  assert.equal(stack.calls.lodgifyCreateBooking.length, 0, 'Lodgify must not be called before deposit patch succeeded');

  // 4. Retry completes all work cleanly
  const wh2 = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(eventPayload) },
    body: eventPayload
  }), deps);
  assert.equal(wh2.status, 200);
  assert.equal(stack.db.tables.ovr_bookings[0].payment_status, 'paid');
  assert.equal(stack.db.tables.ovr_bookings[0].deposit_status, 'collected');
  assert.equal(stack.db.tables.ovr_bookings[0].guest_email, 'pat.secret@example.com');
  assert.equal(stack.db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  assert.equal(stack.db.tables.ovr_security_deposits[0].deposit_charge_id, 'ch_card_e2e_1');
  assert.equal(stack.calls.lodgifyCreateBooking.length, 1, 'exactly 1 Lodgify booking created');
  const stripeEvents = stack.db.tables.ovr_payment_events.filter((e) => !String(e.stripe_event_id).startsWith('op:'));
  assert.equal(stripeEvents.length, 1);

  // Verify payload_summary contains ZERO guest PII across ALL event/journal rows
  const evSummaryStr = JSON.stringify(stack.db.tables.ovr_payment_events.map((e) => e.payload_summary));
  assert.equal(evSummaryStr.includes('SecretName'), false, 'payload_summary must not contain guest name');
  assert.equal(evSummaryStr.includes('pat.secret@example.com'), false, 'payload_summary must not contain guest email');
  assert.equal(evSummaryStr.includes('555-0188'), false, 'payload_summary must not contain guest phone');

  // 5. Third delivery is a true duplicate -> does nothing twice
  const wh3 = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(eventPayload) },
    body: eventPayload
  }), deps);
  assert.equal(wh3.status, 200);
  assert.equal((await wh3.json()).duplicate, true);
  assert.equal(stack.calls.lodgifyCreateBooking.length, 1, 'duplicate webhook must not create second Lodgify booking');
});

// ---------------------------------------------------------------------------
// FIX 2: auto-refund-deposits & refund-security-deposit real columns + Stripe pre-check
// ---------------------------------------------------------------------------
test('FIX 2: auto-refund-deposits and refund-security-deposit pass strict DB and check existing Stripe refunds before refunding', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');

  const dueAt = '2026-12-20T16:00:00.000Z';
  const stack = makeFakeStack({
    dbSeed: {
      ovr_bookings: [
        {
          booking_ref: 'OVR-BK-AUTO-1', property_id: '603326', arrival: '2026-12-15', departure: '2026-12-18',
          nights: 3, guests: 2, guest_name: 'Guest A', guest_email: 'a@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_auto_1',
          payment_status: 'paid'
        },
        {
          booking_ref: 'OVR-BK-ALREADY-1', property_id: '603326', arrival: '2026-12-15', departure: '2026-12-18',
          nights: 3, guests: 2, guest_name: 'Guest B', guest_email: 'b@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_already_1',
          payment_status: 'paid'
        },
        {
          booking_ref: 'OVR-BK-CLAIM-1', property_id: '603326', arrival: '2026-12-15', departure: '2026-12-18',
          nights: 3, guests: 2, guest_name: 'Guest C', guest_email: 'c@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_claim_1',
          claim_hold: true, payment_status: 'paid'
        }
      ],
      ovr_security_deposits: [
        {
          id: 'dep-auto-1', deposit_ref: 'OVR-DEP-AUTO-1', booking_ref: 'OVR-BK-AUTO-1', property_id: '603326',
          guest_name: 'Guest A', guest_email: 'a@example.com', deposit_amount_cents: 10000,
          deposit_status: 'collected', deposit_payment_intent_id: 'pi_auto_1', auto_refund_at: dueAt, claim_hold: false
        },
        {
          id: 'dep-already-1', deposit_ref: 'OVR-DEP-ALREADY-1', booking_ref: 'OVR-BK-ALREADY-1', property_id: '603326',
          guest_name: 'Guest B', guest_email: 'b@example.com', deposit_amount_cents: 10000,
          deposit_status: 'collected', deposit_payment_intent_id: 'pi_already_1', auto_refund_at: dueAt, claim_hold: false
        },
        {
          id: 'dep-claim-1', deposit_ref: 'OVR-DEP-CLAIM-1', booking_ref: 'OVR-BK-CLAIM-1', property_id: '603326',
          guest_name: 'Guest C', guest_email: 'c@example.com', deposit_amount_cents: 10000,
          deposit_status: 'collected', deposit_payment_intent_id: 'pi_claim_1', auto_refund_at: dueAt, claim_hold: true, claim_hold_reason: 'stain'
        }
      ]
    },
    stripeRefundsList: [
      {
        id: 're_existing_1',
        status: 'succeeded',
        amount: 10000,
        payment_intent: 'pi_already_1',
        charge: 'ch_already_1',
        metadata: { purpose: 'auto_refundable_security_deposit_refund', deposit_id: 'dep-already-1' }
      }
    ]
  });

  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  // Auto-refund sweep: dep-auto-1 refunds once, dep-already-1 records existing refund without calling POST /v1/refunds
  const autoRes = await handleAutoRefundDeposits(new Request('https://fake.local/auto-refund-deposits', {
    method: 'POST',
    headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  }), deps);
  assert.equal(autoRes.status, 200, await autoRes.clone().text());
  const autoJson = await autoRes.json();
  assert.equal(autoJson.ok, true);
  assert.equal(stack.calls.stripeRefundCreate.length, 1, 'must NOT issue a second refund for pi_already_1');
  assert.equal(stack.calls.stripeRefundCreate[0].payment_intent, 'pi_auto_1');
  assert.equal(stack.calls.stripeRefundCreate[0].amount, 10000);

  const depAuto = stack.db.tables.ovr_security_deposits.find((d) => d.id === 'dep-auto-1');
  const depAlready = stack.db.tables.ovr_security_deposits.find((d) => d.id === 'dep-already-1');
  assert.equal(depAuto.deposit_status, 'refunded_full');
  assert.equal(depAlready.deposit_status, 'refunded_full');
  assert.equal(depAlready.stripe_refund_id, 're_existing_1');
  assert.equal(stack.db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-AUTO-1').deposit_status, 'refunded_full');

  // Claim resolution partial refund via refund-security-deposit passes strict DB
  const claimRes = await handleRefundSecurityDeposit(new Request('https://fake.local/refund-security-deposit', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ depositId: 'dep-claim-1', action: 'resolve_partial_refund', refundAmountCents: 6000, claimHoldReason: 'carpet cleaning $40' })
  }), deps);
  assert.equal(claimRes.status, 200, await claimRes.clone().text());
  assert.equal(stack.db.tables.ovr_security_deposits.find((d) => d.id === 'dep-claim-1').deposit_status, 'refunded_partial');
  assert.equal(stack.db.tables.ovr_security_deposits.find((d) => d.id === 'dep-claim-1').refunded_amount_cents, 6000);

  // Trying to refund more than remaining ($40) must be refused
  const overRes = await handleRefundSecurityDeposit(new Request('https://fake.local/refund-security-deposit', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ depositId: 'dep-claim-1', action: 'resolve_partial_refund', refundAmountCents: 5000 })
  }), deps);
  assert.equal(overRes.status, 400);

  // Full resolution of remaining deposit passes strict DB (no deposit_released_at on ovr_security_deposits)
  const fullClaimRes = await handleRefundSecurityDeposit(new Request('https://fake.local/refund-security-deposit', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ depositId: 'dep-claim-1', action: 'resolve_partial_refund', refundAmountCents: 4000 })
  }), deps);
  assert.equal(fullClaimRes.status, 200, await fullClaimRes.clone().text());
  assert.equal(stack.db.tables.ovr_security_deposits.find((d) => d.id === 'dep-claim-1').deposit_status, 'refunded_full');
  assert.ok(stack.db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-CLAIM-1').deposit_released_at);
});

// ---------------------------------------------------------------------------
// FIX 3: Webhook uses refunded_full/refunded_partial and only counts deposit refunds
// ---------------------------------------------------------------------------
test('FIX 3: stripe-webhook sets refunded_full/refunded_partial and ignores stay-only refunds on combined charge', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');

  const stack = makeFakeStack({
    dbSeed: {
      ovr_bookings: [
        {
          booking_ref: 'OVR-BK-REF-1', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
          nights: 3, guests: 2, guest_name: 'Pat Guest', guest_email: 'pat@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_ref_1',
          payment_status: 'paid'
        }
      ],
      ovr_security_deposits: [
        {
          id: 'dep-ref-1', deposit_ref: 'OVR-DEP-REF-1', booking_ref: 'OVR-BK-REF-1', property_id: '603326',
          guest_name: 'Pat Guest', guest_email: 'pat@example.com', deposit_amount_cents: 10000,
          deposit_status: 'collected', deposit_payment_intent_id: 'pi_ref_1', deposit_charge_id: 'ch_ref_1'
        }
      ]
    }
  });
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  // Stay-only partial refund on combined stay+deposit charge -> deposit MUST stay collected!
  const stayOnlyEvt = JSON.stringify({
    id: 'evt_stay_ref_1',
    type: 'charge.refunded',
    data: {
      object: {
        id: 'ch_ref_1',
        payment_intent: 'pi_ref_1',
        amount: 52094,
        amount_refunded: 5000,
        refunds: { data: [{ id: 're_stay_1', status: 'succeeded', amount: 5000, metadata: { purpose: 'stay_courtesy_discount' } }] }
      }
    }
  });
  const r1 = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(stayOnlyEvt) },
    body: stayOnlyEvt
  }), deps);
  assert.equal(r1.status, 200);
  assert.equal(stack.db.tables.ovr_security_deposits[0].deposit_status, 'collected', 'stay refund must not mark deposit refunded');
  assert.equal(stack.db.tables.ovr_security_deposits[0].refunded_amount_cents, 0);

  // Deposit-attributed partial refund ($40) -> refunded_partial
  const depPartialEvt = JSON.stringify({
    id: 'evt_dep_part_1',
    type: 'charge.refund.updated',
    data: {
      object: {
        id: 're_dep_1',
        charge: 'ch_ref_1',
        payment_intent: 'pi_ref_1',
        status: 'succeeded',
        amount: 4000,
        metadata: { purpose: 'damage_claim_resolution_refund', deposit_id: 'dep-ref-1' }
      }
    }
  });
  const r2 = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(depPartialEvt) },
    body: depPartialEvt
  }), deps);
  assert.equal(r2.status, 200);
  assert.equal(stack.db.tables.ovr_security_deposits[0].deposit_status, 'refunded_partial');
  assert.equal(stack.db.tables.ovr_security_deposits[0].refunded_amount_cents, 4000);

  // Deposit-attributed full refund ($150 refunded on charge, capped at $100 deposit) -> refunded_full
  const depFullEvt = JSON.stringify({
    id: 'evt_dep_full_1',
    type: 'charge.refunded',
    data: {
      object: {
        id: 'ch_ref_1',
        payment_intent: 'pi_ref_1',
        amount: 52094,
        amount_refunded: 15000,
        refunds: {
          data: [
            { id: 're_stay_1', status: 'succeeded', amount: 5000, metadata: { purpose: 'stay_courtesy_discount' } },
            { id: 're_dep_2', status: 'succeeded', amount: 10000, metadata: { purpose: 'auto_refundable_security_deposit_refund', deposit_id: 'dep-ref-1' } }
          ]
        }
      }
    }
  });
  const r3 = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(depFullEvt) },
    body: depFullEvt
  }), deps);
  assert.equal(r3.status, 200);
  assert.equal(stack.db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(stack.db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
  assert.equal(stack.db.tables.ovr_bookings[0].deposit_status, 'refunded_full');
  assert.ok(stack.db.tables.ovr_bookings[0].deposit_released_at);
});

// ---------------------------------------------------------------------------
// FIX 4: Card reward points + referral insert use real columns and deduct once
// ---------------------------------------------------------------------------
test('FIX 4: Card reward points and referral commit through strict DB once (including legacy points_pending_deduction="true")', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');

  const stay = CANONICAL_18_STAYS[0]; // total 52094; 20000 pts = $10 off -> 51094
  const stack = makeFakeStack({
    dbSeed: {
      ovr_loyalty_accounts: [
        { id: 'acct-guest', oilgate_user_id: 'og-user-1', guest_email: 'guest@example.com', points_balance: 25000, referral_code: 'GUEST1' },
        { id: 'acct-ref', oilgate_user_id: 'og-referrer-1', guest_email: 'ref@example.com', points_balance: 0, referral_code: 'FRIEND1' }
      ]
    }
  });
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  const cpiRes = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-ogid-token' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      redeemPoints: 20000,
      referralCode: 'FRIEND1',
      expectedTotalCents: 51094
    })
  }), deps);
  assert.equal(cpiRes.status, 200);
  const cpi = await cpiRes.json();
  assert.equal(cpi.pointsRedeemed, 20000);
  assert.notEqual(stack.calls.stripePiCreate[0].metadata.points_pending_deduction, 'true', 'metadata should store numeric points count');

  // Deliver webhook with legacy string 'true' to prove backward-compatibility too
  const evtBody = JSON.stringify({
    id: 'evt_pts_card_1',
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: cpi.paymentIntentId,
        amount_received: 51094,
        currency: 'usd',
        latest_charge: 'ch_pts_1',
        metadata: {
          booking_ref: cpi.bookingRef,
          oilgate_user_id: 'og-user-1',
          points_redeemed: '20000',
          points_pending_deduction: 'true',
          referral_code: 'FRIEND1'
        }
      }
    }
  });
  const wh = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeEvent(evtBody) },
    body: evtBody
  }), deps);
  assert.equal(wh.status, 200, await wh.clone().text());

  const acct = stack.db.tables.ovr_loyalty_accounts.find((a) => a.oilgate_user_id === 'og-user-1');
  assert.equal(acct.points_balance, 5000, '25000 - 20000 = 5000');
  assert.equal(stack.db.tables.ovr_loyalty_ledger.length, 1);
  assert.equal(stack.db.tables.ovr_loyalty_ledger[0].entry_type, 'redemption');
  assert.equal(stack.db.tables.ovr_loyalty_ledger[0].points_delta, -20000);
  assert.equal(stack.db.tables.ovr_loyalty_ledger[0].status, 'redeemed');
  assert.equal(stack.db.tables.ovr_referrals.length, 1);
  assert.equal(stack.db.tables.ovr_referrals[0].referrer_user_id, 'og-referrer-1');
  assert.equal(stack.db.tables.ovr_referrals[0].status, 'booked');
});

// ---------------------------------------------------------------------------
// FIX 5: Page uses whole-dollar reward points rule (matches server, no price_changed loop)
// ---------------------------------------------------------------------------
test('FIX 5: Page reward points use whole dollars (3500 pts -> $1 off, 2000 pts redeemed) matching server', async () => {
  const stay = CANONICAL_18_STAYS[0]; // stay=42094, dep=10000, total=52094
  const { root, ensure } = createFakeCheckoutDom('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/stay-quote')) {
      return createJsonResponse({
        ok: true, available: true, source: 'lodgify', currency: 'USD',
        propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure,
        nights: stay.nights, guests: 2,
        roomRateCents: stay.roomRateCents, discountCents: 0, feesCents: 0,
        taxCents: stay.taxCents, estimatedTaxCents: stay.taxCents,
        lodgingSubtotalCents: stay.roomRateCents,
        stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
      });
    }
    if (u.includes('/guest-account')) {
      return createJsonResponse({ loyalty: { points_balance: 3500 } });
    }
    return createJsonResponse({ ok: true });
  };

  await withFakeGlobals({
    search: '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2',
    fetchImpl,
    oilgateAccount: {
      getToken: async () => 'fake-ogid-token',
      getState: () => ({ signedIn: true, profile: { fullName: 'Pat Guest', email: 'pat@example.com', phone: '3305550199' } })
    }
  }, async () => {
    const { mountUniversalCheckout } = await import('../payments/universal-payments.js');
    const inst = await mountUniversalCheckout({
      root,
      config: { enabled: true, mode: 'test', stripePublishableKey: '', stayQuoteEndpoint: 'https://fake.local/stay-quote' }
    });
    // Wait a tick for fetchGuestRewardsBalance
    await new Promise((r) => setTimeout(r, 20));
    inst.state.pointsBalance = 3500;
    inst.state.redeemRewards = true;
    const q = inst.renderQuote();
    assert.equal(q.pointsDiscountCents, 100, '3500 pts must redeem $1.00 (100 cents), NOT $1.75 (175 cents)');
    assert.equal(q.pointsRedeemed, 2000, '3500 pts must redeem 2000 pts');
    assert.equal(q.totalCents, 51994, '52094 - 100 = 51994');
    assert.equal(ensure('[data-up-total]').textContent, '$519.94');
  });
});

// ---------------------------------------------------------------------------
// FIX 6 & FIX 7: PayPal/Venmo points deduction + deposit row + PayPal capture refund
// ---------------------------------------------------------------------------
test('FIX 6 & 7: PayPal/Venmo with points saves points_redeemed, deducts once, writes valid deposit row, and refunds via PayPal (not Stripe)', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');

  const stay = CANONICAL_18_STAYS[0]; // stay=42094, dep=10000, total=52094
  const stack = makeFakeStack({
    dbSeed: {
      ovr_loyalty_accounts: [
        { id: 'acct-pp', oilgate_user_id: 'og-user-1', guest_email: 'guest@example.com', points_balance: 20000, referral_code: 'PPREF1' }
      ]
    }
  });
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  // Create order with 10000 pts ($5 off) -> 51594
  const createRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-ogid-token' },
    body: JSON.stringify({
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      redeemPoints: 10000,
      expectedTotalCents: 51594
    })
  }), deps);
  assert.equal(createRes.status, 200, await createRes.clone().text());
  const { orderId } = await createRes.json();

  // Capture via Venmo
  const capRes = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-ogid-token' },
    body: JSON.stringify({
      orderId,
      mode: 'stay_with_deposit',
      propertyId: stay.propertyId,
      arrival: stay.arrival,
      departure: stay.departure,
      guests: 2,
      fundingSource: 'venmo',
      guestName: 'Pat Guest',
      guestEmail: 'pat@example.com',
      guestPhone: '3305550199'
    })
  }), deps);
  assert.equal(capRes.status, 200, await capRes.clone().text());
  assert.equal(stack.calls.paypalOrderCapture.length, 1);
  assert.ok(stack.calls.paypalOrderCapture[0].requestId, 'capture must send fixed PayPal-Request-Id');

  // Booking saved with points_redeemed & points_discount_cents
  assert.equal(stack.db.tables.ovr_bookings.length, 1);
  assert.equal(stack.db.tables.ovr_bookings[0].points_redeemed, 10000);
  assert.equal(stack.db.tables.ovr_bookings[0].points_discount_cents, 500);
  assert.equal(stack.db.tables.ovr_loyalty_accounts[0].points_balance, 10000);
  assert.equal(stack.db.tables.ovr_loyalty_ledger.length, 1);

  // Deposit row saved with real columns & paypal: capture prefix
  assert.equal(stack.db.tables.ovr_security_deposits.length, 1);
  const depRow = stack.db.tables.ovr_security_deposits[0];
  assert.ok(depRow.deposit_charge_id?.startsWith('paypal:'), `expected paypal: prefix, got ${depRow.deposit_charge_id}`);
  assert.equal(depRow.checkin_date, stay.arrival);
  assert.equal(depRow.checkout_date, stay.departure);
  assert.ok(depRow.auto_refund_at);

  // Repeat capture does NOT deduct points again
  const capRetry = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-ogid-token' },
    body: JSON.stringify({
      orderId, mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2, fundingSource: 'venmo'
    })
  }), deps);
  assert.equal(capRetry.status, 200);
  assert.equal(stack.db.tables.ovr_loyalty_accounts[0].points_balance, 10000);
  assert.equal(stack.db.tables.ovr_loyalty_ledger.length, 1);

  // Auto-refund AFTER checkout refunds via PayPal capture refund API with ZERO Stripe calls
  const laterNow = new Date('2027-02-10T18:00:00Z');
  const autoRes = await handleAutoRefundDeposits(new Request('https://fake.local/auto-refund-deposits', {
    method: 'POST',
    headers: { Authorization: `Bearer ${CRON_SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  }), { fetchImpl: stack.fetchImpl, env: stack.env, now: () => laterNow });
  assert.equal(autoRes.status, 200, await autoRes.clone().text());
  assert.equal(stack.calls.stripeRefundCreate.length, 0, 'PayPal deposit must NEVER refund via Stripe');
  assert.equal(stack.calls.paypalRefundCreate.length, 1);
  assert.equal(stack.calls.paypalRefundCreate[0].captureId, depRow.deposit_charge_id.slice('paypal:'.length));
  assert.ok(stack.calls.paypalRefundCreate[0].requestId, 'PayPal refund must send fixed PayPal-Request-Id');
  assert.equal(stack.db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.ok(stack.db.tables.ovr_security_deposits[0].deposit_refund_id);

  // Also test refund-security-deposit claim resolution on a PayPal deposit
  const stack2 = makeFakeStack({
    dbSeed: {
      ovr_security_deposits: [
        {
          id: 'dep-pp-claim-1', deposit_ref: 'OVR-DEP-PP-CLAIM-1', property_id: '603326',
          guest_name: 'Pat Guest', guest_email: 'pat@example.com', deposit_amount_cents: 10000,
          deposit_status: 'collected', deposit_payment_intent_id: 'paypal-order:PPCLAIM1',
          deposit_charge_id: 'paypal:CAPCLAIM1', claim_hold: true, claim_hold_reason: 'broken lamp'
        }
      ]
    }
  });
  const ppClaimRes = await handleRefundSecurityDeposit(new Request('https://fake.local/refund-security-deposit', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ depositId: 'dep-pp-claim-1', action: 'resolve_partial_refund', refundAmountCents: 5000 })
  }), { fetchImpl: stack2.fetchImpl, env: stack2.env, now: () => FIXED_NOW });
  assert.equal(ppClaimRes.status, 200, await ppClaimRes.clone().text());
  assert.equal(stack2.calls.stripeRefundCreate.length, 0);
  assert.equal(stack2.calls.paypalRefundCreate.length, 1);
  assert.equal(stack2.calls.paypalRefundCreate[0].captureId, 'CAPCLAIM1');
  assert.ok(stack2.calls.paypalRefundCreate[0].requestId);
  assert.equal(stack2.db.tables.ovr_security_deposits[0].deposit_status, 'refunded_partial');
});

// ---------------------------------------------------------------------------
// FIX 8: PayPal deposit-only writes ZERO ovr_bookings rows, only ovr_security_deposits
// ---------------------------------------------------------------------------
test('FIX 8: PayPal deposit-only links (airbnb, vrbo, booking_com, lodgify, missing arrival) save deposit row only and dedupe on repeat', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');

  const stack = makeFakeStack();
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  for (const [channel, arrival, departure, expectedDep] of [
    ['airbnb', '', '2027-02-04', 10000],
    ['vrbo', '2027-02-01', '2027-02-10', 50000],
    ['booking_com', '', '2027-02-15', 10000],
    ['lodgify', '2027-02-01', '2027-03-05', 100000]
  ]) {
    const createRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '728474',
        channelSource: channel,
        lodgifyReservationId: `RES-${channel}`,
        arrival,
        departure,
        expectedTotalCents: expectedDep
      })
    }), deps);
    assert.equal(createRes.status, 200);
    const { orderId } = await createRes.json();

    const capRes = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId,
        mode: 'security_deposit_only',
        propertyId: '728474',
        channelSource: channel,
        lodgifyReservationId: `RES-${channel}`,
        arrival,
        departure
      })
    }), deps);
    assert.equal(capRes.status, 200, `${channel}: ${await capRes.clone().text()}`);

    const capRepeat = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId,
        mode: 'security_deposit_only',
        propertyId: '728474',
        channelSource: channel,
        lodgifyReservationId: `RES-${channel}`,
        arrival,
        departure
      })
    }), deps);
    assert.equal(capRepeat.status, 200);
    assert.equal((await capRepeat.json()).alreadyCaptured, true);

    const dep = stack.db.tables.ovr_security_deposits.find((d) => d.deposit_payment_intent_id === `paypal-order:${orderId}`);
    assert.ok(dep, `${channel}: deposit row must be saved tied to PayPal order`);
    assert.equal(dep.deposit_amount_cents, expectedDep);
    assert.ok(dep.deposit_charge_id?.startsWith('paypal:'));
  }

  assert.equal(stack.db.tables.ovr_bookings.length, 0, 'deposit-only must NEVER insert into ovr_bookings');
  assert.equal(stack.db.tables.ovr_security_deposits.length, 4);
  assert.equal(stack.calls.lodgifyCreateBooking.length, 0);
});

// ---------------------------------------------------------------------------
// FIX 9: PayPal capture retry finishes from signed values after capture succeeds
// ---------------------------------------------------------------------------
test('FIX 9: PayPal retry after capture completes from signed values despite price change, past date, or taken dates; pre-capture price change still refuses', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');

  const stay = CANONICAL_18_STAYS[0];
  let priceCents = 42094;
  const stack = makeFakeStack({
    quoteOverride: () => createJsonResponse(buildLodgifyQuotePayload({ ...stay, stayTotalCents: priceCents, taxCents: priceCents - stay.roomRateCents }))
  });
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  // Pre-capture price change MUST still refuse with 409 and zero capture calls
  const ord1 = await (await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2, expectedTotalCents: 52094 })
  }), deps)).json();
  priceCents = 49999; // price jumped before capture
  const refusedCap = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: ord1.orderId, mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
  }), deps);
  assert.equal(refusedCap.status, 409);
  assert.equal((await refusedCap.json()).code, 'price_changed');
  assert.equal(stack.calls.paypalOrderCapture.length, 0);

  // Now simulate an order that WAS captured at PayPal, but DB save failed; retry happens LATER when price changed, date is past, and dates are taken!
  priceCents = 42094;
  const stack2 = makeFakeStack({
    unavailableKeys: new Set([`${stay.propertyId}|${stay.arrival}`]),
    quoteOverride: () => createJsonResponse(buildLodgifyQuotePayload({ ...stay, stayTotalCents: 99999, taxCents: 99999 - stay.roomRateCents }))
  });
  const { signOrderBinding } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const customId = await signOrderBinding({
    mode: 'stay_with_deposit',
    propertyId: stay.propertyId,
    arrival: stay.arrival,
    departure: stay.departure,
    guests: 2,
    totalCents: 52094,
    depositAmountCents: 10000,
    pointsDiscountCents: 0,
    lodgifyReservationId: null,
    currency: 'USD'
  }, 'fake-order-signing-secret');
  stack2.paypalOrders.set('PPCOMPLETED1', {
    id: 'PPCOMPLETED1',
    status: 'COMPLETED',
    purchase_units: [{
      custom_id: customId,
      amount: { currency_code: 'USD', value: '520.94' },
      payments: { captures: [{ id: 'CAPDONE1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }] }
    }],
    payer: { name: { given_name: 'Pat', surname: 'Retry' }, email_address: 'retry@example.com' }
  });

  const retryRes = await handlePaypalCaptureOrder(new Request('https://fake.local/paypal-capture-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: 'PPCOMPLETED1', mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
  }), { fetchImpl: stack2.fetchImpl, env: stack2.env, now: () => new Date('2027-02-05T12:00:00Z') }); // arrival 2027-02-01 is now in the past!
  assert.equal(retryRes.status, 200, await retryRes.clone().text());
  assert.equal(stack2.db.tables.ovr_bookings.length, 1);
  assert.equal(stack2.db.tables.ovr_bookings[0].total_cents, 52094);
  assert.equal(stack2.calls.paypalOrderCapture.length, 0, 'already COMPLETED order must not re-POST /capture');
});

// ---------------------------------------------------------------------------
// FIX 10: Price change during card checkout keeps pay button usable & confirms new total
// ---------------------------------------------------------------------------
test('FIX 10: Price change during card checkout shows new total, keeps pay button enabled, and confirms new total on click', async () => {
  const stay = CANONICAL_18_STAYS[0];
  const { root, ensure } = createFakeCheckoutDom('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');
  const cpiCalls = [];

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/stay-quote')) {
      return createJsonResponse({
        ok: true, available: true, source: 'lodgify', currency: 'USD',
        propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure,
        nights: stay.nights, guests: 2,
        roomRateCents: stay.roomRateCents, discountCents: 0, feesCents: 0,
        taxCents: stay.taxCents, estimatedTaxCents: stay.taxCents,
        lodgingSubtotalCents: stay.roomRateCents,
        stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
      });
    }
    if (u.includes('/create-payment-intent')) {
      const body = JSON.parse(String(init.body || '{}'));
      cpiCalls.push(body);
      if (cpiCalls.length === 1) {
        return createJsonResponse({
          error: 'Your stay price just updated. Please review the new total and confirm again.',
          code: 'price_changed',
          quote: {
            source: 'lodgify', currency: 'USD',
            propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure,
            nights: stay.nights, guests: 2,
            roomRateCents: 40000, discountCents: 0, feesCents: 0,
            taxCents: 5000, estimatedTaxCents: 5000,
            lodgingSubtotalCents: 40000,
            stayTotalCents: 45000, depositAmountCents: 10000, totalCents: 55000
          }
        }, 409);
      }
      return createJsonResponse({ clientSecret: 'pi_new_secret', bookingRef: 'OVR-NEW-1', depositRef: 'OVR-DEP-NEW-1' }, 200);
    }
    return createJsonResponse({ ok: true });
  };

  await withFakeGlobals({
    search: '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2',
    fetchImpl,
    stripeCtor: makeFakeStripeCtor()
  }, async () => {
    const { mountUniversalCheckout } = await import('../payments/universal-payments.js');
    await mountUniversalCheckout({
      root,
      config: {
        enabled: true, mode: 'live', stripePublishableKey: 'pk_live_fake',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
        stayQuoteEndpoint: 'https://fake.local/stay-quote',
        paypalVenmo: { enabled: false, clientId: '', fundingSources: [] }
      }
    });

    assert.equal(ensure('[data-up-total]').textContent, '$550.00', 'new total must be displayed');
    assert.equal(ensure('[data-up-pay-btn]').disabled, false, 'pay button must NOT stay permanently disabled after price change');

    ensure('#up-arrival').value = '2027-02-01';
    ensure('#up-departure').value = '2027-02-04';
    ensure('#up-guest-name').value = 'Pat Guest';
    ensure('#up-guest-email').value = 'pat@example.com';
    ensure('#up-guest-phone').value = '330-555-0199';
    ensure('#up-terms').checked = true;

    const submits = ensure('[data-up-form]').dispatchEvent('submit');
    await Promise.all(submits);
    assert.equal(cpiCalls.length, 2, 'confirming with normal pay button must start payment for new total');
    assert.equal(cpiCalls[1].expectedTotalCents, 55000);
  });
});

// ---------------------------------------------------------------------------
// FIX 11: PayPal/Venmo usable even when Stripe fails to load
// ---------------------------------------------------------------------------
test('FIX 11: PayPal and Venmo mount and remain enabled even when Stripe.js fails to load', async () => {
  const stay = CANONICAL_18_STAYS[0];
  const { root, ensure } = createFakeCheckoutDom('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');
  const renderedSelectors = [];
  const fakePaypal = {
    FUNDING: { PAYPAL: 'paypal', VENMO: 'venmo' },
    Buttons: () => ({ isEligible: () => true, render: async (sel) => { renderedSelectors.push(sel); } })
  };

  await withFakeGlobals({
    search: '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2',
    fetchImpl: async (url) => String(url).includes('/stay-quote')
      ? createJsonResponse({
          ok: true, available: true, source: 'lodgify', currency: 'USD',
          propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure,
          nights: stay.nights, guests: 2,
          roomRateCents: stay.roomRateCents, discountCents: 0, feesCents: 0,
          taxCents: stay.taxCents, estimatedTaxCents: stay.taxCents,
          lodgingSubtotalCents: stay.roomRateCents,
          stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
        })
      : createJsonResponse({ ok: true }),
    stripeScriptError: true,
    paypalObj: fakePaypal
  }, async () => {
    const { mountUniversalCheckout } = await import('../payments/universal-payments.js');
    await mountUniversalCheckout({
      root,
      config: {
        enabled: true, mode: 'live', stripePublishableKey: 'pk_live_fake',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
        stayQuoteEndpoint: 'https://fake.local/stay-quote',
        paypalVenmo: { enabled: true, clientId: 'pp_fake_client', fundingSources: ['paypal', 'venmo'] }
      }
    });
    assert.ok(renderedSelectors.includes('#up-paypal-btn-slot'), 'PayPal button must mount even when Stripe failed');
    assert.ok(renderedSelectors.includes('#up-venmo-btn-slot'), 'Venmo button must mount even when Stripe failed');
    assert.notEqual(ensure('#up-paypal-venmo-slot').style.pointerEvents, 'none', 'PayPal/Venmo slot must remain clickable');
    assert.equal(ensure('[data-up-stripe-area]').hidden, false, 'payment container holding PayPal/Venmo slot must remain visible');
  });
});

// ---------------------------------------------------------------------------
// FIX 12: Missing expectedTotalCents -> 409 page_outdated + old 3bf5f15 page check
// ---------------------------------------------------------------------------
test('FIX 12: Missing expectedTotalCents returns 409 page_outdated and old 3bf5f15 page shows refresh message without paying', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');

  const stay = CANONICAL_18_STAYS[0];
  const stack = makeFakeStack();
  const deps = { fetchImpl: stack.fetchImpl, env: stack.env, now: () => FIXED_NOW };

  const cpiRes = await handleCreatePaymentIntent(new Request('https://fake.local/create-payment-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
  }), deps);
  assert.equal(cpiRes.status, 409);
  const cpiBody = await cpiRes.json();
  assert.equal(cpiBody.code, 'page_outdated');
  assert.equal(cpiBody.error, 'Please refresh this page to see the current price.');
  assert.equal(stack.calls.stripePiCreate.length, 0);

  const ppRes = await handlePaypalCreateOrder(new Request('https://fake.local/paypal-create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure, guests: 2 })
  }), deps);
  assert.equal(ppRes.status, 409);
  const ppBody = await ppRes.json();
  assert.equal(ppBody.code, 'page_outdated');
  assert.equal(ppBody.error, 'Please refresh this page to see the current price.');
  assert.equal(stack.calls.paypalOrderCreate.length, 0);

  // Pin the original checkout and its sole import to the bytes from git show 3bf5f15:<path>.
  for (const [file, sha256] of [
    ['payments/universal-payments.js', 'ad6f1364e2ae572c00e330f7a492a9f9854d63fc5a7e1eacc0eab842b0f3d64c'],
    ['payments/payments-core.js', '619df7be4d8376d77985c514d8d72dc9964bbd7d3182de26e022a6947dbf336d']
  ]) {
    const bytes = fs.readFileSync(new URL(file, OLD_SITE));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), sha256, '3bf5f15 fixture drift: ' + file);
  }
  const oldUpUrl = new URL('payments/universal-payments.js', OLD_SITE);
  const { root, ensure } = createFakeCheckoutDom('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');
  await withFakeGlobals({
    search: '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2',
    fetchImpl: async (url, init) => {
      if (String(url).includes('/create-payment-intent')) {
        return handleCreatePaymentIntent(new Request(String(url), init), deps);
      }
      return createJsonResponse({ ok: true });
    },
    stripeCtor: makeFakeStripeCtor()
  }, async () => {
    const { mountUniversalCheckout: mountOldCheckout } = await import(oldUpUrl.href);
    const oldInst = await mountOldCheckout({
      root,
      config: {
        enabled: true, mode: 'live', stripePublishableKey: 'pk_live_fake',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
        paypalVenmo: { enabled: false, clientId: '', fundingSources: [] }
      }
    });
    assert.equal(oldInst.state.stripeReady, false, 'old page must not become ready to pay');
    assert.equal(ensure('[data-up-msg]').textContent, 'Please refresh this page to see the current price.');
    assert.equal(stack.calls.stripePiCreate.length, 0);
  });
});

// ---------------------------------------------------------------------------
// FIX 13: Exact 6-origin CORS allowlist across functions
// ---------------------------------------------------------------------------
test('FIX 13: Exact 6-origin CORS allowlist across payment, quote, and refund functions', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');

  const handlers = [
    ['create-payment-intent', handleCreatePaymentIntent],
    ['stay-quote', handleStayQuote],
    ['paypal-create-order', handlePaypalCreateOrder],
    ['paypal-capture-order', handlePaypalCaptureOrder],
    ['auto-refund-deposits', handleAutoRefundDeposits],
    ['refund-security-deposit', handleRefundSecurityDeposit]
  ];

  for (const [name, fn] of handlers) {
    for (const origin of PRODUCTION_ALLOWED_ORIGINS) {
      const res = await fn(new Request(`https://fake.local/${name}`, { method: 'OPTIONS', headers: { origin } }), { env: makeEnv() });
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), origin, `${name} should allow production origin ${origin}`);
      assert.equal(res.headers.get('Vary'), 'Origin', `${name} must emit Vary: Origin`);
    }
    for (const origin of LOCAL_DEV_ORIGINS) {
      const prodRes = await fn(new Request(`https://fake.local/${name}`, { method: 'OPTIONS', headers: { origin } }), { env: makeEnv() });
      assert.equal(prodRes.headers.get('Access-Control-Allow-Origin'), null, `${name} must reject localhost origin ${origin} without ALLOW_LOCAL_CORS=true`);
      const localRes = await fn(new Request(`https://fake.local/${name}`, { method: 'OPTIONS', headers: { origin } }), { env: makeEnv({ ALLOW_LOCAL_CORS: 'true' }) });
      assert.equal(localRes.headers.get('Access-Control-Allow-Origin'), origin, `${name} should allow ${origin} when ALLOW_LOCAL_CORS=true`);
    }
    for (const origin of DISALLOWED_ORIGINS) {
      const res = await fn(new Request(`https://fake.local/${name}`, { method: 'OPTIONS', headers: { origin } }), { env: makeEnv({ ALLOW_LOCAL_CORS: 'true' }) });
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, `${name} must omit Access-Control-Allow-Origin for disallowed origin ${origin}`);
    }
  }
});

// ---------------------------------------------------------------------------
// FIX 14: Live Stripe failure must NOT show Test checkout mode; deposit-only unlocks on reservation ID
// ---------------------------------------------------------------------------
test('FIX 14a: Live checkout hides "Test checkout mode" box when Stripe setup fails', async () => {
  const stay = CANONICAL_18_STAYS[0];
  const { root, ensure } = createFakeCheckoutDom('?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2');

  await withFakeGlobals({
    search: '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2',
    fetchImpl: async (url) => String(url).includes('/stay-quote')
      ? createJsonResponse({
          ok: true, available: true, source: 'lodgify', currency: 'USD',
          propertyId: stay.propertyId, arrival: stay.arrival, departure: stay.departure,
          nights: stay.nights, guests: 2,
          roomRateCents: stay.roomRateCents, discountCents: 0, feesCents: 0,
          taxCents: stay.taxCents, estimatedTaxCents: stay.taxCents,
          lodgingSubtotalCents: stay.roomRateCents,
          stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
        })
      : createJsonResponse({ ok: true }),
    stripeScriptError: true
  }, async () => {
    const { mountUniversalCheckout } = await import('../payments/universal-payments.js');
    await mountUniversalCheckout({
      root,
      config: {
        enabled: true, mode: 'live', stripePublishableKey: 'pk_live_fake',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
        stayQuoteEndpoint: 'https://fake.local/stay-quote',
        paypalVenmo: { enabled: false, clientId: '', fundingSources: [] }
      }
    });
    assert.equal(ensure('[data-up-preview-box]').hidden, true, 'live checkout must NEVER reveal Test checkout mode box on Stripe failure');
  });
});

test('FIX 14b: Deposit-only checkout unlocks automatically after typing a reservation ID', async () => {
  const { root, ensure } = createFakeCheckoutDom('?mode=deposit&stay=603326&checkin=2027-02-01&checkout=2027-02-04');
  const cpiCalls = [];

  await withFakeGlobals({
    search: '?mode=deposit&stay=603326&checkin=2027-02-01&checkout=2027-02-04',
    fetchImpl: async (url, init = {}) => {
      if (String(url).includes('/stay-quote')) {
        return createJsonResponse({
          ok: true, available: true, source: 'db', checkoutMode: 'security_deposit_only',
          propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', nights: 3, currency: 'USD',
          depositAmountCents: 10000, totalCents: 10000
        }, 200);
      }
      if (String(url).includes('/create-payment-intent')) {
        cpiCalls.push(JSON.parse(String(init.body || '{}')));
        return createJsonResponse({ clientSecret: 'pi_dep_secret', depositRef: 'OVR-DEP-1' }, 200);
      }
      return createJsonResponse({ ok: true });
    },
    stripeCtor: makeFakeStripeCtor()
  }, async () => {
    const { mountUniversalCheckout } = await import('../payments/universal-payments.js');
    const inst = await mountUniversalCheckout({
      root,
      config: {
        enabled: true, mode: 'live', stripePublishableKey: 'pk_live_fake',
        paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
        paypalVenmo: { enabled: false, clientId: '', fundingSources: [] }
      }
    });
    assert.equal(cpiCalls.length, 0, 'should wait for reservation ID before creating deposit PI');
    assert.equal(inst.state.stripeReady, false);

    // Guest types reservation ID
    ensure('#up-reservation-id').value = 'ABNB-98765';
    ensure('#up-reservation-id').dispatchEvent('input');
    await new Promise((r) => setTimeout(r, 420));

    assert.equal(cpiCalls.length, 1, 'typing reservation ID must unlock and initialize Stripe PI');
    assert.equal(cpiCalls[0].lodgifyReservationId, 'ABNB-98765');
    assert.equal(inst.state.stripeReady, true);
    assert.equal(ensure('[data-up-pay-btn]').disabled, false);
  });
});

// ---------------------------------------------------------------------------
// PREVIEW: local-preview.mjs serves both OLD and NEW site on different ports
// ---------------------------------------------------------------------------
test('PREVIEW: local-preview.mjs serves both new site and read-only old site with exact 2027-02-01 & 2027-06-11 saved quotes', async () => {
  async function waitForHealth(port) {
    for (let i = 0; i < 30; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/payments/payments-config.json`);
        if (r.ok) return await r.json();
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Preview server on port ${port} did not start`);
  }

  const newProc = spawn(process.execPath, ['release-notes/local-preview.mjs', '--site', ROOT, '--port', '4191'], { cwd: ROOT, stdio: 'ignore' });
  const oldProc = spawn(process.execPath, ['release-notes/local-preview.mjs', '--site', fileURLToPath(OLD_SITE), '--port', '4192'], { cwd: ROOT, stdio: 'ignore' });
  try {
    const newCfg = await waitForHealth(4191);
    const oldCfg = await waitForHealth(4192);
    assert.equal(newCfg.mode, 'test');
    assert.equal(newCfg.stripePublishableKey, '');
    assert.equal(oldCfg.mode, 'test');
    assert.equal(oldCfg.stripePublishableKey, '');

    const newHtml = await (await fetch('http://127.0.0.1:4191/direct/checkout.html')).text();
    const oldHtml = await (await fetch('http://127.0.0.1:4192/direct/checkout.html')).text();
    assert.match(newHtml, /universal-payments\.js\?v=20261227r8/);
    assert.match(oldHtml, /universal-payments\.js\?v=20261218fix3/);

    for (const [prop, arr, dep, expectedTotal] of [
      ['603326', '2027-02-01', '2027-02-04', 52094],
      ['603326', '2027-02-01', '2027-02-08', 128575],
      ['603326', '2027-06-11', '2027-06-14', 95422],
      ['603326', '2027-06-11', '2027-06-18', 173565],
      ['603323', '2027-02-01', '2027-02-04', 53777],
      ['603323', '2027-02-01', '2027-02-08', 131718],
      ['603323', '2027-06-11', '2027-06-14', 92616],
      ['603323', '2027-06-11', '2027-06-18', 169613],
      ['728474', '2027-02-01', '2027-02-04', 53777],
      ['728474', '2027-02-01', '2027-02-08', 131718],
      ['728474', '2027-06-11', '2027-06-14', 85657],
      ['728474', '2027-06-11', '2027-06-18', 159735]
    ]) {
      const qRes = await fetch(`http://127.0.0.1:4191/api/stay-quote?propertyId=${prop}&arrival=${arr}&departure=${dep}&guests=2`);
      assert.equal(qRes.status, 200);
      const q = await qRes.json();
      assert.equal(q.totalCents, expectedTotal, `${prop} ${arr}..${dep} total mismatch`);
    }
  } finally {
    newProc.kill();
    oldProc.kill();
  }
});
