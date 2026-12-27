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
const STRIPE_SECRET = 'sk_test_fake_round4';
const WEBHOOK_SECRET = 'whsec_fake_round4';
const LODGIFY_KEY = 'ldg_fake_round4';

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
    OVR_ORDER_SIGNING_SECRET: 'sign_fake_r4',
    LODGIFY_API_KEY: LODGIFY_KEY,
    ...overrides
  };
  return (k) => vars[k];
}

function createAsyncBarrier(count) {
  let arrived = 0;
  let release;
  const p = new Promise((r) => { release = r; });
  return async () => {
    arrived += 1;
    if (arrived >= count) release();
    await p;
  };
}

function signStripeWebhook(payloadStr, secret, nowSec) {
  const sig = crypto.createHmac('sha256', secret).update(`${nowSec}.${payloadStr}`).digest('hex');
  return `t=${nowSec},v1=${sig}`;
}

// ============================================================================
// ITEM 1: Deposit lock expiry, ownership re-check, stuck "creating" recovery
// ============================================================================

test('Item 1a: deposit lock expires after 10 min with single-winner concurrent takeover; live lock <10m is never stolen', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');

  const now = new Date('2027-03-10T12:00:00.000Z');
  const staleAt = new Date(now.getTime() - 11 * 60 * 1000).toISOString();
  const liveAt = new Date(now.getTime() - 5 * 60 * 1000).toISOString();

  // Case 1: Live lock (5 min old) MUST NOT be stolen
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-r4-live', deposit_ref: 'OVR-DEP-R4-LIVE', property_id: '603326',
          guest_name: 'Fake Guest', guest_email: 'r4live@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: true, claim_hold_reason: 'damage', auto_refund_at: '2027-03-09T12:00:00.000Z',
          deposit_payment_intent_id: 'pi_r4_live', deposit_charge_id: 'ch_r4_live'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-lock:dep-r4-live',
          event_type: 'op_deposit_lock:auto_refund',
          payment_intent_id: 'lease:auto_refund:live-holder',
          charge_id: 'dep:dep-r4-live',
          received_at: liveAt,
          payload_summary: { deposit_id: 'dep-r4-live', action: 'auto_refund', started_at: liveAt, updated_at: liveAt }
        }]
      }
    });
    let stripePosts = 0;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        stripePosts += 1;
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    };
    const r = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ depositId: 'dep-r4-live', action: 'resolve_partial_refund', refundAmountCents: 4000 })
    }), { env: makeEnv(), now: () => now, fetchImpl });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.code, 'refund_in_progress');
    assert.equal(stripePosts, 0);
  }

  // Case 2: Stuck lock (11 min old) — two concurrent workers race; EXACTLY ONE takes over and refunds once
  {
    const db = createStrictFakeSupabase({
      seed: {
        ovr_security_deposits: [{
          id: 'dep-r4-stale', deposit_ref: 'OVR-DEP-R4-STALE', property_id: '603326',
          guest_name: 'Fake Guest', guest_email: 'r4stale@example.invalid',
          deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
          claim_hold: false, auto_refund_at: '2027-03-09T12:00:00.000Z',
          deposit_payment_intent_id: 'pi_r4_stale', deposit_charge_id: 'ch_r4_stale'
        }],
        ovr_payment_events: [{
          stripe_event_id: 'op:deposit-lock:dep-r4-stale',
          event_type: 'op_deposit_lock:refunding',
          payment_intent_id: 'lease:refunding:dead-worker',
          charge_id: 'dep:dep-r4-stale',
          received_at: staleAt,
          payload_summary: { deposit_id: 'dep-r4-stale', action: 'refunding', started_at: staleAt, updated_at: staleAt }
        }]
      }
    });
    const barrier = createAsyncBarrier(2);
    let lockReads = 0;
    let stripePosts = 0;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) {
        if (u.includes('op%3Adeposit-lock%3Adep-r4-stale') && (!init?.method || init.method === 'GET') && lockReads < 2) {
          lockReads += 1;
          const res = db.handleRequest(url, init);
          await barrier();
          return res;
        }
        return db.handleRequest(url, init);
      }
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        stripePosts += 1;
        return new Response(JSON.stringify({
          id: `re_r4_stale_${stripePosts}`, status: 'succeeded', amount: 10000,
          payment_intent: 'pi_r4_stale', charge: 'ch_r4_stale'
        }), { status: 200 });
      }
      throw new Error(`Unexpected: ${u}`);
    };

    const [r1, r2] = await Promise.all([
      handleAutoRefundDeposits(new Request('https://fake.local/auto', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
        body: JSON.stringify({})
      }), { env: makeEnv(), now: () => now, fetchImpl }),
      handleAutoRefundDeposits(new Request('https://fake.local/auto', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
        body: JSON.stringify({})
      }), { env: makeEnv(), now: () => now, fetchImpl })
    ]);
    const j1 = await r1.json();
    const j2 = await r2.json();
    assert.equal(stripePosts, 1, 'exactly one worker must take over the expired lock and issue a refund');
    assert.equal(j1.refunded + j2.refunded, 1);
    assert.equal(j1.skipped_locked + j2.skipped_locked, 1);
    assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  }
});

