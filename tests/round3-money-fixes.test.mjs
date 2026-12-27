import test from 'node:test';
import assert from 'node:assert/strict';

import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';

// ============================================================
// Finding 17: Strict fake DB on_conflict target, seed validation, typed filters
// ============================================================

test('Finding 17a: ignore-duplicates with on_conflict=deposit_payment_intent_id rejects colliding deposit_ref with 409', () => {
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [
        {
          deposit_ref: 'DEP-COLLIDE-1',
          property_id: '603326',
          guest_name: 'Fake Guest One',
          guest_email: 'guest1@example.invalid',
          deposit_amount_cents: 10000,
          deposit_payment_intent_id: 'paypal:ORD-EXISTING-1'
        }
      ]
    }
  });

  const res = db.handleRequest(
    `${SUPABASE_URL}/rest/v1/ovr_security_deposits?on_conflict=deposit_payment_intent_id`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'return=representation,resolution=ignore-duplicates'
      },
      body: JSON.stringify({
        deposit_ref: 'DEP-COLLIDE-1',
        property_id: '603326',
        guest_name: 'Fake Guest Two',
        guest_email: 'guest2@example.invalid',
        deposit_amount_cents: 10000,
        deposit_payment_intent_id: 'paypal:ORD-NEW-2'
      })
    }
  );
  assert.equal(res.status, 409, 'colliding deposit_ref must NOT be silently ignored by on_conflict=deposit_payment_intent_id');
});

test('Finding 17b: ignore-duplicates without on_conflict does not silently swallow unique conflicts', () => {
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [
        {
          deposit_ref: 'DEP-NOCONF-1',
          property_id: '603326',
          guest_name: 'Fake Guest One',
          guest_email: 'guest1@example.invalid',
          deposit_amount_cents: 10000,
          deposit_payment_intent_id: 'pi_existing_1'
        }
      ]
    }
  });

  const res = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_security_deposits`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'resolution=ignore-duplicates'
    },
    body: JSON.stringify({
      deposit_ref: 'DEP-NOCONF-1',
      property_id: '603326',
      guest_name: 'Fake Guest Two',
      guest_email: 'guest2@example.invalid',
      deposit_amount_cents: 10000,
      deposit_payment_intent_id: 'pi_new_2'
    })
  });
  assert.equal(res.status, 409, 'ignore-duplicates without on_conflict must return 409 on non-PK unique conflict');
});

test('Finding 17c: createStrictFakeSupabase validates seeded rows immediately', () => {
  assert.throws(
    () =>
      createStrictFakeSupabase({
        seed: {
          ovr_bookings: [
            {
              booking_ref: 'OVR-BAD-SEED',
              property_id: '603326',
              arrival: '2027-02-01',
              departure: '2027-02-04',
              nights: 3,
              guests: 2,
              guest_name: 'Fake Guest',
              guest_email: 'fake@example.invalid',
              nightly_rate_cents: 10000,
              lodging_subtotal_cents: 30000,
              total_cents: 30000,
              not_a_real_column: 123
            }
          ]
        }
      }),
    /not_a_real_column/
  );

  assert.throws(
    () =>
      createStrictFakeSupabase({
        seed: {
          ovr_loyalty_accounts: [
            { oilgate_user_id: 'u1', guest_email: 'u1@example.invalid', referral_code: 'REF1', points_balance: -5 }
          ]
        }
      }),
    /points_balance/
  );

  assert.throws(
    () =>
      createStrictFakeSupabase({
        seed: {
          ovr_payment_events: [
            { stripe_event_id: 'evt_dup', event_type: 'a' },
            { stripe_event_id: 'evt_dup', event_type: 'b' }
          ]
        }
      }),
    /unique/i
  );
});

test('Finding 17d: strict fake DB compares filters by type and rejects malformed typed literals', async () => {
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [
        { oilgate_user_id: 'u-typed', guest_email: 'typed@example.invalid', referral_code: 'REFTYPED', points_balance: 10000 }
      ]
    }
  });

  const badInt = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?points_balance=eq.notanumber`);
  assert.equal(badInt.status, 400);

  const okInt = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?points_balance=eq.10000`);
  assert.equal(okInt.status, 200);
  const okRows = await okInt.json();
  assert.equal(okRows.length, 1);

  const badBool = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?welcome_bonus_unlocked=eq.yes`);
  assert.equal(badBool.status, 400);

  const inRes = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=in.(u-typed,other)`);
  assert.equal(inRes.status, 200);
  assert.equal((await inRes.json()).length, 1);
});

test('Finding 17e: create-payment-intent explicitly passes on_conflict target on booking & deposit inserts', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(
    new URL('../supabase/functions/create-payment-intent/index.ts', import.meta.url),
    'utf8'
  );
  assert.match(src, /\/rest\/v1\/ovr_bookings\?on_conflict=stripe_payment_intent_id/);
  assert.match(src, /\/rest\/v1\/ovr_security_deposits\?on_conflict=deposit_payment_intent_id/);
});

// ============================================================
// Finding 18: No raw provider/DB/exception text or PII in logs, responses, DB errors
// ============================================================

const MARKER_LODGIFY = 'MARKER_LODGIFY_BODY_771';
const MARKER_DB = 'MARKER_DB_BODY_772';
const MARKER_STRIPE = 'MARKER_STRIPE_BODY_773';
const MARKER_PAYPAL = 'MARKER_PAYPAL_BODY_774';
const MARKER_EMAIL = 'marker-leak-test@example.invalid';
const MARKER_NAME = 'MarkerLeakName';
const MARKER_PHONE = '330-555-7799';

function makeMarkerEnv(overrides = {}) {
  const vars = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_MODE: 'test',
    STRIPE_WEBHOOK_SECRET: 'whsec_fake_r3',
    PAYPAL_CLIENT_ID: 'pp_fake_id',
    PAYPAL_CLIENT_SECRET: 'pp_fake_secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'fake-signing-secret',
    OVR_CRON_SECRET: 'fake-cron-secret',
    OVR_ADMIN_CLAIM_TOKEN: 'fake-admin-token',
    ...overrides
  };
  return (k) => vars[k];
}

async function captureConsole(fn) {
  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  console.error = (...args) => logs.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, logText: logs.join('\n') };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;
  }
}

function assertNoMarkers(text, label) {
  for (const m of [MARKER_LODGIFY, MARKER_DB, MARKER_STRIPE, MARKER_PAYPAL, MARKER_EMAIL, MARKER_NAME, MARKER_PHONE]) {
    assert.ok(!text.includes(m), `${label} leaked marker "${m}" in: ${text.slice(0, 300)}`);
  }
}

test('Finding 18a: Lodgify create error & invalid email never leak markers or email', async () => {
  const { createLodgifyBooking, syncPaidBookingToLodgify } = await import('../supabase/functions/_shared/lodgify.ts');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [
        {
          id: 'bk-m18',
          booking_ref: 'OVR-M18',
          property_id: '603326',
          arrival: '2027-02-01',
          departure: '2027-02-04',
          nights: 3,
          guests: 2,
          guest_name: MARKER_NAME,
          guest_email: MARKER_EMAIL,
          guest_phone: MARKER_PHONE,
          nightly_rate_cents: 12500,
          lodging_subtotal_cents: 37500,
          estimated_tax_cents: 4594,
          total_cents: 42094,
          payment_status: 'paid'
        }
      ]
    }
  });

  const invalidEmailRes = await createLodgifyBooking({
    propertyId: '603326',
    arrival: '2027-02-01',
    departure: '2027-02-04',
    guests: 2,
    guestName: MARKER_NAME,
    guestEmail: MARKER_EMAIL,
    bookingRef: 'OVR-M18',
    apiKey: 'fake'
  }, async () => new Response('ok'));
  assertNoMarkers(JSON.stringify(invalidEmailRes), 'invalid email result');

  const { result, logText } = await captureConsole(() =>
    syncPaidBookingToLodgify(
      SUPABASE_URL,
      { apikey: 'fake-service-role-key', Authorization: 'Bearer fake-service-role-key', 'Content-Type': 'application/json' },
      db.tables.ovr_bookings[0],
      'Stripe',
      'fake',
      async (url, init) => {
        const u = String(url);
        if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
        if (u.includes('/v2/availability/')) {
          return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
        }
        return new Response(JSON.stringify({ error: `${MARKER_LODGIFY} ${MARKER_EMAIL}` }), { status: 503 });
      }
    )
  );
  assertNoMarkers(JSON.stringify(result), 'lodgify sync result');
  assertNoMarkers(logText, 'lodgify sync logs');
  assertNoMarkers(JSON.stringify(db.tables.ovr_bookings[0].lodgify_sync_error || ''), 'lodgify_sync_error');
});

test('Finding 18b: create-payment-intent, paypal-create-order, paypal-capture-order, stripe-webhook, refund & auto-refund never leak provider/DB/exception markers', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const cryptoMod = await import('node:crypto');

  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const okAvail = () => new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
  const okQuote = () => new Response(JSON.stringify([{
    property_id: 603326,
    currency_code: 'USD',
    amount_gross: 420.94,
    room_types: [{
      room_type_id: 670117,
      people: 2,
      price_types: [
        { type: 0, subtotal: 375.00, prices: [{ uid: 'r', description: 'Room Rate', amount: 375.00 }] },
        { type: 1, subtotal: 45.94, prices: [{ uid: 't', description: 'Tax', amount: 45.94 }] }
      ]
    }]
  }]), { status: 200 });

  // Stripe create-payment-intent error leak check
  {
    const { result, logText } = await captureConsole(() =>
      handleCreatePaymentIntent(new Request('https://fake.local/cpi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'stay_with_deposit',
          propertyId: '603326',
          arrival: '2027-02-01',
          departure: '2027-02-04',
          guests: 2,
          expectedTotalCents: 52094,
          guestName: MARKER_NAME,
          guestEmail: MARKER_EMAIL,
          guestPhone: MARKER_PHONE
        })
      }), {
        env, now,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/v2/availability/')) return okAvail();
          if (u.includes('/v2/quote/')) return okQuote();
          if (u.includes('/rest/v1/ovr_deposit_policy_tiers')) return new Response(JSON.stringify([]), { status: 200 });
          if (u.includes('api.stripe.com')) {
            return new Response(JSON.stringify({ error: { message: `${MARKER_STRIPE} ${MARKER_EMAIL}` } }), { status: 400 });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        }
      })
    );
    const body = await result.text();
    assertNoMarkers(body, 'create-payment-intent response');
    assertNoMarkers(logText, 'create-payment-intent logs');
  }

  // PayPal create-order error leak check
  {
    const { result, logText } = await captureConsole(() =>
      handlePaypalCreateOrder(new Request('https://fake.local/pp-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'stay_with_deposit',
          propertyId: '603326',
          arrival: '2027-02-01',
          departure: '2027-02-04',
          guests: 2,
          expectedTotalCents: 52094
        })
      }), {
        env, now,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/v2/availability/')) return okAvail();
          if (u.includes('/v2/quote/')) return okQuote();
          if (u.includes('/rest/v1/ovr_deposit_policy_tiers')) return new Response(JSON.stringify([]), { status: 200 });
          if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
          if (u.includes('/v2/checkout/orders')) return new Response(`${MARKER_PAYPAL} ${MARKER_EMAIL}`, { status: 500 });
          return new Response(JSON.stringify([]), { status: 200 });
        }
      })
    );
    const body = await result.text();
    assertNoMarkers(body, 'paypal-create-order response');
    assertNoMarkers(logText, 'paypal-create-order logs');
  }

  // Stripe webhook DB error leak check
  {
    const eventBody = JSON.stringify({
      id: 'evt_m18_leak',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_m18', amount: 52094, currency: 'usd', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-M18W' } } }
    });
    const ts = Math.floor(now().getTime() / 1000);
    const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${eventBody}`).digest('hex');
    const { result, logText } = await captureConsole(() =>
      handleStripeWebhook(new Request('https://fake.local/sw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` },
        body: eventBody
      }), {
        env, now,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/rest/v1/ovr_payment_events')) return new Response(JSON.stringify([]), { status: 200 });
          return new Response(JSON.stringify({ message: `${MARKER_DB} ${MARKER_EMAIL}` }), { status: 500 });
        }
      })
    );
    const body = await result.text();
    assertNoMarkers(body, 'stripe-webhook response');
    assertNoMarkers(logText, 'stripe-webhook logs');
  }

  // Auto-refund error leak check
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [
          {
            id: 'dep-m18-auto',
            deposit_ref: 'OVR-DEP-M18',
            property_id: '603326',
            guest_name: MARKER_NAME,
            guest_email: MARKER_EMAIL,
            deposit_amount_cents: 10000,
            deposit_status: 'collected',
            deposit_payment_intent_id: 'pi_m18_auto',
            auto_refund_at: '2026-12-01T00:00:00Z'
          }
        ]
      }
    });
    const { result, logText } = await captureConsole(() =>
      handleAutoRefundDeposits(new Request('https://fake.local/auto', {
        method: 'POST',
        headers: { Authorization: 'Bearer fake-cron-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }), {
        env, now,
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
          if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
            return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
          }
          if (u.includes('/v1/refunds') && init?.method === 'POST') {
            return new Response(JSON.stringify({ error: { message: `${MARKER_STRIPE} ${MARKER_EMAIL}` } }), { status: 500 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }
      })
    );
    const body = await result.text();
    assertNoMarkers(body, 'auto-refund-deposits response');
    assertNoMarkers(logText, 'auto-refund-deposits logs');
    assertNoMarkers(JSON.stringify(db.tables.ovr_security_deposits[0].auto_refund_error || ''), 'auto_refund_error');
  }

  // Manual refund error leak check
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [
          {
            id: 'dep-m18-man',
            deposit_ref: 'OVR-DEP-M18-MAN',
            property_id: '603326',
            guest_name: MARKER_NAME,
            guest_email: MARKER_EMAIL,
            deposit_amount_cents: 10000,
            deposit_status: 'collected',
            deposit_payment_intent_id: 'pi_m18_man',
            claim_hold: true
          }
        ]
      }
    });
    const { result, logText } = await captureConsole(() =>
      handleRefundSecurityDeposit(new Request('https://fake.local/ref', {
        method: 'POST',
        headers: { Authorization: 'Bearer fake-admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositId: 'dep-m18-man', action: 'partial_refund', refundAmountCents: 3000 })
      }), {
        env, now,
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
          if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
            return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
          }
          if (u.includes('/v1/refunds') && init?.method === 'POST') {
            return new Response(JSON.stringify({ error: { message: `${MARKER_STRIPE} ${MARKER_EMAIL}` } }), { status: 400 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }
      })
    );
    const body = await result.text();
    assertNoMarkers(body, 'refund-security-deposit response');
    assertNoMarkers(logText, 'refund-security-deposit logs');
  }

  // stay-quote error leak check
  {
    const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
    const { result, logText } = await captureConsole(() =>
      handleStayQuote(
        new Request('https://fake.local/stay-quote?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2'),
        {
          env, now,
          fetchImpl: async (url) => {
            const u = String(url);
            if (u.includes('/v2/quote/') || u.includes('/v2/availability/')) {
              return new Response(`${MARKER_LODGIFY} ${MARKER_EMAIL}`, { status: 503 });
            }
            return new Response(JSON.stringify([]), { status: 200 });
          }
        }
      )
    );
    const body = await result.text();
    assertNoMarkers(body, 'stay-quote response');
    assertNoMarkers(logText, 'stay-quote logs');
  }

  // paypal-capture-order error leak check
  {
    const { result, logText } = await captureConsole(() =>
      handlePaypalCaptureOrder(new Request('https://fake.local/pp-cap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: 'PP-M18-ORD',
          mode: 'stay_with_deposit',
          propertyId: '603326',
          arrival: '2027-02-01',
          departure: '2027-02-04',
          guests: 2,
          guestName: MARKER_NAME,
          guestEmail: MARKER_EMAIL,
          guestPhone: MARKER_PHONE
        })
      }), {
        env, now,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/rest/v1/')) return new Response(JSON.stringify({ message: `${MARKER_DB} ${MARKER_EMAIL}` }), { status: 500 });
          if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
          return new Response(`${MARKER_PAYPAL} ${MARKER_EMAIL}`, { status: 500 });
        }
      })
    );
    const body = await result.text();
    assertNoMarkers(body, 'paypal-capture-order response');
    assertNoMarkers(logText, 'paypal-capture-order logs');
  }
});

