// Oilgate ID — Canonical OG-ID PKCE Adapter & 27px Account Circle
// Delegates authentication and account settings to canonical Oilgate ID
// (https://id.oilgateai.com, maintained in oilgate-ai) via PKCE authorization code flow,
// and loads guest profile / saved cards / stays from Oilgate Realty Supabase.

export const OG_ID_ORIGIN = 'https://id.oilgateai.com';
export const OG_ID_FUNCTION_URL = 'https://qapbcjvcslablonfpuyd.supabase.co/functions/v1/oilgate-id';
export const OG_ID_CALLBACK_PATH = '/ogid-callback';
export const OG_ID_APP_SLUG = 'vacation-rentals';

const OGID_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';
const GUEST_PROFILE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-profile';

const PENDING_KEY = 'ogid:pending';
const SESSION_KEY = 'ogid:ovr:tab-session:v2';
const PENDING_MAX_AGE_MS = 15 * 60 * 1000;
const BUSY_RETRIES = 14;
const BUSY_WAIT_MS = 2500;

const PROP_NAMES = {
  '603326': 'Oakdale / Unit 1',
  '603323': 'Oakdale / Unit 2',
  '728474': 'Oilgate at Parkgate'
};

const BLANK_AVATAR_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true">' +
  '<circle cx="12" cy="8.5" r="4.2" fill="#000000"/>' +
  '<path d="M4.5 20.5c0-4.1 3.4-6.8 7.5-6.8s7.5 2.7 7.5 6.8" fill="#000000"/>' +
  '</svg>';

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function initialsOf(name, email) {
  const clean = String(name || '').replace(/[^\p{L}\s]/gu, '').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  const e = String(email || '').trim();
  return e ? e[0].toUpperCase() : 'OG';
}

function base64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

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

export function safeOgIdDest(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  try {
    const url = new URL(value, 'https://app.invalid');
    const cleanPath = url.pathname.replace(/\/+$/, '') || '/';
    if (url.origin !== 'https://app.invalid' || url.pathname.startsWith('//') || cleanPath === OG_ID_CALLBACK_PATH) return '/';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
}

function currentDest() {
  if (typeof window === 'undefined') return '/';
  return safeOgIdDest(`${window.location.pathname}${window.location.search}${window.location.hash}`);
}

export function ogIdAccountUrl(app = OG_ID_APP_SLUG, origin = OG_ID_ORIGIN) {
  const url = new URL('/account', origin);
  url.searchParams.set('app', app);
  if (typeof window !== 'undefined') url.searchParams.set('return_to', `${window.location.origin}${currentDest()}`);
  return url.toString();
}

export function ogIdSignOutUrl(app = OG_ID_APP_SLUG, origin = OG_ID_ORIGIN) {
  const url = new URL('/sso/signout', origin);
  url.searchParams.set('app', app);
  if (typeof window !== 'undefined') url.searchParams.set('return_to', `${window.location.origin}/`);
  return url.toString();
}

function purgeLegacyLocalStorage() {
  try {
    window.localStorage?.removeItem('ogid:ovr:session:v1');
  } catch { /* ignore */ }
}

function readPending() {
  try {
    const raw = window.sessionStorage?.getItem(PENDING_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (typeof p?.state !== 'string' || typeof p?.verifier !== 'string' || typeof p?.at !== 'number') return null;
    if (Date.now() - p.at > PENDING_MAX_AGE_MS) return null;
    return p;
  } catch {
    return null;
  }
}

function takePending() {
  const p = readPending();
  try { window.sessionStorage?.removeItem(PENDING_KEY); } catch { /* ignore */ }
  return p;
}

function readTabSession() {
  try {
    const raw = window.sessionStorage?.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.access_token) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.expires_at && parsed.expires_at <= nowSec) {
      window.sessionStorage?.removeItem(SESSION_KEY);
      return null;
    }
    return {
      access_token: String(parsed.access_token),
      expires_at: Number(parsed.expires_at || 0) || null,
      user: parsed.user || null
    };
  } catch {
    return null;
  }
}

function writeTabSession(session) {
  try {
    if (session?.access_token) {
      // Persist only short-lived access token + user metadata in tab-scoped sessionStorage (never long-lived refresh credentials or localStorage).
      window.sessionStorage?.setItem(SESSION_KEY, JSON.stringify({
        access_token: session.access_token,
        expires_at: session.expires_at || null,
        user: session.user || null
      }));
    } else {
      window.sessionStorage?.removeItem(SESSION_KEY);
    }
  } catch { /* ignore */ }
}

