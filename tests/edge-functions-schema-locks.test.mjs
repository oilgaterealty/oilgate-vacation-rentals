import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleRequest as stripeWebhookHandler } from '../supabase/functions/stripe-webhook/index.ts';
import { handleRequest as autoRefundHandler } from '../supabase/functions/auto-refund-deposits/index.ts';
import { handleRequest as refundDepositHandler } from '../supabase/functions/refund-security-deposit/index.ts';
import { createLodgifyBooking, syncPaidBookingToLodgify } from '../supabase/functions/_shared/lodgify.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Strict schema definitions derived from supabase/migrations/*.sql
const TABLE_SCHEMAS = {
  ovr_payment_events: new Set([
    'id', 'stripe_event_id', 'event_type', 'payment_intent_id',
    'payload_summary', 'received_at', 'charge_id', 'refund_id',
  ]),
  ovr_bookings: new Set([
    'id', 'booking_ref', 'property_id', 'arrival', 'departure', 'nights', 'guests',
    'guest_name', 'guest_email', 'guest_phone', 'nightly_rate_cents',
    'lodging_subtotal_cents', 'cleaning_fee_cents', 'estimated_tax_cents', 'total_cents',
    'currency', 'stripe_payment_intent_id', 'stripe_mode', 'payment_status',
    'payment_method_type', 'agreed_terms_at', 'created_at', 'updated_at',
    'channel_source', 'lodgify_reservation_id', 'checkout_mode', 'deposit_amount_cents',
    'deposit_status', 'deposit_payment_intent_id', 'deposit_charge_id',
    'deposit_refund_id', 'refunded_amount_cents', 'inspection_notes', 'inspected_at',
    'refunded_at', 'auto_refund_at', 'claim_hold', 'claim_hold_reason', 'claim_hold_at',
    'claim_hold_by', 'stripe_refund_id', 'oilgate_user_id', 'check_in', 'check_out',
    'unit_name', 'deposit_cents', 'id_verified', 'door_code_eligible', 'status',
    'property_address', 'referral_code', 'points_redeemed', 'points_discount_cents',
    'deposit_released_at', 'lodgify_booking_id', 'lodgify_sync_status',
    'lodgify_sync_error', 'lodgify_synced_at', 'paypal_order_id',
  ]),
  ovr_security_deposits: new Set([
    'id', 'deposit_ref', 'booking_id', 'booking_ref', 'property_id', 'channel_source',
    'lodgify_reservation_id', 'arrival', 'departure', 'guest_name', 'guest_email',
    'guest_phone', 'deposit_amount_cents', 'currency', 'capture_method', 'stripe_mode',
    'deposit_status', 'deposit_payment_intent_id', 'deposit_charge_id',
    'deposit_refund_id', 'refunded_amount_cents', 'inspection_notes', 'inspected_at',
    'refunded_at', 'created_at', 'updated_at', 'checkin_date', 'checkout_date',
    'auto_refund_at', 'claim_hold', 'claim_hold_reason', 'claim_hold_at',
    'claim_hold_by', 'auto_refund_attempted_at', 'auto_refund_error',
    'stripe_refund_id', 'deposit_released_at',
  ]),
  ovr_loyalty_accounts: new Set([
    'id', 'oilgate_user_id', 'guest_email', 'points_balance', 'lifetime_points_earned',
    'pending_welcome_bonus_cents', 'welcome_bonus_unlocked', 'referral_code', 'tier',
    'created_at', 'updated_at',
  ]),
  ovr_loyalty_ledger: new Set([
    'id', 'oilgate_user_id', 'booking_ref', 'entry_type', 'points_delta',
    'usd_value_cents', 'status', 'note', 'created_at',
  ]),
  ovr_referrals: new Set([
    'id', 'referrer_user_id', 'referral_code', 'referred_email', 'booking_ref',
    'status', 'reward_points', 'created_at', 'completed_at',
  ]),
};

const VALID_DEPOSIT_STATUSES = new Set([
  'pending', 'collected', 'inspection_pending', 'refund_processing',
  'refunded_full', 'refunded_partial', 'retained', 'failed',
]);
const VALID_BOOKING_DEPOSIT_STATUSES = new Set([
  'not_applicable', 'none', 'pending', 'collected', 'held', 'inspection_pending',
  'refunded_full', 'refunded_partial', 'released', 'retained', 'deducted', 'failed',
]);
const VALID_LEDGER_ENTRY_TYPES = new Set([
  'stay_earn', 'welcome_bonus', 'referral_bonus', 'redemption', 'forfeit_violation', 'adjustment',
]);
const VALID_LEDGER_STATUSES = new Set(['pending_checkout', 'awarded', 'forfeited', 'redeemed']);

