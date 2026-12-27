import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

import { signConfirmationToken, verifyConfirmationToken } from '../supabase/functions/_shared/confirmation-token.ts';
import { handleDiditCreateSession } from '../supabase/functions/didit-create-session/index.ts';
import { handleDiditWebhook } from '../supabase/functions/didit-webhook/index.ts';
import { handleGuestAccount } from '../supabase/functions/guest-account/index.ts';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeEnv(overrides = {}) {
  const base = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-secret',
    OVR_CONFIRMATION_TOKEN_SECRET: 'test-confirmation-secret',
    DIDIT_API_KEY: 'test-didit-api-key',
    DIDIT_WORKFLOW_ID: 'wf-test-123',
    DIDIT_WEBHOOK_SECRET: 'test-didit-webhook-secret',
    ...overrides
  };
  return (key) => base[key];
}

function signDiditWebhookPayload(payload, secret) {
  const sortKeys = (obj) => {
    if (Array.isArray(obj)) return obj.map(sortKeys);
    if (obj !== null && typeof obj === 'object') {
      const out = {};
      for (const k of Object.keys(obj).sort()) out[k] = sortKeys(obj[k]);
      return out;
    }
    return obj;
  };
  const canonical = JSON.stringify(sortKeys(payload));
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
}

test('confirmation-token: signs, verifies, rejects tampering, mismatch, and expiry', async () => {
  const secret = 'unit-test-token-secret';
  const now = 1_700_000_000_000;
  const token = await signConfirmationToken('OVR-603326-20261228-ABC123', secret, 3600, now);
  assert.ok(token && token.includes('.'));

  const ok = await verifyConfirmationToken(token, 'OVR-603326-20261228-ABC123', secret, now + 1000);
  assert.equal(ok.valid, true);
  assert.equal(ok.bookingRef, 'OVR-603326-20261228-ABC123');

  const wrongRef = await verifyConfirmationToken(token, 'OVR-603326-20261228-OTHER', secret, now + 1000);
  assert.equal(wrongRef.valid, false);

  const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
  const badSig = await verifyConfirmationToken(tampered, 'OVR-603326-20261228-ABC123', secret, now + 1000);
  assert.equal(badSig.valid, false);

  const expired = await verifyConfirmationToken(token, 'OVR-603326-20261228-ABC123', secret, now + 4000 * 1000);
  assert.equal(expired.valid, false);
});

test('didit-create-session: rejects unauthenticated POST and GET with 401', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    return jsonRes({}, 200);
  };

  const postReq = new Request('https://example.supabase.co/functions/v1/didit-create-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingRef: 'OVR-603326-TEST', guestEmail: 'guest@example.com' })
  });
  const postRes = await handleDiditCreateSession(postReq, { env: makeEnv(), fetchFn });
  assert.equal(postRes.status, 401);

  const getReq = new Request('https://example.supabase.co/functions/v1/didit-create-session?bookingRef=OVR-603326-TEST', {
    method: 'GET'
  });
  const getRes = await handleDiditCreateSession(getReq, { env: makeEnv(), fetchFn });
  assert.equal(getRes.status, 401);
  assert.equal(calls.length, 0, 'Unauthenticated requests must not query Supabase or Didit');
});

test('didit-create-session: rejects unpaid booking with 403 before calling Didit or patching booking', async () => {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    if (u.includes('/auth/v1/user')) {
      return jsonRes({ id: 'user-1', email: 'guest@example.com' }, 200);
    }
    if (u.includes('/rest/v1/ovr_bookings?booking_ref=eq.OVR-UNPAID')) {
      return jsonRes([{
        booking_ref: 'OVR-UNPAID',
        payment_status: 'pending_payment',
        oilgate_user_id: 'user-1',
        guest_email: 'guest@example.com',
        deposit_cents: 10000
      }], 200);
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const req = new Request('https://example.supabase.co/functions/v1/didit-create-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer valid-jwt'
    },
    body: JSON.stringify({
      bookingRef: 'OVR-UNPAID',
      guestEmail: 'guest@example.com',
      guestName: 'Test Guest',
      oilgateUserId: 'user-1'
    })
  });

  const res = await handleDiditCreateSession(req, { env: makeEnv(), fetchFn });
  assert.equal(res.status, 403);
  assert.equal(calls.some((c) => c.url.includes('verification.didit.me')), false);
  assert.equal(calls.some((c) => c.method === 'PATCH'), false);
});

