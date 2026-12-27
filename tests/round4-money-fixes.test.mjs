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

// ============================================================================
// ITEM 3: Safety sweep & once-daily 409 owner alerts in auto-refund-deposits
// ============================================================================

test('Item 3a: safety sweep retries paid unsynced Stripe/PayPal bookings (>10m) via syncPaidBookingToLodgify without double-POST', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const oldAt = new Date(now.getTime() - 15 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [
        {
          booking_ref: 'OVR-BK-R4-3A-ST', property_id: '603326', arrival: '2027-04-01', departure: '2027-04-04',
          nights: 3, guests: 2, guest_name: 'Alice Fake', guest_email: 'alice@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_r4_3a_st',
          payment_status: 'paid', lodgify_sync_status: 'pending', updated_at: oldAt
        },
        {
          booking_ref: 'OVR-BK-R4-3A-PP', property_id: '603323', arrival: '2027-04-05', departure: '2027-04-08',
          nights: 3, guests: 2, guest_name: 'Bob Fake', guest_email: 'bob@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'collected', paypal_order_id: 'PP_R4_3A',
          payment_status: 'paid', lodgify_sync_status: 'partial', lodgify_booking_id: '7777', updated_at: oldAt
        }
      ]
    }
  });
  const lodgifyPosts = [];
  const lodgifyPuts = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-04-01', end: '2027-04-03', available: 1 }] }]), { status: 200 });
    }
    if (u.endsWith('/v1/reservation/booking') && init?.method === 'POST') {
      lodgifyPosts.push(JSON.parse(String(init.body || '{}')));
      return new Response('8888', { status: 200 });
    }
    if (u.includes('/v1/reservation/booking/') && u.endsWith('/book') && init?.method === 'PUT') {
      lodgifyPuts.push(u);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const r = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(lodgifyPosts.length, 1, 'must POST once for the booking missing a Lodgify ID');
  assert.equal(lodgifyPuts.length, 2, 'must confirm 8888 and retry confirm on existing 7777 without re-POSTing 7777');
  assert.equal(db.tables.ovr_bookings[0].lodgify_sync_status, 'synced');
  assert.equal(db.tables.ovr_bookings[0].lodgify_booking_id, '8888');
  assert.equal(db.tables.ovr_bookings[1].lodgify_sync_status, 'synced');
  assert.equal(j.sweep?.unsyncedSynced, 2);
});

