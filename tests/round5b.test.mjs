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

// ============================================================================
// GROUP B: stripe-webhook (#1, #3, #4, #9, #13)
// ============================================================================

test('5B Item 9 (webhook): payment_intent.processing marks pending booking processing without Lodgify/deposit/points, never lowers paid/refunded, and payment_failed moves processing back to failed', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);

  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [
        {
          id: 'bk-5b-proc', booking_ref: 'OVR-BK-5B-PROC', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-04-10', departure: '2027-04-12',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'proc@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'pending_payment', deposit_status: 'pending',
          stripe_payment_intent_id: 'pi_5b_proc'
        },
        {
          id: 'bk-5b-paid', booking_ref: 'OVR-BK-5B-PAID', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-04-15', departure: '2027-04-17',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'paid@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          stripe_payment_intent_id: 'pi_5b_paid'
        },
        {
          id: 'bk-5b-ref', booking_ref: 'OVR-BK-5B-REF', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-04-20', departure: '2027-04-22',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'ref@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'refunded', deposit_status: 'refunded_full',
          stripe_payment_intent_id: 'pi_5b_ref'
        }
      ],
      ovr_security_deposits: [{
        id: 'dep-5b-proc', deposit_ref: 'OVR-DEP-5B-PROC', booking_id: 'bk-5b-proc', booking_ref: 'OVR-BK-5B-PROC',
        property_id: '603326', guest_name: 'Fake Guest', guest_email: 'proc@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'pending',
        deposit_payment_intent_id: 'pi_5b_proc'
      }]
    }
  });
  let lodgifyCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('lodgify.com')) { lodgifyCalls += 1; return new Response('{}', { status: 200 }); }
    return new Response('{}', { status: 200 });
  };

  // 1. pending_payment -> processing (no Lodgify, deposit stays pending)
  const r1 = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_proc_1', type: 'payment_intent.processing',
    data: { object: { id: 'pi_5b_proc', amount: 40000, currency: 'usd', status: 'processing', metadata: { booking_ref: 'OVR-BK-5B-PROC', checkout_mode: 'stay_with_deposit' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r1.status, 200);
  assert.equal(db.tables.ovr_bookings.find((b) => b.id === 'bk-5b-proc').payment_status, 'processing');
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'pending');
  assert.equal(lodgifyCalls, 0);

  // 2. Late processing never lowers paid or refunded
  const r2 = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_proc_2', type: 'payment_intent.processing',
    data: { object: { id: 'pi_5b_paid', amount: 40000, currency: 'usd', status: 'processing', metadata: { booking_ref: 'OVR-BK-5B-PAID' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r2.status, 200);
  assert.equal(db.tables.ovr_bookings.find((b) => b.id === 'bk-5b-paid').payment_status, 'paid');

  const r3 = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_proc_3', type: 'payment_intent.processing',
    data: { object: { id: 'pi_5b_ref', amount: 40000, currency: 'usd', status: 'processing', metadata: { booking_ref: 'OVR-BK-5B-REF' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r3.status, 200);
  assert.equal(db.tables.ovr_bookings.find((b) => b.id === 'bk-5b-ref').payment_status, 'refunded');

  // 3. processing -> payment_failed moves back to failed
  const r4 = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_proc_4', type: 'payment_intent.payment_failed',
    data: { object: { id: 'pi_5b_proc', amount: 40000, currency: 'usd', status: 'requires_payment_method', metadata: { booking_ref: 'OVR-BK-5B-PROC' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r4.status, 200);
  assert.equal(db.tables.ovr_bookings.find((b) => b.id === 'bk-5b-proc').payment_status, 'failed');
});

test('5B Item 1 (webhook): pending-then-failed refund flags deposit for review when money is still owed', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-1w', booking_ref: 'OVR-BK-5B-1W', property_id: '603326',
        checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
        nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'w1@example.invalid',
        nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
        total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
        refunded_amount_cents: 0, stripe_payment_intent_id: 'pi_5b_1w'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-1w', deposit_ref: 'OVR-DEP-5B-1W', booking_id: 'bk-5b-1w', booking_ref: 'OVR-BK-5B-1W',
        property_id: '603326', guest_name: 'Fake Guest', guest_email: 'w1@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        deposit_payment_intent_id: 'pi_5b_1w', deposit_charge_id: 'ch_5b_1w'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-ledger:dep-5b-1w',
        event_type: 'op_deposit_ledger:1',
        charge_id: 'dep:dep-5b-1w',
        refund_id: 're_5b_1w',
        payload_summary: {
          deposit_id: 'dep-5b-1w', seq: 1, settled_cents: 0, pending_cents: 10000, reserved_cents: 10000,
          refunds: { re_5b_1w: { cents: 10000, state: 'pending', source: 'stripe' } }
        }
      }]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds/re_5b_1w')) {
      return new Response(JSON.stringify({ id: 're_5b_1w', amount: 10000, status: 'failed', charge: 'ch_5b_1w', payment_intent: 'pi_5b_1w' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const r = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_1w_fail', type: 'refund.failed',
    data: { object: { id: 're_5b_1w', amount: 10000, status: 'failed', charge: 'ch_5b_1w', payment_intent: 'pi_5b_1w', metadata: { deposit_id: 'dep-5b-1w', purpose: 'auto_refundable_security_deposit_refund' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  const dep = db.tables.ovr_security_deposits[0];
  assert.equal(dep.claim_hold, true);
  assert.equal(dep.auto_refund_error, 'refund_failed_needs_review');
  const rev = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-1w');
  assert.equal(rev?.event_type, 'op_deposit_review:needs_review');
});

test('5B Item 3 (webhook): charge.refunded without refund list reads Stripe refunds; full charge refund closes cleanly; partial ambiguous flags review & acks 200', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);

  // Case A: Full charge refund with NO obj.refunds field (newer Stripe API versions)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-5b-3full', booking_ref: 'OVR-BK-5B-3FULL', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'w3f@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          refunded_amount_cents: 0, stripe_payment_intent_id: 'pi_5b_3full'
        }],
        ovr_security_deposits: [{
          id: 'dep-5b-3full', deposit_ref: 'OVR-DEP-5B-3FULL', booking_id: 'bk-5b-3full', booking_ref: 'OVR-BK-5B-3FULL',
          property_id: '603326', guest_name: 'Fake Guest', guest_email: 'w3f@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          deposit_payment_intent_id: 'pi_5b_3full', deposit_charge_id: 'ch_5b_3full'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds?')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_5b_3full', amount: 40000, status: 'succeeded', charge: 'ch_5b_3full', metadata: {} }],
          has_more: false
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleStripeWebhook(makeWebhookReq({
      id: 'evt_5b_3full', type: 'charge.refunded',
      data: { object: { id: 'ch_5b_3full', payment_intent: 'pi_5b_3full', amount: 40000, amount_refunded: 40000, refunded: true } }
    }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 200);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
    assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error ?? null, null);
  }

  // Case B: Partial hand-made refund without metadata -> flags review & returns 200 (no 503 retry storm)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-5b-3part', booking_ref: 'OVR-BK-5B-3PART', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'w3p@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          refunded_amount_cents: 0, stripe_payment_intent_id: 'pi_5b_3part'
        }],
        ovr_security_deposits: [{
          id: 'dep-5b-3part', deposit_ref: 'OVR-DEP-5B-3PART', booking_id: 'bk-5b-3part', booking_ref: 'OVR-BK-5B-3PART',
          property_id: '603326', guest_name: 'Fake Guest', guest_email: 'w3p@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          deposit_payment_intent_id: 'pi_5b_3part', deposit_charge_id: 'ch_5b_3part'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds?')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_5b_3part', amount: 5000, status: 'succeeded', charge: 'ch_5b_3part', metadata: {} }],
          has_more: false
        }), { status: 200 });
      }
      if (u.includes('/v1/charges/ch_5b_3part')) {
        return new Response(JSON.stringify({ id: 'ch_5b_3part', amount: 40000, amount_refunded: 5000, refunded: false }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleStripeWebhook(makeWebhookReq({
      id: 'evt_5b_3part', type: 'charge.refunded',
      data: { object: { id: 'ch_5b_3part', payment_intent: 'pi_5b_3part', amount: 40000, amount_refunded: 5000, refunded: false } }
    }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 200);
    assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error, 'ambiguous_refund_attribution');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 0);
    const rev = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-3part');
    assert.equal(rev?.event_type, 'op_deposit_review:needs_review');
    assert.equal(rev?.payload_summary?.reason_code, 'ambiguous_refund_attribution');
  }
});

