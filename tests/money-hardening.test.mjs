import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');

test('universal-payments.js refreshes stale Stripe PI and never fakes checkout', () => {
  const src = read('payments/universal-payments.js');
  assert.match(src, /initializeStripeElements/);
  assert.doesNotMatch(src, /previewBtn\.click\(\)/);
  assert.match(src, /if \(!res\.ok\)[\s\S]{0,400}return;/);
  assert.match(src, /function normalizeGuestName\(/);
  assert.match(src, /latestQuote\.totalCents/);
  assert.match(src, /res\.ok/);
});

test('account.js reads property_address || street_address', () => {
  const src = read('assets/account.js');
  assert.match(src, /stay\.property_address\s*\|\|\s*stay\.street_address/);
});

test('lodgify.ts fails CLOSED on availability and rejects placeholder email', () => {
  const src = read('supabase/functions/_shared/lodgify.ts');
  assert.match(src, /degraded:\s*true/);
  assert.match(src, /available:\s*false/);
  assert.match(src, /pending@example\.invalid/);
  assert.match(src, /let bookedConfirmed = false;/);
  assert.match(src, /total_amount/);
  assert.match(src, /lodgify_sync_status:\s*syncStatus/);
});

test('create-payment-intent uses deterministic idempotency key and defers loyalty deduction', () => {
  const src = read('supabase/functions/create-payment-intent/index.ts');
  assert.match(src, /availability_unavailable/);
  assert.match(src, /points_pending_deduction/);
  assert.match(src, /normalizeGuestName/);
  assert.doesNotMatch(src, /idempotencyKey\s*=.*crypto\.randomUUID/);
});

test('stripe-webhook asserts DB ok, hydrates ovr_security_deposits, uses /2000 redeem divisor', () => {
  const src = read('supabase/functions/stripe-webhook/index.ts');
  assert.match(src, /assertDbOk/);
  assert.match(src, /ovr_security_deposits/);
  assert.match(src, /resolution=ignore-duplicates/);
  assert.match(src, /actualDeduct\s*\/\s*2000/);
  assert.match(src, /deposit_released_at/);
  assert.match(src, /status:\s*500/);
});

test('paypal-capture-order checks availability before capture and creates deposit row', () => {
  const src = read('supabase/functions/paypal-capture-order/index.ts');
  assert.match(src, /checkLodgifyAvailability/);
  assert.match(src, /amount_mismatch/);
  assert.match(src, /ovr_security_deposits/);
  assert.match(src, /auto_refund_at/);
  assert.match(src, /verifyOilgateUser/);
  const sql = read('supabase/migrations/20261218_ovr_paypal_unique.sql');
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS ovr_bookings_paypal_order_id_uniq/i);
});

test('didit functions, guest-account, refund functions, and workflow hardened', () => {
  assert.match(read('supabase/functions/didit-webhook/index.ts'), /id_verified:\s*true/);
  const dcs = read('supabase/functions/didit-create-session/index.ts');
  assert.match(dcs, /\$\$\{amt\}\s+refundable security deposit/);
  assert.match(dcs, /sent:\s*false,\s*provider:\s*'unconfigured'/);
  assert.match(dcs, /503,\s*origin/);
  const ga = read('supabase/functions/guest-account/index.ts');
  assert.match(ga, /escapedEmail/);
  assert.match(ga, /refStats\.completed\+\+.*total_points_earned/);
  const ard = read('supabase/functions/auto-refund-deposits/index.ts');
  assert.match(ard, /errors\.length > 0 \? 500 : 200/);
  assert.match(ard, /deposit_released_at/);
  const wf = read('.github/workflows/ovr-auto-refund-deposits.yml');
  assert.match(wf, /exit 1/);
  assert.doesNotMatch(wf, /exit 0/);
});

test('properties.json uses 3-tier deposit matrix without stale 25% copy', () => {
  const props = read('data/properties.json');
  assert.doesNotMatch(props, /25%\s*\/\s*USD\s*100\.00/i);
  assert.match(props, /\$100/);
  assert.match(props, /\$500/);
  assert.match(props, /\$1,000/);
});

