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

// ============================================================================
// GROUP D2: auto-refund-deposits Safety Sweep (#1 [7d pending], #2, #6, #7, #8)
// ============================================================================

test('5B Item 1 (sweep 7d pending): refund pending >7 days alerts 409; refund pending 3 days stays green', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();

  // 8 days pending -> 409 needsPerson refund_pending_over_7d
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-refund:dep-7d-old:1',
          event_type: 'op_deposit_refund:pending',
          charge_id: 'dep:dep-7d-old',
          refund_id: 're_7d_old',
          received_at: eightDaysAgo,
          payload_summary: { deposit_id: 'dep-7d-old', deposit_ref: 'OVR-DEP-7D-OLD', refund_id: 're_7d_old', started_at: eightDaysAgo }
        }, {
          stripe_event_id: 'op:deposit-pending:dep-7d-track:re_7d_trk',
          event_type: 'op_deposit_pending:active',
          charge_id: 'dep:dep-7d-track',
          refund_id: 're_7d_trk',
          received_at: eightDaysAgo,
          payload_summary: { deposit_id: 'dep-7d-track', deposit_ref: 'OVR-DEP-7D-TRK', refund_id: 're_7d_trk', started_at: eightDaysAgo }
        }]
      }
    });
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl: async (u, i) => db.handleRequest(u, i) });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-7D-OLD' && x.code === 'refund_pending_over_7d'), true);
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-DEP-7D-TRK' && x.code === 'refund_pending_over_7d'), true);
  }

  // 3 days pending -> 200 no alert
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-refund:dep-3d:1',
          event_type: 'op_deposit_refund:pending',
          charge_id: 'dep:dep-3d',
          refund_id: 're_3d',
          received_at: threeDaysAgo,
          payload_summary: { deposit_id: 'dep-3d', deposit_ref: 'OVR-DEP-3D', refund_id: 're_3d', started_at: threeDaysAgo }
        }]
      }
    });
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl: async (u, i) => db.handleRequest(u, i) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.needsPerson.length, 0);
  }
});

test('5B Item 2 (sweep includeAllOpen): hourly run dedupes same day; manual includeAllOpen returns full open list', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const db = createStrictFakeSupabase({
    seed: {
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-review:dep-5b-2o',
        event_type: 'op_deposit_review:needs_review',
        charge_id: 'dep:dep-5b-2o',
        payload_summary: { deposit_id: 'dep-5b-2o', deposit_ref: 'OVR-DEP-5B-2O', reason_code: 'refund_failed_after_settled' }
      }]
    }
  });
  const fetchImpl = async (u, i) => db.handleRequest(u, i);

  const r1 = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r1.status, 409);
  const j1 = await r1.json();
  assert.equal(j1.needsPerson.length, 1);

  const r2 = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.needsPerson.length, 0);

  const r3 = await handleAutoRefundDeposits(makeAutoReq({ includeAllOpen: true }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r3.status, 409);
  const j3 = await r3.json();
  assert.equal(j3.needsPerson.length, 1);
  assert.equal(j3.needsPerson[0].ref, 'OVR-DEP-5B-2O');
});

