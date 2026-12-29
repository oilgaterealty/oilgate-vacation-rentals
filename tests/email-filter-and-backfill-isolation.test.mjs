import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { escapePostgrestIlike } from '../supabase/functions/_shared/postgrest.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

/**
 * Simulates PostgreSQL ILIKE with default backslash escape character.
 */
function pgIlikeMatch(candidate, pattern) {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      i += 1;
      regex += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '%') {
      regex += '.*';
    } else if (ch === '_') {
      regex += '.';
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex, 'i').test(candidate);
}

const envVars = new Map();
let capturedHandler = null;

globalThis.Deno = {
  env: {
    get(key) {
      return envVars.get(key);
    }
  },
  serve(handler) {
    capturedHandler = handler;
  }
};

async function loadEdgeHandler(relPath) {
  capturedHandler = null;
  const fullPath = path.join(ROOT, relPath);
  await import(pathToFileURL(fullPath).href);
  assert.equal(typeof capturedHandler, 'function', `Expected Deno.serve handler from ${relPath}`);
  return capturedHandler;
}

const guestProfileHandler = await loadEdgeHandler('supabase/functions/guest-profile/index.ts');
const diditWebhookHandler = await loadEdgeHandler('supabase/functions/didit-webhook/index.ts');
const guestAccountHandler = await loadEdgeHandler('supabase/functions/guest-account/index.ts');

function withMockedEnvAndFetch(envEntries, mockFetch, fn) {
  const prevFetch = globalThis.fetch;
  const prevEnv = new Map(envVars);
  envVars.clear();
  for (const [k, v] of Object.entries(envEntries)) envVars.set(k, v);
  globalThis.fetch = mockFetch;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = prevFetch;
      envVars.clear();
      for (const [k, v] of prevEnv.entries()) envVars.set(k, v);
    });
}

test('escapePostgrestIlike escapes backslash, percent, and underscore wildcards', () => {
  assert.equal(escapePostgrestIlike('j_doe@example.com'), 'j\\_doe@example.com');
  assert.equal(escapePostgrestIlike('a%b_c\\d@example.com'), 'a\\%b\\_c\\\\d@example.com');

  const escaped = escapePostgrestIlike('j_doe@example.com');
  assert.equal(pgIlikeMatch('j_doe@example.com', escaped), true);
  assert.equal(pgIlikeMatch('J_DOE@EXAMPLE.COM', escaped), true);
  assert.equal(pgIlikeMatch('jadoe@example.com', escaped), false);
  // Sanity check that unescaped pattern would have matched victim email
  assert.equal(pgIlikeMatch('jadoe@example.com', 'j_doe@example.com'), true);
});

test('guest-profile escapes ilike wildcards so j_doe@example.com cannot match jadoe@example.com', async () => {
  const bookings = [
    { booking_ref: 'OVR-VICTIM-1', guest_email: 'jadoe@example.com', property_id: '603326' },
    { booking_ref: 'OVR-OWN-1', guest_email: 'j_doe@example.com', property_id: '603326' }
  ];
  const recordedBookingUrls = [];

  await withMockedEnvAndFetch(
    {
      SUPABASE_URL: 'https://test-ovr.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      STRIPE_SECRET_KEY: ''
    },
    async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/auth/v1/user')) {
        return Response.json({
          id: 'og-user-underscore',
          email: 'j_doe@example.com',
          email_confirmed_at: '2026-10-01T12:00:00Z',
          user_metadata: { full_name: 'Jordan Doe' }
        });
      }
      if (u.includes('/functions/v1/oilgate-id/me')) {
        return new Response(null, { status: 404 });
      }
      if (u.includes('/rest/v1/guest_payment_profiles')) {
        return Response.json([{ ogid_user_id: 'og-user-underscore', email: 'j_doe@example.com', full_name: 'Jordan Doe' }]);
      }
      if (u.includes('/rest/v1/ovr_bookings')) {
        recordedBookingUrls.push(u);
        const parsed = new URL(u);
        const filter = parsed.searchParams.get('guest_email') || '';
        assert.ok(filter.startsWith('ilike.'), `Expected ilike filter, got: ${filter}`);
        const pattern = filter.slice('ilike.'.length);
        const matched = bookings.filter((b) => pgIlikeMatch(b.guest_email, pattern));
        return Response.json(matched);
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
    },
    async () => {
      const req = new Request('https://test-ovr.supabase.co/functions/v1/guest-profile', {
        method: 'GET',
        headers: { Authorization: 'Bearer fake-token' }
      });
      const res = await guestProfileHandler(req);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(recordedBookingUrls.length, 1);
      assert.ok(
        recordedBookingUrls[0].includes('guest_email=ilike.j%5C_doe%40example.com'),
        `Expected escaped ilike query in URL, got: ${recordedBookingUrls[0]}`
      );
      assert.deepEqual(
        body.stays.map((s) => s.booking_ref),
        ['OVR-OWN-1'],
        'Victim booking for jadoe@example.com must not be returned for j_doe@example.com'
      );
    }
  );
});