function ogIdSignInWindow() {
  if (typeof window === 'undefined') return null;
  try {
    if (window.self === window.top) return window;
    let outer = window;
    while (outer !== outer.parent) {
      outer = outer.parent;
      if (outer.location.origin !== window.location.origin) return null;
    }
    return outer;
  } catch {
    return null;
  }
}

export async function buildOgIdSignInUrl(options = {}) {
  const app = options.app || OG_ID_APP_SLUG;
  const origin = options.origin || OG_ID_ORIGIN;
  const stateVal = ogIdRandom();
  const verifier = ogIdRandom() + ogIdRandom();
  const pending = {
    state: stateVal,
    verifier,
    app,
    dest: safeOgIdDest(options.returnPath ?? currentDest()),
    at: Date.now()
  };
  try { window.sessionStorage?.setItem(PENDING_KEY, JSON.stringify(pending)); } catch { /* ignore */ }
  const url = new URL('/sso/start', origin);
  url.searchParams.set('app', app);
  url.searchParams.set('return_to', `${window.location.origin}${OG_ID_CALLBACK_PATH}`);
  url.searchParams.set('challenge', await ogIdChallenge(verifier));
  url.searchParams.set('state', stateVal);
  if (options.prompt) url.searchParams.set('prompt', options.prompt);
  return { url: url.toString(), pending };
}

export async function startOgIdSignIn(options = {}) {
  const { url } = await buildOgIdSignInUrl(options);
  const target = ogIdSignInWindow() || window;
  target.location.assign(url);
  return { status: 'redirecting', url };
}

let captured = undefined;
let finishing = null;

export function captureOgIdReturn() {
  if (captured !== undefined) return captured !== null;
  captured = null;
  if (typeof window === 'undefined') return false;
  const cleanPath = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
  if (cleanPath !== OG_ID_CALLBACK_PATH) return false;
  const fields = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
  const code = fields.get('ogid_code') || '';
  const stateVal = fields.get('state') || '';
  if (!code && !stateVal) return false;
  captured = { code, state: stateVal };
  try { window.history.replaceState(window.history.state, '', OG_ID_CALLBACK_PATH); } catch { /* ignore */ }
  return true;
}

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
    if (res?.status === 409 && body?.error === 'retry') await sleep(BUSY_WAIT_MS);
    else return null;
  }
  return null;
}