test('Item 1b: holder that loses its lock before provider call sends zero money and does not release the new holder lock', async () => {
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const t0 = new Date('2027-03-10T12:00:00.000Z');
  const t1 = new Date(t0.getTime() + 11 * 60 * 1000);

  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-lost', deposit_ref: 'OVR-DEP-R4-LOST', property_id: '603326',
        guest_name: 'Fake Guest', guest_email: 'r4lost@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage',
        deposit_payment_intent_id: 'pi_r4_lost', deposit_charge_id: 'ch_r4_lost'
      }]
    }
  });

  let pauseWorkerA;
  const workerAPaused = new Promise((r) => { pauseWorkerA = r; });
  let releaseWorkerA;
  const workerAResume = new Promise((r) => { releaseWorkerA = r; });
  let pausedOnce = false;
  let workerBToken = null;
  let stripePosts = 0;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
      if (!pausedOnce) {
        pausedOnce = true;
        pauseWorkerA();
        await workerAResume;
      }
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      stripePosts += 1;
      return new Response(JSON.stringify({
        id: `re_r4_lost_${stripePosts}`, status: 'succeeded', amount: 4000,
        payment_intent: 'pi_r4_lost', charge: 'ch_r4_lost'
      }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const pA = handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ depositId: 'dep-r4-lost', action: 'resolve_partial_refund', refundAmountCents: 4000, idempotencyKey: 'claim-A' })
  }), { env: makeEnv(), now: () => t0, fetchImpl });

  await workerAPaused;
  // Simulate Worker B taking over the expired lock at t0+11m and holding it actively.
  const lockRow = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-lock:dep-r4-lost');
  assert.ok(lockRow, 'Worker A must have created the lock');
  workerBToken = 'lease:refunding:worker-B';
  lockRow.event_type = 'op_deposit_lock:refunding';
  lockRow.payment_intent_id = workerBToken;
  lockRow.received_at = t1.toISOString();
  lockRow.payload_summary = { deposit_id: 'dep-r4-lost', action: 'refunding', lease_token: workerBToken, started_at: t1.toISOString(), updated_at: t1.toISOString() };

  releaseWorkerA();
  const rA = await pA;
  assert.equal(rA.status, 409, 'Worker A must refuse with 409 when it lost the lock');
  const jA = await rA.json();
  assert.equal(jA.code, 'lock_lost');
  assert.equal(stripePosts, 0, 'Worker A must send ZERO provider POSTs after losing its lock');

  const finalLock = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-lock:dep-r4-lost');
  assert.equal(finalLock.event_type, 'op_deposit_lock:refunding', 'Worker A must NOT release Worker B lock');
  assert.equal(finalLock.payment_intent_id, workerBToken, 'Worker B lease token must stay intact');
});