test('5B Item 4 (webhook): verified failed refund flags review even when ledger already says failed if ledger settled total < row settled total', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-4', booking_ref: 'OVR-BK-5B-4', property_id: '603326',
        checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
        nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'w4@example.invalid',
        nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
        total_cents: 40000, payment_status: 'paid', deposit_status: 'refunded_full',
        refunded_amount_cents: 10000, stripe_payment_intent_id: 'pi_5b_4', deposit_refund_id: 're_5b_4', stripe_refund_id: 're_5b_4'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-4', deposit_ref: 'OVR-DEP-5B-4', booking_id: 'bk-5b-4', booking_ref: 'OVR-BK-5B-4',
        property_id: '603326', guest_name: 'Fake Guest', guest_email: 'w4@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 10000, deposit_status: 'refunded_full',
        deposit_payment_intent_id: 'pi_5b_4', deposit_charge_id: 'ch_5b_4', deposit_refund_id: 're_5b_4', stripe_refund_id: 're_5b_4'
      }],
      // Simulate crash between ledger write (already says failed, settled=0) and deposit row update (still refunded_full=10000)!
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-ledger:dep-5b-4',
        event_type: 'op_deposit_ledger:2',
        charge_id: 'dep:dep-5b-4',
        refund_id: 're_5b_4',
        payload_summary: {
          deposit_id: 'dep-5b-4', seq: 2, settled_cents: 0, pending_cents: 0, reserved_cents: 0,
          refunds: { re_5b_4: { cents: 10000, state: 'failed', source: 'stripe' } }
        }
      }]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds/re_5b_4')) {
      return new Response(JSON.stringify({ id: 're_5b_4', amount: 10000, status: 'failed', charge: 'ch_5b_4', payment_intent: 'pi_5b_4' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const r = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_4_retry', type: 'refund.failed',
    data: { object: { id: 're_5b_4', amount: 10000, status: 'failed', charge: 'ch_5b_4', payment_intent: 'pi_5b_4', metadata: { deposit_id: 'dep-5b-4', purpose: 'auto_refundable_security_deposit_refund' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  const dep = db.tables.ovr_security_deposits[0];
  assert.equal(dep.deposit_status, 'collected');
  assert.equal(dep.refunded_amount_cents, 0);
  assert.equal(dep.claim_hold, true);
  assert.equal(dep.auto_refund_error, 'refund_failed_needs_review');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-4')?.event_type, 'op_deposit_review:needs_review');
});

test('5B Item 13 (webhook): refund.updated settled settles matching op_deposit_refund:pending row and closes review row on full refund', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-13w', booking_ref: 'OVR-BK-5B-13W', property_id: '603326',
        checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
        nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'w13@example.invalid',
        nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
        total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
        refunded_amount_cents: 0, stripe_payment_intent_id: 'pi_5b_13w'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-13w', deposit_ref: 'OVR-DEP-5B-13W', booking_id: 'bk-5b-13w', booking_ref: 'OVR-BK-5B-13W',
        property_id: '603326', guest_name: 'Fake Guest', guest_email: 'w13@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        deposit_payment_intent_id: 'pi_5b_13w', deposit_charge_id: 'ch_5b_13w',
        auto_refund_error: 'refund_failed_needs_review'
      }],
      ovr_payment_events: [
        {
          stripe_event_id: 'op:deposit-refund:dep-5b-13w:1',
          event_type: 'op_deposit_refund:pending',
          charge_id: 'dep:dep-5b-13w',
          refund_id: 're_5b_13w',
          payload_summary: { deposit_id: 'dep-5b-13w', seq: 1, refund_id: 're_5b_13w' }
        },
        {
          stripe_event_id: 'op:deposit-review:dep-5b-13w',
          event_type: 'op_deposit_review:needs_review',
          charge_id: 'dep:dep-5b-13w',
          payload_summary: { deposit_id: 'dep-5b-13w', deposit_ref: 'OVR-DEP-5B-13W', reason_code: 'refund_failed_after_settled' }
        }
      ]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    return new Response('{}', { status: 200 });
  };
  const r = await handleStripeWebhook(makeWebhookReq({
    id: 'evt_5b_13w_ok', type: 'refund.updated',
    data: { object: { id: 're_5b_13w', amount: 10000, status: 'succeeded', charge: 'ch_5b_13w', payment_intent: 'pi_5b_13w', metadata: { deposit_id: 'dep-5b-13w', purpose: 'auto_refundable_security_deposit_refund' } } }
  }, nowSec), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error, null);
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-5b-13w:1')?.event_type, 'op_deposit_refund:settled');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-13w')?.event_type, 'op_deposit_review:resolved');
});