test('didit-create-session: allows paid booking with signed confirmation token (anonymous checkout) and writes sms_provider', async () => {
  const insertedPayloads = [];
  const token = await signConfirmationToken('OVR-PAID-ANON', 'test-confirmation-secret');

  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u.includes('/rest/v1/ovr_bookings?booking_ref=eq.OVR-PAID-ANON') && method === 'GET') {
      return jsonRes([{
        booking_ref: 'OVR-PAID-ANON',
        payment_status: 'paid',
        oilgate_user_id: null,
        guest_email: 'anon@example.com',
        deposit_cents: 10000
      }], 200);
    }
    if (u.includes('/rest/v1/guest_payment_profiles')) {
      return jsonRes([], 200);
    }
    if (u === 'https://verification.didit.me/v3/session/') {
      return jsonRes({ session_id: 'didit-sess-1', url: 'https://verify.didit.me/s/1' }, 200);
    }
    if (u.includes('/rest/v1/guest_id_verifications') && method === 'POST') {
      insertedPayloads.push(JSON.parse(String(init.body)));
      return jsonRes([{ id: 'verif-uuid-1' }], 201);
    }
    if (u.includes('/rest/v1/ovr_bookings?booking_ref=eq.OVR-PAID-ANON') && method === 'PATCH') {
      return jsonRes([{ booking_ref: 'OVR-PAID-ANON' }], 200);
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  const req = new Request('https://example.supabase.co/functions/v1/didit-create-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Booking-Token': token
    },
    body: JSON.stringify({
      bookingRef: 'OVR-PAID-ANON',
      guestName: 'Anon Guest',
      guestEmail: 'anon@example.com',
      guestPhone: '3305550199'
    })
  });

  const res = await handleDiditCreateSession(req, { env: makeEnv(), fetchFn });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sessionId, 'didit-sess-1');
  assert.equal(body.verificationUrl, 'https://verify.didit.me/s/1');
  assert.equal(insertedPayloads.length, 1);
  assert.equal(insertedPayloads[0].sms_provider, 'google_voice_cloud');
});

test('didit-webhook: preserves approved status on out-of-order in_review webhook and returns 200 idempotently', async () => {
  const patchCalls = [];
  const secret = 'test-didit-webhook-secret';
  const nowMs = 1_700_000_000_000;
  const payload = {
    webhook_type: 'status.updated',
    session_id: 'didit-sess-approved',
    event_id: 'evt-stale-1',
    status: 'In Review',
    metadata: { booking_ref: 'OVR-603326-APPROVED' }
  };
  const sig = signDiditWebhookPayload(payload, secret);

  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PATCH') patchCalls.push(u);
    if (u.includes('/rest/v1/guest_id_verifications?didit_session_id=eq.didit-sess-approved') && method === 'GET') {
      return jsonRes([{
        id: 'v-1',
        status: 'approved',
        booking_ref: 'OVR-603326-APPROVED',
        door_code_eligible: true
      }], 200);
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  const req = new Request('https://example.supabase.co/functions/v1/didit-webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-timestamp': String(Math.floor(nowMs / 1000)),
      'x-signature-v2': sig
    },
    body: JSON.stringify(payload)
  });

  const res = await handleDiditWebhook(req, { env: makeEnv(), fetchFn, nowMs: () => nowMs });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'approved');
  assert.equal(body.doorCodeEligible, true);
  assert.equal(body.skippedDowngrade, true);
  assert.equal(patchCalls.length, 0, 'Must not PATCH approved verification back to in_review');
});

test('didit-webhook: returns HTTP 500 when PostgREST PATCH fails so Didit retries delivery', async () => {
  const secret = 'test-didit-webhook-secret';
  const nowMs = 1_700_000_000_000;
  const payload = {
    webhook_type: 'status.updated',
    session_id: 'didit-sess-fail',
    event_id: 'evt-approved-1',
    status: 'Approved',
    metadata: { booking_ref: 'OVR-603326-DBFAIL' }
  };
  const sig = signDiditWebhookPayload(payload, secret);

  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u.includes('/rest/v1/guest_id_verifications?didit_session_id=eq.didit-sess-fail') && method === 'GET') {
      return jsonRes([{ id: 'v-2', status: 'pending', booking_ref: 'OVR-603326-DBFAIL' }], 200);
    }
    if (u.includes('/rest/v1/guest_id_verifications?didit_session_id=eq.didit-sess-fail') && method === 'PATCH') {
      return jsonRes([{ id: 'v-2', status: 'approved', booking_ref: 'OVR-603326-DBFAIL' }], 200);
    }
    if (u.includes('/rest/v1/ovr_bookings?booking_ref=eq.OVR-603326-DBFAIL') && method === 'GET') {
      return jsonRes([{ id_verification_status: 'pending', id_verified: false, door_code_eligible: false }], 200);
    }
    if (u.includes('/rest/v1/ovr_bookings?booking_ref=eq.OVR-603326-DBFAIL') && method === 'PATCH') {
      return new Response('database unavailable', { status: 503 });
    }
    return jsonRes([], 200);
  };

  const req = new Request('https://example.supabase.co/functions/v1/didit-webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-timestamp': String(Math.floor(nowMs / 1000)),
      'x-signature-v2': sig
    },
    body: JSON.stringify(payload)
  });

  const res = await handleDiditWebhook(req, { env: makeEnv(), fetchFn, nowMs: () => nowMs });
  assert.equal(res.status, 500);
});