// ============================================================
// Finding 6 & 16 (+ Finding 2 zero-subtotal): strict availability, occupancy, room ID, currency, no cache
// ============================================================

test('Finding 6a: empty, unreadable, gapped, wrong-property, or non-positive-int availability fails closed', async () => {
  const { checkLodgifyAvailability } = await import('../supabase/functions/_shared/lodgify.ts');
  const badBodies = [
    { label: 'empty array', res: () => new Response('[]', { status: 200 }) },
    { label: 'unreadable json', res: () => new Response('{not-json', { status: 200 }) },
    { label: 'wrong property_id', res: () => new Response(JSON.stringify([{ property_id: 999999, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 }) },
    { label: 'gap missing middle night', res: () => new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-01', available: 1 }, { start: '2027-02-03', end: '2027-02-03', available: 1 }] }]), { status: 200 }) },
    { label: 'available 0', res: () => new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 0 }] }]), { status: 200 }) },
    { label: 'available null', res: () => new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: null }] }]), { status: 200 }) },
    { label: 'available float', res: () => new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1.5 }] }]), { status: 200 }) },
    { label: 'available negative', res: () => new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: -1 }] }]), { status: 200 }) }
  ];
  for (const tc of badBodies) {
    const r = await checkLodgifyAvailability('603326', '2027-02-01', '2027-02-04', 'fake-key', async () => tc.res());
    assert.equal(r.available, false, `expected unavailable for ${tc.label}`);
  }
  // Good coverage succeeds
  const ok = await checkLodgifyAvailability('603326', '2027-02-01', '2027-02-04', 'fake-key', async () =>
    new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 })
  );
  assert.equal(ok.available, true);
});

test('Finding 6b + 2-zero-subtotal: quote rejects missing/mismatched room_type_id, mismatched people, non-USD, and zero lodging subtotal', async () => {
  const { fetchLodgifyStayPrice } = await import('../supabase/functions/_shared/stay-price.ts');
  const now = new Date('2026-12-27T06:00:00Z');
  const base = {
    property_id: 603326,
    date_arrival: '2027-02-01',
    date_departure: '2027-02-04',
    currency_code: 'USD',
    amount_gross: 420.94,
    room_types: [{
      room_type_id: 670117,
      people: 2,
      price_types: [
        { type: 0, subtotal: 375, prices: [{ amount: 375 }] },
        { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }
      ]
    }]
  };

  const cases = [
    { label: 'missing room_type_id', payload: [{ ...base, room_types: [{ ...base.room_types[0], room_type_id: undefined }] }] },
    { label: 'mismatched room_type_id', payload: [{ ...base, room_types: [{ ...base.room_types[0], room_type_id: 999 }] }] },
    { label: 'people mismatch (1 vs 2)', payload: [{ ...base, room_types: [{ ...base.room_types[0], people: 1 }] }] },
    { label: 'missing people', payload: [{ ...base, room_types: [{ ...base.room_types[0], people: undefined }] }] },
    { label: 'non-USD currency', payload: [{ ...base, currency_code: 'EUR' }] },
    {
      label: 'zero lodging subtotal after promo',
      payload: [{
        ...base,
        amount_gross: 50,
        room_types: [{
          room_type_id: 670117,
          people: 2,
          price_types: [
            { type: 0, subtotal: 100, prices: [{ amount: 100 }] },
            { type: 1, subtotal: -100, prices: [{ amount: -100, description: 'Comp' }] },
            { type: 2, subtotal: 50, prices: [{ amount: 50 }] }
          ]
        }]
      }]
    },
    {
      label: 'nightly rate rounds to zero',
      payload: [{
        property_id: 603326,
        date_arrival: '2027-02-01',
        date_departure: '2027-03-03',
        currency_code: 'USD',
        amount_gross: 50.05,
        room_types: [{
          room_type_id: 670117,
          people: 2,
          price_types: [
            { type: 0, subtotal: 0.05, prices: [{ amount: 0.05 }] },
            { type: 2, subtotal: 50, prices: [{ amount: 50 }] }
          ]
        }]
      }],
      departure: '2027-03-03'
    }
  ];

  for (const tc of cases) {
    const r = await fetchLodgifyStayPrice({
      propertyId: '603326',
      arrival: '2027-02-01',
      departure: tc.departure || '2027-02-04',
      guests: 2,
      apiKey: 'fake-key',
      now,
      fetchImpl: async () => new Response(JSON.stringify(tc.payload), { status: 200 })
    });
    assert.equal(r.ok, false, `expected rejection for ${tc.label}`);
  }
});

test('Finding 16: stay-quote never serves cached 200 during Lodgify outage and sets Cache-Control: no-store', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  let down = false;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (down) return new Response('down', { status: 503 });
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/v2/quote/')) {
      return new Response(JSON.stringify([{
        property_id: 603326,
        date_arrival: '2027-02-01',
        date_departure: '2027-02-04',
        currency_code: 'USD',
        amount_gross: 420.94,
        room_types: [{
          room_type_id: 670117,
          people: 2,
          price_types: [
            { type: 0, subtotal: 375, prices: [{ amount: 375 }] },
            { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }
          ]
        }]
      }]), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };
  const qUrl = 'https://fake.local/stay-quote?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2';
  const r1 = await handleStayQuote(new Request(qUrl), { env, now, fetchImpl, bypassRateLimit: true });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('Cache-Control'), 'no-store');

  down = true;
  const r2 = await handleStayQuote(new Request(qUrl), { env, now, fetchImpl, bypassRateLimit: true });
  assert.equal(r2.status, 503, 'must NOT serve cached 200 when Lodgify is down');
  assert.equal(r2.headers.get('Cache-Control'), 'no-store');
});

// ============================================================
// Finding 7: Deposit-only server quote, exact cents match, missing arrival, >90 nights
// ============================================================

test('Finding 7a: stay-quote serves security_deposit_only with missing arrival, 7-27 nights, and >90 nights (monthly_stay $1,000)', async () => {
  const { handleStayQuote } = await import('../supabase/functions/stay-quote/index.ts');
  const env = makeMarkerEnv();
  const db = createStrictFakeSupabase();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const fetchImpl = async (url, init) => db.handleRequest(url, init);

  // Missing arrival -> tier 1 ($100)
  const rNoArr = await handleStayQuote(
    new Request('https://fake.local/stay-quote?mode=security_deposit_only&propertyId=603326&departure=2027-02-10'),
    { env, now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(rNoArr.status, 200);
  assert.equal(rNoArr.headers.get('Cache-Control'), 'no-store');
  const jNoArr = await rNoArr.json();
  assert.equal(jNoArr.depositAmountCents, 10000);
  assert.equal(jNoArr.totalCents, 10000);

  // 10 nights -> weekly_stay ($500)
  const r10 = await handleStayQuote(
    new Request('https://fake.local/stay-quote?checkoutMode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=2027-02-11'),
    { env, now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(r10.status, 200);
  assert.equal((await r10.json()).depositAmountCents, 50000);

  // >90 nights (95 nights) -> refused under Round 5A Item 13 (400 invalid_nights); 30 nights -> monthly_stay ($1,000)
  const r95 = await handleStayQuote(
    new Request('https://fake.local/stay-quote?mode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=2027-05-07'),
    { env, now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(r95.status, 400);
  assert.equal((await r95.json()).code, 'invalid_nights');
  const r30 = await handleStayQuote(
    new Request('https://fake.local/stay-quote?mode=security_deposit_only&propertyId=603326&arrival=2027-02-01&departure=2027-03-03'),
    { env, now, fetchImpl, bypassRateLimit: true }
  );
  assert.equal(r30.status, 200);
  const j30 = await r30.json();
  assert.equal(j30.nights, 30);
  assert.equal(j30.depositAmountCents, 100000);
});

test('Finding 7b: deposit-only refuses missing or 1-cent-off expectedTotalCents on card and PayPal, and handles >90 nights explicitly', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const env = makeMarkerEnv();
  const db = createStrictFakeSupabase();
  const now = () => new Date('2026-12-27T06:00:00Z');
  let stripeCreates = 0;
  let paypalCreates = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('api.stripe.com/v1/payment_intents')) {
      stripeCreates += 1;
      return new Response(JSON.stringify({ id: 'pi_d7', client_secret: 'pi_d7_secret' }), { status: 200 });
    }
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.includes('/v2/checkout/orders')) {
      paypalCreates += 1;
      return new Response(JSON.stringify({ id: 'PP-D7', status: 'CREATED' }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  for (const channelSource of ['airbnb', 'vrbo', 'booking_com', 'lodgify']) {
    for (const badExpected of [undefined, 9000, 9999, 10001]) {
      const cpiBody = {
        mode: 'security_deposit_only',
        propertyId: '603326',
        channelSource,
        lodgifyReservationId: 'RES-777',
        departure: '2027-02-10',
        guestName: 'Pat Guest',
        guestEmail: 'pat@example.invalid',
        ...(badExpected !== undefined ? { expectedTotalCents: badExpected } : {})
      };
      const rCard = await handleCreatePaymentIntent(
        new Request('https://fake.local/cpi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cpiBody) }),
        { env, now, fetchImpl }
      );
      assert.equal(rCard.status, 409, `card deposit-only ${channelSource} expected=${badExpected} must return 409`);

      const rPp = await handlePaypalCreateOrder(
        new Request('https://fake.local/pp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cpiBody) }),
        { env, now, fetchImpl }
      );
      assert.equal(rPp.status, 409, `paypal deposit-only ${channelSource} expected=${badExpected} must return 409`);
    }
  }
  assert.equal(stripeCreates, 0);
  assert.equal(paypalCreates, 0);

  // >90 nights deposit-only (95 nights) refused under Round 5A Item 13 (400 invalid_nights);
  // 30 nights deposit-only rejects $100 with 409 (real tier is $1,000)
  const rCard95 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '603326',
        channelSource: 'airbnb',
        lodgifyReservationId: 'RES-95',
        arrival: '2027-02-01',
        departure: '2027-05-07',
        expectedTotalCents: 10000,
        guestName: 'Pat Guest',
        guestEmail: 'pat@example.invalid'
      })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rCard95.status, 400, '95-night deposit-only must be refused (max 90 nights)');
  const rCard30 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '603326',
        channelSource: 'airbnb',
        lodgifyReservationId: 'RES-30',
        arrival: '2027-02-01',
        departure: '2027-03-03',
        expectedTotalCents: 10000,
        guestName: 'Pat Guest',
        guestEmail: 'pat@example.invalid'
      })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rCard30.status, 409, '30-night deposit-only must reject $100 (real tier is $1,000)');
});

// ============================================================
// Findings 1, 9, 19: Stripe durable rows before secret, monotonic webhook, verified-only customers
// ============================================================

test('Finding 1a: missing DB config returns 503 with zero Stripe PI created', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const env = makeMarkerEnv({ SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
  let stripeCalls = 0;
  const res = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '603326',
        channelSource: 'airbnb',
        lodgifyReservationId: 'RES-1A',
        departure: '2027-02-10',
        expectedTotalCents: 10000
      })
    }),
    { env, now: () => new Date('2026-12-27T06:00:00Z'), fetchImpl: async () => { stripeCalls += 1; return new Response('{}'); } }
  );
  assert.equal(res.status, 503);
  assert.equal(stripeCalls, 0);
});