test('paypal-capture-order validates currency and amount BEFORE capture and supports verified whole-dollar loyalty redemptions', async () => {
  const src = read('supabase/functions/paypal-capture-order/index.ts');
  assert.ok(
    src.indexOf('validatePreCapturePayPalOrder(') < src.indexOf('/capture'),
    'paypal-capture-order must validate order currency and amount BEFORE calling POST /capture'
  );
  assert.match(src, /ovr_loyalty_accounts/);
  assert.match(src, /ovr_loyalty_ledger/);
  assert.match(src, /points_redeemed/);
  assert.match(src, /points_discount_cents/);

  const { handlePayPalCaptureRequest } = await import('../supabase/functions/paypal-capture-order/index.ts');

  const prevDeno = globalThis.Deno;
  const prevFetch = globalThis.fetch;
  const envMap = {
    SUPABASE_URL: 'https://fake.supabase.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    PAYPAL_CLIENT_ID: 'fake-pp-client',
    PAYPAL_CLIENT_SECRET: 'fake-pp-secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.local',
    OVR_TAX_RATE: '0.1225'
  };
  globalThis.Deno = { env: { get: (k) => envMap[k] || '' } };

  const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

  try {
    // 1. Tampered / mismatched PayPal order amount must be rejected BEFORE POST /capture
    let captureCalls = 0;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/rest/v1/ovr_bookings?paypal_order_id=')) return jsonRes([]);
      if (u.includes('api.lodgify.com/v2/availability/')) return jsonRes([{ periods: [{ start: '2027-03-10', end: '2027-03-12', available: 1 }] }]);
      if (u.includes('/v1/oauth2/token')) return jsonRes({ access_token: 'fake-pp-token' });
      if (u.includes('/v2/checkout/orders/ORDER-TAMPERED/capture')) {
        captureCalls += 1;
        return jsonRes({ status: 'COMPLETED' });
      }
      if (u.includes('/v2/checkout/orders/ORDER-TAMPERED')) {
        return jsonRes({
          id: 'ORDER-TAMPERED',
          status: 'APPROVED',
          purchase_units: [{ amount: { currency_code: 'USD', value: '100.00' } }]
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const mismatchRes = await handlePayPalCaptureRequest(new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vacationrentals.oilgaterealty.com' },
      body: JSON.stringify({
        orderId: 'ORDER-TAMPERED',
        propertyId: '603326',
        mode: 'stay_with_deposit',
        arrival: '2027-03-10',
        departure: '2027-03-13',
        guests: 2,
        guestName: 'Alex Jordan',
        guestEmail: 'alex@example.com',
        guestPhone: '3305550142'
      })
    }));
    const mismatchBody = await mismatchRes.json();
    assert.equal(mismatchRes.status, 400);
    assert.equal(mismatchBody.code, 'amount_mismatch');
    assert.equal(captureCalls, 0, 'POST /capture must NEVER be called when order amount mismatches server total');

    // 2. Non-USD PayPal order must be rejected BEFORE POST /capture
    captureCalls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/rest/v1/ovr_bookings?paypal_order_id=')) return jsonRes([]);
      if (u.includes('api.lodgify.com/v2/availability/')) return jsonRes([{ periods: [{ start: '2027-03-10', end: '2027-03-12', available: 1 }] }]);
      if (u.includes('/v1/oauth2/token')) return jsonRes({ access_token: 'fake-pp-token' });
      if (u.includes('/v2/checkout/orders/ORDER-EUR/capture')) {
        captureCalls += 1;
        return jsonRes({ status: 'COMPLETED' });
      }
      if (u.includes('/v2/checkout/orders/ORDER-EUR')) {
        return jsonRes({
          id: 'ORDER-EUR',
          status: 'APPROVED',
          purchase_units: [{ amount: { currency_code: 'EUR', value: '480.60' } }]
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const eurRes = await handlePayPalCaptureRequest(new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'ORDER-EUR',
        propertyId: '603326',
        mode: 'stay_with_deposit',
        arrival: '2027-03-10',
        departure: '2027-03-13',
        guests: 2
      })
    }));
    const eurBody = await eurRes.json();
    assert.equal(eurRes.status, 400);
    assert.equal(eurBody.code, 'currency_mismatch');
    assert.equal(captureCalls, 0, 'POST /capture must NEVER be called for non-USD orders');

    // 3. Verified Oilgate ID guest with 34,500 pts gets exact $17.00 whole-dollar discount across all 3 homes
    const homeRates = { '603326': 11302, '603323': 11674, '728474': 11738 };
    for (const [propertyId, nightlyCents] of Object.entries(homeRates)) {
      const subtotal = nightlyCents * 3;
      const tax = Math.round(subtotal * 0.1225);
      const deposit = 10000;
      const expectedDiscount = 1700; // 34,500 pts -> floor(34500/2000) = $17.00
      const expectedTotal = subtotal + tax - expectedDiscount + deposit;
      const orderId = `ORDER-LOY-${propertyId}`;
      let homeCaptureCalls = 0;
      let insertedBooking = null;
      let insertedLedger = null;
      let patchedBalance = null;

      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        const method = (init.method || 'GET').toUpperCase();
        if (u.includes('/auth/v1/user')) return jsonRes({ id: 'og-user-123', email: 'guest@example.com' });
        if (u.includes('/rest/v1/ovr_loyalty_accounts?oilgate_user_id=') && method === 'GET') {
          return jsonRes([{ id: 'acct-1', points_balance: 34500, guest_email: 'guest@example.com' }]);
        }
        if (u.includes('/rest/v1/ovr_bookings?paypal_order_id=') && method === 'GET') return jsonRes([]);
        if (u.includes('api.lodgify.com/v2/availability/')) return jsonRes([{ periods: [{ start: '2027-03-10', end: '2027-03-12', available: 1 }] }]);
        if (u.includes('/v1/oauth2/token')) return jsonRes({ access_token: 'fake-pp-token' });
        if (u.includes(`/v2/checkout/orders/${orderId}/capture`) && method === 'POST') {
          homeCaptureCalls += 1;
          return jsonRes({
            id: orderId,
            status: 'COMPLETED',
            payer: { name: { given_name: 'Alex', surname: 'Jordan' }, email_address: 'guest@example.com' },
            purchase_units: [{
              amount: { currency_code: 'USD', value: (expectedTotal / 100).toFixed(2) },
              payments: { captures: [{ amount: { currency_code: 'USD', value: (expectedTotal / 100).toFixed(2) } }] }
            }]
          });
        }
        if (u.includes(`/v2/checkout/orders/${orderId}`) && method === 'GET') {
          return jsonRes({
            id: orderId,
            status: 'APPROVED',
            purchase_units: [{ amount: { currency_code: 'USD', value: (expectedTotal / 100).toFixed(2) } }]
          });
        }
        if (u.endsWith('/rest/v1/ovr_bookings') && method === 'POST') {
          insertedBooking = JSON.parse(init.body);
          return jsonRes([{ id: 'bk-1', ...insertedBooking }]);
        }
        if (u.includes('/rest/v1/ovr_loyalty_ledger?booking_ref=') && method === 'GET') return jsonRes([]);
        if (u.endsWith('/rest/v1/ovr_loyalty_ledger') && method === 'POST') {
          insertedLedger = JSON.parse(init.body);
          return new Response(null, { status: 201 });
        }
        if (u.includes('/rest/v1/ovr_loyalty_accounts?id=eq.acct-1') && method === 'PATCH') {
          patchedBalance = JSON.parse(init.body);
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/rest/v1/ovr_security_deposits') && method === 'POST') return new Response(null, { status: 201 });
        if (u.includes('api.lodgify.com/v1/reservation/booking')) return jsonRes({ id: 99999 });
        if (u.includes('/rest/v1/ovr_bookings?') && method === 'PATCH') return new Response(null, { status: 204 });
        throw new Error(`Unexpected fetch URL [${method}]: ${u}`);
      };

      const okRes = await handlePayPalCaptureRequest(new Request('https://fake.supabase.local/functions/v1/paypal-capture-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fake-og-jwt' },
        body: JSON.stringify({
          orderId,
          propertyId,
          mode: 'stay_with_deposit',
          arrival: '2027-03-10',
          departure: '2027-03-13',
          guests: 2,
          guestName: 'Alex Jordan',
          guestEmail: 'guest@example.com',
          guestPhone: '3305550142',
          oilgateUserId: 'og-user-123',
          redeemPoints: 34000
        })
      }));
      const okBody = await okRes.json();
      assert.equal(okRes.status, 200, `${propertyId} verified loyalty PayPal capture must succeed`);
      assert.equal(okBody.ok, true);
      assert.equal(homeCaptureCalls, 1);
      assert.equal(okBody.totalCents, expectedTotal);
      assert.equal(okBody.pointsRedeemed, 34000);
      assert.equal(okBody.pointsDiscountCents, 1700);
      assert.equal(insertedBooking.total_cents, expectedTotal);
      assert.equal(insertedBooking.points_redeemed, 34000);
      assert.equal(insertedBooking.points_discount_cents, 1700);
      assert.equal(insertedLedger.points_delta, -34000);
      assert.equal(insertedLedger.reason, 'redemption');
      assert.equal(patchedBalance.points_balance, 500);
    }
  } finally {
    globalThis.Deno = prevDeno;
    globalThis.fetch = prevFetch;
  }
});
