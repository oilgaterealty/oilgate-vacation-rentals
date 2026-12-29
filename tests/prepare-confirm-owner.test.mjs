import test from 'node:test';
import assert from 'node:assert/strict';

const SUPABASE_URL = 'https://fake-sb.supabase.co';
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';

function makeEnv(overrides = {}) {
  const map = {
    STRIPE_SECRET_KEY: 'sk_test_fake_owner_check',
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake_service_key',
    LODGIFY_API_KEY: 'fake-lodgify-key',
    ALLOWED_ORIGINS: 'https://oilgatevacationrentals.com',
    ...overrides
  };
  return (key) => map[key] ?? '';
}

function makeAvailResponse(propertyId, arrival, departure) {
  const endDt = new Date(Date.parse(`${departure}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  return new Response(
    JSON.stringify([
      {
        property_id: Number(propertyId),
        periods: [{ start: arrival, end: endDt, available: 1 }]
      }
    ]),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function makeQuoteResponse(propertyId, arrival, departure, guests, roomTypeId, roomRate, tax, fees = 0) {
  const gross = Number((roomRate + tax + fees).toFixed(2));
  const priceTypes = [{ type: 0, subtotal: roomRate, prices: [{ amount: roomRate }] }];
  if (fees > 0) priceTypes.push({ type: 2, subtotal: fees, prices: [{ amount: fees }] });
  priceTypes.push({ type: 4, subtotal: tax, prices: [{ amount: tax }] });
  return new Response(
    JSON.stringify([
      {
        property_id: Number(propertyId),
        date_arrival: arrival,
        date_departure: departure,
        currency_code: 'USD',
        amount_gross: gross,
        room_types: [{ room_type_id: roomTypeId, people: guests, price_types: priceTypes }]
      }
    ]),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function createHarness({
  piId = 'pi_owner_test_1',
  piMetadata = {},
  piAmount = 52094,
  bookingRow = null,
  depositRow = null,
  tokens = {}
} = {}) {
  const calls = {
    stripeUpdate: [],
    stripeCustomerLookup: 0,
    bookingPatch: [],
    depositPatch: []
  };

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();

    if (u === `${OGID_SUPABASE_URL}/auth/v1/user`) {
      const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      if (token && tokens[token]) {
        return new Response(JSON.stringify(tokens[token]), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }

    if (u === `https://api.stripe.com/v1/payment_intents/${piId}` && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: piId,
          amount: piAmount,
          status: 'requires_payment_method',
          metadata: piMetadata
        }),
        { status: 200 }
      );
    }

    if (u === `https://api.stripe.com/v1/payment_intents/${piId}` && method === 'POST') {
      calls.stripeUpdate.push(String(init.body || ''));
      return new Response(
        JSON.stringify({ id: piId, amount: piAmount, status: 'requires_payment_method', metadata: piMetadata }),
        { status: 200 }
      );
    }

    if (u.startsWith('https://api.stripe.com/v1/customers')) {
      calls.stripeCustomerLookup += 1;
      return new Response(JSON.stringify({ id: 'cus_fake_123' }), { status: 200 });
    }

    if (u.includes('/rest/v1/guest_payment_profiles')) {
      calls.stripeCustomerLookup += 1;
      return new Response(
        JSON.stringify([{ ogid_user_id: 'user-attacker', email: 'attacker@example.test', stripe_customer_id: 'cus_attacker' }]),
        { status: 200 }
      );
    }

    if (u.includes('/rest/v1/ovr_payment_events')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }

    if (u.includes('/rest/v1/ovr_deposit_tiers')) {
      return new Response(
        JSON.stringify([
          { tier_code: 'short_stay', min_nights: 1, max_nights: 6, amount_cents: 10000, active: true }
        ]),
        { status: 200 }
      );
    }

    if (u.includes('/rest/v1/ovr_bookings') && method === 'GET') {
      if (u.includes('stripe_payment_intent_id=eq.')) {
        return new Response(JSON.stringify(bookingRow ? [bookingRow] : []), { status: 200 });
      }
      // Overlap check
      return new Response(JSON.stringify([]), { status: 200 });
    }

    if (u.includes('/rest/v1/ovr_bookings') && method === 'PATCH') {
      const payload = JSON.parse(String(init.body || '{}'));
      calls.bookingPatch.push(payload);
      return new Response(JSON.stringify([{ ...(bookingRow || {}), ...payload }]), { status: 200 });
    }

    if (u.includes('/rest/v1/ovr_security_deposits') && method === 'GET') {
      return new Response(JSON.stringify(depositRow ? [depositRow] : []), { status: 200 });
    }

    if (u.includes('/rest/v1/ovr_security_deposits') && method === 'PATCH') {
      const payload = JSON.parse(String(init.body || '{}'));
      calls.depositPatch.push(payload);
      return new Response(JSON.stringify([{ ...(depositRow || {}), ...payload }]), { status: 200 });
    }

    if (u.includes('/v2/availability/')) {
      return makeAvailResponse('603326', '2027-02-01', '2027-02-04');
    }

    if (u.includes('/v2/quote/')) {
      return makeQuoteResponse('603326', '2027-02-01', '2027-02-04', 2, 670117, 375, 45.94);
    }

    throw new Error(`Unexpected fetch in prepare-confirm-owner test: ${method} ${u}`);
  };

  return { fetchImpl, calls };
}