test('Finding 1b: booking POST 500 or deposit POST 500 suppresses clientSecret and cancels Stripe PI', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');

  for (const failTable of ['ovr_bookings', 'ovr_security_deposits']) {
    const db = createStrictFakeSupabase({ failOnce: [{ method: 'POST', table: failTable, status: 500 }] });
    let canceled = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) {
        return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
      }
      if (u.includes('/v2/quote/')) {
        return new Response(JSON.stringify([{
          property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
          room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
        }]), { status: 200 });
      }
      if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: `pi_fail_${failTable}`, client_secret: 'pi_secret_must_not_leak' }), { status: 200 });
      }
      if (u.includes(`/v1/payment_intents/pi_fail_${failTable}/cancel`) && init?.method === 'POST') {
        canceled.push(u);
        return new Response(JSON.stringify({ id: `pi_fail_${failTable}`, status: 'canceled' }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const res = await handleCreatePaymentIntent(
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
          guestName: 'Pat Guest',
          guestEmail: 'pat@example.invalid'
        })
      }),
      { env, now, fetchImpl }
    );
    const txt = await res.text();
    assert.equal(res.status, 503, `expected 503 when ${failTable} POST fails, got ${res.status}`);
    assert.ok(!txt.includes('pi_secret_must_not_leak'), `clientSecret leaked on ${failTable} failure`);
    assert.equal(canceled.length, 1, `expected Stripe PI cancel on ${failTable} failure`);
  }
});

test('Finding 1c: webhook payment_intent.succeeded for known stay with missing booking row or missing deposit row returns retryable 5xx and does not record event', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [
        {
          deposit_ref: 'DEP-ORPHAN-1', property_id: '603326', guest_name: 'Pat Guest',
          guest_email: 'pat@example.invalid', deposit_amount_cents: 10000, deposit_status: 'pending',
          deposit_payment_intent_id: 'pi_orphan_stay'
        }
      ]
    }
  });
  const body = JSON.stringify({
    id: 'evt_orphan_1',
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: 'pi_orphan_stay', amount: 52094, amount_received: 52094, currency: 'usd',
        metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-MISSING-1' }
      }
    }
  });
  const ts = Math.floor(now().getTime() / 1000);
  const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${body}`).digest('hex');
  const res = await handleStripeWebhook(
    new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body }),
    { env, now, fetchImpl: async (url, init) => db.handleRequest(url, init) }
  );
  assert.ok(res.status >= 500, `expected retryable 5xx for missing stay row, got ${res.status}`);
  assert.equal(db.tables.ovr_payment_events.filter((e) => e.stripe_event_id === 'evt_orphan_1').length, 0);
});

test('Finding 9: late payment_failed never overwrites paid booking; late succeeded never overwrites refunded deposit', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-f9', booking_ref: 'OVR-F9', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Pat Guest', guest_email: 'pat@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
        deposit_amount_cents: 10000, deposit_status: 'refunded_full', refunded_amount_cents: 10000,
        stripe_payment_intent_id: 'pi_f9', payment_status: 'paid', lodgify_sync_status: 'synced', lodgify_booking_id: '910099'
      }],
      ovr_security_deposits: [{
        id: 'dep-f9', deposit_ref: 'DEP-F9', booking_id: 'bk-f9', booking_ref: 'OVR-F9',
        property_id: '603326', guest_name: 'Pat Guest', guest_email: 'pat@example.invalid',
        deposit_amount_cents: 10000, deposit_status: 'refunded_full', refunded_amount_cents: 10000,
        deposit_payment_intent_id: 'pi_f9'
      }]
    }
  });
  const sign = (payload) => {
    const ts = Math.floor(now().getTime() / 1000);
    const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${payload}`).digest('hex');
    return `t=${ts},v1=${mac}`;
  };
  const fetchImpl = async (url, init) => db.handleRequest(url, init);

  const failEvt = JSON.stringify({
    id: 'evt_f9_late_fail', type: 'payment_intent.payment_failed',
    data: { object: { id: 'pi_f9', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-F9' } } }
  });
  const rFail = await handleStripeWebhook(
    new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(failEvt) }, body: failEvt }),
    { env, now, fetchImpl }
  );
  assert.equal(rFail.status, 200);
  assert.equal(db.tables.ovr_bookings[0].payment_status, 'paid', 'late payment_failed must NOT downgrade paid booking');

  const succEvt = JSON.stringify({
    id: 'evt_f9_late_succ', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_f9', amount: 52094, amount_received: 52094, currency: 'usd', latest_charge: 'ch_f9', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-F9' } } }
  });
  const rSucc = await handleStripeWebhook(
    new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(succEvt) }, body: succEvt }),
    { env, now, fetchImpl }
  );
  assert.equal(rSucc.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full', 'late succeeded must NOT overwrite refunded_full deposit');
  assert.equal(db.tables.ovr_bookings[0].deposit_status, 'refunded_full', 'late succeeded must NOT overwrite refunded_full booking deposit_status');
});

test('Finding 19: unsigned guest with saveCard=true never looks up Stripe customer by email or receives customer session', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const env = makeMarkerEnv();
  const db = createStrictFakeSupabase();
  let customerLookupCalled = false;
  let customerSessionCalled = false;
  let piBody = '';
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/customers')) {
      customerLookupCalled = true;
      return new Response(JSON.stringify({ data: [{ id: 'cus_victim_99' }] }), { status: 200 });
    }
    if (u.includes('/v1/customer_sessions')) {
      customerSessionCalled = true;
      return new Response(JSON.stringify({ client_secret: 'cs_victim_secret' }), { status: 200 });
    }
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      piBody = String(init.body || '');
      return new Response(JSON.stringify({ id: 'pi_f19', client_secret: 'pi_f19_secret' }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const res = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'security_deposit_only',
        propertyId: '603326',
        channelSource: 'airbnb',
        lodgifyReservationId: 'RES-F19',
        departure: '2027-02-10',
        expectedTotalCents: 10000,
        saveCard: true,
        guestName: 'Anon Guest',
        guestEmail: 'victim@example.invalid'
      })
    }),
    { env, now: () => new Date('2026-12-27T06:00:00Z'), fetchImpl }
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(customerLookupCalled, false, 'unsigned guest must NEVER trigger Stripe customer lookup by email');
  assert.equal(customerSessionCalled, false, 'unsigned guest must NEVER receive customer_sessions');
  assert.equal(json.customerSessionClientSecret, null);
  assert.ok(!piBody.includes('cus_victim_99'));
});

// ============================================================
// Findings 2, 8, 13: PayPal server-derived refs, pre-capture pending rows, strict COMPLETED capture, lossless recovery
// ============================================================

test('Finding 2a: PayPal ignores colliding client bookingRef and persists pending row + op:paypal before returning orderId', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-other-user', booking_ref: 'OVR-COLLIDE-99', property_id: '603326',
        // Non-overlapping dates so Item 3a local overlap guard allows testing booking_ref collision isolation.
        arrival: '2027-03-01', departure: '2027-03-04', nights: 3, guests: 2,
        guest_name: 'Other Guest', guest_email: 'other@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
        payment_status: 'paid'
      }]
    }
  });
  const ppOrders = new Map();
  let ppCapCount = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/v2/quote/')) {
      return new Response(JSON.stringify([{
        property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
        room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
      }]), { status: 200 });
    }
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-F2-ORDER-FULL-123456', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      ppOrders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F2-ORDER-FULL-123456') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(ppOrders.get('PP-F2-ORDER-FULL-123456')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F2-ORDER-FULL-123456/capture') && init?.method === 'POST') {
      ppCapCount += 1;
      const ord = ppOrders.get('PP-F2-ORDER-FULL-123456');
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-F2-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }];
      ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat@example.invalid' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') return new Response(JSON.stringify({ id: 920001 }), { status: 201 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const cRes = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        guests: 2, expectedTotalCents: 52094, bookingRef: 'OVR-COLLIDE-99'
      })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(cRes.status, 200);
  const { orderId } = await cRes.json();
  const pendingRow = db.tables.ovr_bookings.find((b) => b.paypal_order_id === orderId);
  assert.ok(pendingRow, 'pending booking row MUST be saved before returning orderId');
  assert.equal(pendingRow.payment_status, 'pending_payment');
  assert.notEqual(pendingRow.booking_ref, 'OVR-COLLIDE-99');
  assert.equal(pendingRow.lodging_subtotal_cents, 37500);
  assert.equal(pendingRow.estimated_tax_cents, 4594);

  const capRes = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        guests: 2, bookingRef: 'OVR-COLLIDE-99', guestName: 'Pat Guest', guestEmail: 'pat@example.invalid'
      })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(capRes.status, 200);
  assert.equal(ppCapCount, 1);
  const paidRow = db.tables.ovr_bookings.find((b) => b.paypal_order_id === orderId);
  assert.equal(paidRow.payment_status, 'paid');
  assert.notEqual(paidRow.booking_ref, 'OVR-COLLIDE-99');
});

test('Finding 8: PayPal COMPLETED order with PENDING capture or missing capture ID saves processing (202), zero Lodgify booking, then completes on re-query without second capture', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase();
  const ppOrders = new Map();
  let ppCapCount = 0;
  let lodgifyCreates = 0;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/v2/quote/')) {
      return new Response(JSON.stringify([{
        property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
        room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
      }]), { status: 200 });
    }
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-F8-PENDING-123456', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      ppOrders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F8-PENDING-123456') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(ppOrders.get('PP-F8-PENDING-123456')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F8-PENDING-123456/capture') && init?.method === 'POST') {
      ppCapCount += 1;
      const ord = ppOrders.get('PP-F8-PENDING-123456');
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-F8-1', status: 'PENDING', amount: { currency_code: 'USD', value: '520.94' } }];
      ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat@example.com' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') {
      lodgifyCreates += 1;
      return new Response(JSON.stringify({ id: 920008 }), { status: 201 });
    }
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const cRes = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(cRes.status, 200);
  const { orderId } = await cRes.json();

  // First capture returns PENDING capture
  const rPending = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rPending.status, 202, 'PENDING capture must return 202 processing');
  const pendingJson = await rPending.json();
  assert.equal(pendingJson.status, 'processing');
  assert.match(pendingJson.message || '', /do not pay again/i);
  assert.equal(lodgifyCreates, 0, 'PENDING capture must NOT create a Lodgify booking');
  assert.equal(db.tables.ovr_bookings[0].payment_status, 'processing');

  // Now PayPal settles the capture
  ppOrders.get(orderId).purchase_units[0].payments.captures[0].status = 'COMPLETED';
  const rDone = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rDone.status, 200);
  assert.equal(ppCapCount, 1, 're-query must NOT call /capture a second time');
  assert.equal(lodgifyCreates, 1);
  assert.equal(db.tables.ovr_bookings[0].payment_status, 'paid');
});

