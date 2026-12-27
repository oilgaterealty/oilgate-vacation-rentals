import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';
const SERVICE_KEY = 'fake-service-role-key';
const CRON_SECRET = 'fake-cron-secret';
const ADMIN_TOKEN = 'fake-admin-token';
const STRIPE_SECRET = 'sk_test_fake_round5b';
const WEBHOOK_SECRET = 'whsec_fake_round5b';
const LODGIFY_KEY = 'ldg_fake_round5b';

const dbHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json'
};

function makeEnv(overrides = {}) {
  const vars = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    OVR_CRON_SECRET: CRON_SECRET,
    OVR_ADMIN_CLAIM_TOKEN: ADMIN_TOKEN,
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_MODE: 'test',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PAYPAL_CLIENT_ID: 'pp_fake_id',
    PAYPAL_CLIENT_SECRET: 'pp_fake_secret',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'sign_fake_r5b',
    LODGIFY_API_KEY: LODGIFY_KEY,
    ...overrides
  };
  return (k) => vars[k];
}

function signStripeWebhook(payloadStr, secret, nowSec) {
  const sig = crypto.createHmac('sha256', secret).update(`${nowSec}.${payloadStr}`).digest('hex');
  return `t=${nowSec},v1=${sig}`;
}

function makeWebhookReq(eventObj, nowSec) {
  const body = JSON.stringify(eventObj);
  return new Request('https://fake.local/stripe-webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': signStripeWebhook(body, WEBHOOK_SECRET, nowSec)
    },
    body
  });
}

// ============================================================================
// GROUP A: Shared Refund Engine & Lodgify Foundations (#1, #3, #4, #5, #11, #13)
// ============================================================================

test('5B Item 11 (shared): isDefiniteProviderRefusal treats 401/408/409/429 as temporary, and Lodgify POST 401/408/409/429 stays creating/retryable', async () => {
  const depMod = await import('../supabase/functions/_shared/deposit-refund.ts');
  assert.equal(typeof depMod.isDefiniteProviderRefusal, 'function');
  for (const s of [401, 408, 409, 429, 500, 502, 503]) {
    assert.equal(depMod.isDefiniteProviderRefusal(s), false, `HTTP ${s} must be temporary`);
  }
  for (const s of [400, 403, 404, 422]) {
    assert.equal(depMod.isDefiniteProviderRefusal(s), true, `HTTP ${s} must be definite refusal`);
  }

  const { syncPaidBookingToLodgify } = await import('../supabase/functions/_shared/lodgify.ts');
  for (const tempStatus of [401, 408, 409, 429]) {
    const bRef = `OVR-BK-5B-LDG-${tempStatus}`;
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: `bk-5b-ldg-${tempStatus}`,
          booking_ref: bRef,
          property_id: '603326',
          checkout_mode: 'stay_with_deposit',
          arrival: '2027-04-01',
          departure: '2027-04-03',
          nights: 2,
          guests: 2,
          guest_name: 'Fake Guest',
          guest_email: 'ldg5b@example.com',
          nightly_rate_cents: 15000,
          lodging_subtotal_cents: 30000,
          total_cents: 40000,
          payment_status: 'paid',
          stripe_payment_intent_id: `pi_5b_ldg_${tempStatus}`,
          lodgify_sync_status: 'pending'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v2/availability/')) {
        return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-04-01', end: '2027-04-02', available: 1 }] }]), { status: 200 });
      }
      if (u.includes('/v1/reservation/booking') && init?.method === 'POST') {
        return new Response(JSON.stringify({ message: 'temp error' }), { status: tempStatus });
      }
      return new Response('{}', { status: 200 });
    };
    const res = await syncPaidBookingToLodgify(
      SUPABASE_URL,
      dbHeaders,
      db.tables.ovr_bookings[0],
      'Stripe',
      LODGIFY_KEY,
      fetchImpl,
      { nowMs: Date.parse('2027-03-01T12:00:00Z') }
    );
    assert.equal(res.action, 'failed', `Lodgify ${tempStatus} must not mark needs_review`);
    assert.equal(res.retryable, true, `Lodgify ${tempStatus} must be retryable`);
    const op = db.tables.ovr_payment_events.find((r) => r.stripe_event_id === `op:lodgify:${bRef}`);
    assert.equal(op?.event_type, 'op_lodgify:creating', `Lodgify ${tempStatus} must keep op_lodgify:creating`);
    assert.equal(db.tables.ovr_bookings[0].lodgify_sync_status, 'failed');
  }
});

