// The owner's own emails get no guest account and go to the back end. The one
// address Oilgate ID locks as a customer, and every real guest, keep the guest account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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

// Runs og-account.js against a stand-in page.
async function openPage({ stored = null, callback = null, path = '/', reply, during }) {
  const sessionStore = new Map();
  if (stored) sessionStore.set('ogid:ovr:tab-session:v2', JSON.stringify(stored));
  if (callback) {
    sessionStore.set('ogid:pending', JSON.stringify({
      state: 'st1',
      verifier: 'ver1',
      app: 'vacation-rentals',
      dest: callback.dest || path || '/',
      at: Date.now()
    }));
  }
  const localStore = new Map();
  const went = [];
  const replaced = [];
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
  const saved = Object.fromEntries(['window', 'document', 'localStorage', 'sessionStorage', 'history', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  const storageApi = (map) => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) });
  const sessionStorageMock = storageApi(sessionStore);
  const localStorageMock = storageApi(localStore);
  const historyMock = { state: null, replaceState() {} };
  const win = {
    location: {
      origin: 'https://site.example',
      hash: callback ? '#ogid_code=code1&state=st1' : '',
      pathname: callback ? '/ogid-callback' : path,
      search: '',
      href: 'https://site.example/',
      assign: (u) => went.push(u),
      replace: (u) => replaced.push(u)
    },
    sessionStorage: sessionStorageMock,
    localStorage: localStorageMock,
    history: historyMock,
    dispatchEvent() {}
  };
  set('window', win);
  set('sessionStorage', sessionStorageMock);
  set('localStorage', localStorageMock);
  set('history', historyMock);
  const header = element();
  set('document', {
    readyState: 'complete', body: element(), addEventListener() {},
    querySelector: () => header,
    createElement: () => { const e = element(); made.push(e); return e; }
  });
  set('fetch', async (url, init) => {
    const u = String(url);
    if (u.endsWith('/ticket/redeem')) return Response.json({ token_hash: 'th1' });
    if (u.endsWith('/auth/v1/verify')) {
      return Response.json({ access_token: 'tok', expires_in: 3600, user: { email: 'someone@example.com' } });
    }
    return reply(u, init);
  });
  try {
    await import(`../v5-preview/assets/og-account.js?ownerTest=${Math.random()}`);
    const extra = during ? await during(win.OilgateAccount, sessionStore) : null;
    await new Promise((r) => setTimeout(r, 30));
    let menu = '';
    const wrap = made.find((el) => el.className === 'og-acct-wrap');
    if (wrap && sessionStore.has('ogid:ovr:tab-session:v2')) {
      wrap.querySelector('[data-og-acct-menu]').hidden = true;
      wrap.querySelector('[data-og-acct-btn]').handlers.click();
      menu = wrap.querySelector('[data-og-acct-menu]').innerHTML;
    }
    return {
      went, replaced, extra, account: win.OilgateAccount || null,
      token: win.OilgateAccount ? await win.OilgateAccount.getToken() : null,
      menu,
      kept: JSON.parse(sessionStore.get('ogid:ovr:tab-session:v2') || 'null')
    };
  } finally {
    for (const [k, d] of Object.entries(saved)) d ? Object.defineProperty(globalThis, k, d) : delete globalThis[k];
  }
}

const ownerReply = () => Response.json({ error: 'owner_account', ownerHome: BACK_END, email: 'owner@example.com', fullName: 'Olive Owner' }, { status: 403 });
const guestReply = () => Response.json({ profile: { email: 'guest@example.com', fullName: 'Gale Guest' }, savedCards: [], stays: [] });
const session = { access_token: 'tok', expires_at: 4102444800, user: { email: 'someone@example.com' } };

test('site: a fresh owner sign-in goes to the back end, and the rest of the site sees no guest', async () => {
  const cb = await openPage({ callback: { dest: '/' }, reply: ownerReply });
  assert.deepEqual(cb.went, [BACK_END]);
  assert.equal(cb.kept.owner.home, BACK_END);
  const page = await openPage({ stored: cb.kept, reply: ownerReply });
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
  const cb = await openPage({ callback: { dest: '/' }, reply: guestReply });
  assert.deepEqual(cb.went, []);
  assert.deepEqual(cb.replaced, ['/']);
  assert.equal(cb.kept.owner, null);
  const page = await openPage({ stored: cb.kept, reply: guestReply });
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

test('site: overlapping calls keep the owner answer and never hand out an owner token', async () => {
  const page = await openPage({
    stored: session,
    reply: () => later(10, ownerReply),
    during: (account) => Promise.all([account.getToken(), account.refreshProfile(), account.getToken()])
  });
  assert.equal(page.extra[0], null);
  assert.equal(page.extra[2], null);
  assert.equal(page.kept.owner.home, BACK_END);
});

test('site: signing out wins over an answer that arrives later', async () => {
  for (const answer of [guestReply, ownerReply]) {
    const page = await openPage({
      stored: session,
      reply: () => later(10, answer),
      during: async (account) => { account.signOut(); }
    });
    assert.equal(page.kept, null);
    assert.equal(page.account.getState().signedIn, false);
    assert.equal(page.account.getState().profile, null);
    assert.deepEqual(page.went, []);
  }
});

test('account page: it hears "owner" only as unchecked until the server has answered on this load', async () => {
  const early = await openPage({ stored: { ...session, owner: { home: BACK_END } }, path: '/account.html', reply: () => later(10, guestReply), during: async (account) => account.getState() });
  assert.equal(early.extra.owner, true);
  assert.equal(early.extra.ownerChecked, false);
  assert.equal(early.account.getState().signedIn, true);
  const confirmed = await openPage({ callback: { dest: '/account.html' }, reply: ownerReply });
  assert.deepEqual(confirmed.went, []);
  assert.deepEqual(confirmed.replaced, ['/account.html']);
  const onAccount = await openPage({ stored: confirmed.kept, path: '/account.html', reply: ownerReply });
  assert.equal(onAccount.account.getState().ownerChecked, true);
  assert.deepEqual(onAccount.went, []);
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