test('Item 1c: stuck creating refund op (>10m) found on Stripe/PayPal records it without second POST', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const staleAt = new Date(now.getTime() - 12 * 60 * 1000).toISOString();

  // Stripe stuck creating op matched by metadata.op_key / metadata.idempotency_key
  const dbS = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-BK-R4-1CS', property_id: '603326', arrival: '2027-03-01', departure: '2027-03-04',
        nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'r41cs@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_r4_1cs',
        payment_status: 'paid', lodgify_sync_status: 'synced', lodgify_booking_id: '9001'
      }],
      ovr_security_deposits: [{
        id: 'dep-r4-1cs', deposit_ref: 'OVR-DEP-R4-1CS', booking_ref: 'OVR-BK-R4-1CS', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r41cs@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: false, auto_refund_at: '2027-03-06T16:00:00.000Z',
        deposit_payment_intent_id: 'pi_r4_1cs', deposit_charge_id: 'ch_r4_1cs'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-refund:dep-r4-1cs:1',
        event_type: 'op_deposit_refund:creating',
        payment_intent_id: 'pi_r4_1cs',
        charge_id: 'dep:dep-r4-1cs',
        received_at: staleAt,
        payload_summary: {
          deposit_id: 'dep-r4-1cs', deposit_ref: 'OVR-DEP-R4-1CS',
          claim_key: 'ovr-auto-refund-dep-r4-1cs', idempotency_key: 'ovr-auto-refund-dep-r4-1cs',
          requested_cents: 10000, seq: 1, provider: 'stripe', started_at: staleAt, updated_at: staleAt
        }
      }]
    }
  });
  let stripePosts = 0;
  const fetchS = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return dbS.handleRequest(url, init);
    if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        has_more: false,
        data: [{
          id: 're_r4_1cs_found', status: 'succeeded', amount: 10000,
          payment_intent: 'pi_r4_1cs', charge: 'ch_r4_1cs',
          metadata: {
            purpose: 'auto_refundable_security_deposit_refund',
            deposit_id: 'dep-r4-1cs',
            op_key: 'op:deposit-refund:dep-r4-1cs:1',
            idempotency_key: 'ovr-auto-refund-dep-r4-1cs'
          }
        }]
      }), { status: 200 });
    }
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      stripePosts += 1;
      return new Response('{}', { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const rS = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl: fetchS });
  assert.equal(rS.status, 200);
  assert.equal(stripePosts, 0, 'must NOT POST a second Stripe refund when matching op is found');
  assert.equal(dbS.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(dbS.tables.ovr_security_deposits[0].stripe_refund_id, 're_r4_1cs_found');
  assert.equal(dbS.tables.ovr_bookings[0].deposit_status, 'refunded_full');
  const opRowS = dbS.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-r4-1cs:1');
  assert.equal(opRowS.event_type, 'op_deposit_refund:settled');
  assert.equal(opRowS.refund_id, 're_r4_1cs_found');

  // PayPal stuck creating op matched by invoice_id / custom_id
  const dbP = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-1cp', deposit_ref: 'OVR-DEP-R4-1CP', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r41cp@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: false, auto_refund_at: '2027-03-06T16:00:00.000Z',
        deposit_payment_intent_id: 'paypal-order:PP1CP', deposit_charge_id: 'paypal:CAP1CP'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-refund:dep-r4-1cp:1',
        event_type: 'op_deposit_refund:creating',
        payment_intent_id: 'paypal-order:PP1CP',
        charge_id: 'dep:dep-r4-1cp',
        received_at: staleAt,
        payload_summary: {
          deposit_id: 'dep-r4-1cp', deposit_ref: 'OVR-DEP-R4-1CP',
          claim_key: 'ovr-pp-auto-refund-dep-r4-1cp', idempotency_key: 'ovr-pp-auto-refund-dep-r4-cp',
          requested_cents: 10000, seq: 1, provider: 'paypal', started_at: staleAt, updated_at: staleAt
        }
      }]
    }
  });
  let ppPosts = 0;
  const fetchP = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return dbP.handleRequest(url, init);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.includes('/v2/payments/captures/CAP1CP') && !u.endsWith('/refund')) {
      return new Response(JSON.stringify({
        status: 'REFUNDED',
        refunds: [{
          id: 'PPR_1CP_FOUND', status: 'COMPLETED',
          amount: { value: '100.00', currency_code: 'USD' },
          invoice_id: 'ovr-pp-auto-refund-dep-r4-cp',
          custom_id: 'op:deposit-refund:dep-r4-1cp:1'
        }]
      }), { status: 200 });
    }
    if (u.endsWith('/refund')) { ppPosts += 1; return new Response('{}', { status: 201 }); }
    throw new Error(`Unexpected: ${u}`);
  };
  const rP = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl: fetchP });
  assert.equal(rP.status, 200);
  assert.equal(ppPosts, 0, 'must NOT POST a second PayPal refund when matching op is found');
  assert.equal(dbP.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(dbP.tables.ovr_security_deposits[0].deposit_refund_id, 'PPR_1CP_FOUND');
  const opRowP = dbP.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-r4-1cp:1');
  assert.equal(opRowP.event_type, 'op_deposit_refund:settled');
});

