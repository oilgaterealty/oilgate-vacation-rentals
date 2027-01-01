// The owner's own emails get no guest account and go to the back end. The one
// address Oilgate ID locks as a customer, and every real guest, keep the guest account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// The sign-in library's cross-tab channel would keep Node running after the tests.
delete globalThis.BroadcastChannel;

const BACK_END = 'https://back-end.example/str';
const ROOT = new URL('../', import.meta.url);

// What Oilgate ID answers on /me for each kind of person.
const PEOPLE = {
  owner: { email: 'owner@example.com', me: { person: { name: 'Olive Owner' }, emails: ['owner@example.com', 'owner.two@example.com'], apps: [{ slug: 'crew', level: 'owner' }, { slug: 'realty', level: 'owner' }] } },
  ownerSecondEmail: { email: 'owner.two@example.com', me: { person: { name: 'Olive Owner' }, emails: ['owner@example.com', 'owner.two@example.com'], apps: [{ slug: 'crew', level: 'owner' }] } },
  lockedCustomer: { email: 'locked@example.com', me: { person: { name: 'Lou Locked' }, emails: ['locked@example.com'], role: 'client', isOwner: false, apps: [{ slug: 'crew', level: 'owner' }] } },
  guest: { email: 'guest@example.com', me: { person: { name: 'Gale Guest' }, emails: ['guest@example.com'], apps: [] } },
  clientWithOwnApp: { email: 'client@example.com', me: { person: { name: 'Cam Client' }, emails: ['client@example.com'], apps: [{ slug: 'client-site', level: 'owner' }, { slug: 'crew', level: 'member' }] } }
};

async function withFunction(slug, { meDown = false } = {}, run) {
  const saved = { fetch: globalThis.fetch, Deno: globalThis.Deno };
  const calls = [];
  let handler;
  const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'svc', OVR_OWNER_HOME_URL: BACK_END };
  globalThis.Deno = { serve: (h) => { handler = h; }, env: { get: (k) => env[k] } };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(`${init.method || 'GET'} ${u}`);
    const who = PEOPLE[String(init.headers?.Authorization || '').replace('Bearer ', '')];
    if (u.endsWith('/auth/v1/user')) {
      return who ? Response.json({ id: `id-${who.email}`, email: who.email, user_metadata: {} }) : new Response('{}', { status: 401 });
    }
    if (u.endsWith('/oilgate-id/me')) return meDown ? new Response('{}', { status: 503 }) : Response.json(who.me);
    if (u.startsWith('https://db.example/')) return Response.json(init.method === 'POST' ? [JSON.parse(init.body)] : []);
    throw new Error(`unexpected call ${u}`);
  };
  try {
    await import(`../supabase/functions/${slug}/index.ts?owner=${Math.random()}`);
    const ask = (token, method = 'GET') => handler(new Request('https://fn.example/', {
      method,
      headers: { Authorization: `Bearer ${token}`, origin: 'https://vacationrentals.oilgaterealty.com' },
      ...(method === 'PATCH' ? { body: '{"fullName":"X"}' } : {})
    }));
    await run(ask, calls);
  } finally {
    Object.assign(globalThis, saved);
    if (!saved.Deno) delete globalThis.Deno;
  }
}

for (const slug of ['guest-profile', 'guest-account']) {
  test(`${slug}: every owner email is sent to the back end and nothing is stored for it`, async () => {
    await withFunction(slug, {}, async (ask, calls) => {
      for (const who of ['owner', 'ownerSecondEmail']) {
        const res = await ask(who);
        assert.equal(res.status, 403);
        assert.equal(res.headers.get('access-control-allow-origin'), 'https://vacationrentals.oilgaterealty.com');
        assert.deepEqual(await res.json(), {
          error: 'owner_account', ownerHome: BACK_END, email: PEOPLE[who].email, fullName: 'Olive Owner'
        });
      }
      assert.deepEqual(calls.filter((c) => c.includes('db.example')), []);
    });
  });

  test(`${slug}: the locked customer address, real guests and clients keep the guest account`, async () => {
    await withFunction(slug, {}, async (ask) => {
      for (const who of ['lockedCustomer', 'guest', 'clientWithOwnApp']) {
        const res = await ask(who);
        assert.equal(res.status, 200, who);
        assert.equal((await res.json()).profile.email, PEOPLE[who].email);
      }
      assert.equal((await ask('nobody')).status, 401);
    });
  });

  test(`${slug}: guests still get in when the owner check cannot be read`, async () => {
    await withFunction(slug, { meDown: true }, async (ask) => {
      assert.equal((await ask('guest')).status, 200);
    });
  });
}