test('5B Item 6 (sweep): PayPal deposit PATCH failure prevents op_paypal:paid; paid booking with pending deposit alerts needsPerson', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const oldAt = '2027-03-10T11:00:00.000Z';

  // Case A: a verified capture with a failed deposit write must stay fenced and alert.
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          booking_ref: 'OVR-BK-5B-6A', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-13',
          nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'pp6a@example.invalid',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'ORD_5B_6A',
          payment_status: 'processing', checkout_mode: 'stay_with_deposit', updated_at: oldAt
        }],
        ovr_security_deposits: [{
          id: 'dep-5b-6a', deposit_ref: 'OVR-DEP-5B-6A', booking_ref: 'OVR-BK-5B-6A', property_id: '603326',
          guest_name: 'Fake', guest_email: 'pp6a@example.invalid',
          deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'paypal-order:ORD_5B_6A'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:paypal:ORD_5B_6A', event_type: 'op_paypal:processing',
          payment_intent_id: 'paypal-order:ORD_5B_6A',
          payload_summary: { order_id: 'ORD_5B_6A', booking_ref: 'OVR-BK-5B-6A', total_cents: 52094, deposit_amount_cents: 10000, checkout_mode: 'stay_with_deposit' }
        }]
      }
    });
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.includes('/ovr_security_deposits') && init?.method === 'PATCH') {
        return new Response('db err', { status: 500 });
      }
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      if (u.endsWith('/v2/checkout/orders/ORD_5B_6A')) {
        return new Response(JSON.stringify({
          id: 'ORD_5B_6A', status: 'COMPLETED',
          purchase_units: [{ payments: { captures: [{ id: 'CAP_5B_6A', status: 'COMPLETED', amount: { value: '520.94', currency_code: 'USD' } }] } }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    const fenced = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:paypal:ORD_5B_6A');
    assert.equal(fenced?.event_type, 'op_paypal:finalizing');
    assert.ok(fenced.payload_summary.capture_id);
    assert.equal(j.needsPerson.some((x) => x.ref === 'OVR-BK-5B-6A' && x.code === 'paypal_deposit_update_failed'), true);
  }

  // Case B: paid booking while deposit row is still pending -> needsPerson paid_booking_deposit_pending
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_bookings: [{
          booking_ref: 'OVR-BK-5B-6B', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-13',
          nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'pp6b@example.invalid',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'pending', stripe_payment_intent_id: 'pi_5b_6b',
          payment_status: 'paid', lodgify_sync_status: 'synced', lodgify_booking_id: '9001', updated_at: oldAt
        }],
        ovr_security_deposits: [{
          id: 'dep-5b-6b', deposit_ref: 'OVR-DEP-5B-6B', booking_ref: 'OVR-BK-5B-6B', property_id: '603326',
          guest_name: 'Fake', guest_email: 'pp6b@example.invalid',
          deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_5b_6b'
        }]
      }
    });
    const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl: async (u, i) => db.handleRequest(u, i) });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.needsPerson.some((x) => x.code === 'paid_booking_deposit_pending'), true);
  }
});