async function verifyTokenHash(tokenHash, options = {}) {
  const doFetch = options.fetchImpl ?? fetch;
  const res = await doFetch(`${OGID_URL}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'apikey': OGID_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token_hash: tokenHash, type: 'email' })
  }).catch(() => null);
  if (!res?.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data?.access_token) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    access_token: String(data.access_token),
    expires_at: Number(data.expires_at || 0) || (nowSec + Number(data.expires_in || 3600)),
    user: data.user || null
  };
}

export function finishOgIdSignIn(options = {}) {
  if (!finishing) finishing = runFinish(options);
  return finishing;
}

async function runFinish(options = {}) {
  if (!captureOgIdReturn() || !captured) return { status: 'none' };
  const { code, state: returnedState } = captured;
  const pending = readPending();
  if (!pending || !code || !returnedState || !sameString(returnedState, pending.state)) {
    takePending();
    return { status: 'error', reason: 'state_mismatch', dest: safeOgIdDest(pending?.dest) };
  }
  const tokenHash = await redeemCode(code, pending.verifier, options);
  takePending();
  if (!tokenHash) return { status: 'error', reason: 'redeem_failed', dest: pending.dest };
  const session = await verifyTokenHash(tokenHash, options);
  if (!session) return { status: 'error', reason: 'verify_failed', dest: pending.dest };
  state.session = session;
  writeTabSession(session);
  return { status: 'signed_in', session, dest: pending.dest };
}

export function resetOgIdForTests() {
  captured = undefined;
  finishing = null;
  state.session = null;
  state.profile = null;
  state.savedCards = [];
  state.stays = [];
}

const listeners = new Set();
const state = { session: null, profile: null, savedCards: [], stays: [] };

function getState() {
  return {
    signedIn: Boolean(state.session?.access_token),
    user: state.session?.user || null,
    profile: state.profile,
    savedCards: state.savedCards,
    stays: state.stays
  };
}

function getSession() {
  if (!state.session?.access_token) return null;
  return {
    user: state.session.user || null,
    expires_at: state.session.expires_at || null
  };
}

function notify() {
  const snapshot = getState();
  listeners.forEach(fn => { try { fn(snapshot); } catch { /* ignore */ } });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('og-account:changed', { detail: snapshot }));
  }
}

async function getValidToken() {
  const s = state.session;
  if (!s?.access_token) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (s.expires_at && s.expires_at <= nowSec) {
    state.session = null;
    state.profile = null;
    state.savedCards = [];
    state.stays = [];
    writeTabSession(null);
    notify();
    return null;
  }
  return s.access_token;
}

async function loadGuestProfile() {
  const token = await getValidToken();
  if (!token) {
    state.profile = null;
    state.savedCards = [];
    state.stays = [];
    notify();
    return null;
  }
  try {
    const res = await fetch(GUEST_PROFILE_URL, { headers: { 'Authorization': `Bearer ${token}` } });
    if (res.ok) {
      const data = await res.json();
      state.profile = data.profile || null;
      state.savedCards = Array.isArray(data.savedCards) ? data.savedCards : [];
      state.stays = Array.isArray(data.stays) ? data.stays : [];
      notify();
      return data;
    }
  } catch { /* fallback to verified user metadata */ }
  const u = state.session?.user || {};
  const meta = u.user_metadata || {};
  state.profile = {
    ogidUserId: u.id || '',
    email: u.email || '',
    fullName: meta.full_name || meta.name || '',
    phone: u.phone || meta.phone || '',
    stripeCustomerId: null,
    avatarUrl: meta.avatar_url || null,
    avatarColor: meta.avatar_color || null
  };
  notify();
  return { profile: state.profile, savedCards: [], stays: [] };
}

function renderAvatarInner() {
  if (!state.session?.access_token) return BLANK_AVATAR_SVG;
  const p = state.profile;
  const u = state.session?.user;
  const name = p?.fullName || u?.user_metadata?.full_name || u?.user_metadata?.name || '';
  const email = p?.email || u?.email || '';
  return p?.avatarUrl ? `<img src="${esc(p.avatarUrl)}" alt="">` : `<span>${esc(initialsOf(name, email))}</span>`;
}

function signOut() {
  const token = state.session?.access_token;
  if (token) {
    fetch(`${OGID_URL}/auth/v1/logout`, {
      method: 'POST',
      headers: { 'apikey': OGID_ANON_KEY, 'Authorization': `Bearer ${token}` }
    }).catch(() => undefined);
  }
  state.session = null;
  state.profile = null;
  state.savedCards = [];
  state.stays = [];
  writeTabSession(null);
  purgeLegacyLocalStorage();
  notify();
}

function openAuthModal(mode = 'signin') {
  const prompt = mode === 'select' ? 'select' : undefined;
  return startOgIdSignIn({ app: OG_ID_APP_SLUG, prompt });
}

function mountAccountUi() {
  const topInner = document.querySelector('header.top .top-inner');
  const backdrop = document.createElement('div');
  backdrop.className = 'og-auth-backdrop';
  backdrop.hidden = true;
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.innerHTML = '<div class="og-auth-modal" data-og-modal-body></div>';
  document.body.appendChild(backdrop);

  const modalBody = backdrop.querySelector('[data-og-modal-body]');
  const closeModal = () => { backdrop.hidden = true; };

  let btn = null;
  let menu = null;
  let wrap = null;
  const closeMenu = () => {
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  };

  if (topInner && !topInner.querySelector('.og-acct-wrap')) {
    const nav = topInner.querySelector('nav');
    wrap = document.createElement('div');
    wrap.className = 'og-acct-wrap';
    wrap.innerHTML = `
      <button type="button" class="og-acct-btn og-account-btn" data-og-acct-btn aria-label="Sign in with Oilgate ID" aria-haspopup="menu" aria-expanded="false" title="Oilgate ID">
        ${BLANK_AVATAR_SVG}
      </button>
      <div class="og-acct-menu" data-og-acct-menu role="menu" aria-label="Oilgate ID menu" hidden></div>
    `;
    if (nav && nav.parentElement === topInner) {
      const group = document.createElement('div');
      group.className = 'top-right-group';
      topInner.insertBefore(group, nav);
      group.appendChild(nav);
      group.appendChild(wrap);
    } else {
      topInner.appendChild(wrap);
    }
    btn = wrap.querySelector('[data-og-acct-btn]');
    menu = wrap.querySelector('[data-og-acct-menu]');
  }

  const renderButton = () => {
    if (!btn) return;
    const signedIn = Boolean(state.session?.access_token);
    const p = state.profile;
    btn.innerHTML = renderAvatarInner();
    if (signedIn) {
      btn.style.background = p?.avatarUrl ? '#ffffff' : (p?.avatarColor || '#0f2537');
      btn.style.color = '#ffffff';
      btn.setAttribute('aria-label', `Oilgate ID: ${p?.fullName || p?.email || 'Account'}`);
      btn.title = p?.fullName || p?.email || 'Oilgate ID';
    } else {
      btn.style.background = '#ffffff';
      btn.style.color = '#000000';
      btn.setAttribute('aria-label', 'Sign in with Oilgate ID');
      btn.title = 'Oilgate ID';
    }
  };

  const renderMenu = () => {
    if (!menu) return;
    const p = state.profile || {};
    const displayName = p.fullName || 'Oilgate Member';
    const email = p.email || state.session?.user?.email || '';
    const bg = p.avatarColor || '#0f2537';
    const avatarLg = p.avatarUrl
      ? `<span class="og-acct-avatar-lg"><img src="${esc(p.avatarUrl)}" alt=""></span>`
      : `<span class="og-acct-avatar-lg" style="background:${esc(bg)}">${esc(initialsOf(displayName, email))}</span>`;
    const accountSettingsHref = esc(ogIdAccountUrl(OG_ID_APP_SLUG));
    menu.innerHTML = `
      <div class="og-acct-menu-head">
        ${avatarLg}
        <div>
          <div class="og-acct-name">${esc(displayName)}</div>
          <div class="og-acct-email">${esc(email)}</div>
        </div>
      </div>
      <a class="og-acct-item og-acct-item--primary" role="menuitem" href="/account.html"><span>My Account &amp; Stays</span><span aria-hidden="true">&rarr;</span></a>
      <a class="og-acct-item" role="menuitem" href="${accountSettingsHref}"><span>Account Settings (OG-ID)</span></a>
      <button type="button" class="og-acct-item" role="menuitem" data-og-action="profile"><span>Profile &amp; Phone</span></button>
      <button type="button" class="og-acct-item" role="menuitem" data-og-action="cards"><span>Saved Cards</span><span>${state.savedCards.length || ''}</span></button>
      <button type="button" class="og-acct-item" role="menuitem" data-og-action="stays"><span>My Stays</span><span>${state.stays.length || ''}</span></button>
      <button type="button" class="og-acct-item og-acct-item--danger" role="menuitem" data-og-action="signout"><span>Sign Out</span></button>
    `;
  };

  const openPanelModal = (panel) => {
    closeMenu();
    const p = state.profile || {};
    if (panel === 'profile') {
      modalBody.innerHTML = `
        <div class="og-auth-head"><h2 class="og-auth-title">Profile &amp; Phone</h2><button type="button" class="og-auth-close" data-og-close aria-label="Close">&times;</button></div>
        <p class="og-auth-sub">Saved to your Oilgate ID and auto-filled at direct checkout.</p>
        <form data-og-profile-form>
          <div class="og-auth-field"><label for="og-p-name">Full name</label><input id="og-p-name" name="fullName" type="text" value="${esc(p.fullName || '')}" required></div>
          <div class="og-auth-field"><label for="og-p-email">Email</label><input id="og-p-email" type="email" value="${esc(p.email || '')}" disabled></div>
          <div class="og-auth-field"><label for="og-p-phone">Mobile phone</label><input id="og-p-phone" name="phone" type="tel" value="${esc(p.phone || '')}" placeholder="(330) 555-0142"></div>
          <button type="submit" class="og-auth-submit">Save Profile</button>
        </form>
        <div class="og-auth-msg" data-og-prof-msg role="status" aria-live="polite"></div>
      `;
      modalBody.querySelector('[data-og-close]')?.addEventListener('click', closeModal);
      const pForm = modalBody.querySelector('[data-og-profile-form]');
      const pMsg = modalBody.querySelector('[data-og-prof-msg]');
      pForm?.addEventListener('submit', async e => {
        e.preventDefault();
        const token = await getValidToken();
        if (!token) return openAuthModal('signin');
        const fd = new FormData(pForm);
        pMsg.className = 'og-auth-msg';
        pMsg.textContent = 'Saving...';
        try {
          const res = await fetch(GUEST_PROFILE_URL, {
            method: 'PATCH',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fullName: fd.get('fullName'), phone: fd.get('phone') })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Unable to save profile.');
          state.profile = data.profile;
          notify();
          pMsg.className = 'og-auth-msg is-success';
          pMsg.textContent = 'Profile saved.';
        } catch (err) {
          pMsg.className = 'og-auth-msg is-error';
          pMsg.textContent = err?.message || 'Unable to save profile.';
        }
      });
    } else if (panel === 'cards') {
      const renderCards = () => {
        const listHtml = state.savedCards.length
          ? state.savedCards.map(c => `<div class="og-acct-card-row"><div><strong>${esc(c.brand.toUpperCase())}</strong> &bull;&bull;&bull;&bull; ${esc(c.last4)} <span style="color:#535c67">(${String(c.expMonth).padStart(2, '0')}/${esc(c.expYear)})</span></div><button type="button" class="og-acct-remove-btn" data-remove-pm="${esc(c.id)}">Remove</button></div>`).join('')
          : '<p class="og-auth-sub">No saved cards yet. Check "Save card for future stays (Oilgate ID)" during checkout to save a card securely with Stripe.</p>';
        modalBody.innerHTML = `<div class="og-auth-head"><h2 class="og-auth-title">Saved Cards</h2><button type="button" class="og-auth-close" data-og-close aria-label="Close">&times;</button></div><div class="og-acct-list">${listHtml}</div>`;
        modalBody.querySelector('[data-og-close]')?.addEventListener('click', closeModal);
        modalBody.querySelectorAll('[data-remove-pm]').forEach(rBtn => {
          rBtn.addEventListener('click', async () => {
            const token = await getValidToken();
            if (!token) return;
            rBtn.disabled = true;
            const res = await fetch(`${GUEST_PROFILE_URL}?paymentMethodId=${encodeURIComponent(rBtn.getAttribute('data-remove-pm'))}`, {
              method: 'DELETE',
              headers: { 'Authorization': `Bearer ${token}` }
            });
            if (res.ok) {
              const d = await res.json();
              state.savedCards = d.savedCards || [];
              notify();
              renderCards();
            }
          });
        });
      };
      renderCards();
    } else if (panel === 'stays') {
      const listHtml = state.stays.length
        ? state.stays.map(s => `<div class="og-acct-card-row"><div><strong>${esc(PROP_NAMES[s.property_id] || s.property_id)}</strong><br><span style="color:#535c67">${esc(s.arrival)} to ${esc(s.departure)} &middot; ${esc(s.guests)} guests</span></div><span style="font-size:12px;font-weight:700;color:#012342">${esc(String(s.payment_status || '').replace(/_/g, ' '))}</span></div>`).join('')
        : '<p class="og-auth-sub">No direct reservations found for this Oilgate ID email yet.</p>';
      modalBody.innerHTML = `<div class="og-auth-head"><h2 class="og-auth-title">My Stays</h2><button type="button" class="og-auth-close" data-og-close aria-label="Close">&times;</button></div><div class="og-acct-list">${listHtml}</div>`;
      modalBody.querySelector('[data-og-close]')?.addEventListener('click', closeModal);
    }
    backdrop.hidden = false;
  };

  btn?.addEventListener('click', () => {
    if (!state.session?.access_token) return openAuthModal('signin');
    const nextOpen = menu.hidden;
    if (nextOpen) renderMenu();
    menu.hidden = !nextOpen;
    btn.setAttribute('aria-expanded', String(nextOpen));
  });

  menu?.addEventListener('click', e => {
    const item = e.target.closest('[data-og-action]');
    if (!item) return;
    const action = item.getAttribute('data-og-action');
    if (action === 'signout') {
      closeMenu();
      signOut();
      return;
    }
    openPanelModal(action);
  });

  document.addEventListener('click', e => { if (menu && !menu.hidden && wrap && !wrap.contains(e.target)) closeMenu(); });
  backdrop.addEventListener('click', e => { if (e.target === backdrop) closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenu(); closeModal(); } });

  listeners.add(() => { renderButton(); if (menu && !menu.hidden) renderMenu(); });
  window.OilgateAccount = {
    signOut,
    getState,
    getSession,
    getToken: getValidToken,
    openAuthModal,
    startSignIn: startOgIdSignIn,
    accountUrl: () => ogIdAccountUrl(OG_ID_APP_SLUG),
    signOutUrl: () => ogIdSignOutUrl(OG_ID_APP_SLUG),
    refreshProfile: loadGuestProfile,
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
  };
  renderButton();
}

async function bootOgAccount() {
  purgeLegacyLocalStorage();
  const isCallbackReturn = captureOgIdReturn();
  if (isCallbackReturn) {
    const result = await finishOgIdSignIn();
    const targetDest = safeOgIdDest(result?.dest || '/');
    window.location.replace(targetDest);
    return;
  }
  state.session = readTabSession();
  const start = () => {
    mountAccountUi();
    if (state.session?.access_token) loadGuestProfile();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootOgAccount();
}