// ============================================================================
// GROUP C: refund-security-deposit (#1, #3, #5, #10, #11, #12, #13)
// ============================================================================

function makeClaimReq(body) {
  return new Request('https://fake.local/refund-security-deposit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify(body)
  });
}

test('5B Item 12 (claim tool): pause_claim_hold accepts refunded_partial and resolve_partial_refund enforces remaining cap', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-12c', booking_ref: 'OVR-BK-5B-12C', property_id: '603326',
        checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
        nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'c12@example.invalid',
        nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
        total_cents: 40000, payment_status: 'paid', deposit_status: 'refunded_partial',
        refunded_amount_cents: 4000, stripe_payment_intent_id: 'pi_5b_12c'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-12c', deposit_ref: 'OVR-DEP-5B-12C', booking_id: 'bk-5b-12c', booking_ref: 'OVR-BK-5B-12C',
        property_id: '603326', guest_name: 'Fake Guest', guest_email: 'c12@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 4000, deposit_status: 'refunded_partial',
        claim_hold: false, deposit_payment_intent_id: 'pi_5b_12c', deposit_charge_id: 'ch_5b_12c'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-ledger:dep-5b-12c',
        event_type: 'op_deposit_ledger:1',
        charge_id: 'dep:dep-5b-12c',
        payload_summary: {
          deposit_id: 'dep-5b-12c', seq: 1, settled_cents: 4000, pending_cents: 0, reserved_cents: 4000,
          refunds: { re_5b_12c_1: { cents: 4000, state: 'settled', source: 'stripe' } }
        }
      }]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        data: [{ id: 're_5b_12c_1', amount: 4000, status: 'succeeded', charge: 'ch_5b_12c', metadata: { deposit_id: 'dep-5b-12c', purpose: 'damage_claim_resolution_refund' } }],
        has_more: false
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const rHold = await handleRefundSecurityDeposit(
    makeClaimReq({ depositId: 'dep-5b-12c', action: 'pause_claim_hold', claimHoldReason: 'follow-up inspection' }),
    { env: makeEnv(), now: () => now, fetchImpl }
  );
  assert.equal(rHold.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].claim_hold, true);

  const rOver = await handleRefundSecurityDeposit(
    makeClaimReq({ depositId: 'dep-5b-12c', action: 'resolve_partial_refund', refundAmountCents: 6001 }),
    { env: makeEnv(), now: () => now, fetchImpl }
  );
  assert.equal(rOver.status, 400);
});