test('Item 1d: stuck creating refund op (>10m, <24h) not found retries SAME op & SAME idempotency key, never seq 2', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const staleAt = new Date(now.getTime() - 15 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-1d', deposit_ref: 'OVR-DEP-R4-1D', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r41d@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: false, auto_refund_at: '2027-03-06T16:00:00.000Z',
        deposit_payment_intent_id: 'pi_r4_1d', deposit_charge_id: 'ch_r4_1d'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-refund:dep-r4-1d:1',
        event_type: 'op_deposit_refund:creating',
        payment_intent_id: 'pi_r4_1d',
        charge_id: 'dep:dep-r4-1d',
        received_at: staleAt,
        payload_summary: {
          deposit_id: 'dep-r4-1d', deposit_ref: 'OVR-DEP-R4-1D',
          claim_key: 'orig-claim-1d', idempotency_key: 'orig-idemp-1d',
          requested_cents: 10000, seq: 1, provider: 'stripe', started_at: staleAt, updated_at: staleAt
        }
      }]
    }
  });
  const posted = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      const h = new Headers(init.headers);
      const body = new URLSearchParams(String(init.body || ''));
      posted.push({ idemp: h.get('Idempotency-Key'), amount: body.get('amount'), opKey: body.get('metadata[op_key]') });
      return new Response(JSON.stringify({
        id: 're_r4_1d_retry', status: 'succeeded', amount: 10000,
        payment_intent: 'pi_r4_1d', charge: 'ch_r4_1d'
      }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const r = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].idemp, 'orig-idemp-1d', 'must reuse exact earlier idempotency key');
  assert.equal(posted[0].amount, '10000', 'must reuse exact earlier requested amount');
  assert.equal(posted[0].opKey, 'op:deposit-refund:dep-r4-1d:1', 'must reuse seq 1 op key');
  const ops = db.tables.ovr_payment_events.filter((e) => e.stripe_event_id.startsWith('op:deposit-refund:dep-r4-1d:'));
  assert.equal(ops.length, 1, 'must NOT create seq 2 while retrying seq 1');
  assert.equal(ops[0].event_type, 'op_deposit_refund:settled');

  // Different claim while a <10m creating op exists must return 409 and never start seq 2
  const freshAt = new Date(now.getTime() - 2 * 60 * 1000).toISOString();
  const db2 = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-1df', deposit_ref: 'OVR-DEP-R4-1DF', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r41df@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: true, claim_hold_reason: 'damage',
        deposit_payment_intent_id: 'pi_r4_1df', deposit_charge_id: 'ch_r4_1df'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-refund:dep-r4-1df:1',
        event_type: 'op_deposit_refund:creating',
        payment_intent_id: 'pi_r4_1df',
        charge_id: 'dep:dep-r4-1df',
        received_at: freshAt,
        payload_summary: {
          deposit_id: 'dep-r4-1df', deposit_ref: 'OVR-DEP-R4-1DF',
          claim_key: 'claim-1', idempotency_key: 'idemp-1',
          requested_cents: 5000, seq: 1, provider: 'stripe', started_at: freshAt, updated_at: freshAt
        }
      }]
    }
  });
  let posted2 = 0;
  const r2 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ depositId: 'dep-r4-1df', action: 'resolve_partial_refund', refundAmountCents: 3000, idempotencyKey: 'claim-2' })
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.startsWith(SUPABASE_URL)) return db2.handleRequest(url, init);
      if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      posted2 += 1;
      return new Response('{}', { status: 200 });
    }
  });
  assert.equal(r2.status, 409);
  assert.equal(posted2, 0);
  assert.equal(db2.tables.ovr_payment_events.filter((e) => e.stripe_event_id.startsWith('op:deposit-refund:dep-r4-1df:')).length, 1);
});

