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

test('1. Canonical OG-ID PKCE guard: zero implicit OAuth, zero #access_token hash parsing, zero localStorage token persistence', () => {
  const ogJs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/og-account.js'), 'utf8');

  assert.equal(/\/auth\/v1\/authorize\?provider=google/.test(ogJs), false, 'og-account.js must not use implicit /auth/v1/authorize?provider=google');
  assert.equal(/access_token=/.test(ogJs), false, 'og-account.js must not parse #access_token= from location.hash');
  assert.equal(/localStorage\.setItem/.test(ogJs), false, 'og-account.js must never write tokens to localStorage');
  assert.equal(/refresh_token/.test(ogJs), false, 'og-account.js must not persist or handle raw refresh_token in browser storage');
  assert.ok(ogJs.includes("localStorage?.removeItem('ogid:ovr:session:v1')"), 'og-account.js must purge legacy ogid:ovr:session:v1 from localStorage');

  assert.ok(ogJs.includes("https://id.oilgateai.com"), 'og-account.js must delegate sign-in & account settings to canonical https://id.oilgateai.com');
  assert.ok(ogJs.includes("https://qapbcjvcslablonfpuyd.supabase.co/functions/v1/oilgate-id"), 'og-account.js must redeem PKCE tickets via canonical oilgate-id function');
  assert.ok(ogJs.includes('/sso/start') && ogJs.includes('/ticket/redeem'), 'og-account.js must implement PKCE /sso/start and /ticket/redeem flow');
  assert.ok(ogJs.includes("href=\"/account.html\"") && ogJs.includes('My Account &amp; Stays'), 'og-account.js menu must preserve /account.html link');
  assert.ok(ogJs.includes('ogIdAccountUrl'), 'og-account.js menu must link to canonical OG-ID Account Settings');

  for (const rel of MAIN_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(html.includes('og-account.js'), `${rel} must load canonical og-account.js adapter`);
    assert.equal(html.includes('access_token='), false, `${rel} must not parse #access_token=`);
  }

  const cbHtml = fs.readFileSync(path.join(ROOT, 'ogid-callback/index.html'), 'utf8');
  assert.ok(cbHtml.includes('/v5-preview/assets/og-account.js?v=20261231owner2'), 'ogid-callback/index.html must load canonical og-account.js');
});

test('2. Canonical OG-ID PKCE flow: start -> callback capture -> state validation -> ticket redeem -> tab session (no localStorage)', async () => {
  const {
    buildOgIdSignInUrl,
    captureOgIdReturn,
    finishOgIdSignIn,
    ogIdChallenge,
    ogIdAccountUrl,
    safeOgIdDest,
    resetOgIdForTests
  } = await import('../v5-preview/assets/og-account.js');

  assert.equal(safeOgIdDest('/account.html?didit_return=1'), '/account.html?didit_return=1');
  assert.equal(safeOgIdDest('https://evil.example/steal'), '/');
  assert.equal(safeOgIdDest('//evil.example/steal'), '/');
  assert.equal(safeOgIdDest('/ogid-callback'), '/');

  const store = new Map();
  const localWrites = [];
  const replacedUrls = [];
  const oldWindow = globalThis.window;
  try {
    globalThis.window = {
      location: {
        origin: 'https://vacationrentals.oilgaterealty.com',
        pathname: '/account.html',
        search: '',
        hash: '',
        assign() {},
        replace() {}
      },
      history: {
        state: null,
        replaceState(_s, _t, url) { replacedUrls.push(url); }
      },
      sessionStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); }
      },
      localStorage: {
        setItem: (k, v) => { localWrites.push([k, v]); },
        removeItem: () => {}
      },
      dispatchEvent() {}
    };

    const acctUrl = new URL(ogIdAccountUrl());
    assert.equal(acctUrl.origin, 'https://id.oilgateai.com');
    assert.equal(acctUrl.pathname, '/account');
    assert.equal(acctUrl.searchParams.get('app'), 'vacation-rentals');

    resetOgIdForTests();
    const { url, pending } = await buildOgIdSignInUrl({ app: 'vacation-rentals', returnPath: '/account.html' });
    const startUrl = new URL(url);
    assert.equal(startUrl.origin, 'https://id.oilgateai.com');
    assert.equal(startUrl.pathname, '/sso/start');
    assert.equal(startUrl.searchParams.get('app'), 'vacation-rentals');
    assert.equal(startUrl.searchParams.get('return_to'), 'https://vacationrentals.oilgaterealty.com/ogid-callback');
    assert.equal(startUrl.searchParams.get('state'), pending.state);
    assert.equal(startUrl.searchParams.get('challenge'), await ogIdChallenge(pending.verifier));

    // Simulate returning to /ogid-callback/ with wrong state -> rejected
    globalThis.window.location.pathname = '/ogid-callback/';
    globalThis.window.location.hash = '#ogid_code=code123&state=wrong-state';
    assert.equal(captureOgIdReturn(), true);
    assert.deepEqual(replacedUrls, ['/ogid-callback']);
    const badRes = await finishOgIdSignIn({ fetchImpl: async () => { throw new Error('must not fetch on state mismatch'); } });
    assert.equal(badRes.status, 'error');
    assert.equal(badRes.reason, 'state_mismatch');

    // Simulate valid PKCE return
    resetOgIdForTests();
    const next = await buildOgIdSignInUrl({ app: 'vacation-rentals', returnPath: '/account.html' });
    globalThis.window.location.pathname = '/ogid-callback';
    globalThis.window.location.hash = `#ogid_code=valid-code-99&state=${encodeURIComponent(next.pending.state)}`;

    const calls = [];
    const okRes = await finishOgIdSignIn({
      fetchImpl: async (reqUrl, init) => {
        calls.push({ reqUrl, body: JSON.parse(init.body) });
        if (reqUrl.endsWith('/ticket/redeem')) {
          return Response.json({ token_hash: 'th_abc123' });
        }
        if (reqUrl.endsWith('/auth/v1/verify')) {
          return Response.json({
            access_token: 'jwt_short_lived',
            refresh_token: 'must_never_be_stored',
            expires_in: 3600,
            user: { id: 'og-user-1', email: 'guest@example.test' }
          });
        }
        return new Response(null, { status: 404 });
      }
    });

    assert.equal(okRes.status, 'signed_in');
    assert.equal(okRes.dest, '/account.html');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body, { code: 'valid-code-99', verifier: next.pending.verifier });
    assert.deepEqual(calls[1].body, { token_hash: 'th_abc123', type: 'email' });
    assert.equal(localWrites.length, 0, 'Must never write to localStorage');

    const storedTabSession = JSON.parse(store.get('ogid:ovr:tab-session:v2'));
    assert.equal(storedTabSession.access_token, 'jwt_short_lived');
    assert.equal('refresh_token' in storedTabSession, false, 'Must never persist refresh_token');
  } finally {
    resetOgIdForTests();
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
  }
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