test('5B Item 3 (shared): classifyStripeRefundAttribution honors manual attributions; fetchAllStripeDepositRefunds allows full-charge refund and flags partial ambiguous with refundId', async () => {
  const depMod = await import('../supabase/functions/_shared/deposit-refund.ts');
  const row = {
    id: 'dep-5b-3s',
    deposit_ref: 'OVR-DEP-5B-3S',
    booking_ref: 'OVR-BK-5B-3S',
    deposit_amount_cents: 10000,
    refunded_amount_cents: 0,
    deposit_status: 'collected',
    deposit_payment_intent_id: 'pi_5b_3s',
    deposit_charge_id: 'ch_5b_3s'
  };

  assert.equal(
    depMod.classifyStripeRefundAttribution({ id: 're_hand_stay', metadata: {} }, row, new Set(), new Map([['re_hand_stay', 'stay']])),
    'other'
  );
  assert.equal(
    depMod.classifyStripeRefundAttribution({ id: 're_hand_dep', metadata: {} }, row, new Set(), new Map([['re_hand_dep', 'deposit']])),
    'deposit'
  );
  assert.equal(
    depMod.classifyStripeRefundAttribution({ id: 're_hand_amb', metadata: {} }, row, new Set()),
    'ambiguous'
  );

  // Partial hand-made refund -> ambiguous_refund_attribution WITH ambiguousRefundId
  {
    const fetchPartial = async (url) => {
      const u = String(url);
      if (u.includes('/v1/refunds')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_partial_amb', amount: 5000, status: 'succeeded', charge: 'ch_5b_3s', metadata: {} }],
          has_more: false
        }), { status: 200 });
      }
      if (u.includes('/v1/charges/ch_5b_3s')) {
        return new Response(JSON.stringify({ id: 'ch_5b_3s', amount: 45000, amount_refunded: 5000, refunded: false }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await depMod.fetchAllStripeDepositRefunds(STRIPE_SECRET, row, fetchPartial, new Set());
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.equal(r.code, 'ambiguous_refund_attribution');
    assert.equal(r.ambiguousRefundId, 're_partial_amb');
  }

  // Full charge refund -> deposit is returned, NO error, capped at deposit_amount_cents
  {
    const fetchFull = async (url) => {
      const u = String(url);
      if (u.includes('/v1/refunds')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_full_hand', amount: 45000, status: 'succeeded', charge: 'ch_5b_3s', metadata: {} }],
          has_more: false
        }), { status: 200 });
      }
      if (u.includes('/v1/charges/ch_5b_3s')) {
        return new Response(JSON.stringify({ id: 'ch_5b_3s', amount: 45000, amount_refunded: 45000, refunded: true }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await depMod.fetchAllStripeDepositRefunds(STRIPE_SECRET, row, fetchFull, new Set());
    assert.equal(r.ok, true);
    assert.equal(r.settledCents, 10000);
    assert.equal(r.refunds.length, 1);
    assert.equal(r.refunds[0].id, 're_full_hand');
    assert.equal(r.refunds[0].cents, 10000);
  }
});

test('5B Item 5 (shared): PayPal linked-booking refund without our custom_id/invoice_id/known ID is ambiguous; full capture REFUNDED returns deposit', async () => {
  const depMod = await import('../supabase/functions/_shared/deposit-refund.ts');
  assert.equal(typeof depMod.classifyPaypalRefundAttribution, 'function');
  const row = {
    id: 'dep-5b-5p',
    deposit_ref: 'OVR-DEP-5B-5P',
    booking_ref: 'OVR-BK-5B-5P',
    deposit_amount_cents: 10000,
    refunded_amount_cents: 0,
    deposit_status: 'collected',
    deposit_payment_intent_id: 'paypal-order:ORD5B5P',
    deposit_charge_id: 'paypal:CAP5B5P'
  };

  // Hand-made stay refund on linked PayPal capture -> ambiguous (not counted as deposit!)
  {
    const fetchAmb = async () => new Response(JSON.stringify({
      id: 'CAP5B5P',
      status: 'PARTIALLY_REFUNDED',
      amount: { value: '450.00', currency_code: 'USD' },
      refunds: [{ id: 'PPR_HAND_STAY', status: 'COMPLETED', amount: { value: '100.00', currency_code: 'USD' } }]
    }), { status: 200 });
    const r = await depMod.fetchPayPalDepositRefunds('https://api-m.sandbox.paypal.com', 'tok', 'CAP5B5P', 'ORD5B5P', row, fetchAmb, new Set());
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.equal(r.code, 'ambiguous_refund_attribution');
    assert.equal(r.ambiguousRefundId, 'PPR_HAND_STAY');
  }

  // Known custom_id / invoice_id / knownDepositRefundIds / manual attribution='deposit' -> deposit
  assert.equal(depMod.classifyPaypalRefundAttribution({ id: 'PPR1', custom_id: 'op:deposit-refund:dep-5b-5p:1' }, row, new Set()), 'deposit');
  assert.equal(depMod.classifyPaypalRefundAttribution({ id: 'PPR2', invoice_id: 'ovr-pp-auto-refund-dep-5b-5p' }, row, new Set()), 'deposit');
  assert.equal(depMod.classifyPaypalRefundAttribution({ id: 'PPR3' }, row, new Set(['PPR3'])), 'deposit');
  assert.equal(depMod.classifyPaypalRefundAttribution({ id: 'PPR4' }, row, new Set(), { manualAttributions: new Map([['PPR4', 'stay']]) }), 'other');
  assert.equal(depMod.classifyPaypalRefundAttribution({ id: 'PPR5' }, row, new Set(), { manualAttributions: new Map([['PPR5', 'deposit']]) }), 'deposit');

  // Full capture REFUNDED -> deposit returned, no error, capped at deposit_amount_cents
  {
    const fetchFull = async () => new Response(JSON.stringify({
      id: 'CAP5B5P',
      status: 'REFUNDED',
      amount: { value: '450.00', currency_code: 'USD' },
      refunds: [{ id: 'PPR_FULL', status: 'COMPLETED', amount: { value: '450.00', currency_code: 'USD' } }]
    }), { status: 200 });
    const r = await depMod.fetchPayPalDepositRefunds('https://api-m.sandbox.paypal.com', 'tok', 'CAP5B5P', 'ORD5B5P', row, fetchFull, new Set());
    assert.equal(r.ok, true);
    assert.equal(r.settledCents, 10000);
    assert.equal(r.refunds[0].cents, 10000);
  }
});

test('5B Items 1 & 13 (shared): pending tracking keeps started_at, reconcile settles pending op, resolveDepositReviewOp closes review & acks failed', async () => {
  const depMod = await import('../supabase/functions/_shared/deposit-refund.ts');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_payment_events: [
        {
          stripe_event_id: 'op:deposit-refund:dep-5b-aux:1',
          event_type: 'op_deposit_refund:pending',
          charge_id: 'dep:dep-5b-aux',
          refund_id: 're_aux_1',
          payload_summary: { deposit_id: 'dep-5b-aux', seq: 1, refund_id: 're_aux_1', started_at: '2027-03-01T00:00:00.000Z' },
          received_at: '2027-03-01T00:00:00.000Z'
        },
        {
          stripe_event_id: 'op:deposit-review:dep-5b-aux',
          event_type: 'op_deposit_review:needs_review',
          charge_id: 'dep:dep-5b-aux',
          refund_id: 're_aux_fail',
          payload_summary: { deposit_id: 'dep-5b-aux', deposit_ref: 'OVR-DEP-AUX', failed_refund_id: 're_aux_fail', reason_code: 'refund_failed_after_settled' },
          received_at: '2027-03-02T00:00:00.000Z'
        }
      ]
    }
  });
  const sb = { supabaseUrl: SUPABASE_URL, dbHeaders, fetchImpl: (u, i) => db.handleRequest(u, i) };
  const row = { id: 'dep-5b-aux', deposit_ref: 'OVR-DEP-AUX', deposit_amount_cents: 10000, deposit_status: 'collected' };

  await depMod.trackPendingRefundOp(sb, row, 're_ext_pend', 'stripe', '2027-03-01T01:00:00.000Z');
  await depMod.trackPendingRefundOp(sb, row, 're_ext_pend', 'stripe', '2027-03-05T01:00:00.000Z');
  const pendRow = db.tables.ovr_payment_events.find((r) => r.stripe_event_id === 'op:deposit-pending:dep-5b-aux:re_ext_pend');
  assert.equal(pendRow?.payload_summary?.started_at, '2027-03-01T01:00:00.000Z');

  await depMod.reconcileDepositRefundOpsFromEntries(sb, 'dep-5b-aux', [
    { id: 're_aux_1', cents: 10000, state: 'settled', source: 'stripe' },
    { id: 're_ext_pend', cents: 5000, state: 'settled', source: 'stripe' }
  ], '2027-03-06T00:00:00.000Z');
  assert.equal(db.tables.ovr_payment_events.find((r) => r.stripe_event_id === 'op:deposit-refund:dep-5b-aux:1')?.event_type, 'op_deposit_refund:settled');
  assert.equal(db.tables.ovr_payment_events.find((r) => r.stripe_event_id === 'op:deposit-pending:dep-5b-aux:re_ext_pend')?.event_type, 'op_deposit_pending:resolved');

  await depMod.resolveDepositReviewOp(sb, 'dep-5b-aux', 'OVR-DEP-AUX', 'deposit_retained', '2027-03-07T00:00:00.000Z', { resolveRefundNeedsReview: true, ackFailed: true });
  assert.equal(db.tables.ovr_payment_events.find((r) => r.stripe_event_id === 'op:deposit-review:dep-5b-aux')?.event_type, 'op_deposit_review:resolved');
  const aux = await depMod.readDepositAuxOps(sb, 'dep-5b-aux');
  assert.equal(aux.ackedFailedIds.has('re_aux_fail'), true);
});
