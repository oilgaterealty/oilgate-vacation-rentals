import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAIN_PAGES = [
  'index.html',
  'account.html',
  '404.html',
  'unit-1-at-oilgate-at-oakdale.html',
  'unit-2-at-oilgate-at-oakdale.html',
  'oilgate-at-parkgate.html',
  'direct/checkout.html'
];

test('1. Canonical OG-ID PKCE guard: zero implicit OAuth, zero #access_token hash parsing, canonical /ogid-callback page', () => {
  const ogAcctJs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/og-account.js'), 'utf8');
  const ogIdJs = fs.readFileSync(path.join(ROOT, 'assets/og-id.js'), 'utf8');

  assert.equal(/\/auth\/v1\/authorize\?provider=google/.test(ogAcctJs), false, 'og-account.js must not use implicit /auth/v1/authorize?provider=google');
  assert.equal(/access_token=/.test(ogAcctJs), false, 'og-account.js must not parse #access_token= from location.hash');
  assert.equal(/\/auth\/v1\/authorize\?provider=google/.test(ogIdJs), false, 'og-id.js must not use implicit /auth/v1/authorize?provider=google');
  assert.equal(/access_token=/.test(ogIdJs), false, 'og-id.js must not parse #access_token= from location.hash');

  assert.ok(ogIdJs.includes('https://id.oilgateai.com'), 'og-id.js must delegate sign-in to canonical https://id.oilgateai.com');
  assert.ok(ogIdJs.includes('/functions/v1/oilgate-id'), 'og-id.js must redeem PKCE tickets via canonical oilgate-id function');
  assert.ok(ogIdJs.includes('/sso/start') && ogIdJs.includes('/ticket/redeem'), 'og-id.js must implement PKCE /sso/start and /ticket/redeem flow');
  assert.ok(ogAcctJs.includes('href="/account.html"') && ogAcctJs.includes('Account Settings'), 'og-account.js menu must preserve /account.html link');

  for (const rel of MAIN_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(html.includes('og-account.js'), `${rel} must load canonical og-account.js adapter`);
    assert.equal(html.includes('access_token='), false, `${rel} must not parse #access_token=`);
  }

  const cbHtml = fs.readFileSync(path.join(ROOT, 'ogid-callback.html'), 'utf8');
  assert.ok(cbHtml.includes('/assets/og-id-callback.js'), 'ogid-callback.html must load canonical og-id-callback.js');
});

test('2. Canonical OG-ID PKCE destination & challenge helpers validate safe paths and S256 challenge', async () => {
  const {
    ogIdChallenge,
    ogIdRandom,
    safeOgIdDest
  } = await import('../assets/og-id.js');

  assert.equal(safeOgIdDest('/account.html?didit_return=1'), '/account.html?didit_return=1');
  assert.equal(safeOgIdDest('https://evil.example/steal'), '/');
  assert.equal(safeOgIdDest('//evil.example/steal'), '/');
  assert.equal(safeOgIdDest('/ogid-callback'), '/');
  assert.equal(safeOgIdDest('/ogid-callback.html'), '/');

  const verifier = ogIdRandom() + ogIdRandom();
  const challenge = await ogIdChallenge(verifier);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/, 'PKCE S256 challenge must be 43-char base64url');
});

test('3. assets/account.js sends camelCase { bookingRef, returnUrl } with Bearer auth and reads camelCase response keys', () => {
  const acctJs = fs.readFileSync(path.join(ROOT, 'assets/account.js'), 'utf8');
  const startIdx = acctJs.indexOf('const verifyBtn = root.querySelector');
  const verifyBlock = acctJs.slice(startIdx, startIdx + 1800);

  assert.ok(verifyBlock.includes("'Authorization': `Bearer ${token}`"), 'account.js must send Authorization Bearer header');
  assert.ok(verifyBlock.includes('bookingRef:'), 'account.js must send camelCase bookingRef');
  assert.ok(verifyBlock.includes('returnUrl:'), 'account.js must send camelCase returnUrl');
  assert.equal(/booking_ref:|guest_email:|oilgate_user_id:|return_url:/.test(verifyBlock), false, 'account.js must not send snake_case fields to didit-create-session');
  assert.ok(verifyBlock.includes('out.alreadyVerified'), 'account.js must check camelCase out.alreadyVerified');
  assert.ok(verifyBlock.includes('out.verificationUrl'), 'account.js must check camelCase out.verificationUrl');
});