test('5B Items 3 & 5 (claim tool): classify_refund settles ambiguous Stripe and PayPal refunds as stay or deposit', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');

  // Case A: Stripe refund classified as "stay" clears review + auto_refund_error without counting toward deposit
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-5b-cls-s', booking_ref: 'OVR-BK-5B-CLS-S', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'cs@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          stripe_payment_intent_id: 'pi_5b_cls_s'
        }],
        ovr_security_deposits: [{
          id: 'dep-5b-cls-s', deposit_ref: 'OVR-DEP-5B-CLS-S', booking_id: 'bk-5b-cls-s', booking_ref: 'OVR-BK-5B-CLS-S',
          property_id: '603326', guest_name: 'Fake Guest', guest_email: 'cs@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          deposit_payment_intent_id: 'pi_5b_cls_s', deposit_charge_id: 'ch_5b_cls_s',
          auto_refund_error: 'ambiguous_refund_attribution'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-review:dep-5b-cls-s',
          event_type: 'op_deposit_review:needs_review',
          charge_id: 'dep:dep-5b-cls-s',
          refund_id: 're_amb_stay',
          payload_summary: { deposit_id: 'dep-5b-cls-s', deposit_ref: 'OVR-DEP-5B-CLS-S', reason_code: 'ambiguous_refund_attribution' }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds/re_amb_stay')) {
        return new Response(JSON.stringify({ id: 're_amb_stay', amount: 5000, status: 'succeeded', charge: 'ch_5b_cls_s', payment_intent: 'pi_5b_cls_s' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleRefundSecurityDeposit(
      makeClaimReq({ depositId: 'dep-5b-cls-s', action: 'classify_refund', refundId: 're_amb_stay', attribution: 'stay' }),
      { env: makeEnv(), now: () => now, fetchImpl }
    );
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.attribution, 'stay');
    assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error, null);
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 0);
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-cls-s')?.event_type, 'op_deposit_review:resolved');
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:refund-attribution:dep-5b-cls-s:re_amb_stay')?.event_type, 'op_refund_attribution:stay');
  }

  // Case B: PayPal refund classified as "deposit" records settled amount, updates booking, closes review
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-5b-cls-p', booking_ref: 'OVR-BK-5B-CLS-P', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
          nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'cp@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          paypal_order_id: 'ORD_5B_CLS_P'
        }],
        ovr_security_deposits: [{
          id: 'dep-5b-cls-p', deposit_ref: 'OVR-DEP-5B-CLS-P', booking_id: 'bk-5b-cls-p', booking_ref: 'OVR-BK-5B-CLS-P',
          property_id: '603326', guest_name: 'Fake Guest', guest_email: 'cp@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          deposit_payment_intent_id: 'paypal-order:ORD_5B_CLS_P', deposit_charge_id: 'paypal:CAP_5B_CLS_P',
          auto_refund_error: 'ambiguous_refund_attribution'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-review:dep-5b-cls-p',
          event_type: 'op_deposit_review:needs_review',
          charge_id: 'dep:dep-5b-cls-p',
          refund_id: 'PPR_AMB_DEP',
          payload_summary: { deposit_id: 'dep-5b-cls-p', deposit_ref: 'OVR-DEP-5B-CLS-P', reason_code: 'ambiguous_refund_attribution' }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'pp_tok' }), { status: 200 });
      if (u.includes('/v2/payments/captures/CAP_5B_CLS_P')) {
        return new Response(JSON.stringify({
          id: 'CAP_5B_CLS_P',
          status: 'PARTIALLY_REFUNDED',
          amount: { value: '400.00', currency_code: 'USD' },
          refunds: [{ id: 'PPR_AMB_DEP', status: 'COMPLETED', amount: { value: '100.00', currency_code: 'USD' } }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleRefundSecurityDeposit(
      makeClaimReq({ depositId: 'dep-5b-cls-p', action: 'classify_refund', refundId: 'PPR_AMB_DEP', attribution: 'deposit' }),
      { env: makeEnv(), now: () => now, fetchImpl }
    );
    assert.equal(r.status, 200);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
    assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error, null);
    assert.equal(db.tables.ovr_bookings[0].deposit_status, 'refunded_full');
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-cls-p')?.event_type, 'op_deposit_review:resolved');
  }
});

test('5B Items 1, 10, 11 (claim tool): immediate failed refund flags review, 429 stays creating, post-refund ledger failure returns 503', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');

  // Case A: Stripe returns HTTP 200 with status="failed" immediately -> flag review, return 409
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-immfail', deposit_ref: 'OVR-DEP-5B-IMMFAIL', property_id: '603326',
          guest_name: 'Fake Guest', guest_email: 'imm@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: true, claim_hold_reason: 'damage',
          deposit_payment_intent_id: 'pi_5b_imm', deposit_charge_id: 'ch_5b_imm'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 're_imm_fail', status: 'failed', amount: 5000, charge: 'ch_5b_imm' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleRefundSecurityDeposit(
      makeClaimReq({ depositId: 'dep-5b-immfail', action: 'resolve_partial_refund', refundAmountCents: 5000 }),
      { env: makeEnv(), now: () => now, fetchImpl }
    );
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.code, 'refund_failed_needs_review');
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-immfail')?.event_type, 'op_deposit_review:needs_review');
  }

  // Case B: Stripe POST returns 429 -> op stays op_deposit_refund:creating (temporary refusal)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-429c', deposit_ref: 'OVR-DEP-5B-429C', property_id: '603326',
          guest_name: 'Fake Guest', guest_email: 'c429@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: true, claim_hold_reason: 'damage',
          deposit_payment_intent_id: 'pi_5b_429c', deposit_charge_id: 'ch_5b_429c'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: { code: 'rate_limit' } }), { status: 429 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleRefundSecurityDeposit(
      makeClaimReq({ depositId: 'dep-5b-429c', action: 'resolve_partial_refund', refundAmountCents: 5000 }),
      { env: makeEnv(), now: () => now, fetchImpl }
    );
    assert.equal(r.status, 429);
    const op = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-5b-429c:1');
    assert.equal(op?.event_type, 'op_deposit_refund:creating');
  }

  // Case C: post-refund ledger write fails -> 503 (never silently writes stale totals)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-10c', deposit_ref: 'OVR-DEP-5B-10C', property_id: '603326',
          guest_name: 'Fake Guest', guest_email: 'c10@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: true, claim_hold_reason: 'damage',
          deposit_payment_intent_id: 'pi_5b_10c', deposit_charge_id: 'ch_5b_10c'
        }]
      }
    });
    let postedRefund = false;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (postedRefund && u.includes('/ovr_payment_events') && (init?.method === 'POST' || init?.method === 'PATCH')) {
        return new Response('db down', { status: 503 });
      }
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        postedRefund = true;
        return new Response(JSON.stringify({ id: 're_5b_10c', status: 'succeeded', amount: 5000, charge: 'ch_5b_10c' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleRefundSecurityDeposit(
      makeClaimReq({ depositId: 'dep-5b-10c', action: 'resolve_partial_refund', refundAmountCents: 5000 }),
      { env: makeEnv(), now: () => now, fetchImpl }
    );
    assert.equal(r.status, 503);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  }
});

