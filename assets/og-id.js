// OG-ID for Oilgate Vacation Rentals: the shared OG-ID login card and the kit's one-time ticket sign-in,
// in plain JavaScript for this static site (no React, no build step).
//
// Ported from the canonical sources in oilgate-ai (change them there first):
//   src/shared/og-id-kit.ts                    (state + PKCE ticket sign-in)
//   src/components/og-id/og-id-login-card.tsx  (card look, sizes, wording and order)
// Same rules as the kit:
//   1. startOgIdSignIn() makes a random state and PKCE verifier (sessionStorage, one use),
//      remembers the page inside this site the person wanted, and sends this same window to
//      OG-ID's /sso/start. OG-ID returns to ONE fixed address: <site origin>/ogid-callback.
//   2. OG-ID sends the person back to /ogid-callback#ogid_code=...&state=... (a one-time code,
//      never a token, in the fragment so it never reaches a server, log or Referer).
//   3. captureOgIdReturn() takes the code out of the address bar at once. finishOgIdSignIn()
//      checks the state, trades code + verifier for a one-time token hash and verifies it, so
//      this site gets its own session on the hub project.
//      Being signed in to OG-ID never grants access by itself.
// Same window, never a popup. Inside another site's frame the card offers "Open In A New Tab".

import { OG_ID_INSTALL_CSS, installIconSvg, isInstalledApp, triggerOgIdInstall } from './og-id-install.js?v=20261231ogid2';

export const OG_ID_ORIGIN = 'https://id.oilgateai.com';
export const OG_ID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
export const OG_ID_FUNCTION_URL = `${OG_ID_SUPABASE_URL}/functions/v1/oilgate-id`;
/** The one return address every kit app serves (ogid-callback.html on this static site). */
export const OG_ID_CALLBACK_PATH = '/ogid-callback';
/** This site's app slug in OG-ID. The owner registers it on the hub. */
export const OG_ID_APP = 'vacation-rentals';
/** Existing browser storage key for the guest session. Kept so signed-in guests stay signed in. */
export const OG_ID_STORAGE_KEY = 'ogid:ovr:session:v1';
/** Public (publishable) key of the hub project; the same value this site already shipped. */
const OG_ID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';
/** Supabase's own sign-in library, pinned and served by this site (no third-party script). */
const AUTH_LIBRARY = './vendor/supabase-auth-2.111.0.js';

const PENDING_KEY = 'ogid:pending';
const RESTART_KEY = 'ogid:restarted';
const PENDING_MAX_AGE_MS = 15 * 60 * 1000;
// The hub reserves a person for 30 s per sign-in, so the retries cover 35 s.
const BUSY_RETRIES = 14;
const BUSY_WAIT_MS = 2500;

// ---------------------------------------------------------------------------------------------
// Hub session (stay signed in)
// ---------------------------------------------------------------------------------------------

let clientPromise = null;
const CHOOSE_KEY = 'ogid:choose-account';

/**
 * The library's view of localStorage. After Sign Out (here or in another tab) `over` makes it
 * read and write nothing, so a renewal that was already on its way cannot save the session again.
 */
let over = false;
const SESSION_STORE = {
  getItem: (k) => (over ? null : window.localStorage.getItem(k)),
  setItem: (k, v) => { if (!over) window.localStorage.setItem(k, v); },
  removeItem: (k) => window.localStorage.removeItem(k)
};

/** Call when the saved session is gone: nothing this page still has running may bring it back. */
export function forgetOgIdSession() {
  over = true;
}

/**
 * Only a clear "no" from the hub may end a session. A busy or failing hub (429, 5xx) is turned
 * into a network failure, which the library retries and which keeps the saved session.
 */
export async function ogIdFetch(input, init) {
  const res = await fetch(input, init);
  if (String(input?.url ?? input).includes('grant_type=refresh_token') && (res.status === 429 || res.status >= 500)) {
    throw new TypeError('OG-ID is busy');
  }
  return res;
}