test('5B Item 7 (sweep): op_paypal:pending 10m..7d finishes COMPLETED, ignores uncaptured, closes VOIDED/EXPIRED, skips <10m and >7d, never captures', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const thirtyMinAgo = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
  const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
  const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: 'og-5b-7', guest_email: 'pp7@example.invalid', points_balance: 8000, referral_code: 'REF5B7' }],
      ovr_bookings: [
        {
          booking_ref: 'OVR-BK-7-DONE', oilgate_user_id: 'og-5b-7', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-04-10', departure: '2027-04-13',
          nights: 3, guests: 2, guest_name: 'Done', guest_email: 'd7@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 51994,
          points_redeemed: 2000, points_discount_cents: 100,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'ORD_7_DONE',
          payment_status: 'pending_payment', updated_at: thirtyMinAgo
        },
        {
          booking_ref: 'OVR-BK-7-OPEN', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-04-10', departure: '2027-04-13',
          nights: 3, guests: 2, guest_name: 'Open', guest_email: 'o7@example.invalid',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'ORD_7_OPEN',
          payment_status: 'pending_payment', updated_at: thirtyMinAgo
        },
        {
          booking_ref: 'OVR-BK-7-EXP', oilgate_user_id: 'og-5b-7', property_id: '603326',
          checkout_mode: 'stay_with_deposit', arrival: '2027-04-10', departure: '2027-04-13',
          nights: 3, guests: 2, guest_name: 'Exp', guest_email: 'e7@example.invalid',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 51994,
          points_redeemed: 2000, points_discount_cents: 100,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'ORD_7_EXP',
          payment_status: 'pending_payment', updated_at: thirtyMinAgo
        }
      ],
      ovr_security_deposits: [
        { id: 'dep-7-done', deposit_ref: 'OVR-DEP-7-DONE', booking_ref: 'OVR-BK-7-DONE', property_id: '603326', guest_name: 'Done', guest_email: 'd7@example.invalid', deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'paypal-order:ORD_7_DONE' },
        { id: 'dep-7-exp', deposit_ref: 'OVR-DEP-7-EXP', booking_ref: 'OVR-BK-7-EXP', property_id: '603326', guest_name: 'Exp', guest_email: 'e7@example.invalid', deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'paypal-order:ORD_7_EXP' }
      ],
      ovr_payment_events: [
        { stripe_event_id: 'op:paypal:ORD_7_DONE', event_type: 'op_paypal:pending', payment_intent_id: 'paypal-order:ORD_7_DONE', received_at: thirtyMinAgo, payload_summary: { order_id: 'ORD_7_DONE', booking_ref: 'OVR-BK-7-DONE', total_cents: 51994, deposit_amount_cents: 10000, points_redeemed: 2000, oilgate_user_id: 'og-5b-7', started_at: thirtyMinAgo } },
        { stripe_event_id: 'op:paypal:ORD_7_OPEN', event_type: 'op_paypal:pending', payment_intent_id: 'paypal-order:ORD_7_OPEN', received_at: thirtyMinAgo, payload_summary: { order_id: 'ORD_7_OPEN', booking_ref: 'OVR-BK-7-OPEN', total_cents: 52094, deposit_amount_cents: 10000, started_at: thirtyMinAgo } },
        { stripe_event_id: 'op:paypal:ORD_7_EXP', event_type: 'op_paypal:pending', payment_intent_id: 'paypal-order:ORD_7_EXP', received_at: thirtyMinAgo, payload_summary: { order_id: 'ORD_7_EXP', booking_ref: 'OVR-BK-7-EXP', total_cents: 51994, deposit_amount_cents: 10000, points_redeemed: 2000, oilgate_user_id: 'og-5b-7', started_at: thirtyMinAgo } },
        { stripe_event_id: 'op:paypal:ORD_7_NEW', event_type: 'op_paypal:pending', payment_intent_id: 'paypal-order:ORD_7_NEW', received_at: fiveMinAgo, payload_summary: { order_id: 'ORD_7_NEW', booking_ref: 'OVR-BK-7-NEW', started_at: fiveMinAgo } },
        { stripe_event_id: 'op:paypal:ORD_7_OLD', event_type: 'op_paypal:pending', payment_intent_id: 'paypal-order:ORD_7_OLD', received_at: eightDaysAgo, payload_summary: { order_id: 'ORD_7_OLD', booking_ref: 'OVR-BK-7-OLD', started_at: eightDaysAgo } },
        { stripe_event_id: 'op:points:OVR-BK-7-DONE', event_type: 'op_points:reserved', charge_id: 'ogid:og-5b-7', payload_summary: { booking_ref: 'OVR-BK-7-DONE', oilgate_user_id: 'og-5b-7', points_redeemed: 2000, balance_done: true } },
        { stripe_event_id: 'op:points:OVR-BK-7-EXP', event_type: 'op_points:reserved', charge_id: 'ogid:og-5b-7', payload_summary: { booking_ref: 'OVR-BK-7-EXP', oilgate_user_id: 'og-5b-7', points_redeemed: 2000, balance_done: true } }
      ]
    }
  });
  let captureCalls = 0;
  let newOrOldCalls = 0;
  let lodgifyPosts = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.includes('/capture')) { captureCalls += 1; throw new Error('sweep must NEVER capture'); }
    if (u.includes('ORD_7_NEW') || u.includes('ORD_7_OLD')) { newOrOldCalls += 1; return new Response('{}', { status: 200 }); }
    if (u.endsWith('/v2/checkout/orders/ORD_7_DONE')) {
      return new Response(JSON.stringify({
        id: 'ORD_7_DONE', status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [{ id: 'CAP_7_DONE', status: 'COMPLETED', amount: { value: '519.94', currency_code: 'USD' } }] } }]
      }), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/ORD_7_OPEN')) {
      return new Response(JSON.stringify({ id: 'ORD_7_OPEN', status: 'APPROVED', purchase_units: [] }), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/ORD_7_EXP')) {
      return new Response(JSON.stringify({ id: 'ORD_7_EXP', status: 'EXPIRED', purchase_units: [] }), { status: 200 });
    }
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-04-10', end: '2027-04-12', available: 1 }] }]), { status: 200 });
    if (u.endsWith('/v1/reservation/booking') && init?.method === 'POST') { lodgifyPosts += 1; return new Response('7701', { status: 200 }); }
    if (u.endsWith('/book') && init?.method === 'PUT') return new Response(null, { status: 204 });
    return new Response('{}', { status: 200 });
  };

  const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(captureCalls, 0);
  assert.equal(newOrOldCalls, 0);
  assert.equal(lodgifyPosts, 1);
  assert.equal(j.needsPerson.length, 0);
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-7-DONE').payment_status, 'paid');
  assert.equal(db.tables.ovr_security_deposits.find((d) => d.id === 'dep-7-done').deposit_status, 'collected');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:paypal:ORD_7_DONE')?.event_type, 'op_paypal:paid');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-7-DONE')?.event_type, 'op_points:deducted');
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-7-OPEN').payment_status, 'pending_payment');
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-7-EXP').payment_status, 'failed');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:paypal:ORD_7_EXP')?.event_type, 'op_paypal:closed');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-7-EXP')?.event_type, 'op_points:released');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000);
});