test('5B Item 13 (claim tool): retain clears auto_refund_error and closes op_deposit_review:needs_review', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-13r', booking_ref: 'OVR-BK-5B-13R', property_id: '603326',
        checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
        nights: 2, guests: 2, guest_name: 'Fake Guest', guest_email: 'c13@example.invalid',
        nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
        total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
        stripe_payment_intent_id: 'pi_5b_13r'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-13r', deposit_ref: 'OVR-DEP-5B-13R', booking_id: 'bk-5b-13r', booking_ref: 'OVR-BK-5B-13R',
        property_id: '603326', guest_name: 'Fake Guest', guest_email: 'c13@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage', auto_refund_error: 'refund_failed_needs_review',
        deposit_payment_intent_id: 'pi_5b_13r'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-review:dep-5b-13r',
        event_type: 'op_deposit_review:needs_review',
        charge_id: 'dep:dep-5b-13r',
        refund_id: 're_5b_13r_fail',
        payload_summary: { deposit_id: 'dep-5b-13r', deposit_ref: 'OVR-DEP-5B-13R', failed_refund_id: 're_5b_13r_fail', reason_code: 'refund_failed_after_settled' }
      }]
    }
  });
  const r = await handleRefundSecurityDeposit(
    makeClaimReq({ depositId: 'dep-5b-13r', action: 'retain', claimHoldReason: 'confirmed damage' }),
    { env: makeEnv(), now: () => now, fetchImpl: (u, i) => db.handleRequest(u, i) }
  );
  assert.equal(r.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'retained');
  assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error, null);
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-13r')?.event_type, 'op_deposit_review:resolved');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-failed-ack:dep-5b-13r:re_5b_13r_fail')?.event_type, 'op_deposit_failed_ack:acked');
});

// ============================================================================
// GROUP D1: auto-refund-deposits Refund Loop (#1, #3, #4, #5, #10, #11, #12, #13)
// ============================================================================

function makeAutoReq(body = {}) {
  return new Request('https://fake.local/auto-refund-deposits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify(body)
  });
}