test('Finding 13: paid PayPal retry after transient PATCH failure preserves exact $375 lodging + $45.94 tax breakdown without repricing', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({ failOnce: [{ method: 'PATCH', table: 'ovr_bookings', status: 500 }] });
  const ppOrders = new Map();
  let ppCapCount = 0;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/v2/quote/')) {
      return new Response(JSON.stringify([{
        property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
        room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
      }]), { status: 200 });
    }
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-F13-RECOVER-123456', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      ppOrders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F13-RECOVER-123456') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(ppOrders.get('PP-F13-RECOVER-123456')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F13-RECOVER-123456/capture') && init?.method === 'POST') {
      ppCapCount += 1;
      const ord = ppOrders.get('PP-F13-RECOVER-123456');
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-F13-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '520.94' } }];
      ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'pat@example.invalid' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') return new Response(JSON.stringify({ id: 920013 }), { status: 201 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const cRes = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094 })
    }),
    { env, now, fetchImpl }
  );
  const { orderId } = await cRes.json();

  const r1 = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  // Round 5A Item 1: post-capture PATCH failure returns 202 (confirming payment, don't pay again) for retry.
  assert.equal(r1.status, 202, 'first capture PATCH failure must return 202 for retry');

  const r2 = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(r2.status, 200);
  assert.equal(ppCapCount, 1);
  const b = db.tables.ovr_bookings[0];
  assert.equal(b.lodging_subtotal_cents, 37500, 'recovery must preserve $375.00 lodging subtotal');
  assert.equal(b.estimated_tax_cents, 4594, 'recovery must preserve $45.94 tax');
  assert.equal(b.deposit_amount_cents, 10000);
  assert.equal(b.total_cents, 52094);
});

// ============================================================
// Finding 3: Atomic single-booking Lodgify sync under concurrency, partial confirm, ID save failure, crash recovery
// ============================================================

function createAsyncBarrier(count) {
  let arrived = 0;
  let release;
  const gate = new Promise((res) => { release = res; });
  return async () => {
    arrived += 1;
    if (arrived >= count) release();
    await gate;
  };
}

test('Finding 3a (CONCURRENT): two overlapping Stripe webhook deliveries create EXACTLY ONE Lodgify booking', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-f3a', booking_ref: 'OVR-F3A', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Pat Guest', guest_email: 'pat@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
        deposit_amount_cents: 10000, deposit_status: 'pending', stripe_payment_intent_id: 'pi_f3a', payment_status: 'pending_payment'
      }],
      ovr_security_deposits: [{
        id: 'dep-f3a', deposit_ref: 'DEP-F3A', booking_id: 'bk-f3a', booking_ref: 'OVR-F3A',
        property_id: '603326', guest_name: 'Pat Guest', guest_email: 'pat@example.com',
        deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_f3a'
      }]
    }
  });
  const barrier = createAsyncBarrier(2);
  let lodgifyCreates = 0;
  let passedBarrier = false;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) {
      if (u.includes('/rest/v1/ovr_payment_events') && (!init?.method || init.method === 'GET') && !passedBarrier) {
        await barrier();
        passedBarrier = true;
      }
      return db.handleRequest(url, init);
    }
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') {
      lodgifyCreates += 1;
      await new Promise((r) => setTimeout(r, 10));
      return new Response(JSON.stringify({ id: 930001 }), { status: 201 });
    }
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const body = JSON.stringify({
    id: 'evt_f3a_race', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_f3a', amount: 52094, amount_received: 52094, currency: 'usd', latest_charge: 'ch_f3a', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-F3A' } } }
  });
  const ts = Math.floor(now().getTime() / 1000);
  const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${body}`).digest('hex');
  const makeReq = () => new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body });

  const [r1, r2] = await Promise.all([
    handleStripeWebhook(makeReq(), { env, now, fetchImpl }),
    handleStripeWebhook(makeReq(), { env, now, fetchImpl })
  ]);
  assert.equal(lodgifyCreates, 1, 'concurrent deliveries MUST produce EXACTLY ONE Lodgify create');
  assert.ok([r1.status, r2.status].includes(200), 'at least one concurrent delivery must succeed 200');
  assert.equal(db.tables.ovr_bookings[0].lodgify_sync_status, 'synced');
});

test('Finding 3b: create OK + confirm 503 saves ID immediately, returns retryable 503, and retry confirms SAME ID without second POST', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-f3b', booking_ref: 'OVR-F3B', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Pat Guest', guest_email: 'pat@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
        deposit_amount_cents: 10000, deposit_status: 'pending', stripe_payment_intent_id: 'pi_f3b', payment_status: 'pending_payment'
      }],
      ovr_security_deposits: [{
        id: 'dep-f3b', deposit_ref: 'DEP-F3B', booking_id: 'bk-f3b', booking_ref: 'OVR-F3B',
        property_id: '603326', guest_name: 'Pat Guest', guest_email: 'pat@example.com',
        deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_f3b'
      }]
    }
  });
  let lodgifyCreates = 0;
  let confirmAttempts = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') {
      lodgifyCreates += 1;
      return new Response(JSON.stringify({ id: 930002 }), { status: 201 });
    }
    if (u.endsWith('/930002/book') && init?.method === 'PUT') {
      confirmAttempts += 1;
      if (confirmAttempts === 1) return new Response('temp error', { status: 503 });
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const body = JSON.stringify({
    id: 'evt_f3b', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_f3b', amount: 52094, amount_received: 52094, currency: 'usd', latest_charge: 'ch_f3b', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-F3B' } } }
  });
  const ts = Math.floor(now().getTime() / 1000);
  const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${body}`).digest('hex');
  const makeReq = () => new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body });

  const r1 = await handleStripeWebhook(makeReq(), { env, now, fetchImpl });
  assert.ok(r1.status >= 500, 'partial confirm 503 must return retryable 5xx');
  assert.equal(db.tables.ovr_bookings[0].lodgify_booking_id, '930002', 'ID must be saved immediately after create');
  assert.equal(db.tables.ovr_payment_events.filter((e) => e.stripe_event_id === 'evt_f3b').length, 0, 'event must NOT be marked done on partial confirm');

  const r2 = await handleStripeWebhook(makeReq(), { env, now, fetchImpl });
  assert.equal(r2.status, 200);
  assert.equal(lodgifyCreates, 1, 'retry MUST NOT call create a second time');
  assert.equal(confirmAttempts, 2, 'retry MUST confirm the saved ID');
  assert.equal(db.tables.ovr_bookings[0].lodgify_sync_status, 'synced');
});

test('Finding 3c: stale crashed op_lodgify:creating reconciles via lookup or parks needs_review without double POST', async () => {
  const { syncPaidBookingToLodgify } = await import('../supabase/functions/_shared/lodgify.ts');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-f3c', booking_ref: 'OVR-F3C', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Pat Guest', guest_email: 'pat@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
        deposit_amount_cents: 10000, payment_status: 'paid', lodgify_sync_status: 'pending'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:lodgify:OVR-F3C',
        event_type: 'op_lodgify:creating',
        payload_summary: { booking_ref: 'OVR-F3C', state: 'op_lodgify:creating', updated_at: '2026-12-27T05:00:00Z' },
        received_at: '2026-12-27T05:00:00Z'
      }]
    }
  });
  let lodgifyCreates = 0;
  const recover = (nowMs, unavailable) => syncPaidBookingToLodgify(
    SUPABASE_URL,
    { apikey: 'k', Authorization: 'Bearer k', 'Content-Type': 'application/json' },
    db.tables.ovr_bookings[0],
    'Stripe',
    'fake-key',
    async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/reservation/booking') && (!init?.method || init.method === 'GET')) {
        return unavailable ? new Response('unavailable', { status: 503 }) : Response.json([]);
      }
      if (u.includes('/v1/reservation/booking') && init?.method === 'POST') {
        lodgifyCreates += 1;
        return new Response(JSON.stringify({ id: 930099 }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
    { nowMs }
  );
  const interim = await recover(Date.parse('2026-12-27T06:00:00Z'), true);
  assert.equal(interim.retryable, true);
  assert.equal(db.tables.ovr_bookings[0].lodgify_sync_status, 'pending');
  assert.equal(lodgifyCreates, 0);
  const res = await recover(Date.parse('2026-12-27T07:00:00Z'), false);
  assert.equal(lodgifyCreates, 0, 'stale crashed creating op MUST NEVER blindly re-POST');
  assert.equal(res.action, 'needs_review');
  assert.equal(db.tables.ovr_bookings[0].lodgify_sync_status, 'needs_review');
  assert.equal(db.tables.ovr_bookings[0].payment_status, 'paid');
});

// ============================================================
// Findings 10 & 11: Atomic points reserve/deduct/release & PayPal bound account
// ============================================================

test('Finding 10a (CONCURRENT): two overlapping Stripe webhooks with points deduct EXACTLY ONCE (deterministic ledger ID)', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{
        id: 'la-10a', oilgate_user_id: 'og-10a', guest_email: 'p10a@example.com', referral_code: 'REF10A', points_balance: 20000
      }],
      ovr_bookings: [{
        id: 'bk-10a', booking_ref: 'OVR-10A', oilgate_user_id: 'og-10a', property_id: '603326',
        arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2,
        guest_name: 'Pat Guest', guest_email: 'p10a@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594,
        points_redeemed: 10000, points_discount_cents: 500, total_cents: 51594,
        deposit_amount_cents: 10000, deposit_status: 'pending', stripe_payment_intent_id: 'pi_10a',
        payment_status: 'pending_payment', lodgify_sync_status: 'synced', lodgify_booking_id: '940001'
      }],
      ovr_security_deposits: [{
        id: 'dep-10a', deposit_ref: 'DEP-10A', booking_id: 'bk-10a', booking_ref: 'OVR-10A',
        property_id: '603326', guest_name: 'Pat Guest', guest_email: 'p10a@example.com',
        deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_10a'
      }]
    }
  });
  const barrier = createAsyncBarrier(2);
  let passed = false;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) {
      if (u.includes('/rest/v1/ovr_loyalty_ledger') && (!init?.method || init.method === 'GET') && !passed) {
        await barrier();
        passed = true;
      }
      return db.handleRequest(url, init);
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const body = JSON.stringify({
    id: 'evt_10a', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_10a', amount: 51594, amount_received: 51594, currency: 'usd', latest_charge: 'ch_10a', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-10A', oilgate_user_id: 'og-10a', points_redeemed: '10000', points_pending_deduction: 'true' } } }
  });
  const ts = Math.floor(now().getTime() / 1000);
  const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${body}`).digest('hex');
  const makeReq = () => new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body });

  await Promise.all([
    handleStripeWebhook(makeReq(), { env, now, fetchImpl }),
    handleStripeWebhook(makeReq(), { env, now, fetchImpl })
  ]);
  const redemptions = db.tables.ovr_loyalty_ledger.filter((r) => r.entry_type === 'redemption');
  assert.equal(redemptions.length, 1, 'must insert EXACTLY ONE redemption ledger row');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000, 'balance must drop from 20,000 to 10,000 ONCE');
});

test('Finding 10b: account PATCH failure after ledger insert finishes deduction ONCE on retry', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    failOnce: [{ method: 'PATCH', table: 'ovr_loyalty_accounts', status: 500 }],
    seed: {
      ovr_loyalty_accounts: [{
        id: 'la-10b', oilgate_user_id: 'og-10b', guest_email: 'p10b@example.com', referral_code: 'REF10B', points_balance: 20000
      }],
      ovr_bookings: [{
        id: 'bk-10b', booking_ref: 'OVR-10B', oilgate_user_id: 'og-10b', property_id: '603326',
        arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2,
        guest_name: 'Pat Guest', guest_email: 'p10b@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594,
        points_redeemed: 10000, points_discount_cents: 500, total_cents: 51594,
        deposit_amount_cents: 10000, deposit_status: 'pending', stripe_payment_intent_id: 'pi_10b',
        payment_status: 'pending_payment', lodgify_sync_status: 'synced', lodgify_booking_id: '940002'
      }],
      ovr_security_deposits: [{
        id: 'dep-10b', deposit_ref: 'DEP-10B', booking_id: 'bk-10b', booking_ref: 'OVR-10B',
        property_id: '603326', guest_name: 'Pat Guest', guest_email: 'p10b@example.com',
        deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_10b'
      }]
    }
  });
  const body = JSON.stringify({
    id: 'evt_10b', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_10b', amount: 51594, amount_received: 51594, currency: 'usd', latest_charge: 'ch_10b', metadata: { checkout_mode: 'stay_with_deposit', booking_ref: 'OVR-10B', oilgate_user_id: 'og-10b', points_redeemed: '10000', points_pending_deduction: 'true' } } }
  });
  const ts = Math.floor(now().getTime() / 1000);
  const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${body}`).digest('hex');
  const makeReq = () => new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body });
  const fetchImpl = async (url, init) => db.handleRequest(url, init);

  const r1 = await handleStripeWebhook(makeReq(), { env, now, fetchImpl });
  assert.ok(r1.status >= 500, 'failed balance PATCH must return retryable 5xx');

  const r2 = await handleStripeWebhook(makeReq(), { env, now, fetchImpl });
  assert.equal(r2.status, 200);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000, 'retry must finish balance deduction to 10,000');
  assert.equal(db.tables.ovr_loyalty_ledger.filter((r) => r.entry_type === 'redemption').length, 1);
});