test('5B Item 8 (sweep): abandoned card op_points:reserved >24h cancels Stripe PI and releases points; paid/processing/recent/cancel-fail left untouched', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const twentyFiveHoursAgo = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();
  const twelveHoursAgo = new Date(now.getTime() - 12 * 60 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: 'og-5b-8', guest_email: 'u8@example.invalid', points_balance: 5000, referral_code: 'REF5B8' }],
      ovr_bookings: [
        { booking_ref: 'OVR-BK-8-ABAND', oilgate_user_id: 'og-5b-8', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-12', nights: 2, guests: 2, guest_name: 'A', guest_email: 'a8@example.invalid', nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, total_cents: 39000, points_redeemed: 2000, payment_status: 'pending_payment', stripe_payment_intent_id: 'pi_8_aband' },
        { booking_ref: 'OVR-BK-8-PAID', oilgate_user_id: 'og-5b-8', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-12', nights: 2, guests: 2, guest_name: 'P', guest_email: 'p8@example.invalid', nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, total_cents: 39000, points_redeemed: 2000, payment_status: 'pending_payment', stripe_payment_intent_id: 'pi_8_paid' },
        { booking_ref: 'OVR-BK-8-PROC', oilgate_user_id: 'og-5b-8', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-12', nights: 2, guests: 2, guest_name: 'Pr', guest_email: 'pr8@example.invalid', nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, total_cents: 39000, points_redeemed: 2000, payment_status: 'pending_payment', stripe_payment_intent_id: 'pi_8_proc' },
        { booking_ref: 'OVR-BK-8-CFAIL', oilgate_user_id: 'og-5b-8', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-12', nights: 2, guests: 2, guest_name: 'Cf', guest_email: 'cf8@example.invalid', nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, total_cents: 39000, points_redeemed: 2000, payment_status: 'pending_payment', stripe_payment_intent_id: 'pi_8_cfail' },
        { booking_ref: 'OVR-BK-8-FRESH', oilgate_user_id: 'og-5b-8', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-12', nights: 2, guests: 2, guest_name: 'Fr', guest_email: 'fr8@example.invalid', nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, total_cents: 39000, points_redeemed: 2000, payment_status: 'pending_payment', stripe_payment_intent_id: 'pi_8_fresh' }
      ],
      ovr_security_deposits: [
        { id: 'dep-8-aband', deposit_ref: 'OVR-DEP-8-ABAND', booking_ref: 'OVR-BK-8-ABAND', property_id: '603326', guest_name: 'A', guest_email: 'a8@example.invalid', deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_8_aband' }
      ],
      ovr_payment_events: [
        { stripe_event_id: 'op:points:OVR-BK-8-ABAND', event_type: 'op_points:reserved', payment_intent_id: 'pi_8_aband', charge_id: 'ogid:og-5b-8', received_at: twentyFiveHoursAgo, payload_summary: { provider: 'stripe', booking_ref: 'OVR-BK-8-ABAND', oilgate_user_id: 'og-5b-8', points_redeemed: 2000, balance_done: true, started_at: twentyFiveHoursAgo } },
        { stripe_event_id: 'op:points:OVR-BK-8-PAID', event_type: 'op_points:reserved', payment_intent_id: 'pi_8_paid', charge_id: 'ogid:og-5b-8', received_at: twentyFiveHoursAgo, payload_summary: { provider: 'stripe', booking_ref: 'OVR-BK-8-PAID', oilgate_user_id: 'og-5b-8', points_redeemed: 2000, balance_done: true, started_at: twentyFiveHoursAgo } },
        { stripe_event_id: 'op:points:OVR-BK-8-PROC', event_type: 'op_points:reserved', payment_intent_id: 'pi_8_proc', charge_id: 'ogid:og-5b-8', received_at: twentyFiveHoursAgo, payload_summary: { provider: 'stripe', booking_ref: 'OVR-BK-8-PROC', oilgate_user_id: 'og-5b-8', points_redeemed: 2000, balance_done: true, started_at: twentyFiveHoursAgo } },
        { stripe_event_id: 'op:points:OVR-BK-8-CFAIL', event_type: 'op_points:reserved', payment_intent_id: 'pi_8_cfail', charge_id: 'ogid:og-5b-8', received_at: twentyFiveHoursAgo, payload_summary: { provider: 'stripe', booking_ref: 'OVR-BK-8-CFAIL', oilgate_user_id: 'og-5b-8', points_redeemed: 2000, balance_done: true, started_at: twentyFiveHoursAgo } },
        { stripe_event_id: 'op:points:OVR-BK-8-FRESH', event_type: 'op_points:reserved', payment_intent_id: 'pi_8_fresh', charge_id: 'ogid:og-5b-8', received_at: twelveHoursAgo, payload_summary: { provider: 'stripe', booking_ref: 'OVR-BK-8-FRESH', oilgate_user_id: 'og-5b-8', points_redeemed: 2000, balance_done: true, started_at: twelveHoursAgo } }
      ]
    }
  });
  const canceledPis = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.endsWith('/v1/payment_intents/pi_8_aband/cancel') && init?.method === 'POST') {
      canceledPis.push('pi_8_aband');
      return new Response(JSON.stringify({ id: 'pi_8_aband', status: 'canceled' }), { status: 200 });
    }
    if (u.endsWith('/v1/payment_intents/pi_8_cfail/cancel') && init?.method === 'POST') {
      return new Response(JSON.stringify({ error: { code: 'payment_intent_unexpected_state' } }), { status: 409 });
    }
    if (u.endsWith('/v1/payment_intents/pi_8_aband')) return new Response(JSON.stringify({ id: 'pi_8_aband', status: 'requires_payment_method' }), { status: 200 });
    if (u.endsWith('/v1/payment_intents/pi_8_paid')) return new Response(JSON.stringify({ id: 'pi_8_paid', status: 'succeeded' }), { status: 200 });
    if (u.endsWith('/v1/payment_intents/pi_8_proc')) return new Response(JSON.stringify({ id: 'pi_8_proc', status: 'processing' }), { status: 200 });
    if (u.endsWith('/v1/payment_intents/pi_8_cfail')) return new Response(JSON.stringify({ id: 'pi_8_cfail', status: 'requires_payment_method' }), { status: 200 });
    if (u.includes('pi_8_fresh')) throw new Error('fresh PI must not be checked');
    return new Response('{}', { status: 200 });
  };

  const r = await handleAutoRefundDeposits(makeAutoReq(), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  assert.deepEqual(canceledPis, ['pi_8_aband']);
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-8-ABAND').payment_status, 'canceled');
  assert.equal(db.tables.ovr_security_deposits.find((d) => d.id === 'dep-8-aband').deposit_status, 'failed');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-8-ABAND')?.event_type, 'op_points:released');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 7000);
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-8-PAID')?.event_type, 'op_points:reserved');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-8-PROC')?.event_type, 'op_points:reserved');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-8-CFAIL')?.event_type, 'op_points:reserved');
  assert.equal(db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-8-FRESH')?.event_type, 'op_points:reserved');
});