test('didit-webhook escapes ilike wildcards so j_doe@example.com does not patch jadoe@example.com profile', async () => {
  const secret = 'test-didit-webhook-secret';
  const profiles = [
    { ogid_user_id: 'og-victim', email: 'jadoe@example.com', id_verified: false },
    { ogid_user_id: 'og-attacker', email: 'j_doe@example.com', id_verified: false }
  ];
  const patchedProfileUrls = [];

  const payload = {
    webhook_type: 'status.updated',
    session_id: 'didit-sess-123',
    event_id: 'evt-123',
    status: 'Approved',
    metadata: {
      guest_email: 'j_doe@example.com'
    }
  };
  const rawBody = JSON.stringify(payload);
  const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const nowSec = String(Math.floor(Date.now() / 1000));

  await withMockedEnvAndFetch(
    {
      DIDIT_WEBHOOK_SECRET: secret,
      SUPABASE_URL: 'https://test-ovr.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key'
    },
    async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/rest/v1/guest_id_verifications')) {
        return Response.json([{ didit_session_id: 'didit-sess-123', guest_email: 'j_doe@example.com' }]);
      }
      if (u.includes('/rest/v1/guest_payment_profiles') && init.method === 'PATCH') {
        patchedProfileUrls.push(u);
        const parsed = new URL(u);
        const emailFilter = parsed.searchParams.get('email') || '';
        assert.ok(emailFilter.startsWith('ilike.'), `Expected ilike filter, got: ${emailFilter}`);
        const pattern = emailFilter.slice('ilike.'.length);
        for (const p of profiles) {
          if (pgIlikeMatch(p.email, pattern)) p.id_verified = true;
        }
        return Response.json([]);
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
    },
    async () => {
      const req = new Request('https://test-ovr.supabase.co/functions/v1/didit-webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-timestamp': nowSec,
          'x-signature': sig
        },
        body: rawBody
      });
      const res = await diditWebhookHandler(req);
      assert.equal(res.status, 200);
      assert.equal(patchedProfileUrls.length, 1);
      assert.ok(
        patchedProfileUrls[0].includes('email=ilike.j%5C_doe%40example.com'),
        `Expected escaped ilike query in PATCH URL, got: ${patchedProfileUrls[0]}`
      );
      assert.equal(profiles[0].id_verified, false, 'Victim profile jadoe@example.com must remain unverified');
      assert.equal(profiles[1].id_verified, true, 'Matching profile j_doe@example.com should be verified');
    }
  );
});