test('guest-profile: an owner cannot edit or delete through the guest account either', async () => {
  await withFunction('guest-profile', {}, async (ask) => {
    assert.equal((await ask('owner', 'PATCH')).status, 403);
    assert.equal((await ask('owner', 'DELETE')).status, 403);
  });
});

// Runs og-account.js against a stand-in page. `fresh` is a page opened right after OG-ID signed
// the person in (/ogid-callback leaves that mark in the tab).
async function openPage({ stored = null, fresh = false, path = '/', reply, during }) {
  const store = new Map(stored ? [['ogid:ovr:session:v1', JSON.stringify(stored)]] : []);
  const tab = new Map(fresh ? [['ovr_fresh_signin', '1']] : []);
  const storage = (map) => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) });
  const went = [];
  const element = () => {
    const kids = new Map();
    const el = {
      style: {}, dataset: {}, hidden: false, innerHTML: '', handlers: {},
      setAttribute() {}, getAttribute: () => null, appendChild() {}, insertBefore() {}, contains: () => false,
      querySelectorAll: () => [], closest: () => null,
      addEventListener(type, fn) { el.handlers[type] = fn; },
      querySelector(sel) {
        if (sel === '.og-acct-wrap' || sel === 'nav') return null;
        if (!kids.has(sel)) kids.set(sel, element());
        return kids.get(sel);
      }
    };
    return el;
  };
  const made = [];
  const saved = Object.fromEntries(['window', 'document', 'localStorage', 'history', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  const win = {
    location: { hash: '', pathname: path, search: '', origin: 'https://site.example', href: 'https://site.example/', assign: (u) => went.push(u) },
    localStorage: storage(store), sessionStorage: storage(tab), addEventListener() {}, dispatchEvent() {}
  };
  set('window', win);
  set('localStorage', win.localStorage);
  set('history', { replaceState() {} });
  const header = element();
  set('document', {
    readyState: 'complete', body: element(), addEventListener() {},
    querySelector: () => header,
    createElement: () => { const e = element(); made.push(e); return e; }
  });
  set('fetch', async (url, init) => reply(String(url), init));
  try {
    // Run as text with a fresh copy of the sign-in module: Node would run an import only once.
    const deps = {
      'og-id.js': await import(`../assets/og-id.js?owner=${Math.random()}`),
      'og-id-install.js': await import('../assets/og-id-install.js'),
      'og-id-help.js': await import('../assets/og-id-help.js'),
      'checkout-signin.js': await import('../assets/checkout-signin.js')
    };
    const source = fs.readFileSync(new URL('v5-preview/assets/og-account.js', ROOT), 'utf8')
      .replace(/import (\{[^}]*\}) from '[^']*\/([\w-]+\.js)[^']*';/g, "const $1 = deps['$2'];");
    new Function('deps', source)(deps);
    const extra = during ? await during(win.OilgateAccount, store) : null;
    await new Promise((r) => setTimeout(r, 20));
    const [wrap] = made;
    wrap.querySelector('[data-og-acct-menu]').hidden = true;
    wrap.querySelector('[data-og-acct-btn]').handlers.click();
    return {
      went, extra, account: win.OilgateAccount, token: await win.OilgateAccount.getToken(),
      menu: wrap.querySelector('[data-og-acct-menu]').innerHTML,
      button: wrap.querySelector('[data-og-acct-btn]').innerHTML,
      kept: JSON.parse(store.get('ogid:ovr:session:v1') || 'null')
    };
  } finally {
    for (const [k, d] of Object.entries(saved)) d ? Object.defineProperty(globalThis, k, d) : delete globalThis[k];
  }
}

const ownerReply = () => Response.json({ error: 'owner_account', ownerHome: BACK_END, email: 'owner@example.com', fullName: 'Olive Owner' }, { status: 403 });
const guestReply = () => Response.json({ profile: { email: 'guest@example.com', fullName: 'Gale Guest' }, savedCards: [], stays: [] });
const session = { access_token: 'tok', refresh_token: 'ref', expires_at: 4102444800, user: { email: 'someone@example.com' } };

test('site: a fresh owner sign-in goes to the back end, and the rest of the site sees no guest', async () => {
  const page = await openPage({ stored: session, fresh: true, reply: ownerReply });
  assert.deepEqual(page.went, [BACK_END]);
  assert.equal(page.account.getState().signedIn, false);
  assert.equal(page.account.getState().ownerHome, BACK_END);
  assert.equal(page.token, null);
});

