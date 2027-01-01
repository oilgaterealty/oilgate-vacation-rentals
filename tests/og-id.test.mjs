// OG-ID on Oilgate Vacation Rentals: kit security (state + PKCE, one-time code, clean address,
// same-site return path), the shared card's structure and wording, Install App, the checkout
// round trip and the stay-signed-in rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://vacationrentals.oilgaterealty.com';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

if (!globalThis.crypto) globalThis.crypto = webcrypto;
// The sign-in library's cross-tab channel would keep Node running after the tests.
delete globalThis.BroadcastChannel;

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map
  };
}

/** A small browser window: location, history, storage. `framedBy` makes it a frame of another site. */
function installWindow(url, { framedBy } = {}) {
  const u = new URL(url);
  const assigned = [];
  const replaced = [];
  const loc = {
    origin: u.origin,
    pathname: u.pathname,
    search: u.search,
    hash: u.hash,
    assign: (to) => assigned.push(to)
  };
  const win = {
    location: loc,
    history: {
      state: null,
      replaceState: (_s, _t, to) => {
        replaced.push(to);
        const next = new URL(to, u.origin);
        loc.pathname = next.pathname;
        loc.search = next.search;
        loc.hash = next.hash;
      }
    },
    sessionStorage: memoryStorage(),
    localStorage: memoryStorage(),
    open: () => { throw new Error('popups are not allowed'); }
  };
  win.self = win;
  if (framedBy) {
    const foreign = {};
    Object.defineProperty(foreign, 'location', { get() { throw new Error('cross-origin'); } });
    foreign.parent = foreign;
    win.parent = foreign;
    win.top = foreign;
  } else {
    win.parent = win;
    win.top = win;
  }
  globalThis.window = win;
  return { win, assigned, replaced };
}

const kit = await import('../assets/og-id.js');
const install = await import('../assets/og-id-install.js');

function fakeClient() {
  const calls = { verifyOtp: [], signOut: [] };
  return {
    calls,
    auth: {
      verifyOtp: async (p) => { calls.verifyOtp.push(p); return { error: null }; },
      signOut: async (p) => { calls.signOut.push(p); return { error: null }; }
    }
  };
}

function fakeFetch(responses) {
  const seen = [];
  const impl = async (url, init) => {
    seen.push({ url, init });
    const next = responses.shift() ?? { status: 500, body: {} };
    return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body };
  };
  return { impl, seen };
}

test('safeOgIdDest keeps same-site paths and refuses everything else', () => {
  assert.equal(kit.safeOgIdDest('/direct/checkout.html?stay=603326#pay'), '/direct/checkout.html?stay=603326#pay');
  assert.equal(kit.safeOgIdDest('/account.html'), '/account.html');
  for (const bad of ['//evil.example/x', 'https://evil.example/', '/\\evil.example', 'javascript:alert(1)', '', null, 42, '/ogid-callback', '/ogid-callback.html', '/ogid-callback/']) {
    assert.equal(kit.safeOgIdDest(bad), '/', `must refuse ${String(bad)}`);
  }
});

test('the page to come back to never carries what a payment or an old sign-in link put in the address', () => {
  installWindow(`${ORIGIN}/direct/checkout?stay=603326&checkin=2027-02-01&g=a~b.c&payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded&token=t&ref=%3Cb%3E#access_token=abc`);
  assert.equal(kit.currentOgIdDest(), '/direct/checkout?g=a%7Eb.c&stay=603326&checkin=2027-02-01');
  installWindow(`${ORIGIN}/?unit=parkgate#homes`);
  assert.equal(kit.currentOgIdDest(), '/?unit=parkgate#homes');
});