function assertValidTableWrite(table, payload, existingDepositAmountCents = null) {
  const allowedCols = TABLE_SCHEMAS[table];
  assert.ok(allowedCols, `Unknown table ${table}`);
  for (const key of Object.keys(payload)) {
    assert.ok(allowedCols.has(key), `Column "${key}" does not exist on table "${table}"`);
  }
  if (table === 'ovr_security_deposits') {
    if (payload.deposit_status !== undefined) {
      assert.ok(
        VALID_DEPOSIT_STATUSES.has(payload.deposit_status),
        `Illegal ovr_security_deposits.deposit_status: ${payload.deposit_status}`
      );
    }
    if (payload.refunded_amount_cents !== undefined && existingDepositAmountCents != null) {
      assert.ok(
        payload.refunded_amount_cents >= 0 && payload.refunded_amount_cents <= existingDepositAmountCents,
        `ovr_security_deposits.refunded_amount_cents (${payload.refunded_amount_cents}) violates CHECK <= ${existingDepositAmountCents}`
      );
    }
  }
  if (table === 'ovr_bookings' && payload.deposit_status !== undefined) {
    assert.ok(
      VALID_BOOKING_DEPOSIT_STATUSES.has(payload.deposit_status),
      `Illegal ovr_bookings.deposit_status: ${payload.deposit_status}`
    );
  }
  if (table === 'ovr_loyalty_ledger') {
    if (payload.entry_type !== undefined) {
      assert.ok(VALID_LEDGER_ENTRY_TYPES.has(payload.entry_type), `Illegal entry_type: ${payload.entry_type}`);
    }
    if (payload.status !== undefined) {
      assert.ok(VALID_LEDGER_STATUSES.has(payload.status), `Illegal status: ${payload.status}`);
    }
  }
}

async function signStripePayload(payload, secret) {
  const ts = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${payload}`));
  const hex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${ts},v1=${hex}`;
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withMockedRuntime(envMap, fetchImpl, fn) {
  const prevDeno = globalThis.Deno;
  const prevFetch = globalThis.fetch;
  globalThis.Deno = {
    env: {
      get: (k) => (Object.prototype.hasOwnProperty.call(envMap, k) ? envMap[k] : undefined),
    },
  };
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    if (prevDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = prevDeno;
    globalThis.fetch = prevFetch;
  }
}

test('SQL migration 20261227_ovr_deposit_release_and_lock.sql is idempotent and syntactically valid', () => {
  const migPath = path.join(ROOT, 'supabase/migrations/20261227_ovr_deposit_release_and_lock.sql');
  assert.equal(fs.existsSync(migPath), true, 'New SQL migration must exist');
  const sql = fs.readFileSync(migPath, 'utf8');

  assert.match(sql, /alter table public\.ovr_security_deposits[\s\S]*add column if not exists deposit_released_at timestamptz/i);
  assert.match(sql, /update public\.ovr_security_deposits[\s\S]*set deposit_released_at = refunded_at[\s\S]*deposit_status = 'refunded_full'/i);
  assert.match(sql, /do \$\$[\s\S]*pg_constraint[\s\S]*drop constraint if exists[\s\S]*'refund_processing'[\s\S]*end \$\$;/i);

  // Basic structural syntax checks: balanced parentheses and $$ delimiters
  const dollarDelims = (sql.match(/\$\$/g) || []).length;
  assert.equal(dollarDelims % 2, 0, 'Dollar-quoted blocks must be balanced');
  let depth = 0;
  for (const ch of sql) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    assert.ok(depth >= 0, 'Unmatched closing parenthesis in SQL migration');
  }
  assert.equal(depth, 0, 'Unclosed parenthesis in SQL migration');
});

