import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

async function loadEdgeHandler(relPath, envMap) {
  let capturedHandler = null;
  const prevDeno = globalThis.Deno;
  globalThis.Deno = {
    env: {
      get: (key) => (Object.prototype.hasOwnProperty.call(envMap, key) ? envMap[key] : '')
    },
    serve: (handler) => {
      capturedHandler = handler;
    }
  };
  try {
    const fileUrl = `${pathToFileURL(path.join(ROOT, relPath)).href}?t=${Date.now()}-${Math.random()}`;
    await import(fileUrl);
  } finally {
    globalThis.Deno = prevDeno;
  }
  assert.equal(typeof capturedHandler, 'function', `Expected Deno.serve handler in ${relPath}`);
  return async (req, overrideEnv = envMap) => {
    const saved = globalThis.Deno;
    globalThis.Deno = {
      env: {
        get: (key) => (Object.prototype.hasOwnProperty.call(overrideEnv, key) ? overrideEnv[key] : '')
      },
      serve: () => {}
    };
    try {
      return await capturedHandler(req);
    } finally {
      globalThis.Deno = saved;
    }
  };
}

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('paypal-capture-order rejects $0.29 shortfall BEFORE calling /capture', async () => {
  const env = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_TAX_RATE: '0.1225'
  };
  const handler = await loadEdgeHandler('supabase/functions/paypal-capture-order/index.ts', env);

  // Unit 1 (603326): 1 night = 11302 + round(11302 * 0.1225) = 11302 + 1384 = 12686 + 10000 deposit = 22686 cents ($226.86)
  // Mocked GET order returns $226.57 ($0.29 shortfall)
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body });
    if (u.startsWith('https://api.lodgify.com/v2/availability/')) {
      return makeJsonResponse([{ periods: [{ start: '2026-08-10', end: '2026-08-10', available: 1 }] }]);
    }
    if (u.endsWith('/v1/oauth2/token')) {
      return makeJsonResponse({ access_token: 'mock-pp-token' });
    }
    if (u.endsWith('/v2/checkout/orders/ORDER_SHORTFALL_01')) {
      return makeJsonResponse({
        id: 'ORDER_SHORTFALL_01',
        status: 'APPROVED',
        purchase_units: [{ amount: { currency_code: 'USD', value: '226.57' } }]
      });
    }
    if (u.includes('/capture')) {
      throw new Error('BUG: /capture must NEVER be called on amount shortfall');
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  try {
    const req = new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        orderId: 'ORDER_SHORTFALL_01',
        propertyId: '603326',
        mode: 'stay_with_deposit',
        arrival: '2026-08-10',
        departure: '2026-08-11',
        guests: 2,
        guestName: 'Test Guest',
        guestEmail: 'test.guest@example.com',
        guestPhone: '3305550101',
        fundingSource: 'paypal'
      })
    });
    const res = await handler(req);
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.code, 'amount_mismatch');
    assert.equal(calls.some((c) => c.url.includes('/capture')), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('paypal-capture-order rejects non-USD currency BEFORE calling /capture', async () => {
  const env = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_TAX_RATE: '0.1225'
  };
  const handler = await loadEdgeHandler('supabase/functions/paypal-capture-order/index.ts', env);

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    if (u.startsWith('https://api.lodgify.com/v2/availability/')) {
      return makeJsonResponse([{ periods: [{ start: '2026-08-10', end: '2026-08-10', available: 1 }] }]);
    }
    if (u.endsWith('/v1/oauth2/token')) {
      return makeJsonResponse({ access_token: 'mock-pp-token' });
    }
    if (u.endsWith('/v2/checkout/orders/ORDER_EUR_01')) {
      return makeJsonResponse({
        id: 'ORDER_EUR_01',
        status: 'APPROVED',
        purchase_units: [{ amount: { currency_code: 'EUR', value: '226.86' } }]
      });
    }
    if (u.includes('/capture')) {
      throw new Error('BUG: /capture must NEVER be called on non-USD currency');
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  try {
    const req = new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'ORDER_EUR_01',
        propertyId: '603326',
        mode: 'stay_with_deposit',
        arrival: '2026-08-10',
        departure: '2026-08-11',
        guests: 2,
        guestName: 'Test Guest',
        guestEmail: 'test.guest@example.com'
      })
    });
    const res = await handler(req);
    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.code, 'invalid_currency');
    assert.equal(calls.some((c) => c.url.includes('/capture')), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('paypal-capture-order captures matching USD order in sandbox mode with stripe_mode=test and persists paypal_capture_id', async () => {
  const env = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_TAX_RATE: '0.1225'
  };
  const handler = await loadEdgeHandler('supabase/functions/paypal-capture-order/index.ts', env);

  const insertedBookings = [];
  const insertedDeposits = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.startsWith('https://api.lodgify.com/v2/availability/')) {
      return makeJsonResponse([{ periods: [{ start: '2026-09-01', end: '2026-09-01', available: 1 }] }]);
    }
    if (u.endsWith('/v1/oauth2/token')) {
      return makeJsonResponse({ access_token: 'mock-pp-token' });
    }
    if (u.endsWith('/v2/checkout/orders/ORDER_MATCH_01') && method === 'GET') {
      return makeJsonResponse({
        id: 'ORDER_MATCH_01',
        status: 'APPROVED',
        purchase_units: [{ amount: { currency_code: 'USD', value: '226.86' } }]
      });
    }
    if (u.endsWith('/v2/checkout/orders/ORDER_MATCH_01/capture') && method === 'POST') {
      return makeJsonResponse({
        id: 'ORDER_MATCH_01',
        status: 'COMPLETED',
        payer: { name: { given_name: 'Jordan', surname: 'Taylor' }, email_address: 'jordan@example.com' },
        purchase_units: [{
          amount: { currency_code: 'USD', value: '226.86' },
          payments: {
            captures: [{ id: 'CAP_PP_998877', status: 'COMPLETED', amount: { currency_code: 'USD', value: '226.86' } }]
          }
        }]
      });
    }
    if (u.includes('/rest/v1/ovr_bookings') && method === 'GET') {
      return makeJsonResponse([]);
    }
    if (u.endsWith('/rest/v1/ovr_bookings') && method === 'POST') {
      const payload = JSON.parse(init.body);
      insertedBookings.push(payload);
      return makeJsonResponse([{ id: 'bk-uuid-001', ...payload }], 201);
    }
    if (u.endsWith('/rest/v1/ovr_security_deposits') && method === 'POST') {
      const payload = JSON.parse(init.body);
      insertedDeposits.push(payload);
      return new Response('', { status: 201 });
    }
    if (u.startsWith('https://api.lodgify.com/v1/reservation/booking')) {
      return makeJsonResponse({ id: 901234 }, 200);
    }
    if (u.includes('/rest/v1/ovr_bookings') && method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    const req = new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'ORDER_MATCH_01',
        propertyId: '603326',
        mode: 'stay_with_deposit',
        arrival: '2026-09-01',
        departure: '2026-09-02',
        guests: 2,
        guestName: 'Jordan Taylor',
        guestEmail: 'jordan@example.com',
        guestPhone: '3305550199',
        fundingSource: 'venmo'
      })
    });
    const res = await handler(req);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'test');
    assert.equal(data.paypalCaptureId, 'CAP_PP_998877');

    assert.equal(insertedBookings.length, 1);
    assert.equal(insertedBookings[0].stripe_mode, 'test');
    assert.equal(insertedBookings[0].paypal_order_id, 'ORDER_MATCH_01');
    assert.equal(insertedBookings[0].paypal_capture_id, 'CAP_PP_998877');
    assert.equal(insertedBookings[0].payment_method_type, 'venmo');

    assert.equal(insertedDeposits.length, 1);
    assert.equal(insertedDeposits[0].stripe_mode, 'test');
    assert.equal(insertedDeposits[0].payment_method_type, 'venmo');
    assert.equal(insertedDeposits[0].paypal_order_id, 'ORDER_MATCH_01');
    assert.equal(insertedDeposits[0].paypal_capture_id, 'CAP_PP_998877');
    assert.equal(insertedDeposits[0].deposit_amount_cents, 10000);
    assert.equal(insertedDeposits[0].arrival, '2026-09-01');
    assert.equal(insertedDeposits[0].departure, '2026-09-02');
    assert.ok(insertedDeposits[0].auto_refund_at);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('paypal-capture-order in security_deposit_only mode inserts ovr_security_deposits and creates ZERO ovr_bookings rows', async () => {
  const env = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com'
  };
  const handler = await loadEdgeHandler('supabase/functions/paypal-capture-order/index.ts', env);

  const insertedBookings = [];
  const insertedDeposits = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.endsWith('/v1/oauth2/token')) {
      return makeJsonResponse({ access_token: 'mock-pp-token' });
    }
    if (u.endsWith('/v2/checkout/orders/ORDER_DEP_ONLY_01') && method === 'GET') {
      // 10 nights -> $500 tier (50000 cents)
      return makeJsonResponse({
        id: 'ORDER_DEP_ONLY_01',
        status: 'APPROVED',
        purchase_units: [{ amount: { currency_code: 'USD', value: '500.00' } }]
      });
    }
    if (u.endsWith('/v2/checkout/orders/ORDER_DEP_ONLY_01/capture') && method === 'POST') {
      return makeJsonResponse({
        id: 'ORDER_DEP_ONLY_01',
        status: 'COMPLETED',
        payer: { name: { given_name: 'Sam', surname: 'Rivera' }, email_address: 'sam@example.com' },
        purchase_units: [{
          amount: { currency_code: 'USD', value: '500.00' },
          payments: {
            captures: [{ id: 'CAP_DEP_500', status: 'COMPLETED', amount: { currency_code: 'USD', value: '500.00' } }]
          }
        }]
      });
    }
    if (u.includes('/rest/v1/ovr_bookings')) {
      insertedBookings.push({ method, u });
      throw new Error('BUG: security_deposit_only must NOT touch ovr_bookings');
    }
    if (u.includes('/rest/v1/ovr_security_deposits') && method === 'GET') {
      return makeJsonResponse([]);
    }
    if (u.endsWith('/rest/v1/ovr_security_deposits') && method === 'POST') {
      insertedDeposits.push(JSON.parse(init.body));
      return new Response('', { status: 201 });
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    const req = new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'ORDER_DEP_ONLY_01',
        propertyId: '728474',
        mode: 'security_deposit_only',
        channelSource: 'airbnb',
        lodgifyReservationId: 'LDG-77441',
        arrival: '2026-10-01',
        departure: '2026-10-11',
        guests: 2,
        guestName: 'Sam Rivera',
        guestEmail: 'sam@example.com',
        guestPhone: '3305550123',
        fundingSource: 'paypal'
      })
    });
    const res = await handler(req);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.bookingRef, null);
    assert.ok(data.depositRef);
    assert.equal(data.paypalCaptureId, 'CAP_DEP_500');
    assert.equal(insertedBookings.length, 0);
    assert.equal(insertedDeposits.length, 1);
    assert.equal(insertedDeposits[0].booking_id, null);
    assert.equal(insertedDeposits[0].booking_ref, null);
    assert.equal(insertedDeposits[0].channel_source, 'airbnb');
    assert.equal(insertedDeposits[0].lodgify_reservation_id, 'LDG-77441');
    assert.equal(insertedDeposits[0].stripe_mode, 'test');
    assert.equal(insertedDeposits[0].payment_method_type, 'paypal');
    assert.equal(insertedDeposits[0].paypal_order_id, 'ORDER_DEP_ONLY_01');
    assert.equal(insertedDeposits[0].paypal_capture_id, 'CAP_DEP_500');
    assert.equal(insertedDeposits[0].deposit_amount_cents, 50000);
    assert.ok(insertedDeposits[0].auto_refund_at);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('auto-refund-deposits refunds eligible PayPal deposit via PayPal API v2 and updates ovr_security_deposits + ovr_bookings', async () => {
  const env = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    OVR_CRON_SECRET: 'cron-secret-test',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    STRIPE_MODE: 'test'
  };
  const handler = await loadEdgeHandler('supabase/functions/auto-refund-deposits/index.ts', env);

  const depositPatches = [];
  const bookingPatches = [];
  const paypalRefundCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.includes('/rest/v1/ovr_security_deposits?') && method === 'GET') {
      return makeJsonResponse([{
        id: 'dep-pp-001',
        deposit_ref: 'OVR-DEP-PP-001',
        booking_id: 'bk-pp-001',
        booking_ref: 'OVR-PP-001',
        property_id: '603326',
        channel_source: 'direct',
        lodgify_reservation_id: null,
        checkin_date: '2026-08-01',
        checkout_date: '2026-08-03',
        auto_refund_at: '2026-08-05T16:00:00.000Z',
        claim_hold: false,
        claim_hold_reason: null,
        deposit_amount_cents: 10000,
        refunded_amount_cents: 0,
        deposit_status: 'collected',
        deposit_payment_intent_id: null,
        deposit_charge_id: null,
        deposit_refund_id: null,
        stripe_refund_id: null,
        payment_method_type: 'paypal',
        paypal_order_id: 'ORDER_AUTO_01',
        paypal_capture_id: 'CAP_AUTO_01',
        paypal_refund_id: null
      }]);
    }
    if (u.endsWith('/v1/oauth2/token')) {
      return makeJsonResponse({ access_token: 'mock-pp-token' });
    }
    if (u.endsWith('/v2/payments/captures/CAP_AUTO_01/refund') && method === 'POST') {
      paypalRefundCalls.push({
        headers: init.headers,
        body: JSON.parse(init.body)
      });
      return makeJsonResponse({ id: 'PP_REFUND_AUTO_01', status: 'COMPLETED' }, 201);
    }
    if (u.includes('/rest/v1/ovr_security_deposits?id=eq.dep-pp-001') && method === 'PATCH') {
      depositPatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    if (u.includes('/rest/v1/ovr_bookings?paypal_order_id=eq.ORDER_AUTO_01') && method === 'PATCH') {
      bookingPatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    const req = new Request('https://fake.supabase.local/functions/v1/auto-refund-deposits', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer cron-secret-test'
      },
      body: JSON.stringify({ limit: 10 })
    });
    const res = await handler(req);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.refunded, 1);

    assert.equal(paypalRefundCalls.length, 1);
    assert.equal(paypalRefundCalls[0].headers['PayPal-Request-Id'], 'ovr-auto-refund-dep-pp-001');
    assert.deepEqual(paypalRefundCalls[0].body.amount, { value: '100.00', currency_code: 'USD' });

    assert.equal(depositPatches.length, 1);
    assert.equal(depositPatches[0].deposit_status, 'refunded_full');
    assert.equal(depositPatches[0].deposit_refund_id, 'PP_REFUND_AUTO_01');
    assert.equal(depositPatches[0].paypal_refund_id, 'PP_REFUND_AUTO_01');
    assert.equal(depositPatches[0].refunded_amount_cents, 10000);

    assert.equal(bookingPatches.length, 1);
    assert.equal(bookingPatches[0].deposit_status, 'refunded_full');
    assert.equal(bookingPatches[0].deposit_refund_id, 'PP_REFUND_AUTO_01');
    assert.equal(bookingPatches[0].paypal_refund_id, 'PP_REFUND_AUTO_01');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('refund-security-deposit executes partial and full PayPal refunds under active claim_hold with deterministic PayPal-Request-Id', async () => {
  const env = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    OVR_ADMIN_CLAIM_TOKEN: 'admin-claim-token-test',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    STRIPE_MODE: 'test'
  };
  const handler = await loadEdgeHandler('supabase/functions/refund-security-deposit/index.ts', env);

  let currentRow = {
    id: 'dep-claim-500',
    deposit_ref: 'OVR-DEP-CLAIM-500',
    booking_id: 'bk-claim-500',
    booking_ref: 'OVR-PP-CLAIM-500',
    property_id: '728474',
    channel_source: 'direct',
    lodgify_reservation_id: null,
    auto_refund_at: '2026-09-10T16:00:00.000Z',
    claim_hold: true,
    claim_hold_reason: 'Broken lamp replacement',
    claim_hold_at: '2026-09-09T12:00:00.000Z',
    claim_hold_by: 'host',
    deposit_amount_cents: 50000,
    refunded_amount_cents: 0,
    deposit_status: 'collected',
    deposit_payment_intent_id: null,
    deposit_charge_id: null,
    deposit_refund_id: null,
    stripe_refund_id: null,
    payment_method_type: 'venmo',
    paypal_order_id: 'ORDER_CLAIM_500',
    paypal_capture_id: 'CAP_CLAIM_500',
    paypal_refund_id: null
  };

  const refundCalls = [];
  const depositPatches = [];
  const bookingPatches = [];
  let refundSeq = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.includes('/rest/v1/ovr_security_deposits?') && method === 'GET') {
      return makeJsonResponse([currentRow]);
    }
    if (u.endsWith('/v1/oauth2/token')) {
      return makeJsonResponse({ access_token: 'mock-pp-token' });
    }
    if (u.endsWith('/v2/payments/captures/CAP_CLAIM_500/refund') && method === 'POST') {
      refundSeq += 1;
      refundCalls.push({ headers: init.headers, body: JSON.parse(init.body) });
      return makeJsonResponse({ id: `PP_CLAIM_REF_${refundSeq}`, status: 'COMPLETED' }, 201);
    }
    if (u.includes('/rest/v1/ovr_security_deposits?id=eq.dep-claim-500') && method === 'PATCH') {
      const patch = JSON.parse(init.body);
      depositPatches.push(patch);
      currentRow = { ...currentRow, ...patch };
      return new Response(null, { status: 204 });
    }
    if (u.includes('/rest/v1/ovr_bookings?paypal_order_id=eq.ORDER_CLAIM_500') && method === 'PATCH') {
      bookingPatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    // 1. Partial refund: $350.00 of $500.00
    const partialRes = await handler(new Request('https://fake.supabase.local/functions/v1/refund-security-deposit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-claim-token-test' },
      body: JSON.stringify({
        depositId: 'dep-claim-500',
        action: 'resolve_partial_refund',
        refundAmountCents: 35000,
        claimHoldReason: 'Deducted $150 for broken lamp'
      })
    }));
    const partialData = await partialRes.json();
    assert.equal(partialRes.status, 200);
    assert.equal(partialData.ok, true);
    assert.equal(partialData.depositStatus, 'refunded_partial');
    assert.equal(partialData.claimHold, true);
    assert.equal(partialData.paypalRefundId, 'PP_CLAIM_REF_1');
    assert.equal(partialData.refundId, 'PP_CLAIM_REF_1');
    assert.equal(refundCalls[0].headers['PayPal-Request-Id'], 'ovr-claim-resolve-dep-claim-500-35000');
    assert.deepEqual(refundCalls[0].body.amount, { value: '350.00', currency_code: 'USD' });

    // 2. Remaining full refund: $150.00 -> total $500.00
    const fullRes = await handler(new Request('https://fake.supabase.local/functions/v1/refund-security-deposit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-claim-token-test' },
      body: JSON.stringify({
        depositId: 'dep-claim-500',
        action: 'resolve_partial_refund',
        refundAmountCents: 15000,
        claimHoldReason: 'Remaining balance released'
      })
    }));
    const fullData = await fullRes.json();
    assert.equal(fullRes.status, 200);
    assert.equal(fullData.ok, true);
    assert.equal(fullData.depositStatus, 'refunded_full');
    assert.equal(fullData.claimHold, false);
    assert.equal(fullData.paypalRefundId, 'PP_CLAIM_REF_2');
    assert.equal(refundCalls[1].headers['PayPal-Request-Id'], 'ovr-claim-resolve-dep-claim-500-50000');
    assert.deepEqual(refundCalls[1].body.amount, { value: '150.00', currency_code: 'USD' });

    assert.equal(depositPatches.length, 2);
    assert.equal(depositPatches[0].paypal_refund_id, 'PP_CLAIM_REF_1');
    assert.equal(depositPatches[0].deposit_refund_id, 'PP_CLAIM_REF_1');
    assert.equal(depositPatches[1].paypal_refund_id, 'PP_CLAIM_REF_2');
    assert.equal(depositPatches[1].deposit_refund_id, 'PP_CLAIM_REF_2');
    assert.equal(depositPatches[1].deposit_status, 'refunded_full');
    assert.equal(bookingPatches.length, 2);
    assert.equal(bookingPatches[1].paypal_refund_id, 'PP_CLAIM_REF_2');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('repeatable PayPal deposit migration defines required columns, partial unique index, and strict RLS', () => {
  const sql = fs.readFileSync(
    path.join(ROOT, 'supabase/migrations/20261227_ovr_paypal_deposit_refunds.sql'),
    'utf8'
  );
  assert.match(sql, /add column if not exists payment_method_type text not null default 'card'/i);
  assert.match(sql, /add column if not exists paypal_order_id text/i);
  assert.match(sql, /add column if not exists paypal_capture_id text/i);
  assert.match(sql, /add column if not exists paypal_refund_id text/i);
  assert.match(sql, /alter table public\.ovr_bookings[\s\S]*add column if not exists paypal_capture_id text/i);
  assert.match(sql, /create unique index if not exists ovr_security_deposits_paypal_capture_id_uniq/i);
  assert.match(sql, /where paypal_capture_id is not null/i);
  assert.match(sql, /alter table public\.ovr_security_deposits enable row level security/i);
});

test('universal-payments.js disables PayPal & Venmo and blocks actions.order.create when loyalty rewards discount is active', () => {
  const src = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.match(src, /isPaypalBlockedByRewards/);
  assert.match(src, /syncPaypalRewardsGuard/);
  assert.match(src, /\.up-method-btn\[data-method="paypal"\], \.up-method-btn\[data-method="venmo"\]/);
  assert.match(src, /PayPal and Venmo are unavailable while redeeming Oilgate ID Rewards/i);
  assert.match(src, /if \(isPaypalBlockedByRewards\(\) \|\| Number\(latestQuote\.pointsDiscountCents \|\| 0\) > 0\)/);
});