test('sign-in address: state + PKCE S256 challenge, fixed return address, one-use pending in sessionStorage', async () => {
  const { win } = installWindow(`${ORIGIN}/direct/checkout.html?stay=603326`);
  const url = new URL(await kit.ogIdSignInUrl({ app: kit.OG_ID_APP, returnPath: '/direct/checkout.html?stay=603326' }));
  assert.equal(url.origin, 'https://id.oilgateai.com');
  assert.equal(url.pathname, '/sso/start');
  assert.equal(url.searchParams.get('app'), 'vacation-rentals');
  assert.equal(url.searchParams.get('return_to'), `${ORIGIN}/ogid-callback`);
  const pending = JSON.parse(win.sessionStorage.getItem('ogid:pending'));
  assert.equal(url.searchParams.get('state'), pending.state);
  assert.equal(pending.dest, '/direct/checkout.html?stay=603326');
  assert.ok(pending.verifier.length >= 86, 'verifier is two 43-character random values');
  assert.equal(url.searchParams.get('challenge'), await kit.ogIdChallenge(pending.verifier));
  assert.notEqual(url.searchParams.get('challenge'), pending.verifier, 'the verifier itself never leaves the browser');
  assert.equal(win.localStorage._map.size, 0, 'nothing of the sign-in goes to localStorage');
});

test('a sealed guest link stays in this tab: it is in no address that leaves the site', async () => {
  installWindow(`${ORIGIN}/direct/checkout.html?g=sealed.secret`);
  const url = await kit.ogIdSignInUrl({ app: 'vacation-rentals', returnPath: '/direct/checkout.html?g=sealed.secret' });
  assert.doesNotMatch(decodeURIComponent(url), /sealed|[?&]g=/);
  assert.deepEqual([...new URL(url).searchParams.keys()].sort(), ['app', 'challenge', 'return_to', 'state']);
  assert.match(window.sessionStorage.getItem('ogid:pending'), /sealed\.secret/);
});

test('top level: same window redirect; inside another site frame: no popup, "framed"', async () => {
  const top = installWindow(`${ORIGIN}/account.html`);
  assert.deepEqual(await kit.startOgIdSignIn({ app: kit.OG_ID_APP }), { status: 'redirecting' });
  assert.equal(top.assigned.length, 1);
  assert.ok(top.assigned[0].startsWith('https://id.oilgateai.com/sso/start?'));

  const framed = installWindow(`${ORIGIN}/account.html`, { framedBy: 'https://other.example' });
  assert.deepEqual(await kit.startOgIdSignIn({ app: kit.OG_ID_APP }), { status: 'framed' });
  assert.equal(framed.assigned.length, 0, 'nothing navigates and window.open is never called');
});

test('callback takes the code out of the address bar at once', () => {
  kit.resetOgIdKitForTests();
  const { win, replaced } = installWindow(`${ORIGIN}/ogid-callback#ogid_code=CODE123&state=STATE1`);
  assert.equal(kit.captureOgIdReturn(), true);
  assert.deepEqual(replaced, ['/ogid-callback']);
  assert.equal(win.location.hash, '');
  assert.equal(kit.captureOgIdReturn(), true, 'safe to call twice');
  assert.equal(replaced.length, 1);
});

test('finish: matching state redeems code + verifier once, verifyOtp gets the token hash, returns the safe page', async () => {
  kit.resetOgIdKitForTests();
  const { win } = installWindow(`${ORIGIN}/ogid-callback#ogid_code=CODE123&state=STATE1`);
  win.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'STATE1', verifier: 'VERIFIER', app: kit.OG_ID_APP, dest: '/direct/checkout.html?stay=728474', at: Date.now() }));
  const client = fakeClient();
  const f = fakeFetch([{ status: 200, body: { token_hash: 'HASH' } }]);
  const first = kit.finishOgIdSignIn(client, { fetchImpl: f.impl });
  const second = kit.finishOgIdSignIn(client, { fetchImpl: f.impl });
  assert.equal(first, second, 'the same promise: the code is never spent twice');
  assert.deepEqual(await first, { status: 'signed_in', dest: '/direct/checkout.html?stay=728474' });
  assert.equal(f.seen.length, 1);
  assert.equal(f.seen[0].url, `${kit.OG_ID_FUNCTION_URL}/ticket/redeem`);
  assert.deepEqual(JSON.parse(f.seen[0].init.body), { code: 'CODE123', verifier: 'VERIFIER' });
  assert.equal(f.seen[0].init.credentials, 'omit');
  assert.deepEqual(client.calls.verifyOtp, [{ token_hash: 'HASH', type: 'email' }]);
  assert.equal(win.sessionStorage.getItem('ogid:pending'), null, 'pending state is one use');
});