test('stripe-webhook payment_intent.succeeded writes valid schema across all 5 tables and deducts meta.points_redeemed once', async () => {
  const webhookSecret = 'whsec_unit_test_secret_123';
  const calls = [];
  const env = {
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_SECRET_KEY: 'sk_test_unit_mock',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service_role_mock',
    LODGIFY_API_KEY: 'lodgify_mock_key',
  };

  const event = {
    id: 'evt_paid_loyalty_1',
    type: 'payment_intent.succeeded',
    livemode: false,
    data: {
      object: {
        id: 'pi_paid_1',
        amount_received: 48066,
        currency: 'usd',
        latest_charge: 'ch_paid_1',
        status: 'succeeded',
        metadata: {
          booking_ref: 'OVR-BK-1001',
          oilgate_user_id: 'usr_guest_1',
          points_pending_deduction: 'true',
          points_redeemed: '4000',
          points_discount_cents: '200',
          referral_code: 'FRIEND25',
        },
      },
    },
  };

  const rawBody = JSON.stringify(event);
  const sig = await signStripePayload(rawBody, webhookSecret);

  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: String(url), method, body, headers: init.headers || {} });

      if (u.hostname === 'mock.supabase.co') {
        const table = u.pathname.replace('/rest/v1/', '');
        if ((method === 'POST' || method === 'PATCH') && body) {
          assertValidTableWrite(table, body);
        }
        if (table === 'ovr_payment_events' && method === 'POST') {
          return jsonRes([{ id: 'ev_row_1', stripe_event_id: body.stripe_event_id }], 201);
        }
        if (table === 'ovr_bookings' && method === 'GET') {
          return jsonRes([{
            id: 'bk_row_1',
            booking_ref: 'OVR-BK-1001',
            property_id: '603326',
            checkout_mode: 'stay_with_deposit',
            arrival: '2027-01-10',
            departure: '2027-01-12',
            guests: 2,
            guest_name: 'Jane Doe',
            guest_email: 'jane@example.com',
            guest_phone: '330-555-0100',
            total_cents: 48066,
            deposit_amount_cents: 10000,
            deposit_cents: 10000,
            currency: 'usd',
            stripe_payment_intent_id: 'pi_paid_1',
            oilgate_user_id: 'usr_guest_1',
            points_redeemed: 4000,
          }]);
        }
        if (table === 'ovr_loyalty_ledger' && method === 'GET') {
          assert.match(u.search, /entry_type=eq\.redemption/);
          assert.doesNotMatch(u.search, /reason=/);
          return jsonRes([]);
        }
        if (table === 'ovr_loyalty_accounts' && method === 'GET') {
          if (u.search.includes('referral_code=eq.FRIEND25')) {
            return jsonRes([{ id: 'acct_ref_1', oilgate_user_id: 'usr_referrer_9', guest_email: 'ref@example.com', referral_code: 'FRIEND25' }]);
          }
          return jsonRes([{ id: 'acct_guest_1', oilgate_user_id: 'usr_guest_1', guest_email: 'jane@example.com', points_balance: 10000 }]);
        }
        if (table === 'ovr_referrals' && method === 'GET') {
          return jsonRes([]);
        }
        return jsonRes([], 200);
      }

      if (u.hostname === 'api.lodgify.com') {
        if (u.pathname === '/v1/reservation/booking' && method === 'POST') {
          return new Response('998877', { status: 201 });
        }
        if (u.pathname === '/v1/reservation/booking/998877/book' && method === 'PUT') {
          return new Response(null, { status: 204 });
        }
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    async () => {
      const req = new Request('https://edge.local/stripe-webhook', {
        method: 'POST',
        headers: { 'stripe-signature': sig, 'Content-Type': 'application/json' },
        body: rawBody,
      });
      const res = await stripeWebhookHandler(req);
      assert.equal(res.status, 200);
    }
  );

  // Verify ovr_payment_events write
  const evCall = calls.find((c) => c.url.includes('/ovr_payment_events') && c.method === 'POST');
  assert.ok(evCall);
  assert.equal(evCall.body.charge_id, 'ch_paid_1');
  assert.equal(evCall.body.payment_intent_id, 'pi_paid_1');
  assert.ok(evCall.body.payload_summary && evCall.body.received_at);
  assert.equal('booking_ref' in evCall.body, false);
  assert.equal('payload' in evCall.body, false);
  assert.equal('processed_at' in evCall.body, false);

  // Verify ovr_bookings paid patch uses deposit_charge_id
  const bkPatch = calls.find((c) => c.url.includes('/ovr_bookings?booking_ref=eq.OVR-BK-1001') && c.method === 'PATCH');
  assert.ok(bkPatch);
  assert.equal(bkPatch.body.deposit_charge_id, 'ch_paid_1');
  assert.equal('stripe_charge_id' in bkPatch.body, false);

  // Verify ovr_loyalty_ledger insert and balance deduction
  const ledgerPost = calls.find((c) => c.url.includes('/ovr_loyalty_ledger') && c.method === 'POST');
  assert.ok(ledgerPost);
  assert.equal(ledgerPost.body.oilgate_user_id, 'usr_guest_1');
  assert.equal(ledgerPost.body.entry_type, 'redemption');
  assert.equal(ledgerPost.body.points_delta, -4000);
  assert.equal(ledgerPost.body.usd_value_cents, 200);
  assert.equal(ledgerPost.body.status, 'redeemed');
  assert.equal('reason' in ledgerPost.body, false);
  assert.equal('account_id' in ledgerPost.body, false);
  assert.equal('guest_email' in ledgerPost.body, false);

  const acctPatch = calls.find((c) => c.url.includes('/ovr_loyalty_accounts?id=eq.acct_guest_1') && c.method === 'PATCH');
  assert.ok(acctPatch);
  assert.equal(acctPatch.body.points_balance, 6000);

  // Verify ovr_referrals insert
  const refPost = calls.find((c) => c.url.includes('/ovr_referrals') && c.method === 'POST');
  assert.ok(refPost);
  assert.equal(refPost.body.referrer_user_id, 'usr_referrer_9');
  assert.equal(refPost.body.reward_points, 50000);
  assert.equal('referrer_email' in refPost.body, false);
  assert.equal('points_awarded' in refPost.body, false);

  // Verify Lodgify stay-only total_amount (480.66 - 100.00 = 380.66)
  const lodgifyPost = calls.find((c) => c.url === 'https://api.lodgify.com/v1/reservation/booking' && c.method === 'POST');
  assert.ok(lodgifyPost);
  assert.equal(lodgifyPost.body.total_amount, 380.66);
});