test('5B Item 1 (auto-refund): claim_already_recorded with money owed, immediate failed POST, and pending-then-failed flag review', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const pastDue = '2027-03-08T12:00:00.000Z';

  // Case A: claim_already_recorded with money still owed -> 409 needsPerson (NOT skipped_locked 200)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-d1-claim', deposit_ref: 'OVR-DEP-5B-D1-CLM', property_id: '603326',
          guest_name: 'Fake', guest_email: 'd1clm@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_5b_d1_clm', deposit_charge_id: 'ch_5b_d1_clm'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-refund:dep-5b-d1-claim:1',
          event_type: 'op_deposit_refund:failed',
          charge_id: 'dep:dep-5b-d1-claim',
          refund_id: 're_old_fail',
          payload_summary: {
            deposit_id: 'dep-5b-d1-claim', deposit_ref: 'OVR-DEP-5B-D1-CLM',
            claim_key: 'ovr-auto-refund-dep-5b-d1-claim',
            idempotency_key: 'ovr-auto-refund-dep-5b-d1-claim',
            requested_cents: 10000, seq: 1, provider: 'stripe', refund_id: 're_old_fail'
          }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        throw new Error('must not blindly POST when claim_already_recorded');
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.skipped_locked, 0);
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-5B-D1-CLM' && /claim_already_recorded/.test(x.code)), true);
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-d1-claim')?.event_type, 'op_deposit_review:needs_review');
  }

  // Case B: immediate failed POST answer on Stripe -> flags review, refunded=0, 409 needsPerson
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-d1-imm-s', deposit_ref: 'OVR-DEP-5B-D1-IMMS', property_id: '603326',
          guest_name: 'Fake', guest_email: 'd1imms@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_5b_d1_imms', deposit_charge_id: 'ch_5b_d1_imms'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 're_d1_imms', status: 'failed', amount: 10000, charge: 'ch_5b_d1_imms' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.refunded, 0);
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-5B-D1-IMMS' && x.code === 'refund_failed_needs_review'), true);
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-d1-imm-s')?.event_type, 'op_deposit_review:needs_review');
  }

  // Case C: immediate failed POST answer on PayPal -> flags review, refunded=0, 409 needsPerson
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-d1-imm-p', deposit_ref: 'OVR-DEP-5B-D1-IMMP', property_id: '603326',
          guest_name: 'Fake', guest_email: 'd1immp@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'paypal-order:ORD_D1_IMMP', deposit_charge_id: 'paypal:CAP_D1_IMMP'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'pp_tok' }), { status: 200 });
      if (u.includes('/v2/payments/captures/CAP_D1_IMMP/refund') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'PPR_D1_IMMP', status: 'FAILED', amount: { value: '100.00', currency_code: 'USD' } }), { status: 201 });
      }
      if (u.includes('/v2/payments/captures/CAP_D1_IMMP')) {
        return new Response(JSON.stringify({ id: 'CAP_D1_IMMP', status: 'COMPLETED', amount: { value: '100.00', currency_code: 'USD' }, refunds: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.refunded, 0);
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-5B-D1-IMMP' && x.code === 'refund_failed_needs_review'), true);
  }

  // Case D: pending-then-failed refund seen in PayPal history -> flags review + needsPerson
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-5b-d1-pf', deposit_ref: 'OVR-DEP-5B-D1-PF', property_id: '603326',
          guest_name: 'Fake', guest_email: 'd1pf@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'paypal-order:ORD_D1_PF', deposit_charge_id: 'paypal:CAP_D1_PF'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-ledger:dep-5b-d1-pf',
          event_type: 'op_deposit_ledger:1',
          charge_id: 'dep:dep-5b-d1-pf',
          payload_summary: {
            deposit_id: 'dep-5b-d1-pf', seq: 1, settled_cents: 0, pending_cents: 10000, reserved_cents: 10000,
            refunds: { PPR_D1_PF: { cents: 10000, state: 'pending', source: 'paypal' } }
          }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'pp_tok' }), { status: 200 });
      if (u.includes('/v2/payments/captures/CAP_D1_PF')) {
        return new Response(JSON.stringify({
          id: 'CAP_D1_PF', status: 'COMPLETED', amount: { value: '100.00', currency_code: 'USD' },
          refunds: [{ id: 'PPR_D1_PF', status: 'FAILED', amount: { value: '100.00', currency_code: 'USD' } }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-5B-D1-PF' && x.code === 'refund_failed_needs_review'), true);
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-5b-d1-pf')?.event_type, 'op_deposit_review:needs_review');
  }
});

test('5B Item 3 (auto-refund): partial hand-made Stripe refund alerts once-daily (409 then 200) without blocking normal deposits; full-charge refund records refunded_full cleanly', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const pastDue = '2027-03-08T12:00:00.000Z';

  // Partial ambiguous + normal deposit in same run
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [
          {
            id: 'bk-d1-amb', booking_ref: 'OVR-BK-D1-AMB', property_id: '603326',
            arrival: '2027-03-01', departure: '2027-03-03', nights: 2, guests: 2,
            guest_name: 'Amb', guest_email: 'amb@example.invalid',
            nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
            total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
            stripe_payment_intent_id: 'pi_d1_amb'
          },
          {
            id: 'bk-d1-ok', booking_ref: 'OVR-BK-D1-OK', property_id: '603326',
            arrival: '2027-03-01', departure: '2027-03-03', nights: 2, guests: 2,
            guest_name: 'Ok', guest_email: 'ok@example.invalid',
            nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
            total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
            stripe_payment_intent_id: 'pi_d1_ok'
          }
        ],
        ovr_security_deposits: [
          {
            id: 'dep-d1-amb', deposit_ref: 'OVR-DEP-D1-AMB', booking_id: 'bk-d1-amb', booking_ref: 'OVR-BK-D1-AMB',
            property_id: '603326', guest_name: 'Amb', guest_email: 'amb@example.invalid',
            deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
            auto_refund_at: pastDue, claim_hold: false,
            deposit_payment_intent_id: 'pi_d1_amb', deposit_charge_id: 'ch_d1_amb'
          },
          {
            id: 'dep-d1-ok', deposit_ref: 'OVR-DEP-D1-OK', booking_id: 'bk-d1-ok', booking_ref: 'OVR-BK-D1-OK',
            property_id: '603326', guest_name: 'Ok', guest_email: 'ok@example.invalid',
            deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
            auto_refund_at: pastDue, claim_hold: false,
            deposit_payment_intent_id: 'pi_d1_ok', deposit_charge_id: 'ch_d1_ok'
          }
        ]
      }
    });
    let normalPosted = 0;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && u.includes('pi_d1_amb')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_d1_amb', amount: 5000, status: 'succeeded', charge: 'ch_d1_amb', metadata: {} }],
          has_more: false
        }), { status: 200 });
      }
      if (u.includes('/v1/charges/ch_d1_amb')) {
        return new Response(JSON.stringify({ id: 'ch_d1_amb', amount: 40000, amount_refunded: 5000, refunded: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && u.includes('pi_d1_ok') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        normalPosted += 1;
        return new Response(JSON.stringify({ id: 're_d1_ok', amount: 10000, status: 'succeeded', charge: 'ch_d1_ok' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const r1 = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r1.status, 409, 'ambiguous deposit must return 409 (NOT 500)');
    const j1 = await r1.json();
    assert.equal(j1.errors.length, 0);
    assert.equal(normalPosted, 1, 'normal deposit must still be refunded');
    assert.equal(db.tables.ovr_security_deposits.find((d) => d.id === 'dep-d1-ok').deposit_status, 'refunded_full');
    assert.equal(j1.needsPerson.some((x) => x.ref === 'OVR-DEP-D1-AMB' && /ambiguous_refund_attribution/.test(x.code)), true);

    // Same-day rerun -> 200 deduped!
    const r2 = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.needsPerson.length, 0);
  }

  // Full-charge hand-made refund (including split $350 stay + $50 ambiguous = $400/$400) -> 200 refunded_full
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-d1-full', booking_ref: 'OVR-BK-D1-FULL', property_id: '603326',
          arrival: '2027-03-01', departure: '2027-03-03', nights: 2, guests: 2,
          guest_name: 'Full', guest_email: 'full@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          stripe_payment_intent_id: 'pi_d1_full'
        }],
        ovr_security_deposits: [{
          id: 'dep-d1-full', deposit_ref: 'OVR-DEP-D1-FULL', booking_id: 'bk-d1-full', booking_ref: 'OVR-BK-D1-FULL',
          property_id: '603326', guest_name: 'Full', guest_email: 'full@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_d1_full', deposit_charge_id: 'ch_d1_full'
        }]
      }
    });
    let posted = 0;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          data: [
            { id: 're_stay_350', amount: 35000, status: 'succeeded', charge: 'ch_d1_full', metadata: { purpose: 'stay_refund' } },
            { id: 're_amb_50', amount: 5000, status: 'succeeded', charge: 'ch_d1_full', metadata: {} }
          ],
          has_more: false
        }), { status: 200 });
      }
      if (u.includes('/v1/charges/ch_d1_full')) {
        return new Response(JSON.stringify({ id: 'ch_d1_full', amount: 40000, amount_refunded: 40000, refunded: true }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        posted += 1;
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 200);
    assert.equal(posted, 0);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
  }
});