test('the saved sign-in is erased by the first read, also when it is too old, given up or fails', async () => {
  const save = (win, at = Date.now()) => win.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'S', verifier: 'V', app: kit.OG_ID_APP, dest: '/direct/checkout?g=sealed', at }));
  let { win } = installWindow(`${ORIGIN}/`);
  save(win);
  assert.equal(kit.takePendingOgIdDest(), '/direct/checkout?g=sealed');
  assert.equal(win.sessionStorage.getItem('ogid:pending'), null);
  save(win, Date.now() - 16 * 60 * 1000);
  assert.equal(kit.takePendingOgIdDest(), '/', 'too old: not used');
  assert.equal(win.sessionStorage.getItem('ogid:pending'), null, 'too old: erased');
  kit.resetOgIdKitForTests();
  ({ win } = installWindow(`${ORIGIN}/ogid-callback#ogid_code=C&state=S`));
  save(win);
  win.sessionStorage.setItem('ogid:restarted', '1');
  const client = fakeClient();
  client.auth.verifyOtp = async () => { throw new Error('offline'); };
  const result = await kit.finishOgIdSignIn(client, { fetchImpl: fakeFetch([{ status: 200, body: { token_hash: 'H' } }]).impl });
  assert.equal(result.status, 'error');
  assert.equal(result.dest, '/direct/checkout?g=sealed', 'trying again still comes back to the same page');
});

test('inside another site\u2019s frame, the new-tab link never carries a guest\u2019s sealed link', async () => {
  const { win } = installWindow(`${ORIGIN}/direct/checkout?g=sealed.secret`, { framedBy: 'https://other.example' });
  win.dispatchEvent = () => true;
  win.addEventListener = () => {};
  globalThis.CustomEvent ??= class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  const clicks = {};
  const container = {
    innerHTML: '', isConnected: true, querySelectorAll: () => [],
    querySelector: (sel) => ({ addEventListener: (_type, fn) => { clicks[sel] = fn; } })
  };
  globalThis.document = { getElementById: () => ({}) };
  win.matchMedia = () => ({ matches: false });
  win.navigator = {};
  try {
    kit.mountOgIdLoginCard(container, {});
    clicks['[data-testid="ogl-ogid"]']();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.match(container.innerHTML, /Open In A New Tab/);
    assert.doesNotMatch(container.innerHTML, /sealed/);
  } finally {
    delete globalThis.document;
  }
});

test('coming back to any page drops an unfinished sign-in\u2019s kept details, and keeps a finished one\u2019s for checkout', async () => {
  const kept = await import('../assets/checkout-signin.js');
  const store = memoryStorage();
  const put = (extra) => store.setItem(kept.SIGNIN_DRAFT_KEY, JSON.stringify({ at: Date.now(), stay: 's', returnPath: '/x', ...extra }));
  for (const [extra, stays] of [[{}, false], [{ signedIn: true, at: 1 }, false], [{ signedIn: true }, true]]) {
    put(extra);
    kept.dropUnfinishedSignInDraft(store);
    assert.equal(store.getItem(kept.SIGNIN_DRAFT_KEY) !== null, stays);
  }
  const account = read('v5-preview/assets/og-account.js');
  assert.match(account, /const forgetUnfinishedSignIn = \(\) => \{ takePendingOgIdDest\(\); dropUnfinishedSignInDraft\(\); \};\s+forgetUnfinishedSignIn\(\);/);
  assert.match(account, /if \(e\.persisted\) \{ forgetUnfinishedSignIn\(\);/);
});
test('finish: wrong state or no pending sign-in redeems nothing', async () => {
  kit.resetOgIdKitForTests();
  let env = installWindow(`${ORIGIN}/ogid-callback#ogid_code=CODE123&state=WRONG`);
  env.win.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'STATE1', verifier: 'V', app: kit.OG_ID_APP, dest: '/account.html', at: Date.now() }));
  let client = fakeClient();
  let f = fakeFetch([]);
  let res = await kit.finishOgIdSignIn(client, { fetchImpl: f.impl });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'state_mismatch');
  assert.equal(f.seen.length, 0);
  assert.equal(client.calls.verifyOtp.length, 0);

  kit.resetOgIdKitForTests();
  env = installWindow(`${ORIGIN}/ogid-callback#ogid_code=CODE123&state=STATE1`);
  client = fakeClient();
  f = fakeFetch([]);
  res = await kit.finishOgIdSignIn(client, { fetchImpl: f.impl });
  assert.equal(res.reason, 'state_mismatch', 'a replayed return without this tab\u2019s verifier is refused');
  assert.equal(f.seen.length, 0);

  kit.resetOgIdKitForTests();
  env = installWindow(`${ORIGIN}/ogid-callback#ogid_code=C&state=S`);
  env.win.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'S', verifier: 'V', app: kit.OG_ID_APP, dest: '/account.html', at: Date.now() - 16 * 60 * 1000 }));
  f = fakeFetch([]);
  res = await kit.finishOgIdSignIn(fakeClient(), { fetchImpl: f.impl });
  assert.equal(res.reason, 'state_mismatch', 'a pending sign-in older than 15 minutes is expired');
  assert.equal(f.seen.length, 0);
});