test('guest-account: unpaid booking returns property_address: null even when status is confirmed and ID is verified', async () => {
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes('/auth/v1/user')) {
      return jsonRes({ id: 'user-99', email: 'verified@example.com', user_metadata: { full_name: 'Verified Guest' } }, 200);
    }
    if (u.includes('/functions/v1/oilgate-id/me')) {
      return jsonRes({}, 404);
    }
    if (u.includes('/rest/v1/guest_payment_profiles')) {
      return jsonRes([{ ogid_user_id: 'user-99', email: 'verified@example.com', full_name: 'Verified Guest', id_verified: true }], 200);
    }
    if (u.includes('/rest/v1/ovr_loyalty_accounts')) {
      return jsonRes([{ oilgate_user_id: 'user-99', points_balance: 0, referral_code: 'OG-TEST99' }], 200);
    }
    if (u.includes('/rest/v1/ovr_bookings') && !u.includes('oilgate_user_id=is.null')) {
      return jsonRes([
        {
          booking_ref: 'OVR-UNPAID-LEAK',
          property_id: '603326',
          unit_name: 'Oakdale / Unit 1',
          property_address: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
          arrival: '2027-02-10',
          departure: '2027-02-12',
          nights: 2,
          guests: 2,
          total_cents: 35000,
          deposit_cents: 10000,
          payment_status: 'pending_payment',
          status: 'confirmed',
          id_verified: true,
          id_verification_status: 'approved'
        },
        {
          booking_ref: 'OVR-PAID-OK',
          property_id: '728474',
          unit_name: 'Oilgate at Parkgate',
          property_address: '1535 Parkgate Ave, Akron, OH 44313',
          arrival: '2027-03-10',
          departure: '2027-03-12',
          nights: 2,
          guests: 2,
          total_cents: 36000,
          deposit_cents: 10000,
          payment_status: 'paid',
          status: 'confirmed',
          id_verified: true,
          id_verification_status: 'approved'
        }
      ], 200);
    }
    return jsonRes([], 200);
  };

  const req = new Request('https://example.supabase.co/functions/v1/guest-account', {
    method: 'GET',
    headers: { 'Authorization': 'Bearer valid-token' }
  });

  const res = await handleGuestAccount(req, { env: makeEnv(), fetchFn });
  assert.equal(res.status, 200);
  const data = await res.json();
  const unpaid = data.stays.upcoming.find((s) => s.booking_ref === 'OVR-UNPAID-LEAK');
  const paid = data.stays.upcoming.find((s) => s.booking_ref === 'OVR-PAID-OK');
  assert.ok(unpaid, 'unpaid stay should be listed');
  assert.equal(unpaid.property_address, null, 'unpaid booking must NEVER expose street address');
  assert.ok(paid, 'paid stay should be listed');
  assert.equal(paid.property_address, '1535 Parkgate Ave, Akron, OH 44313', 'paid + verified booking should show street address');
});

test('migrations and universal-payments.js static hardening guards', () => {
  const smsMig = fs.readFileSync('supabase/migrations/20261227_didit_sms_provider.sql', 'utf8');
  assert.match(smsMig, /add column if not exists sms_provider text/i);

  const statusMig = fs.readFileSync('supabase/migrations/20261227_ovr_bookings_pending_payment_default.sql', 'utf8');
  assert.match(statusMig, /alter column status set default 'pending_payment'/i);
  assert.match(statusMig, /coalesce\(payment_status, ''\) <> 'paid'/i);

  const up = fs.readFileSync('payments/universal-payments.js', 'utf8');
  assert.equal(up.includes('model.guestName ?'), false, 'renderStaySummaryBlock must not reference undefined model.guestName');
  assert.ok(up.includes('stay.guestName ?'), 'renderStaySummaryBlock must reference stay.guestName');
  assert.ok(up.includes('state.pointsDiscountCents'), 'universal-payments.js must subtract state.pointsDiscountCents in receipt totals');
});