test('5B Items 4 & 5 (auto-refund): ledger-lower-than-row crash recovery; manual PayPal stay refund ambiguous until classified then full $100 refunded', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const pastDue = '2027-03-08T12:00:00.000Z';

  // Item 4: ledger already failed (settled_cents=0) while row still says refunded_amount_cents=10000 (refunded_partial or collected)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-d1-4', deposit_ref: 'OVR-DEP-D1-4', property_id: '603326',
          guest_name: 'Crash', guest_email: 'crash@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 5000, deposit_status: 'refunded_partial',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_d1_4', deposit_charge_id: 'ch_d1_4'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-ledger:dep-d1-4',
          event_type: 'op_deposit_ledger:2',
          charge_id: 'dep:dep-d1-4',
          payload_summary: {
            deposit_id: 'dep-d1-4', seq: 2, settled_cents: 0, pending_cents: 0, reserved_cents: 0,
            refunds: { re_d1_4_fail: { cents: 5000, state: 'failed', source: 'stripe' } }
          }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_d1_4_fail', amount: 5000, status: 'failed', charge: 'ch_d1_4', metadata: { deposit_id: 'dep-d1-4' } }],
          has_more: false
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-D1-4' && x.code === 'refund_failed_needs_review'), true);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'collected');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 0);
  }

  // Item 5: manual PayPal stay refund without our metadata -> ambiguous first, then after classify_refund="stay", full $100 refunded!
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-d1-5', booking_ref: 'OVR-BK-D1-5', property_id: '603326',
          arrival: '2027-03-01', departure: '2027-03-03', nights: 2, guests: 2,
          guest_name: 'PP', guest_email: 'pp5@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
          paypal_order_id: 'ORD_D1_5'
        }],
        ovr_security_deposits: [{
          id: 'dep-d1-5', deposit_ref: 'OVR-DEP-D1-5', booking_id: 'bk-d1-5', booking_ref: 'OVR-BK-D1-5',
          property_id: '603326', guest_name: 'PP', guest_email: 'pp5@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'paypal-order:ORD_D1_5', deposit_charge_id: 'paypal:CAP_D1_5'
        }]
      }
    });
    let postedAmount = null;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'pp_tok' }), { status: 200 });
      if (u.includes('/v2/payments/captures/CAP_D1_5/refund') && init?.method === 'POST') {
        const b = JSON.parse(String(init.body || '{}'));
        postedAmount = b.amount?.value;
        return new Response(JSON.stringify({ id: 'PPR_D1_5_DEP', status: 'COMPLETED', amount: { value: postedAmount, currency_code: 'USD' } }), { status: 201 });
      }
      if (u.includes('/v2/payments/captures/CAP_D1_5')) {
        return new Response(JSON.stringify({
          id: 'CAP_D1_5', status: 'PARTIALLY_REFUNDED', amount: { value: '400.00', currency_code: 'USD' },
          refunds: [{ id: 'PPR_D1_5_STAY', status: 'COMPLETED', amount: { value: '100.00', currency_code: 'USD' } }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r1 = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r1.status, 409);
    assert.equal(postedAmount, null, 'must NOT count ambiguous PayPal refund or short guest');

    const rCls = await handleRefundSecurityDeposit(
      makeClaimReq({ depositId: 'dep-d1-5', action: 'classify_refund', refundId: 'PPR_D1_5_STAY', attribution: 'stay' }),
      { env: makeEnv(), now: () => now, fetchImpl }
    );
    assert.equal(rCls.status, 200);

    const r2 = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r2.status, 200);
    assert.equal(postedAmount, '100.00');
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
  }
});