test('Item 1e: stuck creating refund op older than 24h idempotency window parks as needs_review and sends nothing', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const { handleRefundSecurityDeposit } = await import('../supabase/functions/refund-security-deposit/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const expiredAt = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-1e', deposit_ref: 'OVR-DEP-R4-1E', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r41e@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected',
        claim_hold: false, auto_refund_at: '2027-03-06T16:00:00.000Z',
        deposit_payment_intent_id: 'pi_r4_1e', deposit_charge_id: 'ch_r4_1e'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-refund:dep-r4-1e:1',
        event_type: 'op_deposit_refund:creating',
        payment_intent_id: 'pi_r4_1e',
        charge_id: 'dep:dep-r4-1e',
        received_at: expiredAt,
        payload_summary: {
          deposit_id: 'dep-r4-1e', deposit_ref: 'OVR-DEP-R4-1E',
          claim_key: 'exp-claim-1e', idempotency_key: 'exp-idemp-1e',
          requested_cents: 10000, seq: 1, provider: 'stripe', started_at: expiredAt, updated_at: expiredAt
        }
      }]
    }
  });
  let stripePosts = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      stripePosts += 1;
      return new Response('{}', { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const r = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(stripePosts, 0, 'expired creating op must send ZERO provider POSTs');
  const opRow = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-r4-1e:1');
  assert.equal(opRow.event_type, 'op_deposit_refund:needs_review');
  assert.equal(opRow.payload_summary.reason_code, 'stuck_refund_idempotency_expired');

  // Subsequent manual attempt refuses with 409 refund_needs_review and sends nothing
  db.tables.ovr_security_deposits[0].claim_hold = true;
  const r2 = await handleRefundSecurityDeposit(new Request('https://fake.local/rsd', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ depositId: 'dep-r4-1e', action: 'resolve_partial_refund', refundAmountCents: 10000 })
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r2.status, 409);
  const j2 = await r2.json();
  assert.equal(j2.code, 'refund_needs_review');
  assert.equal(stripePosts, 0);
});

// ============================================================================
// ITEM 2: Post-settled refund failure (refund.failed / verified failed/canceled)
// ============================================================================