test('finish: waits and retries while another app of the same person finishes (409 retry)', async () => {
  kit.resetOgIdKitForTests();
  const { win } = installWindow(`${ORIGIN}/ogid-callback#ogid_code=C&state=S`);
  win.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'S', verifier: 'V', app: kit.OG_ID_APP, dest: '/account.html', at: Date.now() }));
  const f = fakeFetch([{ status: 409, body: { error: 'retry' } }, { status: 200, body: { token_hash: 'H' } }]);
  const res = await kit.finishOgIdSignIn(fakeClient(), { fetchImpl: f.impl, busyWaitMs: 1 });
  assert.equal(res.status, 'signed_in');
  assert.equal(f.seen.length, 2);
});

test('finish: a failed redeem never signs anyone in', async () => {
  kit.resetOgIdKitForTests();
  const { win } = installWindow(`${ORIGIN}/ogid-callback#ogid_code=C&state=S`);
  win.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'S', verifier: 'V', app: kit.OG_ID_APP, dest: '/account.html', at: Date.now() }));
  const client = fakeClient();
  const res = await kit.finishOgIdSignIn(client, { fetchImpl: fakeFetch([{ status: 400, body: { error: 'bad' } }]).impl });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'redeem_failed');
  assert.equal(client.calls.verifyOtp.length, 0);
});

test('card escapes notices and marks errors for screen readers', () => {
  const html = kit.ogIdLoginCardHtml({ notices: [{ tone: 'error', text: '<img src=x onerror=alert(1)>' }] });
  assert.ok(!html.includes('<img src=x'), 'notice text is escaped');
  assert.ok(html.includes('role="alert"'));
});

test('the card has one sign-in button; Google, email and password live on OG-ID itself', () => {
  const html = kit.ogIdLoginCardHtml();
  let at = -1;
  for (const marker of ['data-zone="logo"', 'data-zone="name"', 'Continue With OG-ID', 'Install App', 'ogl-footer', 'ogl-parents']) {
    const next = html.indexOf(marker);
    assert.ok(next > at, `${marker} must come after the previous part`);
    at = next;
  }
  assert.equal((html.match(/<button /g) || []).length, 2, 'Continue With OG-ID and Install App only');
  assert.doesNotMatch(html, /<input|<form|Google|Apple|password|Oilgate ID|One account for/i);
  assert.doesNotMatch(kit.ogIdLoginCardHtml({ install: false }), /Install App/, 'hidden inside the installed app');
  assert.match(html, /<h1 class="ogl-name" data-zone="name">Oilgate Vacation Rentals<\/h1>/);
});