function makePrepareRequest(bodyOverrides = {}, authToken = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  return new Request('https://fake.local/create-payment-intent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'prepare_confirm',
      paymentIntentId: 'pi_owner_test_1',
      checkoutMode: 'stay_with_deposit',
      propertyId: '603326',
      arrival: '2027-02-01',
      departure: '2027-02-04',
      guests: 2,
      guestName: 'Jordan Example',
      guestEmail: 'jordan@example.test',
      guestPhone: '3305550199',
      saveCard: false,
      expectedTotalCents: 52094,
      attemptKey: 'att-owner-check',
      ...bodyOverrides
    })
  });
}

test('prepare_confirm allows authenticated owner matching piObj.metadata.oilgate_user_id (200)', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const h = createHarness({
    piMetadata: { oilgate_user_id: 'user-owner' },
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: 'user-owner',
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    },
    depositRow: {
      deposit_payment_intent_id: 'pi_owner_test_1',
      deposit_status: 'pending'
    },
    tokens: {
      'tok-owner': { id: 'user-owner', email: 'owner@example.test' }
    }
  });

  const res = await handleCreatePaymentIntent(makePrepareRequest({}, 'tok-owner'), {
    env: makeEnv(),
    now,
    fetchImpl: h.fetchImpl
  });

  assert.equal(res.status, 200);
  assert.equal(h.calls.stripeUpdate.length, 1);
  assert.equal(h.calls.bookingPatch.length, 1);
  assert.equal(h.calls.depositPatch.length, 1);
});

test('prepare_confirm blocks different authenticated user targeting another user PI (403) without mutating Stripe or DB', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const h = createHarness({
    piMetadata: { oilgate_user_id: 'user-victim' },
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: 'user-victim',
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    },
    tokens: {
      'tok-attacker': { id: 'user-attacker', email: 'attacker@example.test' }
    }
  });

  const res = await handleCreatePaymentIntent(
    makePrepareRequest({ saveCard: true, guestEmail: 'attacker@example.test' }, 'tok-attacker'),
    { env: makeEnv(), now, fetchImpl: h.fetchImpl }
  );

  assert.equal(res.status, 403);
  const json = await res.json();
  assert.equal(json.code, 'payment_owner_mismatch');
  assert.equal(h.calls.stripeUpdate.length, 0, 'must not update Stripe PI');
  assert.equal(h.calls.stripeCustomerLookup, 0, 'must not resolve or attach attacker Stripe customer');
  assert.equal(h.calls.bookingPatch.length, 0, 'must not patch ovr_bookings');
  assert.equal(h.calls.depositPatch.length, 0, 'must not patch ovr_security_deposits');
});

test('prepare_confirm blocks unauthenticated caller targeting an authenticated user PI (403)', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const h = createHarness({
    piMetadata: { oilgate_user_id: 'user-victim' },
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: 'user-victim',
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    }
  });

  const res = await handleCreatePaymentIntent(makePrepareRequest({}, null), {
    env: makeEnv(),
    now,
    fetchImpl: h.fetchImpl
  });

  assert.equal(res.status, 403);
  const json = await res.json();
  assert.equal(json.code, 'payment_owner_mismatch');
  assert.equal(h.calls.stripeUpdate.length, 0);
  assert.equal(h.calls.bookingPatch.length, 0);
  assert.equal(h.calls.depositPatch.length, 0);
});

test('prepare_confirm allows anonymous guest checkout when both PI and caller have no oilgate_user_id (200)', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const h = createHarness({
    piMetadata: {},
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: null,
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    },
    depositRow: {
      deposit_payment_intent_id: 'pi_owner_test_1',
      deposit_status: 'pending'
    }
  });

  const res = await handleCreatePaymentIntent(makePrepareRequest({}, null), {
    env: makeEnv(),
    now,
    fetchImpl: h.fetchImpl
  });

  assert.equal(res.status, 200);
  assert.equal(h.calls.stripeUpdate.length, 1);
  assert.equal(h.calls.bookingPatch.length, 1);
  assert.equal(h.calls.depositPatch.length, 1);
});