// ============================================================================
// GROUP E: GitHub Actions Workflow (#2)
// ============================================================================

test('5B Item 2 (workflow): prints curl response before exiting with curl exit code and sets includeAllOpen on workflow_dispatch', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/ovr-auto-refund-deposits.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /set \+e/);
  assert.match(wf, /CURL_EXIT=\$\?/);
  assert.match(wf, /set -e/);
  const echoIdx = wf.indexOf('echo "${RESPONSE}"');
  const exitIdx = wf.indexOf('exit "${CURL_EXIT}"');
  assert.ok(echoIdx > 0, 'workflow must print ${RESPONSE}');
  assert.ok(exitIdx > echoIdx, 'workflow must exit with ${CURL_EXIT} AFTER printing ${RESPONSE}');
  assert.match(wf, /github\.event_name == 'workflow_dispatch' && 'true' \|\| 'false'/);
  assert.match(wf, /includeAllOpen/);
  assert.match(wf, /exit 1/);
  assert.doesNotMatch(wf, /exit 0/);
});

// ============================================================================
// GROUP F: Release & Undo Runbooks (#14)
// ============================================================================

test('5B Item 14 (release-notes): RELEASE.md covers 8 Stripe webhook events (noting refund.failed missing), workflow branch/owner check, PayPal pre-release SQL; UNDO.md excludes old never-paid rows', () => {
  const rel = fs.readFileSync(path.join(REPO_ROOT, 'release-notes/RELEASE.md'), 'utf8');
  const undo = fs.readFileSync(path.join(REPO_ROOT, 'release-notes/UNDO.md'), 'utf8');

  const requiredEvents = [
    'payment_intent.succeeded',
    'payment_intent.processing',
    'payment_intent.payment_failed',
    'payment_intent.canceled',
    'charge.refunded',
    'charge.refund.updated',
    'refund.updated',
    'refund.failed'
  ];
  for (const ev of requiredEvents) {
    assert.ok(rel.includes(ev), `RELEASE.md must list Stripe webhook event ${ev}`);
  }
  assert.match(rel, /refund\.failed.*missing|missing.*refund\.failed|add.*refund\.failed/i);
  assert.match(rel, /oilgaterealty\/oilgate-vacation-rentals/);
  assert.match(rel, /default branch/i);
  assert.match(rel, /last edited/i);
  assert.match(rel, /op_paypal:pending/);
  assert.match(rel, /op_paypal:processing/);
  assert.match(rel, /payment_status\s*=\s*'processing'/);
  assert.match(rel, /deposit_status\s*=\s*'pending'/);
  assert.ok(!/sk_live_|sk_test_|whsec_/.test(rel), 'RELEASE.md must never contain secret values');

  // UNDO.md must exclude old never-paid pending_payment rows (not bare IN ('pending_payment', 'processing'))
  assert.doesNotMatch(undo, /WHERE payment_status IN \('pending_payment', 'processing'\)/);
  assert.match(undo, /INTERVAL '7 days'/i);
  assert.match(undo, /op_paypal:pending/);
  assert.match(undo, /op_paypal:processing/);
});