test('the card ends with the crew, vacation rentals and realty logos at 22px', () => {
  const html = kit.ogIdLoginCardHtml();
  assert.deepEqual([...html.matchAll(/class="ogl-parent-img"[^>]*src="([^"]+)"/g)].map((m) => m[1]), [
    'https://oilgateai.com/brand/logos/crew-mark.png',
    'https://oilgateai.com/brand/logos/vr-mark.png',
    'https://oilgateai.com/brand/logos/realty-mark.png'
  ]);
  assert.match(kit.OG_ID_CARD_CSS, /\.ogl-parent-img\{display:block;height:22px/);
});

test('guests already signed in stay signed in: same key, localStorage, no third-party script', () => {
  const src = read('assets/og-id.js');
  assert.equal(kit.OG_ID_STORAGE_KEY, 'ogid:ovr:session:v1');
  assert.ok(src.includes('persistSession: true') && src.includes('autoRefreshToken: true') && src.includes('window.localStorage.setItem(k, v)'));
  assert.doesNotMatch(src, /esm\.sh|jsdelivr|unpkg/);
  assert.ok(fs.existsSync(path.join(ROOT, 'assets/vendor/supabase-auth-2.111.0.js')));
  const { win } = installWindow(`${ORIGIN}/`);
  assert.equal(kit.readStoredOgIdSession(), null);
  // The shape main saved before this change has no "user"; it still counts as signed in.
  win.localStorage.setItem(kit.OG_ID_STORAGE_KEY, JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 1 }));
  assert.equal(kit.readStoredOgIdSession().access_token, 'a');
});