test('prepare_confirm blocks authenticated caller from mutating or attaching customer to an anonymous guest PI (403)', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');
  const h = createHarness({
    piMetadata: {},
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: null,
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    },
    tokens: {
      'tok-attacker': { id: 'user-attacker', email: 'attacker@example.test' }
    }
  });

  const res = await handleCreatePaymentIntent(
    makePrepareRequest({ saveCard: true }, 'tok-attacker'),
    { env: makeEnv(), now, fetchImpl: h.fetchImpl }
  );

  assert.equal(res.status, 403);
  assert.equal(h.calls.stripeCustomerLookup, 0);
  assert.equal(h.calls.stripeUpdate.length, 0);
  assert.equal(h.calls.bookingPatch.length, 0);
});

test('prepare_confirm enforces owner check via piObj.metadata.oilgate_user_id in security_deposit_only mode', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');

  // Different authenticated user -> 403
  const hBlocked = createHarness({
    piAmount: 10000,
    piMetadata: {
      oilgate_user_id: 'user-victim',
      property_id: '603326',
      lodgify_reservation_id: 'RES-DEP-1'
    },
    tokens: {
      'tok-attacker': { id: 'user-attacker', email: 'attacker@example.test' }
    }
  });

  const blockedRes = await handleCreatePaymentIntent(
    makePrepareRequest(
      {
        checkoutMode: 'security_deposit_only',
        expectedTotalCents: 10000,
        saveCard: true
      },
      'tok-attacker'
    ),
    { env: makeEnv(), now, fetchImpl: hBlocked.fetchImpl }
  );
  assert.equal(blockedRes.status, 403);
  assert.equal(hBlocked.calls.stripeUpdate.length, 0);
  assert.equal(hBlocked.calls.depositPatch.length, 0);

  // Matching authenticated owner -> 200
  const hAllowed = createHarness({
    piAmount: 10000,
    piMetadata: {
      oilgate_user_id: 'user-owner',
      property_id: '603326',
      lodgify_reservation_id: 'RES-DEP-1'
    },
    depositRow: {
      deposit_payment_intent_id: 'pi_owner_test_1',
      deposit_status: 'pending'
    },
    tokens: {
      'tok-owner': { id: 'user-owner', email: 'owner@example.test' }
    }
  });

  const allowedRes = await handleCreatePaymentIntent(
    makePrepareRequest(
      {
        checkoutMode: 'security_deposit_only',
        expectedTotalCents: 10000
      },
      'tok-owner'
    ),
    { env: makeEnv(), now, fetchImpl: hAllowed.fetchImpl }
  );
  assert.equal(allowedRes.status, 200);
  assert.equal(hAllowed.calls.stripeUpdate.length, 1);
  assert.equal(hAllowed.calls.depositPatch.length, 1);
});

test('prepare_confirm cross-checks ovr_bookings.oilgate_user_id when PI metadata is missing or conflicts (403)', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');

  // Booking belongs to user-victim while PI metadata is empty; unauthenticated caller must be blocked
  const hMissingMeta = createHarness({
    piMetadata: {},
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: 'user-victim',
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    }
  });
  const resMissingMeta = await handleCreatePaymentIntent(makePrepareRequest({}, null), {
    env: makeEnv(),
    now,
    fetchImpl: hMissingMeta.fetchImpl
  });
  assert.equal(resMissingMeta.status, 403);
  assert.equal(hMissingMeta.calls.stripeUpdate.length, 0);

  // Conflicting owner between PI metadata and ovr_bookings must fail closed with 403
  const hConflict = createHarness({
    piMetadata: { oilgate_user_id: 'user-a' },
    bookingRow: {
      stripe_payment_intent_id: 'pi_owner_test_1',
      oilgate_user_id: 'user-b',
      points_discount_cents: 0,
      points_redeemed: 0,
      payment_status: 'pending_payment'
    },
    tokens: {
      'tok-a': { id: 'user-a', email: 'a@example.test' }
    }
  });
  const resConflict = await handleCreatePaymentIntent(makePrepareRequest({}, 'tok-a'), {
    env: makeEnv(),
    now,
    fetchImpl: hConflict.fetchImpl
  });
  assert.equal(resConflict.status, 403);
  assert.equal(hConflict.calls.stripeUpdate.length, 0);
});