test('guest-account skips email backfills and email ilike lookups when email_confirmed_at is null', async () => {
  const requests = [];

  await withMockedEnvAndFetch(
    {
      SUPABASE_URL: 'https://test-ovr.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      STRIPE_SECRET_KEY: ''
    },
    async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || 'GET').toUpperCase();
      requests.push({ method, url: u });

      if (u.endsWith('/auth/v1/user')) {
        return Response.json({
          id: 'og-unconfirmed-1',
          email: 'victim@example.com',
          email_confirmed_at: null,
          confirmed_at: null,
          user_metadata: { full_name: 'Unconfirmed User' }
        });
      }
      if (u.includes('/functions/v1/oilgate-id/me')) {
        return new Response(null, { status: 404 });
      }
      if (u.includes('/rest/v1/guest_payment_profiles')) {
        return Response.json([{ ogid_user_id: 'og-unconfirmed-1', email: 'victim@example.com', full_name: 'Unconfirmed User' }]);
      }
      if (u.includes('/rest/v1/ovr_loyalty_accounts')) {
        return Response.json([{ oilgate_user_id: 'og-unconfirmed-1', referral_code: 'OG-TEST12' }]);
      }
      if (u.includes('/rest/v1/ovr_bookings')) {
        return Response.json([
          { booking_ref: 'OVR-OWN-UID', property_id: '603326', arrival: '2026-12-30', departure: '2027-01-02', payment_status: 'paid' }
        ]);
      }
      if (u.includes('/rest/v1/guest_id_verifications')) {
        return Response.json([]);
      }
      if (u.includes('/rest/v1/ovr_loyalty_ledger') || u.includes('/rest/v1/ovr_referrals')) {
        return Response.json([]);
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    },
    async () => {
      const req = new Request('https://test-ovr.supabase.co/functions/v1/guest-account', {
        method: 'GET',
        headers: { Authorization: 'Bearer fake-unconfirmed-token' }
      });
      const res = await guestAccountHandler(req);
      assert.equal(res.status, 200);
      const body = await res.json();

      const patchCalls = requests.filter((r) => r.method === 'PATCH');
      assert.equal(patchCalls.length, 0, `Unconfirmed email must not trigger PATCH backfills, got: ${JSON.stringify(patchCalls)}`);

      const bookingGets = requests.filter((r) => r.method === 'GET' && r.url.includes('/rest/v1/ovr_bookings'));
      assert.equal(bookingGets.length, 1);
      assert.ok(bookingGets[0].url.includes('oilgate_user_id=eq.og-unconfirmed-1'), `Expected strict oilgate_user_id filter, got: ${bookingGets[0].url}`);
      assert.equal(bookingGets[0].url.includes('guest_email.ilike.'), false, 'Unconfirmed email must not query bookings by guest_email.ilike.');

      const verifGets = requests.filter((r) => r.method === 'GET' && r.url.includes('/rest/v1/guest_id_verifications'));
      assert.equal(verifGets.length, 1);
      assert.ok(verifGets[0].url.includes('oilgate_user_id=eq.og-unconfirmed-1'), `Expected strict oilgate_user_id filter, got: ${verifGets[0].url}`);
      assert.equal(verifGets[0].url.includes('guest_email.ilike.'), false, 'Unconfirmed email must not query id verifications by guest_email.ilike.');

      assert.equal(body.stays.upcoming.length, 1);
      assert.equal(body.stays.upcoming[0].booking_ref, 'OVR-OWN-UID');
    }
  );
});