test('a busy hub never ends a session; only a clear no does', async () => {
  const realFetch = globalThis.fetch;
  const refresh = 'https://hub.example/auth/v1/token?grant_type=refresh_token';
  try {
    for (const status of [429, 500, 503]) {
      globalThis.fetch = async () => ({ status });
      await assert.rejects(kit.ogIdFetch(refresh), TypeError);
      assert.equal((await kit.ogIdFetch('https://hub.example/auth/v1/user')).status, status);
    }
    globalThis.fetch = async () => ({ status: 400 });
    assert.equal((await kit.ogIdFetch(refresh)).status, 400);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Sign Out clears the saved session before anything is awaited, and ends only this app', async () => {
  const { win } = installWindow(`${ORIGIN}/account.html`);
  win.localStorage.setItem(kit.OG_ID_STORAGE_KEY, JSON.stringify({ access_token: 'TOKEN', refresh_token: 'r' }));
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push({ url, init }); throw new Error('offline'); };
  try {
    const done = kit.endOgIdSession();
    assert.equal(win.localStorage.getItem(kit.OG_ID_STORAGE_KEY), null, 'gone at once');
    await done; // an offline hub does not break signing out
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/auth\/v1\/logout\?scope=local$/);
    assert.equal(seen[0].init.headers.Authorization, 'Bearer TOKEN');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('after Sign Out the next sign-in asks which account to use, until one is finished', async () => {
  const { win } = installWindow(`${ORIGIN}/account.html`);
  const prompt = async () => new URL(await kit.ogIdSignInUrl({ app: kit.OG_ID_APP })).searchParams.get('prompt');
  assert.equal(await prompt(), null);
  win.localStorage.setItem('planner', 'kept');
  await kit.endOgIdSession();
  assert.equal(await prompt(), 'select');
  assert.equal(win.localStorage.getItem('planner'), 'kept', 'things that belong to the device stay');
  const { win: back } = installWindow(`${ORIGIN}/ogid-callback#ogid_code=C&state=S`);
  back.localStorage.setItem('ogid:choose-account', '1');
  back.sessionStorage.setItem('ogid:pending', JSON.stringify({ state: 'S', verifier: 'V', app: kit.OG_ID_APP, dest: '/', at: Date.now() }));
  kit.resetOgIdKitForTests();
  await kit.finishOgIdSignIn(fakeClient(), { fetchImpl: fakeFetch([{ status: 200, body: { token_hash: 'H' } }]).impl });
  assert.equal(await prompt(), null);
});

test('a renewal already on its way cannot bring a session back after Sign Out', async () => {
  const fresh = await import('../assets/og-id.js?late');
  const { win } = installWindow(`${ORIGIN}/`);
  const user = { id: 'u', email: 'a@example.com' };
  win.localStorage.setItem(fresh.OG_ID_STORAGE_KEY, JSON.stringify({ access_token: 'old', refresh_token: 'r', expires_at: 1, user }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    await new Promise((r) => setTimeout(r, 20));
    return String(url).includes('/token') ? Response.json({ access_token: 'new', refresh_token: 'r2', expires_in: 3600, token_type: 'bearer', user }) : new Response(null, { status: 204 });
  };
  try {
    const client = await fresh.getOgIdClient();
    const renewal = client.auth.getSession().catch(() => null);
    await new Promise((r) => setTimeout(r, 5));
    const out = fresh.endOgIdSession();
    await Promise.all([renewal, out]);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(win.localStorage.getItem(fresh.OG_ID_STORAGE_KEY), null);
    client.auth.stopAutoRefresh();
  } finally {
    globalThis.fetch = realFetch;
  }
});

const SIGNIN_FILES = ['assets/og-id.js', 'assets/og-id-help.js', 'assets/og-id-callback.js', 'assets/account.js', 'v5-preview/assets/og-account.js', 'payments/universal-payments.js'];

test('no page signs out of other apps or keeps an old way to sign in', () => {
  for (const rel of SIGNIN_FILES) {
    const src = read(rel);
    for (const m of src.matchAll(/\/logout[^'"`\s]*/g)) assert.equal(m[0], '/logout?scope=local', rel);
    for (const m of src.matchAll(/auth\.signOut\(([^)]*)\)/g)) assert.equal(m[1].trim(), "{ scope: 'local' }", rel);
    assert.doesNotMatch(src, /grant_type=password|type="password"|provider=google|\/auth\/v1\/(otp|signup)/, rel);
  }
});

test('Sign Out in another tab clears this one', () => {
  const src = read('v5-preview/assets/og-account.js');
  assert.match(src, /addEventListener\('storage'/);
  assert.match(src, /addEventListener\('pageshow'/);
});

test('one module instance: every page loads og-id.js, install and checkout-signin at one address', () => {
  const seen = {};
  for (const rel of [...SIGNIN_FILES]) {
    for (const m of read(rel).matchAll(/from '([^']*(og-id|og-id-install|og-id-help|checkout-signin)\.js[^']*)'/g)) {
      (seen[m[2]] ??= new Set()).add(new URL(m[1], new URL(rel, `${ORIGIN}/`)).href);
    }
  }
  for (const [name, urls] of Object.entries(seen)) assert.equal(urls.size, 1, `${name}: ${[...urls].join(', ')}`);
  assert.ok(seen['og-id'] && seen['og-id-install']);
});

test('callback page: no telemetry, no referrer, code captured before anything else', () => {
  const html = read('ogid-callback.html');
  assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/g, ''), /telemetry|gtag|googletagmanager/i);
  assert.ok(html.includes('name="referrer" content="no-referrer"') && html.includes('/assets/og-id-callback.js'));
  const js = read('assets/og-id-callback.js');
  assert.ok(js.indexOf('captureOgIdReturn()') < js.indexOf('await '));
  assert.ok(read('release-notes/stage-site.mjs').includes('ogid-callback.html'), 'the callback page is published');
});

test('signing in after starting to pay never starts a second booking or charge', () => {
  const up = read('payments/universal-payments.js');
  // The page's own attempt code, run against one browser's storage before and after OG-ID.
  const code = up.slice(up.indexOf("const OVR_ATTEMPT_KEY"), up.indexOf('const stashPreviousPaymentIntent'));
  const window = { localStorage: memoryStorage() };
  const load = () => new Function('window', `${code}; return { getOrUpdateCheckoutAttempt, rememberCheckoutPaymentIntent };`)(window);
  const before = load();
  const first = before.getOrUpdateCheckoutAttempt('cart-1');
  before.rememberCheckoutPaymentIntent('cart-1', 'pi_1');
  const after = load();
  assert.equal(after.getOrUpdateCheckoutAttempt('cart-1').attemptKey, first.attemptKey, 'same stay: the same attempt, so the server answers with the same payment');
  assert.equal(after.getOrUpdateCheckoutAttempt('cart-2').previousPaymentIntentId, 'pi_1', 'changed stay: the old payment is named so it is cancelled');
  // The return address drops the booking reference only; the started payment is still looked up first.
  const leaving = up.slice(up.indexOf('leaveForSignIn = (ev) => {'), up.indexOf('const GUEST_ACCOUNT_ENDPOINT'));
  assert.doesNotMatch(leaving, /clearCheckoutAttempt|OVR_ATTEMPT_KEY|activePaymentIntentId/);
  assert.ok(up.indexOf('stripe.retrievePaymentIntent(returnedClientSecretEarly)') < up.indexOf('if (!stopForStripeReturn) {'));
});

test('the account page carries on by itself once a busy OG-ID renews the session', () => {
  assert.match(read('assets/account.js'), /event === 'TOKEN_REFRESHED'\) setTimeout\(\(\) => root\.querySelector\('\[data-acct-retry\]'\)\?\.click\(\), 0\)/);
});

test('guests see OG-ID, never the old name', () => {
  for (const rel of ['account.html', 'assets/account.js', 'payments/universal-payments.js', 'v5-preview/assets/og-account.js', 'index.html', 'direct/checkout.html', '404.html', 'ogid-callback.html']) assert.doesNotMatch(read(rel), /Oilgate ID/, rel);
});

test('Install App: steps for each browser, sign-in codes never copied', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const steps = install.getInstallSteps(install.detectInstallBrowser(iphone, 5));
  assert.match(JSON.stringify(steps), /Add to Home Screen/i);
  assert.equal(install.isInstalledApp({ matchMedia: () => ({ matches: true }), navigator: {} }), true);
  assert.equal(install.isInstalledApp({ matchMedia: () => ({ matches: false }), navigator: {} }), false);
  assert.doesNotMatch(install.sanitizeTopLevelUrl(`${ORIGIN}/ogid-callback#ogid_code=SECRET&state=S`), /SECRET/);
});

test('one manifest named Oilgate Vacation Rentals, real icon sizes, linked from every page with an account circle', () => {
  const m = JSON.parse(read('assets/site.webmanifest'));
  assert.equal(m.name, 'Oilgate Vacation Rentals');
  assert.equal(m.display, 'standalone');
  const size = (rel) => { const b = fs.readFileSync(path.join(ROOT, rel)); return [b.readUInt32BE(16), b.readUInt32BE(20)].join('x'); };
  for (const icon of m.icons) assert.equal(size(icon.src), icon.sizes);
  assert.deepEqual(m.icons.map((i) => `${i.sizes} ${i.purpose}`), ['192x192 any', '512x512 any', '512x512 maskable']);
  assert.equal(size('assets/apple-touch-icon.png'), '180x180');
  for (const rel of ['index.html', '404.html', 'account.html', 'ogid-callback.html', 'oilgate-at-parkgate.html', 'unit-1-at-oilgate-at-oakdale.html', 'unit-2-at-oilgate-at-oakdale.html', 'direct/checkout.html']) {
    assert.equal((read(rel).match(/rel="manifest"/g) || []).length, 1, rel);
  }
});

test('Install App is for phones and tablets, never a computer, whatever the window width', () => {
  const on = (userAgent, maxTouchPoints = 0, turns = false) => [360, 1440].map((innerWidth) => install.isPhoneOrTablet({ innerWidth, navigator: { userAgent, maxTouchPoints }, matchMedia: (q) => ({ matches: maxTouchPoints > 1 && q === '(pointer: coarse)' }), ...(turns ? { orientation: 0 } : {}) }));
  const linux = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
  for (const [ua, touch, turns] of [['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5], ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', 5], ['Mozilla/5.0 (Linux; Android 10; K) Chrome/131.0.0.0 Safari/537.36', 10], [linux, 10, true]]) assert.deepEqual(on(ua, touch, turns), [true, true], ua);
  for (const [ua, touch, turns] of [['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0', 0], ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0', 10], ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0', 0], ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/131.0.0.0', 10], [linux, 10, false]]) assert.deepEqual(on(ua, touch, turns), [false, false], ua);
});