test('stripe-webhook falls back to booking.points_redeemed and patches existing referral without updated_at', async () => {
  const webhookSecret = 'whsec_unit_test_secret_456';
  const calls = [];
  const env = {
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_SECRET_KEY: 'sk_test_unit_mock',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service_role_mock',
    LODGIFY_API_KEY: '',
  };

  const event = {
    id: 'evt_paid_fallback_1',
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: 'pi_paid_2',
        amount_received: 20000,
        currency: 'usd',
        latest_charge: 'ch_paid_2',
        metadata: {
          booking_ref: 'OVR-BK-1002',
          points_pending_deduction: 'true',
          referral_code: 'EXISTING50',
        },
      },
    },
  };
  const rawBody = JSON.stringify(event);
  const sig = await signStripePayload(rawBody, webhookSecret);

  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: String(url), method, body });
      const table = u.pathname.replace('/rest/v1/', '');
      if ((method === 'POST' || method === 'PATCH') && body) assertValidTableWrite(table, body);
      if (table === 'ovr_payment_events' && method === 'POST') return jsonRes([{ id: 'ev_2' }], 201);
      if (table === 'ovr_bookings' && method === 'GET') {
        return jsonRes([{
          id: 'bk_2',
          booking_ref: 'OVR-BK-1002',
          property_id: '603326',
          checkout_mode: 'security_deposit_only',
          arrival: '2027-01-10',
          departure: '2027-01-12',
          guests: 2,
          guest_name: 'Bob Smith',
          guest_email: 'bob@example.com',
          guest_phone: '330-555-0101',
          total_cents: 20000,
          currency: 'usd',
          oilgate_user_id: 'usr_bob',
          points_redeemed: 2000,
        }]);
      }
      if (table === 'ovr_loyalty_ledger' && method === 'GET') return jsonRes([]);
      if (table === 'ovr_loyalty_accounts' && method === 'GET') {
        return jsonRes([{ id: 'acct_bob', oilgate_user_id: 'usr_bob', guest_email: 'bob@example.com', points_balance: 5000 }]);
      }
      if (table === 'ovr_referrals' && method === 'GET') {
        return jsonRes([{ id: 'ref_row_existing', booking_ref: 'OVR-BK-1002', status: 'clicked' }]);
      }
      return jsonRes([], 200);
    },
    async () => {
      const res = await stripeWebhookHandler(new Request('https://edge.local/stripe-webhook', {
        method: 'POST',
        headers: { 'stripe-signature': sig, 'Content-Type': 'application/json' },
        body: rawBody,
      }));
      assert.equal(res.status, 200);
    }
  );

  const ledgerPost = calls.find((c) => c.url.includes('/ovr_loyalty_ledger') && c.method === 'POST');
  assert.equal(ledgerPost.body.points_delta, -2000);
  const refPatch = calls.find((c) => c.url.includes('/ovr_referrals?id=eq.ref_row_existing') && c.method === 'PATCH');
  assert.deepEqual(refPatch.body, { status: 'booked' });
});