test('5B Audit (webhook): expanded full-charge refund split ($350 stay + $50 ambiguous = $400/$400) records full $100 deposit', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-aud', booking_ref: 'OVR-BK-5B-AUD', property_id: '603326',
        checkout_mode: 'stay_with_deposit', arrival: '2027-03-01', departure: '2027-03-03',
        nights: 2, guests: 2, guest_name: 'Aud', guest_email: 'aud@example.invalid',
        nightly_rate_cents: 15000, lodging_subtotal_cents: 30000, deposit_amount_cents: 10000,
        total_cents: 40000, payment_status: 'paid', deposit_status: 'collected',
        stripe_payment_intent_id: 'pi_5b_aud'
      }],
      ovr_security_deposits: [{
        id: 'dep-5b-aud', deposit_ref: 'OVR-DEP-5B-AUD', booking_id: 'bk-5b-aud', booking_ref: 'OVR-BK-5B-AUD',
        property_id: '603326', guest_name: 'Aud', guest_email: 'aud@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        deposit_payment_intent_id: 'pi_5b_aud', deposit_charge_id: 'ch_5b_aud'
      }]
    }
  });
  const ev = {
    id: 'evt_5b_aud_split',
    type: 'charge.refunded',
    data: {
      object: {
        id: 'ch_5b_aud',
        payment_intent: 'pi_5b_aud',
        amount: 40000,
        amount_refunded: 40000,
        refunded: true,
        refunds: {
          has_more: false,
          data: [
            { id: 're_aud_stay_350', amount: 35000, status: 'succeeded', metadata: { purpose: 'stay_refund' } },
            { id: 're_aud_amb_50', amount: 5000, status: 'succeeded', metadata: {} }
          ]
        }
      }
    }
  };
  const r = await handleStripeWebhook(makeWebhookReq(ev, nowSec), { env: makeEnv(), now: () => now, fetchImpl: async (u, i) => db.handleRequest(u, i) });
  assert.equal(r.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 10000);
});