test('5B Items 10, 11, 12, 13 (auto-refund): partial stuck recovery writes refunded_partial, post-ledger fail skips deposit patch, 429 stays creating, refunded_partial returns remaining $60 and closes review', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const pastDue = '2027-03-08T12:00:00.000Z';
  const staleAt = '2027-03-10T11:30:00.000Z';

  // Item 10a: stuck creating op for $40 partial damage refund -> refunded_partial (4000), NEVER refunded_full (10000)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-d1-10a', deposit_ref: 'OVR-DEP-D1-10A', property_id: '603326',
          guest_name: 'Part', guest_email: 'p10a@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_d1_10a', deposit_charge_id: 'ch_d1_10a'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-refund:dep-d1-10a:1',
          event_type: 'op_deposit_refund:creating',
          charge_id: 'dep:dep-d1-10a',
          received_at: staleAt,
          payload_summary: {
            deposit_id: 'dep-d1-10a', deposit_ref: 'OVR-DEP-D1-10A', seq: 1,
            claim_key: 'dmg-40', idempotency_key: 'dmg-40', requested_cents: 4000,
            provider: 'stripe', started_at: staleAt, updated_at: staleAt
          }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_d1_10a', amount: 4000, status: 'succeeded', charge: 'ch_d1_10a', metadata: { op_key: 'op:deposit-refund:dep-d1-10a:1', deposit_id: 'dep-d1-10a' } }],
          has_more: false
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 200);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_partial');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 4000);
  }

  // Item 10b: post-refund ledger write failure skips deposit PATCH (never falsely marks refunded_full)
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-d1-10b', deposit_ref: 'OVR-DEP-D1-10B', property_id: '603326',
          guest_name: 'LedFail', guest_email: 'p10b@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_d1_10b', deposit_charge_id: 'ch_d1_10b'
        }]
      }
    });
    let posted = false;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (posted && u.includes('/ovr_payment_events') && (init?.method === 'POST' || init?.method === 'PATCH')) {
        return new Response('db down', { status: 503 });
      }
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        posted = true;
        return new Response(JSON.stringify({ id: 're_d1_10b', amount: 10000, status: 'succeeded', charge: 'ch_d1_10b' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  }

  // Item 11: Stripe POST 429 stays creating
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-d1-429', deposit_ref: 'OVR-DEP-D1-429', property_id: '603326',
          guest_name: 'Temp', guest_email: 'p429@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          auto_refund_at: pastDue, claim_hold: false,
          deposit_payment_intent_id: 'pi_d1_429', deposit_charge_id: 'ch_d1_429'
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: { code: 'rate_limit' } }), { status: 429 });
      }
      return new Response('{}', { status: 200 });
    };
    await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-d1-429:1')?.event_type, 'op_deposit_refund:creating');
  }

  // Items 12 & 13: refunded_partial ($40) with claim_hold=false returns remaining $60, sets refunded_full, clears auto_refund_error & closes review
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          id: 'bk-d1-12', booking_ref: 'OVR-BK-D1-12', property_id: '603326',
          arrival: '2027-03-01', departure: '2027-03-03', nights: 2, guests: 2,
          guest_name: 'Rem', guest_email: 'rem12@example.invalid',
          nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
          total_cents: 40000, payment_status: 'paid', deposit_status: 'refunded_partial',
          refunded_amount_cents: 4000, stripe_payment_intent_id: 'pi_d1_12'
        }],
        ovr_security_deposits: [{
          id: 'dep-d1-12', deposit_ref: 'OVR-DEP-D1-12', booking_id: 'bk-d1-12', booking_ref: 'OVR-BK-D1-12',
          property_id: '603326', guest_name: 'Rem', guest_email: 'rem12@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 4000, deposit_status: 'refunded_partial',
          auto_refund_at: pastDue, claim_hold: false, auto_refund_error: 'refund_failed_needs_review',
          deposit_payment_intent_id: 'pi_d1_12', deposit_charge_id: 'ch_d1_12', deposit_refund_id: 're_d1_12_1', stripe_refund_id: 're_d1_12_1'
        }],
        ovr_payment_events: [
          {
            stripe_event_id: 'op:deposit-ledger:dep-d1-12',
            event_type: 'op_deposit_ledger:1',
            charge_id: 'dep:dep-d1-12',
            payload_summary: {
              deposit_id: 'dep-d1-12', seq: 1, settled_cents: 4000, pending_cents: 0, reserved_cents: 4000,
              refunds: { re_d1_12_1: { cents: 4000, state: 'settled', source: 'stripe' } }
            }
          },
          {
            stripe_event_id: 'op:deposit-review:dep-d1-12',
            event_type: 'op_deposit_review:needs_review',
            charge_id: 'dep:dep-d1-12',
            refund_id: 're_d1_12_fail',
            payload_summary: { deposit_id: 'dep-d1-12', deposit_ref: 'OVR-DEP-D1-12', failed_refund_id: 're_d1_12_fail', reason_code: 'refund_failed_after_settled' }
          }
        ]
      }
    });
    let postedAmt = null;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          data: [{ id: 're_d1_12_1', amount: 4000, status: 'succeeded', charge: 'ch_d1_12', metadata: { deposit_id: 'dep-d1-12' } }],
          has_more: false
        }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        const params = new URLSearchParams(String(init.body || ''));
        postedAmt = Number(params.get('amount'));
        return new Response(JSON.stringify({ id: 're_d1_12_2', amount: postedAmt, status: 'succeeded', charge: 'ch_d1_12' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 200);
    assert.equal(postedAmt, 6000);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
    assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
    assert.equal(db.tables.ovr_security_deposits[0].auto_refund_error, null);
    assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-d1-12')?.event_type, 'op_deposit_review:resolved');
  }
});