test('stripe-webhook charge.refunded caps refunded_amount_cents and writes refunded_full / refunded_partial', async () => {
  const webhookSecret = 'whsec_unit_test_secret_789';
  const env = {
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_SECRET_KEY: 'sk_test_unit_mock',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service_role_mock',
  };

  // Case 1: charge.refunded with amount_refunded > deposit_amount_cents (capped at 10000)
  const fullCalls = [];
  const fullEvent = {
    id: 'evt_refund_full_1',
    type: 'charge.refunded',
    data: {
      object: {
        id: 'ch_stay_dep_1',
        payment_intent: 'pi_stay_dep_1',
        amount_refunded: 48066,
        refunds: { data: [{ id: 're_full_99' }] },
      },
    },
  };
  const fullBody = JSON.stringify(fullEvent);
  const fullSig = await signStripePayload(fullBody, webhookSecret);

  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : null;
      fullCalls.push({ url: String(url), method, body });
      const table = u.pathname.replace('/rest/v1/', '');
      if ((method === 'POST' || method === 'PATCH') && body) assertValidTableWrite(table, body, 10000);
      if (table === 'ovr_payment_events' && method === 'POST') return jsonRes([{ id: 'ev_rf_1' }], 201);
      if (table === 'ovr_security_deposits' && method === 'GET') {
        return jsonRes([{ id: 'dep_1', deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected' }]);
      }
      return jsonRes([], 200);
    },
    async () => {
      const res = await stripeWebhookHandler(new Request('https://edge.local/stripe-webhook', {
        method: 'POST',
        headers: { 'stripe-signature': fullSig },
        body: fullBody,
      }));
      assert.equal(res.status, 200);
    }
  );

  const depFullPatch = fullCalls.find((c) => c.url.includes('/ovr_security_deposits?id=eq.dep_1') && c.method === 'PATCH');
  assert.equal(depFullPatch.body.deposit_status, 'refunded_full');
  assert.equal(depFullPatch.body.refunded_amount_cents, 10000);
  assert.ok(depFullPatch.body.deposit_released_at);
  assert.equal(depFullPatch.body.stripe_refund_id, 're_full_99');

  const bkFullPatch = fullCalls.find((c) => c.url.includes('/ovr_bookings?stripe_payment_intent_id=eq.pi_stay_dep_1') && c.method === 'PATCH');
  assert.equal(bkFullPatch.body.deposit_status, 'refunded_full');
  assert.equal(bkFullPatch.body.refunded_amount_cents, 10000);
  assert.ok(bkFullPatch.body.deposit_released_at);

  // Case 2: charge.refund.updated partial refund -> refunded_partial, no deposit_released_at
  const partialCalls = [];
  const partialEvent = {
    id: 'evt_refund_partial_1',
    type: 'charge.refund.updated',
    data: {
      object: {
        id: 're_part_42',
        charge: 'ch_stay_dep_2',
        payment_intent: 'pi_stay_dep_2',
        status: 'succeeded',
        amount: 4000,
      },
    },
  };
  const partialBody = JSON.stringify(partialEvent);
  const partialSig = await signStripePayload(partialBody, webhookSecret);

  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : null;
      partialCalls.push({ url: String(url), method, body });
      const table = u.pathname.replace('/rest/v1/', '');
      if ((method === 'POST' || method === 'PATCH') && body) assertValidTableWrite(table, body, 10000);
      if (table === 'ovr_payment_events' && method === 'POST') return jsonRes([{ id: 'ev_rf_2' }], 201);
      if (table === 'ovr_security_deposits' && method === 'GET') {
        return jsonRes([{ id: 'dep_2', deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected' }]);
      }
      return jsonRes([], 200);
    },
    async () => {
      const res = await stripeWebhookHandler(new Request('https://edge.local/stripe-webhook', {
        method: 'POST',
        headers: { 'stripe-signature': partialSig },
        body: partialBody,
      }));
      assert.equal(res.status, 200);
    }
  );

  const depPartialPatch = partialCalls.find((c) => c.url.includes('/ovr_security_deposits?id=eq.dep_2') && c.method === 'PATCH');
  assert.equal(depPartialPatch.body.deposit_status, 'refunded_partial');
  assert.equal(depPartialPatch.body.refunded_amount_cents, 4000);
  assert.equal('deposit_released_at' in depPartialPatch.body, false);
});

test('auto-refund-deposits filters claim_hold=false & refunded_partial, claims atomically pre-Stripe, skips already-claimed, and reverts on Stripe error', async () => {
  const env = {
    OVR_CRON_SECRET: 'cron_secret_unit',
    STRIPE_SECRET_KEY: 'sk_test_unit_mock',
    STRIPE_MODE: 'test',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service_role_mock',
  };
  const pastIso = new Date(Date.now() - 3600_000).toISOString();

  // Sub-scenario A: 1 eligible refunded_partial row + 1 already-claimed row (returns [])
  const callOrder = [];
  let queryUrlSeen = '';
  let stripeCalls = 0;

  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body && u.hostname === 'mock.supabase.co' ? JSON.parse(String(init.body)) : init.body;
      callOrder.push({ url: String(url), method, body, headers: init.headers || {} });

      if (u.hostname === 'mock.supabase.co' && method === 'GET') {
        queryUrlSeen = String(url);
        return jsonRes([
          {
            id: 'dep_partial_1',
            deposit_ref: 'DEP-PART-1',
            property_id: '603326',
            claim_hold: false,
            deposit_status: 'refunded_partial',
            deposit_amount_cents: 50000,
            refunded_amount_cents: 20000,
            auto_refund_at: pastIso,
            deposit_payment_intent_id: 'pi_part_1',
            deposit_charge_id: 'ch_part_1',
            stripe_refund_id: 're_prev_1',
            deposit_refund_id: 're_prev_1',
          },
          {
            id: 'dep_already_claimed',
            deposit_ref: 'DEP-RACE-2',
            property_id: '603326',
            claim_hold: false,
            deposit_status: 'collected',
            deposit_amount_cents: 10000,
            refunded_amount_cents: 0,
            auto_refund_at: pastIso,
            deposit_payment_intent_id: 'pi_race_2',
          },
        ]);
      }

      if (u.hostname === 'mock.supabase.co' && method === 'PATCH') {
        const table = u.pathname.replace('/rest/v1/', '');
        assertValidTableWrite(table, body, 50000);
        if (u.search.includes('id=eq.dep_already_claimed')) {
          return jsonRes([]); // Already claimed by concurrent worker
        }
        if (u.search.includes('id=eq.dep_partial_1') && body.deposit_status === 'refund_processing') {
          return jsonRes([{ id: 'dep_partial_1', deposit_status: 'refund_processing' }]);
        }
        return jsonRes([], 200);
      }

      if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/refunds') {
        stripeCalls += 1;
        return jsonRes({ id: 're_auto_rem_1', charge: 'ch_part_1', status: 'succeeded' });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    async () => {
      const res = await autoRefundHandler(new Request('https://edge.local/auto-refund-deposits', {
        method: 'POST',
        headers: { Authorization: 'Bearer cron_secret_unit' },
        body: JSON.stringify({}),
      }));
      assert.equal(res.status, 200);
      const out = await res.json();
      assert.equal(out.refunded, 1);
      assert.equal(out.refundedDeposits[0].amountCents, 30000);
      assert.equal(out.refundedDeposits[0].idempotencyKey, 'ovr-auto-refund-dep_partial_1-20000');
    }
  );

  assert.match(queryUrlSeen, /claim_hold=eq\.false/);
  assert.match(queryUrlSeen, /deposit_status=in\.\(collected,refunded_partial\)/);
  assert.equal(stripeCalls, 1, 'Already-claimed row must trigger zero Stripe calls');

  const claimIdx = callOrder.findIndex((c) => c.method === 'PATCH' && c.url.includes('id=eq.dep_partial_1') && c.body?.deposit_status === 'refund_processing');
  const stripeIdx = callOrder.findIndex((c) => c.url === 'https://api.stripe.com/v1/refunds');
  assert.ok(claimIdx > -1 && stripeIdx > claimIdx, 'Conditional claim PATCH must happen before Stripe /v1/refunds');
  assert.equal(callOrder[claimIdx].headers.Prefer, 'return=representation');
  assert.match(callOrder[claimIdx].url, /refunded_amount_cents=eq\.20000/);

  // Sub-scenario B: Stripe error reverts status back to previous status and records auto_refund_error
  const errCalls = [];
  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body && u.hostname === 'mock.supabase.co' ? JSON.parse(String(init.body)) : init.body;
      errCalls.push({ url: String(url), method, body });
      if (u.hostname === 'mock.supabase.co' && method === 'GET') {
        return jsonRes([{
          id: 'dep_err_1',
          deposit_ref: 'DEP-ERR-1',
          property_id: '603326',
          claim_hold: false,
          deposit_status: 'collected',
          deposit_amount_cents: 10000,
          refunded_amount_cents: 0,
          auto_refund_at: pastIso,
          deposit_payment_intent_id: 'pi_err_1',
        }]);
      }
      if (u.hostname === 'mock.supabase.co' && method === 'PATCH') {
        assertValidTableWrite('ovr_security_deposits', body, 10000);
        if (body.deposit_status === 'refund_processing') return jsonRes([{ id: 'dep_err_1' }]);
        return jsonRes([], 200);
      }
      if (u.hostname === 'api.stripe.com') {
        return jsonRes({ error: { message: 'Stripe temporary failure' } }, 502);
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    async () => {
      const res = await autoRefundHandler(new Request('https://edge.local/auto-refund-deposits', {
        method: 'POST',
        headers: { Authorization: 'Bearer cron_secret_unit' },
        body: JSON.stringify({}),
      }));
      assert.equal(res.status, 500);
    }
  );

  const revertPatch = errCalls.find((c) => c.method === 'PATCH' && c.url.includes('deposit_status=eq.refund_processing'));
  assert.ok(revertPatch, 'Must revert deposit_status on Stripe failure');
  assert.equal(revertPatch.body.deposit_status, 'collected');
  assert.match(revertPatch.body.auto_refund_error, /Stripe temporary failure/);
});

test('refund-security-deposit enforces optimistic locking (HTTP 409 on stale request) and sets deposit_released_at on full refund', async () => {
  const env = {
    OVR_ADMIN_REFUND_TOKEN: 'admin_secret_unit',
    STRIPE_SECRET_KEY: 'sk_test_unit_mock',
    STRIPE_MODE: 'test',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service_role_mock',
  };

  const baseRow = {
    id: 'dep_admin_1',
    deposit_ref: 'DEP-ADMIN-1',
    property_id: '603326',
    claim_hold: true,
    claim_hold_reason: 'Scratched table',
    deposit_status: 'collected',
    deposit_amount_cents: 10000,
    refunded_amount_cents: 0,
    deposit_payment_intent_id: 'pi_admin_1',
    deposit_charge_id: 'ch_admin_1',
    updated_at: '2026-12-27T01:00:00.000Z',
  };

  // Case 1: Concurrent stale request -> optimistic lock returns [] -> HTTP 409 and 0 Stripe calls
  let staleStripeCalls = 0;
  let staleClaimUrl = '';
  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      if (u.hostname === 'mock.supabase.co' && method === 'GET') return jsonRes([baseRow]);
      if (u.hostname === 'mock.supabase.co' && method === 'PATCH') {
        staleClaimUrl = String(url);
        assert.equal(init.headers?.Prefer, 'return=representation');
        return jsonRes([]); // Zero rows matched
      }
      if (u.hostname === 'api.stripe.com') {
        staleStripeCalls += 1;
        return jsonRes({ id: 'should_not_happen' });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    async () => {
      const res = await refundDepositHandler(new Request('https://edge.local/refund-security-deposit', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin_secret_unit', 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositId: 'dep_admin_1', action: 'resolve_partial_refund', refundAmountCents: 10000 }),
      }));
      assert.equal(res.status, 409);
    }
  );
  assert.equal(staleStripeCalls, 0);
  assert.match(staleClaimUrl, /id=eq\.dep_admin_1/);
  assert.match(staleClaimUrl, /deposit_status=eq\.collected/);
  assert.match(staleClaimUrl, /refunded_amount_cents=eq\.0/);
  assert.match(staleClaimUrl, /updated_at=eq\.2026-12-27T01%3A00%3A00\.000Z/);

  // Case 2: Successful full refund -> patches deposit_released_at on ovr_security_deposits & ovr_bookings
  const okCalls = [];
  await withMockedRuntime(
    env,
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body && u.hostname === 'mock.supabase.co' ? JSON.parse(String(init.body)) : init.body;
      okCalls.push({ url: String(url), method, body });
      if (u.hostname === 'mock.supabase.co' && method === 'GET') return jsonRes([baseRow]);
      if (u.hostname === 'mock.supabase.co' && method === 'PATCH') {
        const table = u.pathname.replace('/rest/v1/', '');
        assertValidTableWrite(table, body, 10000);
        if (body.deposit_status === 'refund_processing') return jsonRes([{ id: 'dep_admin_1' }]);
        return jsonRes([], 200);
      }
      if (u.hostname === 'api.stripe.com' && u.pathname === '/v1/refunds') {
        return jsonRes({ id: 're_admin_full_1', charge: 'ch_admin_1', status: 'succeeded' });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    async () => {
      const res = await refundDepositHandler(new Request('https://edge.local/refund-security-deposit', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin_secret_unit', 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositId: 'dep_admin_1', action: 'resolve_partial_refund', refundAmountCents: 10000 }),
      }));
      assert.equal(res.status, 200);
      const out = await res.json();
      assert.equal(out.depositStatus, 'refunded_full');
    }
  );

  const finalDepPatch = okCalls.find((c) => c.method === 'PATCH' && c.url.includes('/ovr_security_deposits') && c.body?.deposit_status === 'refunded_full');
  assert.ok(finalDepPatch);
  assert.ok(finalDepPatch.body.deposit_released_at);
});