test('Item 2a: verified Stripe refund.failed after settled reopens deposit, sets claim_hold, flags review, and auto-refund does NOT resend', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);

  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-BK-R4-2A', property_id: '603326', arrival: '2027-03-01', departure: '2027-03-04',
        nights: 3, guests: 2, guest_name: 'Fake', guest_email: 'r42a@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        deposit_amount_cents: 10000, refunded_amount_cents: 10000, deposit_status: 'refunded_full',
        deposit_refund_id: 're_r4_2a', stripe_refund_id: 're_r4_2a', deposit_released_at: '2027-03-07T16:00:00.000Z',
        stripe_payment_intent_id: 'pi_r4_2a', deposit_charge_id: 'ch_r4_2a',
        payment_status: 'paid', lodgify_sync_status: 'synced', lodgify_booking_id: '9021'
      }],
      ovr_security_deposits: [{
        id: 'dep-r4-2a', deposit_ref: 'OVR-DEP-R4-2A', booking_ref: 'OVR-BK-R4-2A', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r42a@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 10000, deposit_status: 'refunded_full',
        deposit_refund_id: 're_r4_2a', stripe_refund_id: 're_r4_2a',
        claim_hold: false, auto_refund_at: '2027-03-06T16:00:00.000Z',
        deposit_payment_intent_id: 'pi_r4_2a', deposit_charge_id: 'ch_r4_2a'
      }],
      ovr_payment_events: [
        {
          stripe_event_id: 'op:deposit-ledger:dep-r4-2a',
          event_type: 'op_deposit_ledger:1',
          charge_id: 'dep:dep-r4-2a',
          refund_id: 're_r4_2a',
          payload_summary: {
            deposit_id: 'dep-r4-2a', seq: 1, settled_cents: 10000, pending_cents: 0, reserved_cents: 10000,
            refunds: { re_r4_2a: { cents: 10000, state: 'settled', source: 'stripe' } }
          }
        },
        {
          stripe_event_id: 'op:deposit-refund:dep-r4-2a:1',
          event_type: 'op_deposit_refund:settled',
          charge_id: 'dep:dep-r4-2a',
          refund_id: 're_r4_2a',
          payload_summary: { deposit_id: 'dep-r4-2a', seq: 1, refund_id: 're_r4_2a', requested_cents: 10000, provider: 'stripe' }
        }
      ]
    }
  });

  let refundPosts = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.endsWith('/v1/refunds/re_r4_2a') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        id: 're_r4_2a', status: 'failed', amount: 10000,
        payment_intent: 'pi_r4_2a', charge: 'ch_r4_2a',
        metadata: { purpose: 'auto_refundable_security_deposit_refund', deposit_id: 'dep-r4-2a' }
      }), { status: 200 });
    }
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      refundPosts += 1;
      return new Response('{}', { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const payload = JSON.stringify({
    id: 'evt_r4_2a_failed',
    type: 'refund.failed',
    data: {
      object: {
        id: 're_r4_2a', status: 'failed', amount: 10000,
        payment_intent: 'pi_r4_2a', charge: 'ch_r4_2a',
        metadata: { purpose: 'auto_refundable_security_deposit_refund', deposit_id: 'dep-r4-2a' }
      }
    }
  });
  const whRes = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(payload, WEBHOOK_SECRET, nowSec) },
    body: payload
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(whRes.status, 200);

  const dep = db.tables.ovr_security_deposits[0];
  assert.equal(dep.deposit_status, 'collected');
  assert.equal(dep.refunded_amount_cents, 0);
  assert.equal(dep.stripe_refund_id, null);
  assert.equal(dep.deposit_refund_id, null);
  assert.equal(dep.claim_hold, true);
  assert.equal(dep.claim_hold_reason, 'refund_failed_needs_review');
  assert.equal(dep.auto_refund_error, 'refund_failed_needs_review');

  const bk = db.tables.ovr_bookings[0];
  assert.equal(bk.deposit_status, 'collected');
  assert.equal(bk.refunded_amount_cents, 0);
  assert.equal(bk.claim_hold, true);
  assert.equal(bk.deposit_released_at, null);

  const rev = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-review:dep-r4-2a');
  assert.equal(rev?.event_type, 'op_deposit_review:needs_review');
  const op = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-refund:dep-r4-2a:1');
  assert.equal(op?.event_type, 'op_deposit_refund:failed');
  const led = db.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-ledger:dep-r4-2a');
  assert.equal(led?.payload_summary?.settled_cents, 0);
  assert.equal(led?.payload_summary?.refunds?.re_r4_2a?.state, 'failed');

  // Auto-refund run afterward MUST NOT resend automatically
  await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(refundPosts, 0, 'auto-refund must NOT resend a failed-after-settled refund automatically');
});