test('Finding 11: PayPal binds verified OG-ID account, rejects sessionless pre-capture, and finishes post-capture retry using stored owner', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{
        id: 'la-11', oilgate_user_id: 'og-user-11', guest_email: 'owner11@example.com', referral_code: 'REF11', points_balance: 20000
      }]
    }
  });
  const ppOrders = new Map();
  let ppCapCount = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('qapbcjvcslablonfpuyd.supabase.co/auth/v1/user')) {
      const auth = new Headers(init?.headers || {}).get('authorization') || '';
      if (auth === 'Bearer tok-11') return new Response(JSON.stringify({ id: 'og-user-11', email: 'owner11@example.com' }), { status: 200 });
      if (auth === 'Bearer tok-other') return new Response(JSON.stringify({ id: 'og-other', email: 'other@example.com' }), { status: 200 });
      return new Response('{}', { status: 401 });
    }
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP-F11-BOUND-123456', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      ppOrders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F11-BOUND-123456') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(ppOrders.get('PP-F11-BOUND-123456')), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP-F11-BOUND-123456/capture') && init?.method === 'POST') {
      ppCapCount += 1;
      const ord = ppOrders.get('PP-F11-BOUND-123456');
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: 'CAP-F11-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '515.94' } }];
      ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'different-payer@example.com' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') return new Response(JSON.stringify({ id: 940011 }), { status: 201 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const cRes = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-11' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 10000, expectedTotalCents: 51594 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(cRes.status, 200);
  const { orderId } = await cRes.json();

  // Attempt capture with NO session -> MUST be rejected BEFORE capture!
  const rNoAuth = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.ok(rNoAuth.status === 401 || rNoAuth.status === 403, `sessionless pre-capture must be refused, got ${rNoAuth.status}`);
  assert.equal(ppCapCount, 0);

  // Attempt capture with WRONG user -> MUST be rejected BEFORE capture!
  const rWrong = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-other' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rWrong.status, 403);
  assert.equal(ppCapCount, 0);

  // Legitimate owner captures
  const rOk = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-11' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rOk.status, 200);
  assert.equal(ppCapCount, 1);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000);

  // Post-capture retry with NO session still completes cleanly using stored owner ONLY
  const rRetry = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(rRetry.status, 200);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000);
  assert.equal(db.tables.ovr_bookings[0].oilgate_user_id, 'og-user-11');
});

test('Finding 10c: two unpaid Card checkouts cannot both spend 10,000 points; canceling first releases points back', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const cryptoMod = await import('node:crypto');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{
        id: 'la-10c', oilgate_user_id: 'og-10c', guest_email: 'p10c@example.com', referral_code: 'REF10C', points_balance: 10000
      }]
    }
  });
  let piSeq = 1;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('qapbcjvcslablonfpuyd.supabase.co/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'og-10c', email: 'p10c@example.com' }), { status: 200 });
    }
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u.endsWith('/v1/payment_intents') && init?.method === 'POST') {
      const id = `pi_10c_${piSeq++}`;
      return new Response(JSON.stringify({ id, client_secret: `${id}_secret` }), { status: 200 });
    }
    if (u.includes('/cancel') && init?.method === 'POST') return new Response(JSON.stringify({ status: 'canceled' }), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  };

  // First card checkout reserves all 10,000 pts -> balance becomes 0
  const r1 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-10c' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 10000, expectedTotalCents: 51594 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0, 'card intent creation must reserve points immediately');

  // Second card checkout trying to redeem 10,000 pts sees 0 available -> refused or no discount!
  const r2 = await handleCreatePaymentIntent(
    new Request('https://fake.local/cpi', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-10c' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 10000, expectedTotalCents: 51594 })
    }),
    { env, now, fetchImpl }
  );
  assert.equal(r2.status, 409, 'second unpaid card checkout MUST NOT reuse reserved points');

  // Cancel first intent via webhook -> releases 10,000 pts back!
  const cancelBody = JSON.stringify({
    id: 'evt_10c_cancel', type: 'payment_intent.canceled',
    data: { object: { id: j1.paymentIntentId, metadata: { booking_ref: j1.bookingRef, oilgate_user_id: 'og-10c' } } }
  });
  const ts = Math.floor(now().getTime() / 1000);
  const mac = cryptoMod.createHmac('sha256', 'whsec_fake_r3').update(`${ts}.${cancelBody}`).digest('hex');
  const rw = await handleStripeWebhook(
    new Request('https://fake.local/sw', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body: cancelBody }),
    { env, now, fetchImpl }
  );
  assert.equal(rw.status, 200);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000, 'canceling first intent must release points back');
});

test('Finding 10d: two unpaid PayPal checkouts for 10,000 pts refuse second BEFORE capture', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{
        id: 'la-10d', oilgate_user_id: 'og-10d', guest_email: 'p10d@example.com', referral_code: 'REF10D', points_balance: 10000
      }]
    }
  });
  const ppOrders = new Map();
  let ppSeq = 1;
  let ppCapCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('qapbcjvcslablonfpuyd.supabase.co/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'og-10d', email: 'p10d@example.com' }), { status: 200 });
    }
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: `PP-10D-ORD-${ppSeq++}`, status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      ppOrders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    const getM = /\/v2\/checkout\/orders\/([^/]+)$/.exec(u);
    if (getM && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(ppOrders.get(decodeURIComponent(getM[1]))), { status: 200 });
    }
    const capM = /\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(u);
    if (capM && init?.method === 'POST') {
      ppCapCalls += 1;
      const ord = ppOrders.get(decodeURIComponent(capM[1]));
      ord.status = 'COMPLETED';
      ord.purchase_units[0].payments.captures = [{ id: `CAP-10D-${ppCapCalls}`, status: 'COMPLETED', amount: { currency_code: 'USD', value: '515.94' } }];
      ord.payer = { name: { given_name: 'Pat', surname: 'Guest' }, email_address: 'p10d@example.com' };
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v1/reservation/booking') && init?.method === 'POST') return new Response(JSON.stringify({ id: 940010 + ppCapCalls }), { status: 201 });
    if (u.endsWith('/book')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const c1 = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-10d' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 10000, expectedTotalCents: 51594 })
    }), { env, now, fetchImpl }
  );
  const c2 = await handlePaypalCreateOrder(
    new Request('https://fake.local/pp-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-10d' },
      body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, redeemPoints: 10000, expectedTotalCents: 51594 })
    }), { env, now, fetchImpl }
  );
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  const o1 = (await c1.json()).orderId;
  const o2 = (await c2.json()).orderId;

  const cap1 = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-10d' },
      body: JSON.stringify({ orderId: o1, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }), { env, now, fetchImpl }
  );
  assert.equal(cap1.status, 200);
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 0);

  const cap2 = await handlePaypalCaptureOrder(
    new Request('https://fake.local/pp-cap', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-10d' },
      body: JSON.stringify({ orderId: o2, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
    }), { env, now, fetchImpl }
  );
  assert.equal(cap2.status, 409, 'second PayPal order MUST be refused BEFORE capture when points are gone');
  assert.equal(ppCapCalls, 1, 'PayPal must NOT capture the second order');
});

// ============================================================
// Findings 4, 5, 12, 14: Serialized Deposit Refund Engine, Paginated/Fail-Closed
// Provider History, Per-Refund-ID Ledger, and PayPal/Linked Booking Sync
// ============================================================

async function signFakeStripeWebhook(payload, secret, nowMs) {
  const ts = Math.floor(nowMs / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${payload}`));
  const hex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${ts},v1=${hex}`;
}

test('Finding 4a (CONCURRENT): simultaneous $60 and $70 claims on $100 deposit never exceed $100 (Stripe & PayPal)', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const envMap = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'srv_fake',
    OVR_ADMIN_CLAIM_TOKEN: 'adm_fake',
    STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_MODE: 'test',
    PAYPAL_CLIENT_ID: 'pp_id',
    PAYPAL_CLIENT_SECRET: 'pp_sec',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com'
  };
  const env = (k) => envMap[k];

  // --- STRIPE ---
  const sDb = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-4a-stripe', deposit_ref: 'OVR-DEP-4AS', property_id: '603326',
        guest_name: 'Fake Guest', guest_email: 'f4as@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage check',
        deposit_payment_intent_id: 'pi_4as', deposit_charge_id: 'ch_4as'
      }]
    }
  });
  let stripeRefundTotal = 0;
  let stripePostCount = 0;
  const stripeRefunds = [];
  const sBarrier = createAsyncBarrier(2);
  let sReadCount = 0;
  const sFetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) {
      // Hold both initial lookup reads at the barrier so both start with refunded=0.
      if (u.pathname.endsWith('/ovr_security_deposits') && (!init?.method || init.method === 'GET') && sReadCount < 2) {
        sReadCount += 1;
        const r = sDb.handleRequest(url, init);
        await sBarrier();
        return r;
      }
      return sDb.handleRequest(url, init);
    }
    if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/refunds' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ object: 'list', has_more: false, data: stripeRefunds }), { status: 200 });
    }
    if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/refunds' && init?.method === 'POST') {
      const f = new URLSearchParams(String(init.body || ''));
      const amt = Number(f.get('amount'));
      stripeRefundTotal += amt;
      stripePostCount += 1;
      const obj = { id: `re_4as_${stripePostCount}`, status: 'succeeded', amount: amt, payment_intent: 'pi_4as', charge: 'ch_4as', metadata: { deposit_id: 'dep-4a-stripe', purpose: 'damage_claim_resolution_refund' } };
      stripeRefunds.push(obj);
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify(obj), { status: 200 });
    }
    throw new Error(`Unexpected Stripe fetch: ${init?.method || 'GET'} ${u}`);
  };
  const [sr1, sr2] = await Promise.all([
    handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm_fake' },
      body: JSON.stringify({ depositId: 'dep-4a-stripe', action: 'resolve_partial_refund', refundAmountCents: 6000, idempotencyKey: 'claim-s-60' })
    }), { env, now, fetchImpl: sFetch }),
    handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm_fake' },
      body: JSON.stringify({ depositId: 'dep-4a-stripe', action: 'resolve_partial_refund', refundAmountCents: 7000, idempotencyKey: 'claim-s-70' })
    }), { env, now, fetchImpl: sFetch })
  ]);
  assert.ok(stripeRefundTotal <= 10000, `Stripe concurrent refund total ${stripeRefundTotal} exceeded $100!`);
  assert.equal(stripePostCount, 1, `Expected exactly 1 Stripe refund post, got ${stripePostCount} (statuses: ${sr1.status}, ${sr2.status})`);

  // --- PAYPAL ---
  const pDb = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-4a-pp', deposit_ref: 'OVR-DEP-4AP', property_id: '603326',
        guest_name: 'Fake Guest', guest_email: 'f4ap@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage check',
        deposit_payment_intent_id: 'paypal-order:PP4AP', deposit_charge_id: 'paypal:CAP4AP'
      }]
    }
  });
  let ppRefundTotal = 0;
  let ppPostCount = 0;
  const ppRefunds = [];
  const pBarrier = createAsyncBarrier(2);
  let pReadCount = 0;
  const pFetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) {
      if (u.pathname.endsWith('/ovr_security_deposits') && (!init?.method || init.method === 'GET') && pReadCount < 2) {
        pReadCount += 1;
        const r = pDb.handleRequest(url, init);
        await pBarrier();
        return r;
      }
      return pDb.handleRequest(url, init);
    }
    if (u.pathname === '/v1/oauth2/token') return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.pathname === '/v2/payments/captures/CAP4AP' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        id: 'CAP4AP',
        status: ppRefundTotal === 0 ? 'COMPLETED' : (ppRefundTotal >= 10000 ? 'REFUNDED' : 'PARTIALLY_REFUNDED'),
        amount: { currency_code: 'USD', value: '100.00' },
        refunds: ppRefunds
      }), { status: 200 });
    }
    if (u.pathname === '/v2/payments/captures/CAP4AP/refund' && init?.method === 'POST') {
      const b = JSON.parse(String(init.body || '{}'));
      const cents = Math.round(Number(b.amount?.value || 0) * 100);
      ppRefundTotal += cents;
      ppPostCount += 1;
      const obj = { id: `PPREF_4AP_${ppPostCount}`, status: 'COMPLETED', amount: b.amount };
      ppRefunds.push(obj);
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify(obj), { status: 201 });
    }
    throw new Error(`Unexpected PayPal fetch: ${init?.method || 'GET'} ${u}`);
  };
  const [pr1, pr2] = await Promise.all([
    handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm_fake' },
      body: JSON.stringify({ depositId: 'dep-4a-pp', action: 'resolve_partial_refund', refundAmountCents: 6000, idempotencyKey: 'claim-p-60' })
    }), { env, now, fetchImpl: pFetch }),
    handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm_fake' },
      body: JSON.stringify({ depositId: 'dep-4a-pp', action: 'resolve_partial_refund', refundAmountCents: 7000, idempotencyKey: 'claim-p-70' })
    }), { env, now, fetchImpl: pFetch })
  ]);
  assert.ok(ppRefundTotal <= 10000, `PayPal concurrent refund total ${ppRefundTotal} exceeded $100!`);
  assert.equal(ppPostCount, 1, `Expected exactly 1 PayPal refund post, got ${ppPostCount} (statuses: ${pr1.status}, ${pr2.status})`);
});