test('site: an owner who only browses is not moved, and the menu offers the back end and Sign Out only', async () => {
  const page = await openPage({ stored: session, reply: ownerReply });
  assert.deepEqual(page.went, []);
  assert.ok(page.menu.includes(`href="${BACK_END}"`) && page.menu.includes('Sign Out') && page.menu.includes('owner@example.com'));
  for (const guestItem of ['/account.html', 'Saved Cards', 'My Stays', 'Profile &amp; Phone']) assert.equal(page.menu.includes(guestItem), false, guestItem);
  assert.equal(page.kept.owner.home, BACK_END);
});

test('site: a fresh guest sign-in stays on the page with the guest account', async () => {
  const page = await openPage({ stored: session, fresh: true, reply: guestReply });
  assert.deepEqual(page.went, []);
  assert.equal(page.account.getState().signedIn, true);
  assert.equal(page.account.getState().profile.email, 'guest@example.com');
  assert.equal(page.token, 'tok');
  assert.ok(page.menu.includes('/account.html'));
});

test('site: the server has the last word, so an old owner mark is dropped for a guest', async () => {
  const page = await openPage({ stored: { ...session, owner: { home: BACK_END } }, reply: guestReply });
  assert.equal(page.account.getState().signedIn, true);
  assert.equal(page.kept.owner, null);
});

const later = (ms, make) => new Promise((r) => setTimeout(() => r(make()), ms));
const isProfile = (url) => url.endsWith('/guest-profile');
const expired = { ...session, expires_at: 1 };

test('checkout: an owner token is never handed out while the first answer is on its way', async () => {
  const page = await openPage({ stored: session, reply: () => later(15, ownerReply), during: (account) => account.getToken() });
  assert.equal(page.extra, null);
});

test('checkout: a guest token is handed out after the first answer, or when no answer comes', async () => {
  for (const reply of [() => later(15, guestReply), async () => { throw new Error('offline'); }]) {
    const page = await openPage({ stored: session, reply, during: (account) => account.getToken() });
    assert.equal(page.extra, 'tok');
  }
});

test('site: overlapping calls renew an old session once and keep the owner answer', async () => {
  let renewed = 0;
  const page = await openPage({
    stored: expired,
    reply: (url) => {
      if (url.includes('/auth/v1/token')) {
        renewed += 1;
        return later(10, () => Response.json({ access_token: `new${renewed}`, refresh_token: 'r2', expires_in: 3600, token_type: 'bearer', user: session.user }));
      }
      return ownerReply();
    },
    during: (account) => Promise.all([account.getToken(), account.refreshProfile(), account.getToken()])
  });
  assert.equal(renewed, 1);
  assert.equal(page.extra[0], null);
  assert.equal(page.extra[2], null);
  assert.equal(page.kept.owner.home, BACK_END);
  assert.equal(page.kept.access_token, 'new1');
});

test('site: signing out wins over a renewal or an answer that arrives later', async () => {
  for (const stored of [session, expired]) {
    for (const answer of [guestReply, ownerReply]) {
      const page = await openPage({
        stored,
        reply: (url) => later(10, () => (isProfile(url) ? answer() : Response.json({ access_token: 'new', refresh_token: 'r2', expires_in: 3600, token_type: 'bearer', user: session.user }))),
        during: async (account) => { account.signOut(); }
      });
      assert.equal(page.kept, null);
      assert.equal(page.account.getState().signedIn, false);
      assert.equal(page.account.getState().profile, null);
      assert.deepEqual(page.went, []);
    }
  }
});

const named = { ...session, user: { id: 'u1', email: 'someone@example.com', phone: '3305550100', user_metadata: { full_name: 'Sam Saved', avatar_url: 'https://pic.example/a.png' } } };
const PRIVATE = /someone@example|Sam Saved|3305550100|pic\.example/;
const seen = (page) => JSON.stringify([page.menu, page.button, page.account.getState()]);

test('site: a check that fails, is refused or never answers shows no saved name, email or phone, and keeps the session', async () => {
  for (const reply of [
    async () => { throw new Error('offline'); },
    () => new Response('{}', { status: 500 }),
    () => new Response('{}', { status: 401 }),
    () => new Response('{}', { status: 403 })
  ]) {
    const page = await openPage({ stored: named, reply });
    assert.doesNotMatch(seen(page), PRIVATE);
    assert.equal(page.account.getState().signedIn, true);
    assert.equal(page.account.getState().checkFailed, true);
    assert.ok(page.menu.includes('Try Again') && page.menu.includes('Sign Out'));
    assert.equal(page.kept.access_token, 'tok');
  }
});