test('Item 2b: pending after settled still ignored; unverified failed stays settled; Stripe GET 503 retries', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);

  const makeSeed = (id) => ({
    ovr_security_deposits: [{
      id, deposit_ref: `OVR-${id}`, property_id: '603326',
      guest_name: 'Fake', guest_email: 'r42b@example.invalid',
      deposit_amount_cents: 10000, refunded_amount_cents: 10000, deposit_status: 'refunded_full',
      deposit_refund_id: `re_${id}`, stripe_refund_id: `re_${id}`,
      claim_hold: false, deposit_payment_intent_id: `pi_${id}`, deposit_charge_id: `ch_${id}`
    }],
    ovr_payment_events: [{
      stripe_event_id: `op:deposit-ledger:${id}`,
      event_type: 'op_deposit_ledger:1',
      charge_id: `dep:${id}`,
      refund_id: `re_${id}`,
      payload_summary: {
        deposit_id: id, seq: 1, settled_cents: 10000, pending_cents: 0, reserved_cents: 10000,
        refunds: { [`re_${id}`]: { cents: 10000, state: 'settled', source: 'stripe' } }
      }
    }]
  });

  // 1. Out-of-order pending after settled -> stays settled
  const db1 = createStrictFakeSupabase({ seed: makeSeed('dep-r4-2b1') });
  const p1 = JSON.stringify({
    id: 'evt_r4_2b1', type: 'charge.refund.updated',
    data: { object: { id: 're_dep-r4-2b1', status: 'pending', amount: 10000, payment_intent: 'pi_dep-r4-2b1', charge: 'ch_dep-r4-2b1', metadata: { deposit_id: 'dep-r4-2b1' } } }
  });
  const r1 = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(p1, WEBHOOK_SECRET, nowSec) }, body: p1
  }), { env: makeEnv(), now: () => now, fetchImpl: (u, i) => db1.handleRequest(u, i) });
  assert.equal(r1.status, 200);
  assert.equal(db1.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(db1.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:deposit-ledger:dep-r4-2b1').payload_summary.settled_cents, 10000);

  // 2. Webhook says failed, but Stripe GET says succeeded -> stays settled!
  const db2 = createStrictFakeSupabase({ seed: makeSeed('dep-r4-2b2') });
  const p2 = JSON.stringify({
    id: 'evt_r4_2b2', type: 'refund.failed',
    data: { object: { id: 're_dep-r4-2b2', status: 'failed', amount: 10000, payment_intent: 'pi_dep-r4-2b2', charge: 'ch_dep-r4-2b2', metadata: { deposit_id: 'dep-r4-2b2' } } }
  });
  const r2 = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(p2, WEBHOOK_SECRET, nowSec) }, body: p2
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (u, i) => {
      if (String(u).startsWith(SUPABASE_URL)) return db2.handleRequest(u, i);
      return new Response(JSON.stringify({ id: 're_dep-r4-2b2', status: 'succeeded', amount: 10000 }), { status: 200 });
    }
  });
  assert.equal(r2.status, 200);
  assert.equal(db2.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
  assert.equal(db2.tables.ovr_security_deposits[0].claim_hold, false);

  // 3. Stripe GET returns 503 -> webhook returns retryable 503 and leaves state intact
  const db3 = createStrictFakeSupabase({ seed: makeSeed('dep-r4-2b3') });
  const p3 = JSON.stringify({
    id: 'evt_r4_2b3', type: 'refund.failed',
    data: { object: { id: 're_dep-r4-2b3', status: 'failed', amount: 10000, payment_intent: 'pi_dep-r4-2b3', charge: 'ch_dep-r4-2b3', metadata: { deposit_id: 'dep-r4-2b3' } } }
  });
  const r3 = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(p3, WEBHOOK_SECRET, nowSec) }, body: p3
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (u, i) => {
      if (String(u).startsWith(SUPABASE_URL)) return db3.handleRequest(u, i);
      return new Response('stripe down', { status: 503 });
    }
  });
  assert.equal(r3.status, 503);
  assert.equal(db3.tables.ovr_security_deposits[0].deposit_status, 'refunded_full');
});