test('Finding 4b: sequential replay of identical $30 claim uses same op and issues ZERO second refund', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test' }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-4b', deposit_ref: 'OVR-DEP-4B', property_id: '603326',
        guest_name: 'Fake Guest', guest_email: 'f4b@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'stain', deposit_payment_intent_id: 'pi_4b', deposit_charge_id: 'ch_4b'
      }]
    }
  });
  let postCount = 0;
  const stripeRefunds = [];
  const idempKeys = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) return db.handleRequest(url, init);
    if (u.pathname === '/v1/refunds' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ object: 'list', has_more: false, data: stripeRefunds }), { status: 200 });
    }
    if (u.pathname === '/v1/refunds' && init?.method === 'POST') {
      postCount += 1;
      idempKeys.push(new Headers(init.headers).get('idempotency-key'));
      const f = new URLSearchParams(String(init.body || ''));
      const obj = { id: `re_4b_${postCount}`, status: 'succeeded', amount: Number(f.get('amount')), payment_intent: 'pi_4b', charge: 'ch_4b', metadata: { deposit_id: 'dep-4b', purpose: 'damage_claim_resolution_refund' } };
      stripeRefunds.push(obj);
      return new Response(JSON.stringify(obj), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const body = JSON.stringify({ depositId: 'dep-4b', action: 'resolve_partial_refund', refundAmountCents: 3000, idempotencyKey: 'claim-4b-same' });
  const r1 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' }, body }), { env, now, fetchImpl });
  const r2 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' }, body }), { env, now, fetchImpl });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(postCount, 1, 'identical claim replay must NOT issue a second Stripe refund');
  const j1 = await r1.json();
  const j2 = await r2.json();
  assert.equal(j2.refundId, j1.refundId);
  assert.equal(j2.idempotencyKey, j1.idempotencyKey);
  assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 3000);
});

test('Finding 4c (CONCURRENT): pause_claim_hold vs auto-refund-deposits serializes cleanly', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = () => new Date('2027-03-10T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm', OVR_CRON_SECRET: 'cron', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test' }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-4c', deposit_ref: 'OVR-DEP-4C', property_id: '603326',
        guest_name: 'Fake Guest', guest_email: 'f4c@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: false, auto_refund_at: '2027-03-09T12:00:00Z',
        deposit_payment_intent_id: 'pi_4c', deposit_charge_id: 'ch_4c'
      }]
    }
  });
  let stripePostCount = 0;
  const barrier = createAsyncBarrier(2);
  let depReads = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) {
      if (u.pathname.endsWith('/ovr_security_deposits') && (!init?.method || init.method === 'GET') && depReads < 2) {
        depReads += 1;
        const r = db.handleRequest(url, init);
        await barrier();
        return r;
      }
      return db.handleRequest(url, init);
    }
    if (u.pathname === '/v1/refunds' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ object: 'list', has_more: false, data: [] }), { status: 200 });
    }
    if (u.pathname === '/v1/refunds' && init?.method === 'POST') {
      stripePostCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ id: 're_4c_1', status: 'succeeded', amount: 10000, payment_intent: 'pi_4c', charge: 'ch_4c' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const [holdRes, autoRes] = await Promise.all([
    handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
      body: JSON.stringify({ depositId: 'dep-4c', action: 'pause_claim_hold', claimHoldReason: 'lamp broken' })
    }), { env, now, fetchImpl }),
    handleAutoRefundDeposits(new Request('https://fake.local/auto', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer cron' },
      body: JSON.stringify({})
    }), { env, now, fetchImpl })
  ]);

  const row = db.tables.ovr_security_deposits[0];
  // Either hold won (0 refunds, claim_hold=true) OR auto-refund won (1 refund, hold returned 409)
  assert.ok(stripePostCount <= 1);
  if (stripePostCount === 1) {
    assert.equal(holdRes.status, 409, 'pause_claim_hold must NOT return 200 when auto-refund already holds the lock');
    assert.equal(row.deposit_status, 'refunded_full');
  } else {
    assert.equal(holdRes.status, 200);
    assert.equal(row.claim_hold, true);
    assert.equal(autoRes.status >= 200, true);
  }
});

test('Finding 5a: Stripe refund list fails closed on 503/malformed and reads ALL pages via starting_after', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test' }[k]);

  for (const badCase of [
    { name: 'http_503', res: () => new Response('down', { status: 503 }) },
    { name: 'malformed_json', res: () => new Response('not-json', { status: 200 }) }
  ]) {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: `dep-5a-${badCase.name}`, deposit_ref: `OVR-DEP-5A-${badCase.name}`, property_id: '603326',
          guest_name: 'Fake', guest_email: 'f5a@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: true, claim_hold_reason: 'damage', deposit_payment_intent_id: 'pi_5a'
        }]
      }
    });
    let posted = 0;
    const fetchImpl = async (url, init) => {
      const u = new URL(String(url));
      if (u.origin === SUPABASE_URL) return db.handleRequest(url, init);
      if (u.pathname === '/v1/refunds' && (!init?.method || init.method === 'GET')) return badCase.res();
      if (u.pathname === '/v1/refunds' && init?.method === 'POST') { posted += 1; return new Response('{}', { status: 200 }); }
      throw new Error(`Unexpected: ${u}`);
    };
    const r = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
      body: JSON.stringify({ depositId: `dep-5a-${badCase.name}`, action: 'resolve_partial_refund', refundAmountCents: 10000 })
    }), { env, now, fetchImpl });
    assert.ok(r.status >= 500, `${badCase.name} must fail closed with 5xx, got ${r.status}`);
    assert.equal(posted, 0, `${badCase.name} must NEVER post a refund`);
  }

  // 2-page Stripe refund list: page 2 holds the $100 deposit refund
  const dbP = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-5a-page2', deposit_ref: 'OVR-DEP-5A-P2', property_id: '603326',
        guest_name: 'Fake', guest_email: 'f5ap2@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage', deposit_payment_intent_id: 'pi_5a_p2'
      }]
    }
  });
  let postedP2 = 0;
  let pagesFetched = 0;
  const fetchP2 = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) return dbP.handleRequest(url, init);
    if (u.pathname === '/v1/refunds' && (!init?.method || init.method === 'GET')) {
      pagesFetched += 1;
      const after = u.searchParams.get('starting_after');
      if (!after) {
        return new Response(JSON.stringify({
          object: 'list', has_more: true,
          data: [{ id: 're_page1_stay', status: 'succeeded', amount: 5000, payment_intent: 'pi_5a_p2', charge: 'ch_5a', metadata: { purpose: 'stay_refund' } }]
        }), { status: 200 });
      }
      assert.equal(after, 're_page1_stay');
      return new Response(JSON.stringify({
        object: 'list', has_more: false,
        data: [{ id: 're_page2_dep', status: 'succeeded', amount: 10000, payment_intent: 'pi_5a_p2', charge: 'ch_5a', metadata: { deposit_id: 'dep-5a-page2', purpose: 'damage_claim_resolution_refund' } }]
      }), { status: 200 });
    }
    if (u.pathname === '/v1/refunds' && init?.method === 'POST') { postedP2 += 1; return new Response('{}', { status: 200 }); }
    throw new Error(`Unexpected: ${u}`);
  };
  const rP2 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
    body: JSON.stringify({ depositId: 'dep-5a-page2', action: 'resolve_partial_refund', refundAmountCents: 10000 })
  }), { env, now, fetchImpl: fetchP2 });
  assert.equal(pagesFetched, 2, 'must fetch ALL Stripe refund pages');
  assert.equal(postedP2, 0, 'must NOT issue second refund when page 2 already holds $100 deposit refund');
  assert.equal(rP2.status, 200);
  const jP2 = await rP2.json();
  assert.equal(jP2.recordedExisting, true);
  assert.equal(jP2.refundId, 're_page2_dep');
});

test('Finding 5b: PayPal capture history fails closed on 503/malformed/missing-refunds and separates stay-only refunds', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm', PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 'sec', PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com' }[k]);

  for (const mode of ['http_503', 'malformed', 'refunded_without_entries']) {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: `dep-5b-${mode}`, deposit_ref: `OVR-DEP-5B-${mode}`, property_id: '603326',
          guest_name: 'Fake', guest_email: 'f5b@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: true, claim_hold_reason: 'damage',
          deposit_payment_intent_id: 'paypal-order:PP5B', deposit_charge_id: 'paypal:CAP5B'
        }]
      }
    });
    let posted = 0;
    const fetchImpl = async (url, init) => {
      const u = new URL(String(url));
      if (u.origin === SUPABASE_URL) return db.handleRequest(url, init);
      if (u.pathname === '/v1/oauth2/token') return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.pathname === '/v2/payments/captures/CAP5B') {
        if (mode === 'http_503') return new Response('err', { status: 503 });
        if (mode === 'malformed') return new Response('{bad', { status: 200 });
        return new Response(JSON.stringify({ id: 'CAP5B', status: 'REFUNDED', amount: { currency_code: 'USD', value: '100.00' } }), { status: 200 });
      }
      if (u.pathname === '/v2/checkout/orders/PP5B') {
        return new Response(JSON.stringify({ id: 'PP5B', status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'CAP5B', status: 'REFUNDED' }], refunds: [] } }] }), { status: 200 });
      }
      if (u.pathname.endsWith('/refund') && init?.method === 'POST') { posted += 1; return new Response('{}', { status: 201 }); }
      throw new Error(`Unexpected: ${u}`);
    };
    const r = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
      body: JSON.stringify({ depositId: `dep-5b-${mode}`, action: 'resolve_partial_refund', refundAmountCents: 10000 })
    }), { env, now, fetchImpl });
    assert.ok(r.status >= 500, `PayPal ${mode} must fail closed with 5xx, got ${r.status}`);
    assert.equal(posted, 0, `PayPal ${mode} must NEVER issue a refund`);
  }

  // Stay-only refund on combined PayPal order must NOT count against deposit cap
  const dbStay = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-5B-STAY', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'f5bs@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 51594,
        deposit_amount_cents: 10000, deposit_status: 'collected', payment_status: 'paid', paypal_order_id: 'PP5BSTAY'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-stay', deposit_ref: 'OVR-DEP-5B-STAY', booking_ref: 'OVR-5B-STAY', property_id: '603326',
        guest_name: 'Fake', guest_email: 'f5bs@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage',
        deposit_payment_intent_id: 'paypal-order:PP5BSTAY', deposit_charge_id: 'paypal:CAP5BSTAY'
      }]
    }
  });
  let ppAmt = 0;
  const fetchStay = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) return dbStay.handleRequest(url, init);
    if (u.pathname === '/v1/oauth2/token') return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.pathname === '/v2/payments/captures/CAP5BSTAY') {
      return new Response(JSON.stringify({
        id: 'CAP5BSTAY', status: 'PARTIALLY_REFUNDED',
        amount: { currency_code: 'USD', value: '515.94' },
        refunds: [{ id: 'PPREF_STAY', status: 'COMPLETED', amount: { currency_code: 'USD', value: '50.00' }, custom_id: 'purpose=stay_refund' }]
      }), { status: 200 });
    }
    if (u.pathname.endsWith('/refund') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      ppAmt = Math.round(Number(b.amount.value) * 100);
      return new Response(JSON.stringify({ id: 'PPREF_DEP', status: 'COMPLETED', amount: b.amount }), { status: 201 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const rStay = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
    body: JSON.stringify({ depositId: 'dep-5b-stay', action: 'resolve_partial_refund', refundAmountCents: 10000 })
  }), { env, now, fetchImpl: fetchStay });
  assert.equal(rStay.status, 200);
  assert.equal(ppAmt, 10000, 'stay-only PayPal refund must NOT reduce deposit cap');
});

test('Finding 12a: pending refund reserves cap without setting refunded_amount_cents or refunded_full', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test' }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-12a', deposit_ref: 'OVR-DEP-12A', property_id: '603326',
        guest_name: 'Fake', guest_email: 'f12a@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage', deposit_payment_intent_id: 'pi_12a', deposit_charge_id: 'ch_12a'
      }]
    }
  });
  const stripeRefunds = [];
  let posts = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) return db.handleRequest(url, init);
    if (u.pathname === '/v1/refunds' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ object: 'list', has_more: false, data: stripeRefunds }), { status: 200 });
    }
    if (u.pathname === '/v1/refunds' && init?.method === 'POST') {
      posts += 1;
      const f = new URLSearchParams(String(init.body));
      const obj = { id: 're_12a_pend', status: 'pending', amount: Number(f.get('amount')), payment_intent: 'pi_12a', charge: 'ch_12a', metadata: { deposit_id: 'dep-12a', purpose: 'damage_claim_resolution_refund' } };
      stripeRefunds.push(obj);
      return new Response(JSON.stringify(obj), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const r1 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
    body: JSON.stringify({ depositId: 'dep-12a', action: 'resolve_partial_refund', refundAmountCents: 6000, idempotencyKey: 'k-12a-1' })
  }), { env, now, fetchImpl });
  assert.equal(r1.status, 200);
  const dep = db.tables.ovr_security_deposits[0];
  assert.equal(dep.refunded_amount_cents, 0, 'pending refund must NOT increment settled refunded_amount_cents');
  assert.notEqual(dep.deposit_status, 'refunded_full');
  assert.notEqual(dep.deposit_status, 'refunded_partial');

  // Second claim for $50 MUST be refused because $60 pending already reserves cap ($40 left)
  const r2 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' },
    body: JSON.stringify({ depositId: 'dep-12a', action: 'resolve_partial_refund', refundAmountCents: 5000, idempotencyKey: 'k-12a-2' })
  }), { env, now, fetchImpl });
  assert.equal(r2.status, 400, 'pending $60 must reserve cap so $50 is refused');
  assert.equal(posts, 1);
});