test('guest-account performs escaped email backfill and lookup when email_confirmed_at is set', async () => {
  const requests = [];

  await withMockedEnvAndFetch(
    {
      SUPABASE_URL: 'https://test-ovr.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      STRIPE_SECRET_KEY: ''
    },
    async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || 'GET').toUpperCase();
      requests.push({ method, url: u });

      if (u.endsWith('/auth/v1/user')) {
        return Response.json({
          id: 'og-confirmed-1',
          email: 'j_doe@example.com',
          email_confirmed_at: '2026-10-01T12:00:00Z',
          user_metadata: { full_name: 'Jordan Doe' }
        });
      }
      if (u.includes('/functions/v1/oilgate-id/me')) {
        return new Response(null, { status: 404 });
      }
      if (u.includes('/rest/v1/guest_payment_profiles')) {
        return Response.json([{ ogid_user_id: 'og-confirmed-1', email: 'j_doe@example.com', full_name: 'Jordan Doe' }]);
      }
      if (u.includes('/rest/v1/ovr_loyalty_accounts')) {
        return Response.json([{ oilgate_user_id: 'og-confirmed-1', referral_code: 'OG-CONF12' }]);
      }
      if (u.includes('/rest/v1/ovr_bookings') || u.includes('/rest/v1/guest_id_verifications') || u.includes('/rest/v1/ovr_loyalty_ledger') || u.includes('/rest/v1/ovr_referrals')) {
        return Response.json([]);
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    },
    async () => {
      const req = new Request('https://test-ovr.supabase.co/functions/v1/guest-account', {
        method: 'GET',
        headers: { Authorization: 'Bearer fake-confirmed-token' }
      });
      const res = await guestAccountHandler(req);
      assert.equal(res.status, 200);

      const bookingPatch = requests.find((r) => r.method === 'PATCH' && r.url.includes('/rest/v1/ovr_bookings'));
      const verifPatch = requests.find((r) => r.method === 'PATCH' && r.url.includes('/rest/v1/guest_id_verifications'));
      assert.ok(bookingPatch, 'Confirmed user should trigger ovr_bookings backfill');
      assert.ok(verifPatch, 'Confirmed user should trigger guest_id_verifications backfill');
      assert.ok(bookingPatch.url.includes('guest_email=ilike.j%5C_doe%40example.com'));
      assert.ok(verifPatch.url.includes('guest_email=ilike.j%5C_doe%40example.com'));

      const bookingGet = requests.find((r) => r.method === 'GET' && r.url.includes('/rest/v1/ovr_bookings'));
      const verifGet = requests.find((r) => r.method === 'GET' && r.url.includes('/rest/v1/guest_id_verifications'));
      assert.ok(bookingGet.url.includes('or=(oilgate_user_id.eq.og-confirmed-1,guest_email.ilike.j%5C_doe%40example.com)'));
      assert.ok(verifGet.url.includes('or=(oilgate_user_id.eq.og-confirmed-1,guest_email.ilike.j%5C_doe%40example.com)'));
    }
  );
});

test('guest-account accepts confirmed_at fallback when email_confirmed_at is omitted', async () => {
  const requests = [];

  await withMockedEnvAndFetch(
    {
      SUPABASE_URL: 'https://test-ovr.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      STRIPE_SECRET_KEY: ''
    },
    async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || 'GET').toUpperCase();
      requests.push({ method, url: u });

      if (u.endsWith('/auth/v1/user')) {
        return Response.json({
          id: 'og-confirmed-fallback',
          email: 'first_last@example.com',
          confirmed_at: '2026-10-02T08:00:00Z',
          user_metadata: { full_name: 'First Last' }
        });
      }
      if (u.includes('/functions/v1/oilgate-id/me')) return new Response(null, { status: 404 });
      if (u.includes('/rest/v1/guest_payment_profiles')) return Response.json([{ ogid_user_id: 'og-confirmed-fallback', email: 'first_last@example.com' }]);
      if (u.includes('/rest/v1/ovr_loyalty_accounts')) return Response.json([{ oilgate_user_id: 'og-confirmed-fallback', referral_code: 'OG-FALL12' }]);
      if (u.includes('/rest/v1/ovr_bookings') || u.includes('/rest/v1/guest_id_verifications') || u.includes('/rest/v1/ovr_loyalty_ledger') || u.includes('/rest/v1/ovr_referrals')) {
        return Response.json([]);
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    },
    async () => {
      const req = new Request('https://test-ovr.supabase.co/functions/v1/guest-account', {
        method: 'GET',
        headers: { Authorization: 'Bearer fake-confirmed-fallback-token' }
      });
      const res = await guestAccountHandler(req);
      assert.equal(res.status, 200);
      const patchCalls = requests.filter((r) => r.method === 'PATCH');
      assert.equal(patchCalls.length, 2, 'confirmed_at fallback should allow email backfills');
      assert.ok(patchCalls.every((r) => r.url.includes('guest_email=ilike.first%5C_last%40example.com')));
    }
  );
});