/** The hub sign-in client for this site: persistent, self-refreshing, under the existing key. */
export function getOgIdClient() {
  if (!clientPromise) {
    clientPromise = import(AUTH_LIBRARY).then(({ GoTrueClient }) => ({
      auth: new GoTrueClient({
        url: `${OG_ID_SUPABASE_URL}/auth/v1`,
        headers: { apikey: OG_ID_ANON_KEY, Authorization: `Bearer ${OG_ID_ANON_KEY}` },
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        flowType: 'pkce',
        storageKey: OG_ID_STORAGE_KEY,
        storage: SESSION_STORE,
        fetch: ogIdFetch
      })
    })).catch((err) => {
      clientPromise = null; // a failed load can be tried again later
      throw err;
    });
  }
  return clientPromise;
}

/** Who a session belongs to, as OG-ID has it, or null. Never touches the saved session. */
export async function fetchOgIdUser(token, signal) {
  try {
    const res = await fetch(`${OG_ID_SUPABASE_URL}/auth/v1/user`, { headers: { apikey: OG_ID_ANON_KEY, Authorization: `Bearer ${token}` }, signal });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** The session saved in this browser, or null. This is what "signed in" means on this site. */
export function readStoredOgIdSession() {
  try {
    const s = JSON.parse(window.localStorage.getItem(OG_ID_STORAGE_KEY) || 'null');
    if (!s || typeof s.access_token !== 'string' || !s.access_token) return null;
    over = false; // saved by a new sign-in
    return s;
  } catch {
    return null;
  }
}

/**
 * Signs out of this app only, at once: the saved session is gone before anything is awaited.
 * Then the hub is told to end this one session (scope=local); other Oilgate apps stay signed in.
 */
export function endOgIdSession() {
  const token = readStoredOgIdSession()?.access_token || '';
  forgetOgIdSession();
  try {
    window.localStorage.removeItem(OG_ID_STORAGE_KEY);
    window.localStorage.setItem(CHOOSE_KEY, '1'); // the next sign-in asks which account to use
  } catch { /* storage blocked */ }
  const told = token
    ? fetch(`${OG_ID_SUPABASE_URL}/auth/v1/logout?scope=local`, {
        method: 'POST',
        headers: { apikey: OG_ID_ANON_KEY, Authorization: `Bearer ${token}` },
        keepalive: true
      }).catch(() => null)
    : Promise.resolve(null);
  // The library's own copy (a refresh may be running) and this app's other tabs.
  const local = clientPromise
    ? clientPromise.then((client) => client.auth.signOut({ scope: 'local' })).catch(() => null)
    : Promise.resolve(null);
  return Promise.all([told, local]).then(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Kit: state + PKCE one-time ticket sign-in
// ---------------------------------------------------------------------------------------------

function base64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 32 random bytes from crypto.getRandomValues, base64url (43 characters). */
export function ogIdRandom() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

export async function ogIdChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function sameString(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True inside an iframe (or when the browser will not say). */
export function isOgIdFramed() {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/**
 * The window a sign-in should navigate: this window at top level; the outer window when every
 * window above is this same site (same tab, shared sessionStorage); null inside another site's
 * frame, where only a new tab can sign in (this site never opens a popup).
 */
export function ogIdSignInWindow() {
  if (!isOgIdFramed()) return window;
  try {
    let outer = window;
    while (outer !== outer.parent) {
      outer = outer.parent;
      if (outer.location.origin !== window.location.origin) return null;
    }
    if (outer !== window) return outer;
  } catch {
    // The outer window is another site.
  }
  return null;
}

/** A same-site path ("/x?y#z"), never another site and never the callback. Anything odd is "/". */
export function safeOgIdDest(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  try {
    const url = new URL(value, 'https://app.invalid');
    if (url.origin !== 'https://app.invalid' || url.pathname.startsWith('//') || isCallbackPath(url.pathname)) return '/';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
}

function isCallbackPath(pathname) {
  return pathname === OG_ID_CALLBACK_PATH || pathname === `${OG_ID_CALLBACK_PATH}.html` || pathname === `${OG_ID_CALLBACK_PATH}/`;
}

// The only address details that go along to a sign-in: known booking details, never what a payment,
// a photo ID check or an old sign-in link put there.
const DEST_DETAILS = [
  'g', 'mode', 'unit', 'stay', 'property', 'checkin_date', 'checkin', 'arrival', 'checkout_date', 'checkout',
  'departure', 'guests', 'adults', 'reservation', 'lodgify_reservation_id', 'channel', 'ref', 'referral',
  'didit_return', 'booking_ref'
];

/** The page the guest is on now, as a safe same-site path with only its known booking details. */
export function currentOgIdDest() {
  const { pathname, search, hash } = window.location;
  const kept = new URLSearchParams();
  const now = new URLSearchParams(search);
  for (const name of DEST_DETAILS) {
    const value = now.get(name);
    if (value && (name === 'g' || /^[\w.-]{1,80}$/.test(value))) kept.set(name, value);
  }
  const query = kept.toString();
  return safeOgIdDest(`${pathname}${query ? `?${query}` : ''}${/^#[\w-]+$/.test(hash) ? hash : ''}`);
}

/** The saved sign-in, once: reading it always erases it. Null when there is none or it is too old. */
function takePending() {
  try {
    const raw = window.sessionStorage.getItem(PENDING_KEY);
    window.sessionStorage.removeItem(PENDING_KEY);
    const p = JSON.parse(raw || 'null');
    if (typeof p?.state !== 'string' || typeof p?.verifier !== 'string' || typeof p?.at !== 'number') return null;
    return Date.now() - p.at > PENDING_MAX_AGE_MS ? null : p;
  } catch {
    return null;
  }
}

/** Erases the saved sign-in and answers the safe page it wanted. Also for a sign-in that was given up. */
export function takePendingOgIdDest() {
  return safeOgIdDest(takePending()?.dest ?? '/');
}

/** The same page without a guest's sealed link, which never goes to another tab. */
function withoutGuestLink(dest) {
  const url = new URL(dest, 'https://app.invalid');
  url.searchParams.delete('g');
  return `${url.pathname}${url.search}${url.hash}`;
}

/** True from Sign Out until the next finished sign-in in this browser. */
function signedOutHere() {
  try { return window.localStorage.getItem(CHOOSE_KEY) === '1'; } catch { return false; }
}

/** Builds the OG-ID sign-in address and saves the one-use state, verifier and wanted page. */
export async function ogIdSignInUrl(options) {
  const state = ogIdRandom();
  const verifier = ogIdRandom() + ogIdRandom();
  const pending = {
    state,
    verifier,
    app: options.app,
    dest: safeOgIdDest(options.returnPath ?? currentOgIdDest()),
    at: Date.now()
  };
  window.sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  const url = new URL('/sso/start', options.origin ?? OG_ID_ORIGIN);
  url.searchParams.set('app', options.app);
  url.searchParams.set('return_to', `${window.location.origin}${OG_ID_CALLBACK_PATH}`);
  url.searchParams.set('challenge', await ogIdChallenge(verifier));
  url.searchParams.set('state', state);
  const prompt = options.prompt ?? (signedOutHere() ? 'select' : '');
  if (prompt) url.searchParams.set('prompt', prompt);
  return url.toString();
}

/**
 * Sends the guest to OG-ID in this same window (the top one when framed by this same site).
 * Resolves { status: "redirecting" }, or { status: "framed" } inside another site's frame.
 */
export function startOgIdSignIn(options) {
  const target = ogIdSignInWindow();
  if (!target) return Promise.resolve({ status: 'framed' });
  return ogIdSignInUrl(options).then((url) => {
    target.location.assign(url);
    return { status: 'redirecting' };
  });
}

/** Trades code + verifier for a one-time token hash; waits and retries while another app finishes. */
async function redeemCode(code, verifier, options = {}) {
  const doFetch = options.fetchImpl ?? fetch;
  const base = options.functionUrl ?? OG_ID_FUNCTION_URL;
  for (let attempt = 0; attempt <= BUSY_RETRIES; attempt++) {
    const res = await doFetch(`${base}/ticket/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, verifier }),
      credentials: 'omit'
    }).catch(() => null);
    const body = res ? await res.json().catch(() => null) : null;
    if (res?.ok && typeof body?.token_hash === 'string') return body.token_hash;
    if (res?.status === 409 && body?.error === 'retry') await sleep(options.busyWaitMs ?? BUSY_WAIT_MS);
    else return null;
  }
  return null;
}

let captured;
let finishing = null;

/**
 * Call first thing on the callback page. On /ogid-callback it takes ogid_code and state out of
 * the address bar at once (the address keeps only the callback path). True when this load is a
 * return from OG-ID. Safe to call more than once.
 */
export function captureOgIdReturn() {
  if (captured !== undefined) return captured !== null;
  captured = null;
  if (typeof window === 'undefined' || !isCallbackPath(window.location.pathname)) return false;
  const fields = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  captured = { code: fields.get('ogid_code') ?? '', state: fields.get('state') ?? '' };
  try {
    window.history.replaceState(window.history.state, '', window.location.pathname);
  } catch {
    // The fragment never reaches a server either way.
  }
  return true;
}

/**
 * Finishes a return from OG-ID. Every call on the same page load gets the same promise, so the
 * code is never spent twice. Answers { status, dest }: dest is the safe page to go to next.
 */
export function finishOgIdSignIn(client, options = {}) {
  if (!finishing) finishing = runFinish(client, options);
  return finishing;
}

async function runFinish(client, options) {
  if (!captureOgIdReturn() || !captured) return { status: 'none', dest: '/' };
  const { code, state } = captured;
  const pending = takePending(); // one use, whatever happens next
  const dest = safeOgIdDest(pending?.dest ?? '/');
  // No verifier in this tab (a replayed or foreign return): refuse. Nothing is redeemed.
  if (!pending) return { status: 'error', reason: 'state_mismatch', dest };
  if (!code || !state || !sameString(state, pending.state)) return { status: 'error', reason: 'state_mismatch', dest };
  const tokenHash = await redeemCode(code, pending.verifier, options);
  if (!tokenHash) return { status: 'error', reason: 'redeem_failed', dest };
  const { error } = await client.auth.verifyOtp({ token_hash: tokenHash, type: 'email' }).catch((err) => ({ error: err }));
  if (!error) {
    try {
      window.sessionStorage.removeItem(RESTART_KEY);
      window.localStorage.removeItem(CHOOSE_KEY);
    } catch {
      // Storage blocked.
    }
    return { status: 'signed_in', dest };
  }
  // A newer sign-in replaced this one-time link. Start once more and ask which account to use.
  let restarted = false;
  try {
    restarted = window.sessionStorage.getItem(RESTART_KEY) === '1';
    if (!restarted) window.sessionStorage.setItem(RESTART_KEY, '1');
  } catch {
    restarted = true;
  }
  if (!restarted && !isOgIdFramed()) {
    await startOgIdSignIn({ app: pending.app, returnPath: dest, origin: options.origin, prompt: 'select' });
    return { status: 'restarting', dest };
  }
  return { status: 'error', reason: 'verify_failed', dest };
}

/** Test hook: forget what this page load captured. */
export function resetOgIdKitForTests() {
  captured = undefined;
  finishing = null;
}

// ---------------------------------------------------------------------------------------------
// The OG-ID login card (same structure, sizes and wording as og-id-login-card.tsx)
// ---------------------------------------------------------------------------------------------

export const OG_ID_BRAND_ORIGIN = 'https://oilgateai.com';
export const OG_ID_PRIVACY_URL = 'https://oilgateai.com/privacy';
export const OG_ID_TERMS_URL = 'https://oilgateai.com/terms';
const SYSTEM_SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

/** Parent company marks (oilgate-ai public/brand/sites.json). "dark" files are for dark cards. */
const PARENT_LOGOS = {
  crew: { name: 'Oilgate Crew', light: '/brand/logos/crew-mark.png', dark: '/brand/logos/crew-mark-dark.png' },
  ai: { name: 'Oilgate AI', light: '/brand/logos/ai-mark.png', dark: '/brand/logos/ai-mark.png' },
  realty: { name: 'Oilgate Realty', light: '/brand/logos/realty-mark.png', dark: '/brand/logos/realty-mark-dark.png' },
  vr: { name: 'Oilgate Vacation Rentals', light: '/brand/logos/vr-mark.png', dark: '/brand/logos/vr-mark-dark.png' }
};

/** Oilgate Vacation Rentals theme: ivory page, white card, gold primary, navy ink (DESIGN.md). */
export const OG_ID_THEME = {
  key: 'ovr',
  appName: 'Oilgate Vacation Rentals',
  logo: { src: '/assets/icon-512.png', alt: '' },
  name: { family: "'Cormorant Garamond', Georgia, 'Times New Roman', serif", weight: 600, size: 30 },
  parents: ['crew', 'vr', 'realty'],
  pageBg: '#f7f4ee',
  cardBg: '#ffffff',
  border: '#ddd6ca',
  ink: '#17202b',
  muted: '#535c67',
  primary: '#FEA802',
  primaryInk: '#012342',
  focus: '#012342',
  secondBg: '#ffffff',
  secondBorder: '#b8ae9f',
  buttonRadius: '8px',
  shadow: '0 12px 32px rgba(1,35,66,.08)'
};

export const OG_ID_CARD_CSS = `
.ogl-page{box-sizing:border-box;min-height:100dvh;width:100%;max-width:100%;display:flex;flex-direction:column;align-items:center;padding:12px 16px;background:var(--ogl-page);color:var(--ogl-ink);font-family:${SYSTEM_SANS};-webkit-font-smoothing:antialiased;overflow-x:hidden;overflow-y:auto;-webkit-overflow-scrolling:touch;touch-action:manipulation}
.ogl-page[data-inline]{min-height:0;width:auto;padding:0;background:transparent;overflow:visible}
.ogl-page *,.ogl-page *::before,.ogl-page *::after{box-sizing:border-box}
.ogl-card{width:400px;max-width:100%;min-width:0;margin:auto 0;padding:24px 24px 18px;background:var(--ogl-card);border:1px solid var(--ogl-border);border-radius:var(--ogl-card-radius);box-shadow:var(--ogl-shadow);text-align:center;color:var(--ogl-ink);overflow:visible}
@media (max-width:360px){.ogl-card{padding-left:18px;padding-right:18px}}
.ogl-logo{height:112px;display:flex;align-items:center;justify-content:center}
.ogl-logo img{display:block;max-height:112px;max-width:100%;width:auto;height:auto}
.ogl-name{margin:14px 0 0;min-height:36px;display:flex;align-items:center;justify-content:center;font-family:var(--ogl-name-font);font-weight:var(--ogl-name-weight);font-size:var(--ogl-name-size);line-height:1.2;letter-spacing:-0.01em;color:var(--ogl-ink);overflow-wrap:anywhere}
.ogl-name img{display:block;max-width:100%;height:auto;max-height:38px}
.ogl-notices{margin-top:14px;display:grid;gap:8px;text-align:left}
.ogl-notice{border:1px solid var(--ogl-border);border-radius:12px;padding:10px 12px;font-size:0.875rem;line-height:1.4;color:var(--ogl-ink);background:transparent;overflow-wrap:anywhere}
.ogl-notice--error{border-color:#D64545;background:rgba(214,69,69,.10)}
.ogl-notice--warn{border-color:#C98A14;background:rgba(201,138,20,.10)}
.ogl-notice p{margin:0}
.ogl-notice a{color:inherit}
.ogl-actions{margin-top:20px;display:grid;gap:12px}
.ogl-actions--secondary{margin-top:0}
.ogl-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:48px;height:auto;padding:10px 18px;border-radius:var(--ogl-btn-radius);font:600 1rem/1.25 ${SYSTEM_SANS};cursor:pointer;text-decoration:none;white-space:normal;text-align:center;transition:filter .12s ease,background-color .12s ease}
.ogl-btn--primary{background:var(--ogl-primary);color:var(--ogl-primary-ink);border:1px solid var(--ogl-primary)}
.ogl-btn--second{background:var(--ogl-second-bg);color:var(--ogl-ink);border:1px solid var(--ogl-second-border)}
.ogl-btn:hover:not(:disabled){filter:brightness(1.08)}
.ogl-btn--second:hover:not(:disabled){filter:brightness(.97)}
.ogl-btn:disabled{opacity:.72;cursor:not-allowed}
.ogl-btn svg{flex:none}
.ogl-footer{margin-top:20px;padding-top:16px;border-top:1px solid var(--ogl-border)}
.ogl-footer-brand{display:inline-flex;align-items:center;justify-content:center;gap:8px;font-weight:700;font-size:1rem;line-height:1.35;color:var(--ogl-ink)}
.ogl-footer-links{margin:8px 0 0;font-size:0.8125rem;line-height:1.5;color:var(--ogl-muted)}
.ogl-footer-links a{color:var(--ogl-muted);text-decoration:underline;text-underline-offset:2px;display:inline-block;padding:2px 4px;border-radius:4px}
.ogl-footer-links a:hover{color:var(--ogl-ink)}
.ogl-install{margin-top:12px;display:flex;justify-content:center}
.ogl-parents{margin-top:10px;padding-top:10px;border-top:1px solid var(--ogl-border);display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:10px}
.ogl-parent-img{display:block;height:22px;width:auto;max-width:104px;object-fit:contain;flex:0 1 auto}
.ogl-parent-x{color:#C9A227;font:600 0.6875rem/1 ${SYSTEM_SANS};user-select:none;flex:none}
.ogl-page :focus-visible{outline:3px solid var(--ogl-focus);outline-offset:2px}
.ogl-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media (max-height:700px){.ogl-card{padding:14px 20px 12px}.ogl-logo{height:72px!important}.ogl-logo img{max-height:72px!important}.ogl-name{margin:8px 0 0!important;min-height:28px!important;line-height:1.2!important;font-size:1.5rem!important}.ogl-actions{margin-top:14px;gap:10px}.ogl-actions--secondary{margin-top:0}.ogl-btn{min-height:42px!important;padding:8px 14px}.ogl-install{margin-top:10px}.ogl-footer{margin-top:14px;padding-top:12px}.ogl-footer-links{margin:6px 0 0}.ogl-parents{margin-top:8px;padding-top:8px}}
@media (max-height:580px){.ogl-card{padding:12px 18px 10px}.ogl-logo{height:56px!important}.ogl-logo img{max-height:56px!important}.ogl-name{margin:6px 0 0!important;min-height:24px!important;font-size:1.375rem!important}.ogl-actions{margin-top:10px;gap:8px}.ogl-actions--secondary{margin-top:0}.ogl-btn{min-height:40px!important;padding:8px 14px}.ogl-install{margin-top:8px}.ogl-footer{margin-top:10px;padding-top:10px}}
@media (prefers-reduced-motion:reduce){.ogl-page *{transition:none!important;animation:none!important}}
`;

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** TEMPORARY OG-ID logo (a fingerprint), the same paths as the canonical card. */
export function ogIdLogoSvg(size = 18, color = 'currentColor') {
  return `<svg width="${Number(size)}" height="${Number(size)}" viewBox="0 0 24 24" fill="none" stroke="${esc(color)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" class="ogl-logo-svg">`
    + '<path d="M6.3 5.7A8 8 0 0 1 20 12v1.5"/><path d="M4 12a8 8 0 0 1 1-3.9"/><path d="M4.3 16A8 8 0 0 1 4 14"/>'
    + '<path d="M8 12a4 4 0 0 1 8 0v1c0 2.2-.6 4.3-1.6 6"/><path d="M8 15.5c0 1.6-.4 3.1-1.1 4.4"/>'
    + '<path d="M12 12v1.5c0 3-.9 5.7-2.4 8"/><path d="M19.6 17c-.3 1.2-.7 2.4-1.2 3.4"/></svg>';
}

function themeStyle(t) {
  const vars = {
    '--ogl-page': t.pageBg,
    '--ogl-card': t.cardBg,
    '--ogl-border': t.border,
    '--ogl-ink': t.ink,
    '--ogl-muted': t.muted,
    '--ogl-primary': t.primary,
    '--ogl-primary-ink': t.primaryInk,
    '--ogl-second-bg': t.secondBg,
    '--ogl-second-border': t.secondBorder,
    '--ogl-btn-radius': t.buttonRadius,
    '--ogl-card-radius': t.cardRadius ?? '20px',
    '--ogl-shadow': t.shadow ?? 'none',
    '--ogl-focus': t.focus ?? t.primary,
    '--ogl-name-font': t.name?.family ?? SYSTEM_SANS,
    '--ogl-name-weight': String(t.name?.weight ?? 700),
    '--ogl-name-size': `${(t.name?.size ?? 28) / 16}rem`
  };
  return Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(';');
}

function renderNotices(notices) {
  if (!notices || !notices.length) return '';
  return `<div class="ogl-notices">${notices.map((n) => {
    const tone = n.tone === 'error' || n.tone === 'warn' ? n.tone : 'info';
    const role = tone === 'error' ? 'alert' : 'status';
    const link = n.link ? ` <a href="${esc(n.link.href)}" target="_blank" rel="noopener noreferrer">${esc(n.link.label)}</a>` : '';
    return `<div class="ogl-notice${tone === 'info' ? '' : ` ogl-notice--${tone}`}" role="${role}"><p>${esc(n.text)}${link}</p></div>`;
  }).join('')}</div>`;
}

function parentRow(theme) {
  const keys = [...new Set(theme.parents ?? [])].filter((k) => k in PARENT_LOGOS).slice(0, 3);
  if (!keys.length) return '';
  const file = theme.dark ? 'dark' : 'light';
  return `<div class="ogl-parents" data-testid="ogl-parents" role="list" aria-label="Oilgate family">${keys.map((k, i) =>
    `${i ? '<span class="ogl-parent-x" aria-hidden="true">\u00D7</span>' : ''}<img class="ogl-parent-img" role="listitem" src="${OG_ID_BRAND_ORIGIN}${PARENT_LOGOS[k][file]}" alt="${esc(PARENT_LOGOS[k].name)}" height="22">`
  ).join('')}</div>`;
}

/**
 * The card's HTML: logo, name, notices, the one button "Continue With OG-ID", Install App, then
 * the OG-ID footer with the parent companies. Google and the emailed code live on OG-ID itself.
 */
export function ogIdLoginCardHtml({ theme = OG_ID_THEME, notices = [], busy = false, inline = false, install = true } = {}) {
  // Inside another page (account, dialog) the card is a section with an h2; alone it is the page.
  const heading = inline ? 'h2' : 'h1';
  const card = inline ? 'section' : 'main';
  return `<div class="ogl-page" data-theme="${esc(theme.key)}"${inline ? ' data-inline=""' : ''} data-testid="og-id-login" style="${esc(themeStyle(theme))}">
<${card} class="ogl-card"${inline ? ' aria-label="Sign in"' : ''}>
<div class="ogl-logo" data-zone="logo"><img src="${esc(theme.logo.src)}" alt="${esc(theme.logo.alt)}" height="112"></div>
<${heading} class="ogl-name" data-zone="name">${esc(theme.appName)}</${heading}>
${renderNotices(notices)}
<div class="ogl-actions"${busy ? ' aria-busy="true"' : ''}>
<button type="button" class="ogl-btn ogl-btn--primary" data-testid="ogl-ogid"${busy ? ' disabled' : ''}>${ogIdLogoSvg(18)}Continue With OG-ID</button>
</div>
${install ? `<div class="ogl-install"><button type="button" class="ogi-btn" data-testid="og-id-install-btn">${installIconSvg()}<span>Install App</span></button></div>` : ''}
<footer class="ogl-footer">
<div class="ogl-footer-brand">${ogIdLogoSvg(22, theme.footerLogo ?? theme.primary)}<span>OG-ID</span></div>
<p class="ogl-footer-links"><a href="${OG_ID_PRIVACY_URL}">Privacy</a> \u00B7 <a href="${OG_ID_TERMS_URL}">Terms</a></p>
${parentRow(theme)}
</footer>
</${card}>
</div>`;
}

function ensureCardCss() {
  if (document.getElementById('ogl-login-card')) return;
  const style = document.createElement('style');
  style.id = 'ogl-login-card';
  style.textContent = OG_ID_CARD_CSS + OG_ID_INSTALL_CSS;
  document.head.appendChild(style);
}

const DID_NOT_FINISH = { tone: 'error', text: 'OG-ID sign-in did not finish. Try again.' };

/**
 * Renders the working card into `container`. `returnPath` is where the person lands afterwards
 * (inside this site only). Right before leaving, a cancelable "ogid:leaving" event lets the page
 * save its work: a listener may change detail.returnPath, or call preventDefault() with
 * detail.reason to keep the person here (a payment is being confirmed).
 */
export function mountOgIdLoginCard(container, { returnPath, inline = false, busy = false, notices = [], theme = OG_ID_THEME, onInstall } = {}) {
  ensureCardCss();
  const dest = safeOgIdDest(returnPath ?? currentOgIdDest());
  const view = { busy, notices: [...notices] };

  const render = () => {
    container.innerHTML = ogIdLoginCardHtml({ theme, notices: view.notices, busy: view.busy, inline, install: !isInstalledApp() });
    container.querySelector('[data-testid="ogl-ogid"]')?.addEventListener('click', onOgId);
    container.querySelector('[data-testid="og-id-install-btn"]')?.addEventListener('click', (e) => {
      onInstall?.();
      triggerOgIdInstall({ appName: theme.appName, returnFocus: e.currentTarget });
    });
    // A parent logo that does not load takes its separator with it.
    container.querySelectorAll('.ogl-parent-img').forEach((img) => img.addEventListener('error', () => {
      const x = img.previousElementSibling ?? img.nextElementSibling;
      if (x?.classList.contains('ogl-parent-x')) x.remove();
      img.remove();
    }));
  };
  const update = (patch) => { Object.assign(view, patch); render(); };
  // The guest is still here: the page drops what it kept for the return.
  const stayed = (notice) => {
    window.dispatchEvent(new CustomEvent('ogid:stayed'));
    update({ busy: false, notices: [notice] });
  };

  // Straight from the click, no await first (same rule as the kit).
  function onOgId() {
    if (view.busy) return;
    const leaving = new CustomEvent('ogid:leaving', { cancelable: true, detail: { returnPath: dest, reason: '' } });
    if (!window.dispatchEvent(leaving)) {
      update({ notices: [{ tone: 'warn', text: leaving.detail.reason || 'Finish what is on this page first.' }] });
      return;
    }
    const target = safeOgIdDest(leaving.detail.returnPath);
    update({ busy: true, notices: [] });
    startOgIdSignIn({ app: OG_ID_APP, returnPath: target }).then((res) => {
      if (res.status === 'redirecting') return;
      stayed({
        tone: 'error',
        text: "Sign-in can't open inside this frame.",
        link: { href: `${window.location.origin}${withoutGuestLink(target)}`, label: 'Open In A New Tab' }
      });
    }, () => stayed(DID_NOT_FINISH));
  }

  // Back from OG-ID without signing in: the page can come back exactly as it was left.
  window.addEventListener('pageshow', (e) => { if (e.persisted && view.busy && container.isConnected) update({ busy: false }); });

  render();
}