test('Finding 12b: stripe-webhook out-of-order charge.refund.updated never lowers settled total from $100 to $30', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const nowMs = Date.parse('2027-03-01T12:00:00Z');
  const now = () => new Date(nowMs);
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', STRIPE_WEBHOOK_SECRET: 'whsec_12b', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test' }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-12B', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'f12b@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 51594,
        deposit_amount_cents: 10000, deposit_status: 'collected', payment_status: 'paid', stripe_payment_intent_id: 'pi_12b'
      }],
      ovr_security_deposits: [{
        id: 'dep-12b', deposit_ref: 'OVR-DEP-12B', booking_ref: 'OVR-12B', property_id: '603326',
        guest_name: 'Fake', guest_email: 'f12b@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        deposit_payment_intent_id: 'pi_12b', deposit_charge_id: 'ch_12b'
      }]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) return db.handleRequest(url, init);
    throw new Error(`Unexpected: ${u}`);
  };

  // Event 1: charge.refunded with $30 + $70 = $100 succeeded
  const ev1 = JSON.stringify({
    id: 'evt_12b_1', type: 'charge.refunded',
    data: { object: {
      id: 'ch_12b', payment_intent: 'pi_12b', amount: 51594, amount_refunded: 10000,
      refunds: { has_more: false, data: [
        { id: 're_12b_30', status: 'succeeded', amount: 3000, metadata: { deposit_id: 'dep-12b', purpose: 'damage_claim_resolution_refund' } },
        { id: 're_12b_70', status: 'succeeded', amount: 7000, metadata: { deposit_id: 'dep-12b', purpose: 'damage_claim_resolution_refund' } }
      ]}
    }}
  });
  const r1 = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signFakeStripeWebhook(ev1, 'whsec_12b', nowMs) }, body: ev1
  }), { env, now, fetchImpl });
  assert.equal(r1.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');

  // Event 2: older out-of-order charge.refund.updated for re_12b_30 ($30)
  const ev2 = JSON.stringify({
    id: 'evt_12b_2', type: 'charge.refund.updated',
    data: { object: {
      id: 're_12b_30', charge: 'ch_12b', payment_intent: 'pi_12b', status: 'succeeded', amount: 3000,
      metadata: { deposit_id: 'dep-12b', purpose: 'damage_claim_resolution_refund' }
    }}
  });
  const r2 = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signFakeStripeWebhook(ev2, 'whsec_12b', nowMs) }, body: ev2
  }), { env, now, fetchImpl });
  assert.equal(r2.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000, 'older charge.refund.updated must NEVER lower settled total');
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(db.tables.ovr_bookings[0].refunded_amount_cents, 10000);
});

test('Finding 14a: PayPal pause_claim_hold, release_claim_hold, retain, and refund update BOTH tables', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm', PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 'sec', PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com' }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-14A', property_id: '603326', arrival: '2027-02-01', departure: '2027-02-04',
        nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'f14a@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 51594,
        deposit_amount_cents: 10000, deposit_status: 'collected', payment_status: 'paid', paypal_order_id: 'PP14A'
      }],
      ovr_security_deposits: [{
        id: 'dep-14a', deposit_ref: 'OVR-DEP-14A', booking_ref: null, property_id: '603326',
        guest_name: 'Fake', guest_email: 'f14a@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        deposit_payment_intent_id: 'paypal-order:PP14A', deposit_charge_id: 'paypal:CAP14A'
      }]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === SUPABASE_URL) return db.handleRequest(url, init);
    if (u.pathname === '/v1/oauth2/token') return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.pathname === '/v2/payments/captures/CAP14A') {
      return new Response(JSON.stringify({ id: 'CAP14A', status: 'COMPLETED', amount: { currency_code: 'USD', value: '515.94' }, refunds: [] }), { status: 200 });
    }
    if (u.pathname.endsWith('/refund') && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'PPREF_14A', status: 'COMPLETED', amount: JSON.parse(String(init.body)).amount }), { status: 201 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const call = (payload) => handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' }, body: JSON.stringify(payload)
  }), { env, now, fetchImpl });

  assert.equal((await call({ depositId: 'dep-14a', action: 'pause_claim_hold', claimHoldReason: 'scratched door' })).status, 200);
  assert.equal(db.tables.ovr_bookings[0].claim_hold, true, 'PayPal pause_claim_hold MUST sync ovr_bookings');

  assert.equal((await call({ depositId: 'dep-14a', action: 'release_claim_hold' })).status, 200);
  assert.equal(db.tables.ovr_bookings[0].claim_hold, false, 'PayPal release_claim_hold MUST sync ovr_bookings');

  assert.equal((await call({ depositId: 'dep-14a', action: 'pause_claim_hold', claimHoldReason: 'broken table' })).status, 200);
  assert.equal((await call({ depositId: 'dep-14a', action: 'retain', claimHoldReason: 'table replacement' })).status, 200);
  assert.equal(db.tables.ovr_bookings[0].deposit_status, 'retained', 'PayPal retain MUST sync ovr_bookings');
});

test('Finding 14b: linked deposit matching 0 booking rows fails loudly; standalone deposit succeeds', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = () => new Date('2027-03-01T12:00:00Z');
  const env = (k) => ({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv', OVR_ADMIN_CLAIM_TOKEN: 'adm' }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [
        {
          id: 'dep-14b-linked', deposit_ref: 'OVR-DEP-14BL', booking_ref: 'OVR-MISSING', property_id: '603326',
          guest_name: 'Fake', guest_email: 'f14bl@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          deposit_payment_intent_id: 'pi_missing_bk'
        },
        {
          id: 'dep-14b-solo', deposit_ref: 'OVR-DEP-14BS', booking_ref: null, property_id: '603326',
          guest_name: 'Fake', guest_email: 'f14bs@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          deposit_payment_intent_id: 'pi_solo_dep'
        }
      ]
    }
  });
  const fetchImpl = async (url, init) => db.handleRequest(url, init);
  const call = (payload) => handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer adm' }, body: JSON.stringify(payload)
  }), { env, now, fetchImpl });

  const rLinked = await call({ depositId: 'dep-14b-linked', action: 'pause_claim_hold', claimHoldReason: 'test' });
  assert.ok(rLinked.status >= 400, `linked deposit with 0 matched bookings must fail loudly, got ${rLinked.status}`);

  const rSolo = await call({ depositId: 'dep-14b-solo', action: 'pause_claim_hold', claimHoldReason: 'test' });
  assert.equal(rSolo.status, 200, 'standalone deposit without linked booking must succeed');
});

// ============================================================
// Finding 15: Checkout Attempt Idempotency, Superseded PI Cancel, Intervening Availability
// ============================================================

test('Finding 15a (CONCURRENT): repeated same-cart checkout with same attemptKey returns SAME Stripe PI and PayPal order', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00Z');
  const env = (k) => ({
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv',
    STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test',
    LODGIFY_API_KEY: 'ldg_fake',
    PAYPAL_CLIENT_ID: 'pp_id', PAYPAL_CLIENT_SECRET: 'pp_sec',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'sign_secret_15a'
  }[k]);

  // --- STRIPE ---
  const sDb = createStrictFakeSupabase();
  let sCreateCount = 0;
  const sFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return sDb.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u === 'https://api.stripe.com/v1/payment_intents' && init?.method === 'POST') {
      sCreateCount += 1;
      const id = `pi_15a_${sCreateCount}`;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ id, client_secret: `${id}_secret`, amount: 52094, currency: 'usd', status: 'requires_payment_method' }), { status: 200 });
    }
    const piGet = /https:\/\/api\.stripe\.com\/v1\/payment_intents\/([^/?]+)$/.exec(u);
    if (piGet && (!init?.method || init.method === 'GET')) {
      const id = decodeURIComponent(piGet[1]);
      return new Response(JSON.stringify({ id, client_secret: `${id}_secret`, amount: 52094, currency: 'usd', status: 'requires_payment_method' }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe fetch: ${init?.method || 'GET'} ${u}`);
  };
  const sBody = JSON.stringify({
    checkoutMode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, expectedTotalCents: 52094, attemptKey: 'att-15a-stripe-cart1'
  });
  const sr1 = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: sBody }), { env, now, fetchImpl: sFetch });
  const sr2 = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: sBody }), { env, now, fetchImpl: sFetch });
  assert.equal(sr1.status, 200);
  assert.equal(sr2.status, 200);
  const sj1 = await sr1.json();
  const sj2 = await sr2.json();
  assert.equal(sCreateCount, 1, `Expected 1 Stripe PI create for same attemptKey, got ${sCreateCount}`);
  assert.equal(sj2.paymentIntentId, sj1.paymentIntentId);
  assert.equal(sDb.tables.ovr_bookings.length, 1);

  // --- PAYPAL ---
  const pDb = createStrictFakeSupabase();
  let pCreateCount = 0;
  const pOrders = new Map();
  const pFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return pDb.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      pCreateCount += 1;
      const ord = {
        id: `PP15A_${pCreateCount}`, status: 'CREATED',
        purchase_units: [{ amount: { currency_code: 'USD', value: '520.94' } }]
      };
      pOrders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    const ppGet = /\/v2\/checkout\/orders\/([^/?]+)$/.exec(u);
    if (ppGet && (!init?.method || init.method === 'GET')) {
      const ord = pOrders.get(decodeURIComponent(ppGet[1]));
      if (ord) return new Response(JSON.stringify(ord), { status: 200 });
      return new Response('{}', { status: 404 });
    }
    throw new Error(`Unexpected PayPal fetch: ${init?.method || 'GET'} ${u}`);
  };
  const pBody = JSON.stringify({
    mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, expectedTotalCents: 52094, attemptKey: 'att-15a-pp-cart1'
  });
  const pr1 = await handlePaypalCreateOrder(new Request('https://fake.local/pp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pBody }), { env, now, fetchImpl: pFetch });
  const pr2 = await handlePaypalCreateOrder(new Request('https://fake.local/pp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pBody }), { env, now, fetchImpl: pFetch });
  assert.equal(pr1.status, 200);
  assert.equal(pr2.status, 200);
  const pj1 = await pr1.json();
  const pj2 = await pr2.json();
  assert.equal(pCreateCount, 1, `Expected 1 PayPal order create for same attemptKey, got ${pCreateCount}`);
  assert.equal(pj2.orderId, pj1.orderId);
  assert.equal(pDb.tables.ovr_bookings.length, 1);
});

test('Finding 15b: changed cart cancels superseded uncaptured PI and releases its reserved points', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00Z');
  const env = (k) => ({
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv',
    STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test',
    LODGIFY_API_KEY: 'ldg_fake'
  }[k]);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ id: 'la-15b', oilgate_user_id: 'og-15b', guest_email: 'g15b@example.invalid', referral_code: 'REF15B', points_balance: 10000 }]
    }
  });
  let seq = 0;
  const canceledPis = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('qapbcjvcslablonfpuyd.supabase.co/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'og-15b', email: 'g15b@example.invalid' }), { status: 200 });
    }
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-04', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) {
      const dep = u.includes('2027-02-05') ? '2027-02-05' : '2027-02-04';
      const nights = dep === '2027-02-05' ? 4 : 3;
      const sub = nights * 125;
      const tax = Math.round(sub * 0.1225 * 100) / 100;
      return new Response(JSON.stringify([{
        property_id: 603326, date_arrival: '2027-02-01', date_departure: dep, currency_code: 'USD', amount_gross: sub + tax,
        room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: sub, prices: [{ amount: sub }] }, { type: 4, subtotal: tax, prices: [{ amount: tax }] }] }]
      }]), { status: 200 });
    }
    if (u === 'https://api.stripe.com/v1/payment_intents' && init?.method === 'POST') {
      seq += 1;
      const f = new URLSearchParams(String(init.body || ''));
      const id = `pi_15b_${seq}`;
      return new Response(JSON.stringify({ id, client_secret: `${id}_secret`, amount: Number(f.get('amount')), currency: 'usd', status: 'requires_payment_method' }), { status: 200 });
    }
    const piGet = /https:\/\/api\.stripe\.com\/v1\/payment_intents\/([^/?]+)$/.exec(u);
    if (piGet && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ id: decodeURIComponent(piGet[1]), status: 'requires_payment_method' }), { status: 200 });
    }
    const piCancel = /https:\/\/api\.stripe\.com\/v1\/payment_intents\/([^/?]+)\/cancel$/.exec(u);
    if (piCancel && init?.method === 'POST') {
      canceledPis.push(decodeURIComponent(piCancel[1]));
      return new Response(JSON.stringify({ id: decodeURIComponent(piCancel[1]), status: 'canceled' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${init?.method || 'GET'} ${u}`);
  };

  // Cart 1: 3 nights with 10,000 points ($5 off -> 51594)
  const r1 = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-15b' },
    body: JSON.stringify({
      checkoutMode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
      guests: 2, redeemPoints: 10000, expectedTotalCents: 51594, attemptKey: 'att-15b-cart1'
    })
  }), { env, now, fetchImpl });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();

  // Cart 2: changed to 4 nights, reusing the same 10,000 points and passing previousPaymentIntentId
  const r2 = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-15b' },
    body: JSON.stringify({
      checkoutMode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-05',
      guests: 2, redeemPoints: 10000, expectedTotalCents: 65625, attemptKey: 'att-15b-cart2',
      previousPaymentIntentId: j1.paymentIntentId
    })
  }), { env, now, fetchImpl });
  assert.equal(r2.status, 200, 'changing cart must cancel superseded PI and release its reserved points');
  assert.ok(canceledPis.includes(j1.paymentIntentId), 'superseded uncaptured PI must be canceled');
});

