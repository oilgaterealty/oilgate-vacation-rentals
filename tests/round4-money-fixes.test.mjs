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