test('4. didit-create-session verifies OG-ID Bearer JWT, derives identity server-side, enforces booking ownership, and honors safe account returnUrl', async () => {
  const oldDeno = globalThis.Deno;
  const oldFetch = globalThis.fetch;
  let handler;
  const diditPayloads = [];
  const bookingsByRef = {
    'OVR-OWNED-1': {
      booking_ref: 'OVR-OWNED-1',
      payment_status: 'paid',
      guest_name: 'Jordan Guest',
      guest_email: 'jordan@example.test',
      guest_phone: '3305550101',
      oilgate_user_id: 'og-user-verified',
      deposit_amount_cents: 10000,
      id_verification_status: 'pending'
    },
    'OVR-OTHER-2': {
      booking_ref: 'OVR-OTHER-2',
      payment_status: 'paid',
      guest_name: 'Other Guest',
      guest_email: 'other@example.test',
      guest_phone: '3305550199',
      oilgate_user_id: 'og-user-someone-else',
      deposit_amount_cents: 10000,
      id_verification_status: 'pending'
    }
  };

  try {
    const vars = {
      SUPABASE_URL: 'https://fake.local',
      SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role',
      DIDIT_API_KEY: 'fake-didit-key',
      DIDIT_WORKFLOW_ID: 'fake-workflow'
    };
    globalThis.Deno = {
      env: { get: (k) => vars[k] },
      serve: (fn) => { handler = fn; }
    };
    globalThis.fetch = async (url, init = {}) => {
      if (url === 'https://qapbcjvcslablonfpuyd.supabase.co/auth/v1/user') {
        if (init.headers?.Authorization === 'Bearer valid-ogid-jwt') {
          return Response.json({
            id: 'og-user-verified',
            email: 'jordan@example.test',
            user_metadata: { full_name: 'Jordan Guest', phone: '3305550101' }
          });
        }
        return Response.json({ error: 'invalid_jwt' }, { status: 401 });
      }
      if (url.includes('/ovr_bookings?')) {
        const m = url.match(/booking_ref=eq\.([^&]+)/);
        const ref = m ? decodeURIComponent(m[1]) : '';
        return Response.json(bookingsByRef[ref] ? [bookingsByRef[ref]] : []);
      }
      if (url.includes('/ovr_payment_events')) {
        return Response.json([JSON.parse(init.body || '{}')]);
      }
      if (url.includes('verification.didit.me')) {
        const parsed = JSON.parse(init.body);
        diditPayloads.push(parsed);
        return Response.json({ session_id: 'didit_sess_1', url: 'https://verify.didit.me/session/1' });
      }
      return Response.json([]);
    };

    await import('../supabase/functions/didit-create-session/index.ts?ogid-auth-test');

    // 4a. Invalid Bearer token -> 401
    const unauthRes = await handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad-token' },
      body: JSON.stringify({ returnUrl: 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1' })
    }));
    assert.equal(unauthRes.status, 401);

    // 4b. Authenticated without bookingRef: derives identity from JWT (ignores spoofed body) & honors account returnUrl
    const noBookingRes = await handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-ogid-jwt' },
      body: JSON.stringify({
        bookingRef: null,
        guestEmail: 'spoofed@evil.test',
        oilgateUserId: 'spoofed-id',
        returnUrl: 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1'
      })
    }));
    assert.equal(noBookingRes.status, 200);
    const noBookingJson = await noBookingRes.json();
    assert.equal(noBookingJson.verificationUrl, 'https://verify.didit.me/session/1');
    assert.equal(diditPayloads[0].vendor_data, 'og-user-verified');
    assert.equal(diditPayloads[0].metadata.guest_email, 'jordan@example.test');
    assert.equal(diditPayloads[0].metadata.oilgate_user_id, 'og-user-verified');
    assert.equal(diditPayloads[0].callback, 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1');

    // 4c. Authenticated with owned bookingRef (no paymentIntentId/orderId) -> 200 with verificationUrl
    const ownedRes = await handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-ogid-jwt' },
      body: JSON.stringify({
        bookingRef: 'OVR-OWNED-1',
        returnUrl: 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1'
      })
    }));
    assert.equal(ownedRes.status, 200);
    const ownedJson = await ownedRes.json();
    assert.equal(ownedJson.verificationUrl, 'https://verify.didit.me/session/1');
    assert.equal(diditPayloads[1].callback, 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1');

    // 4d. Authenticated with another user's bookingRef -> 403
    const foreignRes = await handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-ogid-jwt' },
      body: JSON.stringify({
        bookingRef: 'OVR-OTHER-2',
        returnUrl: 'https://vacationrentals.oilgaterealty.com/account.html?didit_return=1'
      })
    }));
    assert.equal(foreignRes.status, 403);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDeno === undefined) delete globalThis.Deno;
    else globalThis.Deno = oldDeno;
  }
});