test('Item 2c: pre-release deposit without prior op:deposit-ledger reopens cleanly on verified refund.failed', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-2c', deposit_ref: 'OVR-DEP-R4-2C', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r42c@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 10000, deposit_status: 'refunded_full',
        deposit_refund_id: 're_legacy_1', stripe_refund_id: 're_legacy_1',
        claim_hold: false, deposit_payment_intent_id: 'pi_r4_2c', deposit_charge_id: 'ch_r4_2c'
      }]
    }
  });
  const payload = JSON.stringify({
    id: 'evt_r4_2c', type: 'refund.failed',
    data: { object: { id: 're_legacy_1', status: 'failed', amount: 10000, payment_intent: 'pi_r4_2c', charge: 'ch_r4_2c', metadata: { deposit_id: 'dep-r4-2c' } } }
  });
  const res = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(payload, WEBHOOK_SECRET, nowSec) }, body: payload
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (u, i) => {
      const s = String(u);
      if (s.startsWith(SUPABASE_URL)) return db.handleRequest(u, i);
      if (s.endsWith('/v1/refunds/re_legacy_1')) return new Response(JSON.stringify({ id: 're_legacy_1', status: 'failed', amount: 10000 }), { status: 200 });
      if (s.includes('/v1/refunds?')) return new Response(JSON.stringify({ has_more: false, data: [{ id: 're_legacy_1', status: 'failed', amount: 10000, payment_intent: 'pi_r4_2c', charge: 'ch_r4_2c', metadata: { deposit_id: 'dep-r4-2c' } }] }), { status: 200 });
      throw new Error(`Unexpected: ${s}`);
    }
  });
  assert.equal(res.status, 200);
  assert.equal(db.tables.ovr_security_deposits[0].deposit_status, 'collected');
  assert.equal(db.tables.ovr_security_deposits[0].refunded_amount_cents, 0);
  assert.equal(db.tables.ovr_security_deposits[0].claim_hold, true);
});

test('Item 2d: partial refund failure where 1 of 2 settled refunds fails keeps the other settled refund', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [{
        id: 'dep-r4-2d', deposit_ref: 'OVR-DEP-R4-2D', property_id: '603326',
        guest_name: 'Fake', guest_email: 'r42d@example.invalid',
        deposit_amount_cents: 10000, refunded_amount_cents: 10000, deposit_status: 'refunded_full',
        deposit_refund_id: 're_r4_2d_2', stripe_refund_id: 're_r4_2d_2',
        claim_hold: false, deposit_payment_intent_id: 'pi_r4_2d', deposit_charge_id: 'ch_r4_2d'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-ledger:dep-r4-2d',
        event_type: 'op_deposit_ledger:2',
        charge_id: 'dep:dep-r4-2d',
        refund_id: 're_r4_2d_2',
        payload_summary: {
          deposit_id: 'dep-r4-2d', seq: 2, settled_cents: 10000, pending_cents: 0, reserved_cents: 10000,
          refunds: {
            re_r4_2d_1: { cents: 4000, state: 'settled', source: 'stripe' },
            re_r4_2d_2: { cents: 6000, state: 'settled', source: 'stripe' }
          }
        }
      }]
    }
  });
  const payload = JSON.stringify({
    id: 'evt_r4_2d', type: 'refund.failed',
    data: { object: { id: 're_r4_2d_2', status: 'failed', amount: 6000, payment_intent: 'pi_r4_2d', charge: 'ch_r4_2d', metadata: { deposit_id: 'dep-r4-2d' } } }
  });
  const res = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(payload, WEBHOOK_SECRET, nowSec) }, body: payload
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (u, i) => {
      const s = String(u);
      if (s.startsWith(SUPABASE_URL)) return db.handleRequest(u, i);
      if (s.endsWith('/v1/refunds/re_r4_2d_2')) return new Response(JSON.stringify({ id: 're_r4_2d_2', status: 'failed', amount: 6000 }), { status: 200 });
      throw new Error(`Unexpected: ${s}`);
    }
  });
  assert.equal(res.status, 200);
  const dep = db.tables.ovr_security_deposits[0];
  assert.equal(dep.deposit_status, 'refunded_partial');
  assert.equal(dep.refunded_amount_cents, 4000);
  assert.equal(dep.stripe_refund_id, 're_r4_2d_1');
  assert.equal(dep.claim_hold, true);
  assert.equal(dep.auto_refund_error, 'refund_failed_needs_review');
});