test('_shared/lodgify.ts excludes depositAmountCents from total_amount and retries partial sync via PUT /book only', async () => {
  // Part 1: createLodgifyBooking subtracts depositAmountCents from totalAmountCents
  let postedBody = null;
  await withMockedRuntime(
    {},
    async (url, init = {}) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/reservation/booking' && init.method === 'POST') {
        postedBody = JSON.parse(String(init.body));
        return new Response('554433', { status: 201 });
      }
      if (u.pathname === '/v1/reservation/booking/554433/book' && init.method === 'PUT') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${init.method} ${url}`);
    },
    async () => {
      const res = await createLodgifyBooking({
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-05',
        guests: 2,
        guestName: 'Alice Tester',
        guestEmail: 'alice@example.com',
        totalAmountCents: 65000,
        depositAmountCents: 10000,
        apiKey: 'lodgify_mock_key',
      });
      assert.equal(res.ok, true);
      assert.equal(res.bookedConfirmed, true);
    }
  );
  assert.equal(postedBody.total_amount, 550);
  assert.equal(postedBody.currency_code, 'USD');

  // Part 2: syncPaidBookingToLodgify on partial status calls ONLY PUT /book, never POST
  const retryCalls = [];
  await withMockedRuntime(
    {},
    async (url, init = {}) => {
      const u = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : null;
      retryCalls.push({ url: String(url), method, body });
      if (u.hostname === 'api.lodgify.com' && u.pathname === '/v1/reservation/booking/778899/book' && method === 'PUT') {
        return new Response(null, { status: 204 });
      }
      if (u.hostname === 'mock.supabase.co' && method === 'PATCH') {
        assertValidTableWrite('ovr_bookings', body);
        return jsonRes([], 200);
      }
      throw new Error(`Unexpected fetch during partial retry: ${method} ${url}`);
    },
    async () => {
      const res = await syncPaidBookingToLodgify(
        'https://mock.supabase.co',
        { apikey: 'k', Authorization: 'Bearer k', 'Content-Type': 'application/json' },
        {
          id: 'bk_partial_1',
          booking_ref: 'OVR-PART-1',
          property_id: '603326',
          checkout_mode: 'stay_with_deposit',
          arrival: '2027-02-01',
          departure: '2027-02-05',
          guests: 2,
          guest_name: 'Alice Tester',
          guest_email: 'alice@example.com',
          total_cents: 65000,
          deposit_amount_cents: 10000,
          lodgify_booking_id: '778899',
          lodgify_sync_status: 'partial',
        },
        'Stripe',
        'lodgify_mock_key'
      );
      assert.equal(res.action, 'synced');
      assert.equal(res.lodgifyBookingId, '778899');
    }
  );

  assert.equal(retryCalls.some((c) => c.method === 'POST' && c.url.includes('/v1/reservation/booking')), false);
  assert.equal(retryCalls.some((c) => c.method === 'PUT' && c.url.includes('/v1/reservation/booking/778899/book')), true);
  const bkSyncPatch = retryCalls.find((c) => c.url.includes('/ovr_bookings?id=eq.bk_partial_1') && c.method === 'PATCH');
  assert.equal(bkSyncPatch.body.lodgify_sync_status, 'synced');
});