test('Item 3b: safety sweep re-checks PayPal processing orders (COMPLETED finishes, VOIDED/DECLINED closes, PENDING alerts)', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const oldAt = new Date(now.getTime() - 15 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{
        oilgate_user_id: 'og-r4-3b', guest_email: 'r43b@example.invalid',
        points_balance: 0, referral_code: 'R43BREF'
      }],
      ovr_bookings: [
        {
          booking_ref: 'OVR-BK-R4-3B-OK', property_id: '603326', arrival: '2027-04-10', departure: '2027-04-13',
          nights: 3, guests: 2, guest_name: 'Clara Ok', guest_email: 'clara@example.com',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'PP_3B_OK',
          payment_status: 'processing', updated_at: oldAt
        },
        {
          booking_ref: 'OVR-BK-R4-3B-VOID', oilgate_user_id: 'og-r4-3b', property_id: '603326', arrival: '2027-04-15', departure: '2027-04-18',
          nights: 3, guests: 2, guest_name: 'Dan Void', guest_email: 'dan@example.invalid',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 51594,
          points_redeemed: 10000, points_discount_cents: 500,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'PP_3B_VOID',
          payment_status: 'processing', updated_at: oldAt
        },
        {
          booking_ref: 'OVR-BK-R4-3B-PEND', property_id: '603326', arrival: '2027-04-20', departure: '2027-04-23',
          nights: 3, guests: 2, guest_name: 'Eve Wait', guest_email: 'eve@example.invalid',
          nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 52094,
          deposit_amount_cents: 10000, deposit_status: 'pending', paypal_order_id: 'PP_3B_PEND',
          payment_status: 'processing', updated_at: oldAt
        }
      ],
      ovr_security_deposits: [
        {
          id: 'dep-3b-ok', deposit_ref: 'OVR-DEP-3B-OK', booking_ref: 'OVR-BK-R4-3B-OK', property_id: '603326',
          guest_name: 'Clara Ok', guest_email: 'clara@example.invalid',
          deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'paypal-order:PP_3B_OK'
        },
        {
          id: 'dep-3b-void', deposit_ref: 'OVR-DEP-3B-VOID', booking_ref: 'OVR-BK-R4-3B-VOID', property_id: '603326',
          guest_name: 'Dan Void', guest_email: 'dan@example.invalid',
          deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'paypal-order:PP_3B_VOID'
        }
      ],
      ovr_payment_events: [
        { stripe_event_id: 'op:paypal:PP_3B_OK', event_type: 'op_paypal:processing', payment_intent_id: 'paypal-order:PP_3B_OK', payload_summary: { order_id: 'PP_3B_OK', booking_ref: 'OVR-BK-R4-3B-OK' } },
        { stripe_event_id: 'op:paypal:PP_3B_VOID', event_type: 'op_paypal:processing', payment_intent_id: 'paypal-order:PP_3B_VOID', payload_summary: { order_id: 'PP_3B_VOID', booking_ref: 'OVR-BK-R4-3B-VOID' } },
        { stripe_event_id: 'op:paypal:PP_3B_PEND', event_type: 'op_paypal:processing', payment_intent_id: 'paypal-order:PP_3B_PEND', payload_summary: { order_id: 'PP_3B_PEND', booking_ref: 'OVR-BK-R4-3B-PEND' } },
        {
          stripe_event_id: 'op:points:OVR-BK-R4-3B-VOID', event_type: 'op_points:reserved',
          charge_id: 'ogid:og-r4-3b',
          payload_summary: { booking_ref: 'OVR-BK-R4-3B-VOID', oilgate_user_id: 'og-r4-3b', points_redeemed: 10000, balance_done: true }
        }
      ]
    }
  });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders/PP_3B_OK')) {
      return new Response(JSON.stringify({
        id: 'PP_3B_OK', status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [{ id: 'CAP_3B_OK', status: 'COMPLETED', amount: { value: '520.94', currency_code: 'USD' } }] } }]
      }), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP_3B_VOID')) {
      return new Response(JSON.stringify({ id: 'PP_3B_VOID', status: 'VOIDED', purchase_units: [] }), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders/PP_3B_PEND')) {
      return new Response(JSON.stringify({
        id: 'PP_3B_PEND', status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [{ id: 'CAP_3B_PEND', status: 'PENDING', amount: { value: '520.94', currency_code: 'USD' } }] } }]
      }), { status: 200 });
    }
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-04-10', end: '2027-04-12', available: 1 }] }]), { status: 200 });
    if (u.endsWith('/v1/reservation/booking') && init?.method === 'POST') return new Response('9901', { status: 200 });
    if (u.endsWith('/book') && init?.method === 'PUT') return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${u}`);
  };

  const r = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => now, fetchImpl });
  assert.equal(r.status, 409, 'still-pending PayPal order must return 409');
  const j = await r.json();
  assert.deepEqual(j.needsPerson, [{ code: 'paypal_payment_processing', ref: 'OVR-BK-R4-3B-PEND' }]);
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-R4-3B-OK').payment_status, 'paid');
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-R4-3B-OK').lodgify_sync_status, 'synced');
  assert.equal(db.tables.ovr_security_deposits.find((d) => d.id === 'dep-3b-ok').deposit_status, 'collected');
  assert.equal(db.tables.ovr_security_deposits.find((d) => d.id === 'dep-3b-ok').deposit_charge_id, 'paypal:CAP_3B_OK');
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-R4-3B-VOID').payment_status, 'failed');
  assert.equal(db.tables.ovr_loyalty_accounts[0].points_balance, 10000, 'voided PayPal order must release reserved points');
  assert.equal(db.tables.ovr_bookings.find((b) => b.booking_ref === 'OVR-BK-R4-3B-PEND').payment_status, 'processing');
});

test('Item 3c: needsPerson returns 409 once per item per day with zero PII, 200 later same day, 409 next day', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const day1 = new Date('2027-03-10T12:00:00.000Z');
  const day1Later = new Date('2027-03-10T13:00:00.000Z');
  const day2 = new Date('2027-03-11T12:00:00.000Z');
  const oldAt = new Date(day1.getTime() - 20 * 60 * 1000).toISOString();

  const db = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-BK-R4-3C-NR', property_id: '603326', arrival: '2027-04-01', departure: '2027-04-04',
        nights: 3, guests: 2, guest_name: 'SecretGuestName', guest_email: 'secretguest@example.invalid',
        guest_phone: '3305559999',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        deposit_amount_cents: 10000, deposit_status: 'collected', stripe_payment_intent_id: 'pi_r4_3c_nr',
        payment_status: 'paid', lodgify_sync_status: 'needs_review', lodgify_sync_error: 'lodgify_dates_unavailable',
        updated_at: oldAt
      }],
      ovr_security_deposits: [{
        id: 'dep-r4-3c-due', deposit_ref: 'OVR-DEP-R4-3C-DUE', property_id: '603326',
        guest_name: 'CleanGuest', guest_email: 'clean@example.invalid',
        deposit_amount_cents: 10000, deposit_status: 'collected', claim_hold: false,
        auto_refund_at: '2027-03-08T16:00:00.000Z', deposit_payment_intent_id: 'pi_r4_3c_due'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:deposit-review:dep-r4-3c-rf',
        event_type: 'op_deposit_review:needs_review',
        charge_id: 'dep:dep-r4-3c-rf',
        received_at: oldAt,
        payload_summary: { deposit_id: 'dep-r4-3c-rf', deposit_ref: 'OVR-DEP-R4-3C-RF', reason_code: 'refund_failed_after_settled' }
      }]
    }
  });
  let normalRefunded = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/refunds') && (!init?.method || init.method === 'GET')) return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      normalRefunded += 1;
      return new Response(JSON.stringify({ id: 're_3c_due', status: 'succeeded', amount: 10000, payment_intent: 'pi_r4_3c_due', charge: 'ch_3c_due' }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  // Run 1: normal refund MUST finish first, then return 409 with zero PII
  const r1 = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => day1, fetchImpl });
  assert.equal(normalRefunded, 1, 'normal refunds must finish BEFORE returning 409');
  assert.equal(r1.status, 409);
  const t1 = await r1.text();
  assert.ok(!t1.includes('SecretGuestName') && !t1.includes('secretguest@example.invalid') && !t1.includes('3305559999') && !t1.includes('52094'));
  const j1 = JSON.parse(t1);
  assert.equal(j1.needsPerson.length, 2);
  for (const item of j1.needsPerson) {
    assert.deepEqual(Object.keys(item).sort(), ['code', 'ref']);
  }

  // Run 2 (1 hour later, same UTC day): returns 200 with empty needsPerson
  const r2 = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => day1Later, fetchImpl });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.needsPerson.length, 0);

  // Run 3 (next UTC day): alerts ONCE again with 409
  const r3 = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), { env: makeEnv(), now: () => day2, fetchImpl });
  assert.equal(r3.status, 409);
  const j3 = await r3.json();
  assert.equal(j3.needsPerson.length, 2);
});

test('Item 3d: 123 old pending_payment rows cause 0 provider calls & 0 alerts; dryRun writes nothing; bounded to 25; overlap safe', async () => {
  const { handleAutoRefundDeposits } = await import('../supabase/functions/auto-refund-deposits/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const oldAt = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

  // 123 old pending_payment rows
  const oldPending = [];
  for (let i = 1; i <= 123; i += 1) {
    oldPending.push({
      booking_ref: `OVR-OLD-PEND-${i}`, property_id: '603326', arrival: '2026-12-01', departure: '2026-12-04',
      nights: 3, guests: 2, guest_name: 'Old Guest', guest_email: 'old@example.invalid',
      nightly_rate_cents: 10000, lodging_subtotal_cents: 30000, total_cents: 40000,
      deposit_amount_cents: 10000, payment_status: 'pending_payment', updated_at: oldAt
    });
  }
  const db123 = createStrictFakeSupabase({ seed: { ovr_bookings: oldPending } });
  let providerCalls = 0;
  const r123 = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({})
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (u, i) => {
      if (String(u).startsWith(SUPABASE_URL)) return db123.handleRequest(u, i);
      providerCalls += 1;
      return new Response('{}', { status: 200 });
    }
  });
  assert.equal(r123.status, 200);
  assert.equal(providerCalls, 0, '123 old pending_payment rows must cause ZERO provider calls');
  assert.equal((await r123.json()).needsPerson.length, 0);

  // dryRun changes nothing and makes zero provider calls
  const dbDry = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        booking_ref: 'OVR-BK-DRY-1', property_id: '603326', arrival: '2027-04-01', departure: '2027-04-04',
        nights: 3, guests: 2, guest_name: 'Dry', guest_email: 'dry@example.invalid',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        deposit_amount_cents: 10000, payment_status: 'paid', stripe_payment_intent_id: 'pi_dry_1',
        lodgify_sync_status: 'needs_review', updated_at: oldAt
      }]
    }
  });
  let dryProviderCalls = 0;
  const rDry = await handleAutoRefundDeposits(new Request('https://fake.local/auto', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
    body: JSON.stringify({ dryRun: true })
  }), {
    env: makeEnv(), now: () => now,
    fetchImpl: async (u, i) => {
      if (String(u).startsWith(SUPABASE_URL)) return dbDry.handleRequest(u, i);
      dryProviderCalls += 1;
      return new Response('{}', { status: 200 });
    }
  });
  assert.equal(rDry.status, 200);
  assert.equal(dryProviderCalls, 0);
  assert.equal(dbDry.writes.length, 0, 'dryRun must perform ZERO database writes');

  // Bounded to 25 items per run + overlapping runs safe
  const manyPaid = [];
  for (let i = 1; i <= 30; i += 1) {
    manyPaid.push({
      booking_ref: `OVR-MANY-${i}`, property_id: '603326', arrival: '2027-05-01', departure: '2027-05-04',
      nights: 3, guests: 2, guest_name: 'Many', guest_email: 'many@example.com',
      nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
      deposit_amount_cents: 10000, payment_status: 'paid', stripe_payment_intent_id: `pi_many_${i}`,
      lodgify_sync_status: 'pending', updated_at: oldAt
    });
  }
  const dbMany = createStrictFakeSupabase({
    seed: {
      ovr_bookings: manyPaid,
      ovr_payment_events: [{
        stripe_event_id: 'op:sweep-lock:auto-refund',
        event_type: 'op_sweep_lock:idle',
        charge_id: 'sweep:auto-refund',
        received_at: oldAt,
        payload_summary: { action: 'idle', updated_at: oldAt }
      }]
    }
  });
  const barrier = createAsyncBarrier(2);
  let sweepLockReads = 0;
  let postsMany = 0;
  const fetchMany = async (u, i) => {
    const s = String(u);
    if (s.startsWith(SUPABASE_URL)) {
      if (s.includes('op%3Asweep-lock%3Aauto-refund') && (!i?.method || i.method === 'GET') && sweepLockReads < 2) {
        sweepLockReads += 1;
        const res = dbMany.handleRequest(u, i);
        await barrier();
        return res;
      }
      return dbMany.handleRequest(u, i);
    }
    if (s.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-05-01', end: '2027-05-03', available: 1 }] }]), { status: 200 });
    if (s.endsWith('/v1/reservation/booking') && i?.method === 'POST') { postsMany += 1; return new Response(String(10000 + postsMany), { status: 200 }); }
    if (s.endsWith('/book') && i?.method === 'PUT') return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${s}`);
  };
  const [ov1, ov2] = await Promise.all([
    handleAutoRefundDeposits(new Request('https://fake.local/auto', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
      body: JSON.stringify({})
    }), { env: makeEnv(), now: () => now, fetchImpl: fetchMany }),
    handleAutoRefundDeposits(new Request('https://fake.local/auto', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CRON_SECRET}` },
      body: JSON.stringify({})
    }), { env: makeEnv(), now: () => now, fetchImpl: fetchMany })
  ]);
  const oj1 = await ov1.json();
  const oj2 = await ov2.json();
  assert.ok(postsMany <= 25, `sweep must be bounded to 25 items per run, got ${postsMany}`);
  assert.equal(postsMany, 25);
  assert.equal(Boolean(oj1.sweep?.skippedLocked) || Boolean(oj2.sweep?.skippedLocked), true, 'overlapping run must skip sweep cleanly');
});

// ============================================================================
// ITEM 4: RELEASE.md & UNDO.md exact Cloudflare Pages, secrets & 8-fn undo
// ============================================================================

test('Item 4: RELEASE.md and UNDO.md document Cloudflare Pages account check, secret fallbacks, 6e39db20, and 8 old functions', () => {
  const rel = fs.readFileSync(path.join(REPO_ROOT, 'release-notes/RELEASE.md'), 'utf8');
  const undo = fs.readFileSync(path.join(REPO_ROOT, 'release-notes/UNDO.md'), 'utf8');

  // RELEASE.md checks
  assert.match(rel, /Cloudflare Pages/);
  assert.match(rel, /oilgate-vacation-rentals/);
  assert.match(rel, /d89433a4f23085ae180ad50e3ad20812/);
  assert.match(rel, /4c883fbcb3e3d13215ee4bd3c777e91e/);
  assert.match(rel, /wrangler whoami/);
  assert.match(rel, /stop/i);
  assert.match(rel, /stage-site\.mjs/);
  assert.match(rel, /6e39db20/);
  assert.match(rel, /3bf5f15/);
  for (const opt of [
    'OVR_ORDER_SIGNING_SECRET',
    'PAYPAL_API_BASE',
    'OVR_AUTO_REFUND_DELAY_HOURS',
    'OVR_ADMIN_CLAIM_TOKEN',
    'OVR_ADMIN_REFUND_TOKEN'
  ]) {
    assert.ok(rel.includes(opt), `RELEASE.md must document ${opt}`);
  }
  assert.match(rel, /optional/i);
  assert.match(rel, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(rel, /LODGIFY_API_KEY/);
  assert.ok(!/sk_live_|sk_test_|whsec_/.test(rel), 'RELEASE.md must never include secret values');

  // UNDO.md checks
  assert.match(undo, /Cloudflare Pages/);
  assert.match(undo, /oilgate-vacation-rentals/);
  assert.match(undo, /d89433a4f23085ae180ad50e3ad20812/);
  assert.match(undo, /4c883fbcb3e3d13215ee4bd3c777e91e/);
  assert.match(undo, /6e39db20/);
  assert.match(undo, /3bf5f15/);
  assert.ok(undo.includes('C:\\Users\\vtae4\\Oilgate-Builds\\ovr-deployed-functions-20261226'));
  for (const fn of [
    'create-payment-intent',
    'paypal-capture-order',
    'stripe-webhook',
    'auto-refund-deposits',
    'refund-security-deposit',
    'didit-create-session',
    'didit-webhook',
    'guest-account'
  ]) {
    assert.ok(undo.includes(`supabase functions deploy ${fn}`), `UNDO.md must include deploy command for old function ${fn}`);
  }
  assert.match(undo, /stay-quote/);
  assert.match(undo, /paypal-create-order/);
  assert.match(undo, /supabase functions delete stay-quote/);
  assert.match(undo, /supabase functions delete paypal-create-order/);
});

// ============================================================================
// ITEM 5: Full diff audit fixes (points retry/legacy, lodgify CAS, checkout op, nowMs, checked deposit PATCH)
// ============================================================================

test('Item 5a: payment_intent.payment_failed does NOT release points before retry succeeds; pre-release redeemed ledger never double-deducts', async () => {
  const { handleStripeWebhook } = await import('../supabase/functions/stripe-webhook/index.ts');
  const now = new Date('2027-03-10T12:00:00.000Z');
  const nowSec = Math.floor(now.getTime() / 1000);

  // Case 1: payment_failed -> retry succeeded on same PI keeps points deducted once cleanly
  const db1 = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: 'og-5a', guest_email: 'u5a@example.com', points_balance: 10000, referral_code: 'REF5A1' }],
      ovr_bookings: [{
        booking_ref: 'OVR-BK-5A-1', oilgate_user_id: 'og-5a', property_id: '603326',
        arrival: '2027-04-01', departure: '2027-04-04', nights: 3, guests: 2,
        guest_name: 'Retry Guest', guest_email: 'u5a@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, estimated_tax_cents: 4594, total_cents: 51594,
        points_redeemed: 10000, points_discount_cents: 500,
        deposit_amount_cents: 10000, deposit_status: 'pending', stripe_payment_intent_id: 'pi_5a_1',
        payment_status: 'pending_payment'
      }],
      ovr_security_deposits: [{
        id: 'dep-5a-1', deposit_ref: 'OVR-DEP-5A-1', booking_ref: 'OVR-BK-5A-1', property_id: '603326',
        guest_name: 'Retry Guest', guest_email: 'u5a@example.com',
        deposit_amount_cents: 10000, deposit_status: 'pending', deposit_payment_intent_id: 'pi_5a_1'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:points:OVR-BK-5A-1', event_type: 'op_points:reserved',
        charge_id: 'ogid:og-5a',
        payload_summary: { booking_ref: 'OVR-BK-5A-1', oilgate_user_id: 'og-5a', points_redeemed: 10000, points_discount_cents: 500, balance_done: true }
      }]
    }
  });
  const fetch1 = async (u, i) => {
    const s = String(u);
    if (s.startsWith(SUPABASE_URL)) return db1.handleRequest(u, i);
    if (s.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-04-01', end: '2027-04-03', available: 1 }] }]), { status: 200 });
    if (s.endsWith('/v1/reservation/booking') && i?.method === 'POST') return new Response('5501', { status: 200 });
    if (s.endsWith('/book') && i?.method === 'PUT') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const failPayload = JSON.stringify({
    id: 'evt_5a_fail', type: 'payment_intent.payment_failed',
    data: { object: { id: 'pi_5a_1', metadata: { booking_ref: 'OVR-BK-5A-1', oilgate_user_id: 'og-5a' } } }
  });
  const rf = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(failPayload, WEBHOOK_SECRET, nowSec) }, body: failPayload
  }), { env: makeEnv(), now: () => now, fetchImpl: fetch1 });
  assert.equal(rf.status, 200);
  assert.equal(db1.tables.ovr_loyalty_accounts[0].points_balance, 10000, 'payment_failed must NOT release reserved points while PI is still retryable');

  const okPayload = JSON.stringify({
    id: 'evt_5a_ok', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_5a_1', amount_received: 51594, currency: 'usd', latest_charge: 'ch_5a_1', metadata: { booking_ref: 'OVR-BK-5A-1', oilgate_user_id: 'og-5a', points_redeemed: '10000', points_pending_deduction: '10000' } } }
  });
  const ro = await handleStripeWebhook(new Request('https://fake.local/wh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(okPayload, WEBHOOK_SECRET, nowSec) }, body: okPayload
  }), { env: makeEnv(), now: () => now, fetchImpl: fetch1 });
  assert.equal(ro.status, 200);
  assert.equal(db1.tables.ovr_loyalty_accounts[0].points_balance, 10000);
  assert.equal(db1.tables.ovr_bookings[0].lodgify_sync_status, 'synced');
  assert.equal(db1.tables.ovr_payment_events.find((e) => e.stripe_event_id === 'op:points:OVR-BK-5A-1').event_type, 'op_points:deducted');

  // Case 2: Pre-release booking with an existing random-UUID redeemed ledger row MUST NOT double-deduct
  const { finalizePointsRedemption } = await import('../supabase/functions/_shared/loyalty-redemption.ts');
  const db2 = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [{ oilgate_user_id: 'og-5a-leg', guest_email: 'leg@example.com', points_balance: 20000, referral_code: 'REF5AL' }],
      ovr_loyalty_ledger: [{
        id: crypto.randomUUID(), oilgate_user_id: 'og-5a-leg', booking_ref: 'OVR-BK-5A-LEG',
        entry_type: 'redemption', points_delta: -10000, usd_value_cents: 500, status: 'redeemed'
      }]
    }
  });
  const resLeg = await finalizePointsRedemption(
    { supabaseUrl: SUPABASE_URL, dbHeaders: { 'Content-Type': 'application/json' }, fetchImpl: (u, i) => db2.handleRequest(u, i) },
    { bookingRef: 'OVR-BK-5A-LEG', oilgateUserId: 'og-5a-leg', points: 10000, discountCents: 500, provider: 'stripe', nowIso: now.toISOString() }
  );
  assert.equal(resLeg.ok, true);
  assert.equal(resLeg.code, 'already_deducted');
  assert.equal(db2.tables.ovr_loyalty_accounts[0].points_balance, 20000, 'pre-release redeemed row must NOT be deducted a second time');
});

test('Item 5b: Lodgify 4xx sets needs_review on booking, stale reconcile uses received_at CAS, note+notes & pagination lookup, op-journal convergence', async () => {
  const { syncPaidBookingToLodgify, findLodgifyBookingByRef } = await import('../supabase/functions/_shared/lodgify.ts');
  const nowMs = Date.parse('2027-03-10T12:00:00.000Z');
  const staleAt = new Date(nowMs - 10 * 60 * 1000).toISOString();

  // 1. 4xx sets ovr_bookings.lodgify_sync_status = 'needs_review' (matching op_lodgify:needs_review)
  const db1 = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-4xx', booking_ref: 'OVR-BK-5B-4XX', property_id: '603326', checkout_mode: 'stay_with_deposit',
        arrival: '2027-04-01', departure: '2027-04-04', nights: 3, guests: 2,
        guest_name: 'Four XX', guest_email: 'fourxx@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        payment_status: 'paid', stripe_payment_intent_id: 'pi_5b_4xx'
      }]
    }
  });
  const r4xx = await syncPaidBookingToLodgify(
    SUPABASE_URL, { 'Content-Type': 'application/json' }, db1.tables.ovr_bookings[0], 'Stripe', LODGIFY_KEY,
    async (u, i) => {
      const s = String(u);
      if (s.startsWith(SUPABASE_URL)) return db1.handleRequest(u, i);
      if (s.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-04-01', end: '2027-04-03', available: 1 }] }]), { status: 200 });
      if (s.endsWith('/v1/reservation/booking') && i?.method === 'POST') return new Response('bad request', { status: 422 });
      throw new Error(`Unexpected: ${s}`);
    },
    { nowMs }
  );
  assert.equal(r4xx.action, 'needs_review');
  assert.equal(db1.tables.ovr_bookings[0].lodgify_sync_status, 'needs_review', '4xx must mark booking needs_review, not failed');

  // 2. Concurrent stale reconcile takeover -> single winner via received_at CAS
  const db2 = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-cas', booking_ref: 'OVR-BK-5B-CAS', property_id: '603326', checkout_mode: 'stay_with_deposit',
        arrival: '2027-04-01', departure: '2027-04-04', nights: 3, guests: 2,
        guest_name: 'Cas Guest', guest_email: 'cas@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        payment_status: 'paid', stripe_payment_intent_id: 'pi_5b_cas'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:lodgify:OVR-BK-5B-CAS', event_type: 'op_lodgify:creating',
        received_at: staleAt, payload_summary: { booking_ref: 'OVR-BK-5B-CAS', started_at: staleAt, updated_at: staleAt }
      }]
    }
  });
  const barrier = createAsyncBarrier(2);
  let opReads = 0;
  let lookupCalls = 0;
  const fetch2 = async (u, i) => {
    const s = String(u);
    if (s.startsWith(SUPABASE_URL)) {
      if (s.includes('op%3Alodgify%3AOVR-BK-5B-CAS') && (!i?.method || i.method === 'GET') && opReads < 2) {
        opReads += 1;
        const res = db2.handleRequest(u, i);
        await barrier();
        return res;
      }
      return db2.handleRequest(u, i);
    }
    if (s.includes('/v1/reservation/booking?property_id=')) {
      lookupCalls += 1;
      return new Response(JSON.stringify([{ id: 7070, note: 'Ref: OVR-BK-5B-CAS' }]), { status: 200 });
    }
    if (s.endsWith('/book') && i?.method === 'PUT') return new Response(null, { status: 204 });
    throw new Error(`Unexpected: ${s}`);
  };
  await Promise.all([
    syncPaidBookingToLodgify(SUPABASE_URL, { 'Content-Type': 'application/json' }, db2.tables.ovr_bookings[0], 'Stripe', LODGIFY_KEY, fetch2, { nowMs }),
    syncPaidBookingToLodgify(SUPABASE_URL, { 'Content-Type': 'application/json' }, db2.tables.ovr_bookings[0], 'Stripe', LODGIFY_KEY, fetch2, { nowMs })
  ]);
  assert.equal(lookupCalls, 1, 'exactly one worker must win stale op_lodgify reconciliation');
  assert.equal(db2.tables.ovr_bookings[0].lodgify_sync_status, 'synced');

  // 3. findLodgifyBookingByRef checks singular `note` and paginates to page 2
  const page1 = Array.from({ length: 50 }, (_, idx) => ({ id: 100 + idx, note: `Other ${idx}` }));
  const found = await findLodgifyBookingByRef('603326', 'OVR-PAGE2-TARGET', LODGIFY_KEY, async (u) => {
    if (String(u).includes('page=1')) return new Response(JSON.stringify(page1), { status: 200 });
    if (String(u).includes('page=2')) return new Response(JSON.stringify([{ id: 9992, note: 'Ref: OVR-PAGE2-TARGET' }]), { status: 200 });
    return new Response(JSON.stringify([]), { status: 200 });
  });
  assert.deepEqual(found, { status: 'found', lodgifyBookingId: '9992' });

  // 4. Op-journal synced converges unsynced booking row
  const db3 = createStrictFakeSupabase({
    seed: {
      ovr_bookings: [{
        id: 'bk-5b-conv', booking_ref: 'OVR-BK-5B-CONV', property_id: '603326', checkout_mode: 'stay_with_deposit',
        arrival: '2027-04-01', departure: '2027-04-04', nights: 3, guests: 2,
        guest_name: 'Conv', guest_email: 'conv@example.com',
        nightly_rate_cents: 12500, lodging_subtotal_cents: 37500, total_cents: 52094,
        payment_status: 'paid', stripe_payment_intent_id: 'pi_5b_conv', lodgify_sync_status: 'pending'
      }],
      ovr_payment_events: [{
        stripe_event_id: 'op:lodgify:OVR-BK-5B-CONV', event_type: 'op_lodgify:synced',
        payload_summary: { booking_ref: 'OVR-BK-5B-CONV', lodgify_booking_id: '6655' }
      }]
    }
  });
  const rConv = await syncPaidBookingToLodgify(
    SUPABASE_URL, { 'Content-Type': 'application/json' }, db3.tables.ovr_bookings[0], 'Stripe', LODGIFY_KEY,
    (u, i) => db3.handleRequest(u, i), { nowMs }
  );
  assert.equal(rConv.action, 'skipped_already_synced');
  assert.equal(db3.tables.ovr_bookings[0].lodgify_sync_status, 'synced');
  assert.equal(db3.tables.ovr_bookings[0].lodgify_booking_id, '6655');
});

test('Item 5c: checkout attempt op transitions to failed on early error, retries after failed/stale, cancels booking on deposit insert failure', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00.000Z');

  // 1. Booking succeeds, deposit insert fails -> PI canceled AND booking row canceled AND attempt op failed (retryable!)
  const db = createStrictFakeSupabase();
  let failDepOnce = true;
  let piCreates = 0;
  let piCancels = 0;
  const fetchImpl = async (u, i) => {
    const s = String(u);
    if (s.startsWith(SUPABASE_URL)) {
      if (s.includes('/ovr_security_deposits') && i?.method === 'POST' && failDepOnce) {
        failDepOnce = false;
        return new Response('db down', { status: 500 });
      }
      return db.handleRequest(u, i);
    }
    if (s.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (s.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (s.endsWith('/v1/payment_intents') && i?.method === 'POST') {
      piCreates += 1;
      return new Response(JSON.stringify({ id: `pi_5c_${piCreates}`, client_secret: `cs_5c_${piCreates}` }), { status: 200 });
    }
    if (s.endsWith('/cancel') && i?.method === 'POST') {
      piCancels += 1;
      return new Response(JSON.stringify({ status: 'canceled' }), { status: 200 });
    }
    throw new Error(`Unexpected: ${s}`);
  };
  const body = JSON.stringify({
    mode: 'stay_with_deposit', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04',
    guests: 2, expectedTotalCents: 52094, attemptKey: 'att-5c-retry'
  });
  const r1 = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), { env: makeEnv(), now, fetchImpl });
  assert.equal(r1.status, 503);
  assert.equal(piCancels, 1);
  assert.equal(db.tables.ovr_bookings[0].payment_status, 'canceled', 'booking row must be canceled when deposit persist fails');
  const attOp = db.tables.ovr_payment_events.find((e) => e.stripe_event_id.startsWith('op:checkout:stripe:'));
  assert.equal(attOp.event_type, 'op_checkout:failed');

  // Retry with the same attemptKey MUST succeed (not get stuck in op_checkout:creating)
  const r2 = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), { env: makeEnv(), now, fetchImpl });
  assert.equal(r2.status, 200);
});

test('Item 5d: auto-refund-deposits & refund-security-deposit verify representation=1 row on final deposit PATCH; paypal-capture-order passes deterministic nowMs', async () => {
  const autoSrc = fs.readFileSync(path.join(REPO_ROOT, 'supabase/functions/auto-refund-deposits/index.ts'), 'utf8');
  const rsdSrc = fs.readFileSync(path.join(REPO_ROOT, 'supabase/functions/refund-security-deposit/index.ts'), 'utf8');
  const ppSrc = fs.readFileSync(path.join(REPO_ROOT, 'supabase/functions/paypal-capture-order/index.ts'), 'utf8');
  assert.match(autoSrc, /assertPatchMatchedOne/);
  assert.match(rsdSrc, /assertPatchMatchedOne/);
  assert.match(ppSrc, /nowMs:\s*now\.getTime\(\)/);
});