test('Finding 15c: dates taken between PayPal create and capture refuse BEFORE capture', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00Z');
  const env = (k) => ({
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv',
    LODGIFY_API_KEY: 'ldg_fake',
    PAYPAL_CLIENT_ID: 'pp_id', PAYPAL_CLIENT_SECRET: 'pp_sec',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'sign_secret_15c'
  }[k]);
  const db = createStrictFakeSupabase();
  let available = 1;
  let captured = 0;
  const orders = new Map();
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      const ord = { id: 'PP15C_1', status: 'APPROVED', purchase_units: [{ ...b.purchase_units[0], payments: { captures: [] } }] };
      orders.set(ord.id, ord);
      return new Response(JSON.stringify(ord), { status: 201 });
    }
    if (u.includes('/v2/checkout/orders/PP15C_1') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify(orders.get('PP15C_1')), { status: 200 });
    }
    if (u.endsWith('/capture')) {
      captured += 1;
      return new Response('{}', { status: 201 });
    }
    throw new Error(`Unexpected: ${init?.method || 'GET'} ${u}`);
  };
  const cr = await handlePaypalCreateOrder(new Request('https://fake.local/pp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2, expectedTotalCents: 52094 })
  }), { env, now, fetchImpl });
  assert.equal(cr.status, 200);
  const { orderId } = await cr.json();

  // Dates become unavailable between create and capture!
  available = 0;
  const cap = await handlePaypalCaptureOrder(new Request('https://fake.local/cap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', guests: 2 })
  }), { env, now, fetchImpl });
  assert.equal(cap.status, 409);
  assert.equal(captured, 0, 'PayPal must NOT capture when dates were taken before capture');
});

// ============================================================
// Findings 20 & 21: CSS [hidden], asset version bumps, exact nightly label
// ============================================================

test('Finding 20: [hidden] overrides .up-breakdown flex rule and asset versions are bumped consistently', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../payments/universal-payments.css', import.meta.url), 'utf8');
  const depCss = fs.readFileSync(new URL('../deposit.css', import.meta.url), 'utf8');
  const checkoutHtml = fs.readFileSync(new URL('../direct/checkout.html', import.meta.url), 'utf8');
  const depHtml = fs.readFileSync(new URL('../deposit.html', import.meta.url), 'utf8');
  const upJs = fs.readFileSync(new URL('../payments/universal-payments.js', import.meta.url), 'utf8');

  assert.match(css, /\.up-breakdown\s*>\s*div\[hidden\]\s*\{[^}]*display:\s*none/, 'breakdown hidden row must stay hidden');
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/, 'universal-payments.css must enforce [hidden]');
  assert.match(depCss, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/, 'deposit.css must enforce [hidden]');

  assert.match(checkoutHtml, /universal-payments\.css\?v=20261227r8/);
  assert.match(checkoutHtml, /universal-payments\.js\?v=20261227r8/);
  assert.match(upJs, /payments-core\.js\?v=20261227r8/);
  assert.match(depHtml, /deposit\.css\?v=20261227r8/);
});

test('Finding 21: formatStayNightsLabel shows rate x nights ONLY when exact, else plain N nights', async () => {
  const { formatStayNightsLabel } = await import('../payments/payments-core.js');
  assert.equal(typeof formatStayNightsLabel, 'function');

  // Exact uniform rate: 12500 * 3 === 37500
  assert.equal(
    formatStayNightsLabel({
      nights: 3,
      nightlyRateCents: 12500,
      roomRateCents: 37500,
      lodgingSubtotalCents: 37500,
      formatted: { nightlyRate: '$125.00' }
    }),
    '$125.00 \u00d7 3 nights'
  );

  // Single night exact
  assert.equal(
    formatStayNightsLabel({
      nights: 1,
      nightlyRateCents: 20000,
      roomRateCents: 20000,
      lodgingSubtotalCents: 20000,
      formatted: { nightlyRate: '$200.00' }
    }),
    '$200.00 \u00d7 1 night'
  );

  // Varying nightly rates (19657 * 7 = 137599 !== 137600) -> MUST NOT show misleading multiplication
  assert.equal(
    formatStayNightsLabel({
      nights: 7,
      nightlyRateCents: 19657,
      roomRateCents: 137600,
      lodgingSubtotalCents: 137600,
      formatted: { nightlyRate: '$196.57' }
    }),
    '7 nights'
  );
});

// ============================================================
// Live DB partial unique index enforcement (42P10) & PayPal 409 readback
// ============================================================

test('Partial unique A: strict-fake-db returns 400 (42P10) for on_conflict on partial-only or non-unique columns', async () => {
  const db = createStrictFakeSupabase();

  const ppRes = db.handleRequest(
    `${SUPABASE_URL}/rest/v1/ovr_bookings?on_conflict=paypal_order_id`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'return=representation,resolution=ignore-duplicates'
      },
      body: JSON.stringify({
        booking_ref: 'OVR-42P10-1',
        property_id: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-04',
        nights: 3,
        guests: 2,
        guest_name: 'Fake Guest',
        guest_email: 'guest@example.invalid',
        nightly_rate_cents: 12500,
        lodging_subtotal_cents: 37500,
        total_cents: 52094,
        paypal_order_id: 'PP-42P10-ORD-1'
      })
    }
  );
  assert.equal(ppRes.status, 400);
  const ppErr = await ppRes.json();
  assert.equal(ppErr.code, '42P10');

  const ledRes = db.handleRequest(
    `${SUPABASE_URL}/rest/v1/ovr_loyalty_ledger?on_conflict=booking_ref`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'return=representation,resolution=ignore-duplicates'
      },
      body: JSON.stringify({
        oilgate_user_id: 'user-1',
        booking_ref: 'OVR-LED-1',
        entry_type: 'redemption',
        points_delta: -100
      })
    }
  );
  assert.equal(ledRes.status, 400);
  const ledErr = await ledRes.json();
  assert.equal(ledErr.code, '42P10');
});

test('Partial unique B: ovr_bookings.paypal_order_id rejects duplicate non-empty values (23505) and allows multiple null/empty values', async () => {
  const db = createStrictFakeSupabase();
  const baseRow = (ref, ppId) => ({
    booking_ref: ref,
    property_id: '603326',
    arrival: '2027-02-01',
    departure: '2027-02-04',
    nights: 3,
    guests: 2,
    guest_name: 'Fake Guest',
    guest_email: 'guest@example.invalid',
    nightly_rate_cents: 12500,
    lodging_subtotal_cents: 37500,
    total_cents: 52094,
    paypal_order_id: ppId
  });

  // First non-empty paypal_order_id succeeds
  const r1 = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(baseRow('OVR-PART-1', 'PP-DUP-ORDER-1'))
  });
  assert.equal(r1.status, 201);

  // Second row with different booking_ref but SAME non-empty paypal_order_id -> 409 (23505)
  const r2 = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(baseRow('OVR-PART-2', 'PP-DUP-ORDER-1'))
  });
  assert.equal(r2.status, 409);
  const e2 = await r2.json();
  assert.equal(e2.code, '23505');

  // Multiple rows with null or empty string paypal_order_id succeed
  for (const [ref, val] of [['OVR-NULL-1', null], ['OVR-NULL-2', null], ['OVR-EMPTY-1', ''], ['OVR-EMPTY-2', '']]) {
    const res = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(baseRow(ref, val))
    });
    assert.equal(res.status, 201, `Expected 201 for ${ref} with paypal_order_id=${JSON.stringify(val)}`);
  }
});

test('Partial unique C: paypal-create-order handles 409 by verifying matching existing row (200) and rejecting mismatched row (503)', async () => {
  const { handlePaypalCreateOrder } = await import('../supabase/functions/paypal-create-order/index.ts');
  const { derivePaypalRefs } = await import('../supabase/functions/_shared/paypal-binding.ts');
  const env = makeMarkerEnv();
  const now = () => new Date('2026-12-27T06:00:00Z');
  const ORDER_ID = 'PP-409-VERIFY-ORDER-001';
  const { bookingRef } = await derivePaypalRefs(ORDER_ID);

  const runWithSeed = async (seedBookings) => {
    const db = createStrictFakeSupabase({ seed: { ovr_bookings: seedBookings } });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) {
        return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
      }
      if (u.includes('/v2/quote/')) {
        return new Response(JSON.stringify([{
          property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
          room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
        }]), { status: 200 });
      }
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
        const b = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ id: ORDER_ID, status: 'CREATED', purchase_units: b.purchase_units }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };
    const res = await handlePaypalCreateOrder(
      new Request('https://fake.local/pp-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
          guests: 2, expectedTotalCents: 52094
        })
      }),
      { env, now, fetchImpl }
    );
    return { res, db };
  };

  // Matching existing row -> 200 and reuses existing bookingRef
  const matchingSeed = [{
    booking_ref: bookingRef,
    property_id: '603326',
    arrival: '2027-02-01',
    departure: '2027-02-04',
    nights: 3,
    guests: 2,
    guest_name: 'Pending Guest Details',
    guest_email: 'pending@example.invalid',
    nightly_rate_cents: 12500,
    lodging_subtotal_cents: 37500,
    estimated_tax_cents: 4594,
    deposit_amount_cents: 10000,
    points_discount_cents: 0,
    total_cents: 52094,
    paypal_order_id: ORDER_ID
  }];
  const okRun = await runWithSeed(matchingSeed);
  assert.equal(okRun.res.status, 200);
  const okBody = await okRun.res.json();
  assert.equal(okBody.bookingRef, bookingRef);

  // Mismatched total_cents -> 503
  const mismatchCents = [{ ...matchingSeed[0], total_cents: 52093 }];
  const badCents = await runWithSeed(mismatchCents);
  assert.equal(badCents.res.status, 503);
  const badCentsBody = await badCents.res.json();
  assert.equal(badCentsBody.code, 'booking_persist_failed');

  // Mismatched property_id -> 503
  const mismatchProp = [{ ...matchingSeed[0], property_id: '603323' }];
  const badProp = await runWithSeed(mismatchProp);
  assert.equal(badProp.res.status, 503);

  // Mismatched dates -> 503
  const mismatchDate = [{ ...matchingSeed[0], departure: '2027-02-05', nights: 4 }];
  const badDate = await runWithSeed(mismatchDate);
  assert.equal(badDate.res.status, 503);
});

test('Partial unique D: every on_conflict target in supabase/functions targets a full unique/PK constraint in LIVE_DB_SCHEMA', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { LIVE_DB_SCHEMA } = await import('./fixtures/strict-fake-db.mjs');
  const fnRoot = path.resolve('supabase/functions');

  const tsFiles = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.ts')) tsFiles.push(full);
    }
  };
  walk(fnRoot);

  const re = /\/rest\/v1\/([a-z0-9_]+)\?on_conflict=([a-z0-9_,]+)/gi;
  let checked = 0;
  for (const file of tsFiles) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = re.exec(src)) !== null) {
      const table = m[1];
      const cols = m[2].split(',').map((s) => s.trim()).filter(Boolean).sort();
      const schema = LIVE_DB_SCHEMA[table];
      assert.ok(schema, `Unknown table ${table} in on_conflict at ${path.relative(process.cwd(), file)}`);
      const matchesFullUnique = (schema.unique || []).some((uCols) => {
        const sorted = [...uCols].sort();
        return sorted.length === cols.length && sorted.every((v, i) => v === cols[i]);
      });
      assert.ok(
        matchesFullUnique,
        `on_conflict(${cols.join(',')}) on ${table} at ${path.relative(process.cwd(), file)} does NOT match any full unique/PK constraint in LIVE_DB_SCHEMA`
      );
      checked += 1;
    }
  }
  assert.ok(checked >= 10, `Expected at least 10 on_conflict sites checked, got ${checked}`);
});