test('site: nothing saved is shown while the check is on its way, and Try Again brings the account back', async () => {
  const early = await openPage({ stored: named, reply: () => later(10, guestReply), during: async (account) => JSON.stringify(account.getState()) });
  assert.doesNotMatch(early.extra, PRIVATE);
  assert.equal(JSON.parse(early.extra).checkFailed, false);
  let asked = 0;
  const page = await openPage({ stored: named, reply: () => ((asked += 1) === 1 ? new Response('{}', { status: 500 }) : guestReply()), during: async (account) => { await later(10, () => 0); await account.refreshProfile(); } });
  assert.equal(page.account.getState().checkFailed, false);
  assert.ok(page.menu.includes('Gale Guest'));
});

test('site: an account that was shown goes away when a later check refuses it', async () => {
  let asked = 0;
  const page = await openPage({ stored: named, reply: () => ((asked += 1) === 1 ? guestReply() : new Response('{}', { status: 401 })), during: async (account) => { await later(10, () => 0); await account.refreshProfile(); } });
  assert.doesNotMatch(seen(page), /Gale Guest|guest@example/);
  assert.equal(page.account.getState().checkFailed, true);
});

test('site: a session saved by the older Google sign-in, with no user in it, gets its join date and keeps its tokens', async () => {
  const { user, ...bare } = session;
  const reply = (url) => (url.endsWith('/auth/v1/user') ? Response.json({ id: 'u9', email: 'guest@example.com', created_at: '2025-05-02T00:00:00Z' }) : guestReply());
  const page = await openPage({ stored: bare, reply });
  assert.equal(page.account.getState().user.created_at, '2025-05-02T00:00:00Z');
  assert.deepEqual([page.kept.access_token, page.kept.refresh_token, page.kept.user.id], ['tok', 'ref', 'u9']);
  const refused = await openPage({ stored: bare, reply: (url) => (url.endsWith('/auth/v1/user') ? new Response('{}', { status: 401 }) : guestReply()) });
  assert.equal(refused.kept.access_token, 'tok');
  assert.ok(refused.menu.includes('Gale Guest'));
});

test('account page: a refused session is Try Again, not a signed-out page under a signed-in header', () => {
  const text = fs.readFileSync(new URL('assets/account.js', ROOT), 'utf8');
  assert.doesNotMatch(text, /status === 401/);
  assert.match(text, /if \(!res\.ok\) throw/);
});

test('account page: it hears "owner" only as unchecked until the server has answered on this load', async () => {
  const early = await openPage({ stored: { ...session, owner: { home: BACK_END } }, path: '/account.html', reply: () => later(10, guestReply), during: async (account) => account.getState() });
  assert.equal(early.extra.owner, true);
  assert.equal(early.extra.ownerChecked, false);
  assert.equal(early.account.getState().signedIn, true);
  const confirmed = await openPage({ stored: session, fresh: true, path: '/account.html', reply: ownerReply });
  assert.equal(confirmed.account.getState().ownerChecked, true);
  assert.deepEqual(confirmed.went, []);
});

test('site: phones without AbortSignal.timeout still load the guest profile', async () => {
  const { timeout } = AbortSignal;
  AbortSignal.timeout = undefined;
  try {
    const page = await openPage({ stored: session, reply: guestReply });
    assert.equal(page.account.getState().profile.fullName, 'Gale Guest');
  } finally { AbortSignal.timeout = timeout; }
});

test('account page: an old owner mark moves nobody while the server gives no answer', async () => {
  const page = await openPage({ stored: { ...session, owner: { home: BACK_END } }, path: '/account.html', reply: () => new Response('{}', { status: 500 }) });
  assert.equal(page.account.getState().ownerChecked, false);
});

test('the public code holds no owner email and no back end address', () => {
  for (const file of ['v5-preview/assets/og-account.js', 'assets/account.js', 'supabase/functions/_shared/owner-account.ts', 'supabase/functions/guest-profile/index.ts', 'supabase/functions/guest-account/index.ts']) {
    const text = fs.readFileSync(new URL(file, ROOT), 'utf8');
    assert.doesNotMatch(text, /[a-z0-9.]+@(gmail|yahoo)\.com|oggenerationalwealth/i, file);
  }
});
