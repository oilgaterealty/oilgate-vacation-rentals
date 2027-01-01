// OG-ID: universal 27px account circle, account menu and the shared OG-ID sign-in card.
// Sign-in and the session live on the OG-ID hub through ../../assets/og-id.js. The guest profile,
// Stripe customer and stays stay on Oilgate Realty Supabase.
// Stay signed in: the session saved in this browser decides who is signed in. A slow or failed
// check never removes it; only Sign Out here, Sign Out in another tab, or the hub saying the
// session has ended does.

import {
  OG_ID_STORAGE_KEY,
  currentOgIdDest,
  endOgIdSession,
  fetchOgIdUser,
  forgetOgIdSession,
  getOgIdClient,
  mountOgIdLoginCard,
  readStoredOgIdSession,
  safeOgIdDest,
  takePendingOgIdDest
} from '../../assets/og-id.js?v=20261231phones1';
import { clearSignInDraft, dropUnfinishedSignInDraft } from '../../assets/checkout-signin.js?v=20261231phones1';
import { OG_ID_HELP_LABEL, forgetOgIdHelp, openOgIdHelp } from '../../assets/og-id-help.js?v=20261231phones1';
import { offersInstall, triggerOgIdInstall } from '../../assets/og-id-install.js?v=20261231phones1';

const GUEST_PROFILE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-profile';
const APP_NAME = 'Oilgate Vacation Rentals';
const TOKEN_WAIT_MS = 8000;
const PROFILE_WAIT_MS = 8000;
const FRESH_KEY = 'ovr_fresh_signin'; // set by /ogid-callback, used once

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

function safeHexColor(raw, fallback = '#012342') {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}

function safeHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function initialsOf(name, email) {
  const clean = String(name || '').replace(/[^\p{L}\s]/gu, '').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  const e = String(email || '').trim();
  return e ? e[0].toUpperCase() : 'OG';
}

/** Resolves to the value, or to `fallback` when it takes longer than `ms` (never throws). */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); }
    );
  });
}

const listeners = new Set();
const state = { session: readStoredOgIdSession(), profile: null, savedCards: [], stays: [] };
let person = 0; // goes up whenever who is signed in changes, so a late answer is dropped

function clearAccountData() {
  person += 1;
  profileCheck = null;
  state.profile = null; // null until the server has confirmed the session on this page load
  state.savedCards = []; state.stays = [];
}

// The server decides owner or guest (guest-profile answers 403 owner_account).
// session.owner is its last answer: unset = not asked yet, null = guest,
// { home, email, name } = owner. The page asks again on every load.
let profileCheck = null; // { promise, done, settled }: done once the server has answered owner or guest
const isOwner = () => Boolean(state.session?.access_token && state.session.owner);
const ownerHome = () => {
  const url = isOwner() ? String(state.session.owner.home || '') : '';
  return url.startsWith('https://') ? url : null;
};

/** Adds to the session as it is saved right now (it may have been renewed). */
function saveOnSession(more) {
  const saved = readStoredOgIdSession();
  if (!saved) return;
  state.session = { ...saved, ...more };
  try { window.localStorage.setItem(OG_ID_STORAGE_KEY, JSON.stringify(state.session)); } catch { /* storage blocked */ }
}
const setOwner = (owner) => saveOnSession({ owner });

// A session saved by the older Google sign-in has no user in it. The join date comes from OG-ID.
async function loadUser(token, who, signal) {
  if (state.session?.user?.created_at) return;
  const user = await fetchOgIdUser(token, signal);
  if (user?.id && who === person) saveOnSession({ user });
}

/** To the rest of the site an owner is not a signed-in guest. */
function getState() {
  // Nothing the browser remembers about a person is shown before the check: only the id goes out.
  const id = state.session?.user?.id;
  if (isOwner()) {
    return {
      signedIn: false, user: null, profile: null, savedCards: [], stays: [],
      owner: true, ownerChecked: Boolean(profileCheck?.done), ownerAsked: Boolean(profileCheck?.settled), ownerHome: ownerHome()
    };
  }
  return {
    signedIn: Boolean(state.session?.access_token),
    user: (state.profile ? state.session?.user : id && { id }) || null,
    profile: state.profile,
    checkFailed: Boolean(state.session && !state.profile && profileCheck?.settled),
    savedCards: state.savedCards,
    stays: state.stays
  };
}

function notify() {
  const snapshot = getState();
  listeners.forEach(fn => { try { fn(snapshot); } catch { /* ignore */ } });
  window.dispatchEvent(new CustomEvent('og-account:changed', { detail: snapshot }));
}

/** Who a saved session belongs to; '' when it does not say (sessions saved by the older page). */
const whoIs = (session) => session?.user?.id || session?.user?.email || '';

/** Follows the session saved in this browser (sign-in, sign-out, another tab, a renewal). */
function followStoredSession() {
  const next = readStoredOgIdSession();
  const before = state.session;
  state.session = next;
  if (!next) {
    forgetOgIdSession();
    if (before) { clearAccountData(); notify(); }
    return;
  }
  if (!before || (whoIs(before) && whoIs(next) && whoIs(before) !== whoIs(next))) {
    clearAccountData();
    notify();
    loadGuestProfile();
  } else if (next.owner === undefined && before.owner !== undefined) {
    setOwner(before.owner); // a renewal saves the session without the mark
  }
}

/**
 * This person's current access token, renewed when needed, or null when there is none or the
 * check did not answer in time. A null here never signs anyone out.
 */
async function currentToken() {
  const saved = readStoredOgIdSession();
  if (!saved) { followStoredSession(); return null; }
  if (Number(saved.expires_at) > Math.floor(Date.now() / 1000) + 60) return saved.access_token;
  const who = person;
  const answer = await withTimeout(getOgIdClient().then((client) => client.auth.getSession()), TOKEN_WAIT_MS, null);
  if (who !== person) return null;
  followStoredSession();
  return state.session ? answer?.data?.session?.access_token || null : null;
}

/**
 * The token for the rest of the site, which never gets an owner's. While the first answer for a
 * session is on its way, wait for it.
 */
async function getToken() {
  for (let check; state.session && state.session.owner === undefined && check !== profileCheck;) {
    check = profileCheck;
    await check?.promise;
  }
  return isOwner() ? null : currentToken();
}

function loadGuestProfile() {
  const again = Boolean(profileCheck?.settled && !state.profile);
  const check = { done: false, settled: false };
  profileCheck = check;
  if (again) notify(); // Try Again turns into "loading"
  check.promise = askForProfile(check);
  return check.promise;
}

async function askForProfile(check) {
  const who = person;
  const token = await currentToken();
  if (!state.session || who !== person) return null;
  if (token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROFILE_WAIT_MS);
    try {
      const [res] = await Promise.all([
        fetch(GUEST_PROFILE_URL, { headers: { 'Authorization': `Bearer ${token}` }, signal: controller.signal }),
        loadUser(token, who, controller.signal)
      ]);
      const data = res.ok ? await res.json() : await res.json().catch(() => ({}));
      if (who !== person) return null;
      if (res.ok) {
        setOwner(null);
        check.done = check.settled = true;
        state.profile = data.profile || {};
        state.savedCards = Array.isArray(data.savedCards) ? data.savedCards : [];
        state.stays = Array.isArray(data.stays) ? data.stays : [];
        notify();
        return data;
      }
      if (res.status === 403 && data.error === 'owner_account') {
        setOwner({ home: data.ownerHome || null, email: data.email || '', name: data.fullName || '' });
        check.done = true;
        state.profile = { email: data.email || '', fullName: data.fullName || '' };
        state.savedCards = []; state.stays = [];
      } else if (res.status === 401 || res.status === 403) {
        // Refused: keep the session, take the account off the screen, offer Try Again.
        state.profile = null; state.savedCards = []; state.stays = [];
      }
    } catch { /* no answer: Try Again */ } finally { clearTimeout(timer); }
    if (who !== person) return null;
  }
  check.settled = true;
  notify();
  return { profile: state.profile, savedCards: state.savedCards, stays: state.stays };
}

// Right after a sign-in: guests stay on the page, the owner goes to the back end.
// The account page sends the owner on by itself.
async function finishSignIn() {
  await loadGuestProfile();
  const home = ownerHome();
  if (home && !/\/account(\.html)?$/.test(window.location.pathname)) window.location.assign(home);
}

function takeFreshSignIn() {
  try {
    const fresh = window.sessionStorage.getItem(FRESH_KEY) === '1';
    window.sessionStorage.removeItem(FRESH_KEY);
    return fresh;
  } catch {
    return false;
  }
}

function renderAvatarInner() {
  const p = state.session ? state.profile : null;
  if (!p) return BLANK_AVATAR_SVG;
  const avatarUrl = safeHttpsUrl(p.avatarUrl);
  return avatarUrl ? `<img src="${esc(avatarUrl)}" alt="">` : `<span>${esc(initialsOf(p.fullName, p.email))}</span>`;
}

/** Signs out of this app only. The screen is cleared before anything is awaited. */
function signOut() {
  const told = endOgIdSession();
  state.session = null;
  clearAccountData();
  notify();
  return told;
}

function installMenuItem() {
  return offersInstall() ? '<button type="button" class="og-acct-item" role="menuitem" data-og-action="install"><span>Install App</span></button>' : '';
}

const helpMenuItem = () => `<button type="button" class="og-acct-item" role="menuitem" data-testid="account-get-help" data-og-action="help"><span>${OG_ID_HELP_LABEL}</span></button>`;

/** Get Help / Report Issue, with the person's email filled in once the account check has answered. */
function openHelp(returnFocus) {
  openOgIdHelp({ email: (state.session && state.profile?.email) || '', getToken: currentToken, returnFocus });
}

function mountAccountUi() {
  const topInner = document.querySelector('header.top .top-inner');
  if (!topInner || topInner.querySelector('.og-acct-wrap')) return;

  const nav = topInner.querySelector('nav');
  const wrap = document.createElement('div');
  wrap.className = 'og-acct-wrap';
  wrap.innerHTML = `
    <button type="button" class="og-acct-btn og-account-btn" data-og-acct-btn aria-label="Account menu" aria-haspopup="menu" aria-expanded="false" title="OG-ID">
      ${BLANK_AVATAR_SVG}
    </button>
    <div class="og-acct-menu" data-og-acct-menu role="menu" aria-label="OG-ID menu" hidden></div>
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

  const backdrop = document.createElement('div');
  backdrop.className = 'og-auth-backdrop';
  backdrop.hidden = true;
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.innerHTML = '<div class="og-auth-modal" data-og-modal-body></div>';
  document.body.appendChild(backdrop);

  const btn = wrap.querySelector('[data-og-acct-btn]');
  const menu = wrap.querySelector('[data-og-acct-menu]');
  const modalBody = backdrop.querySelector('[data-og-modal-body]');
  const closeMenu = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  const closeModal = () => {
    if (backdrop.hidden || modalBody.querySelector('[aria-busy="true"]')) return; // on its way to OG-ID
    backdrop.hidden = true;
    backdrop.classList.remove('og-auth-backdrop--card');
    modalBody.innerHTML = '';
    btn.focus();
  };

  const renderButton = () => {
    const p = state.session ? state.profile : null;
    const avatarUrl = safeHttpsUrl(p?.avatarUrl);
    btn.innerHTML = renderAvatarInner();
    if (p) {
      btn.style.background = avatarUrl ? '#ffffff' : safeHexColor(p.avatarColor, '#012342');
      btn.style.color = '#ffffff';
      btn.setAttribute('aria-label', `OG-ID: ${p.fullName || p.email || 'Account'}`);
      btn.title = p.fullName || p.email || 'OG-ID';
    } else {
      btn.style.background = '#ffffff';
      btn.style.color = '#000000';
      btn.setAttribute('aria-label', 'Account menu');
      btn.title = 'OG-ID';
    }
  };

  const renderMenu = () => {
    if (!state.session) {
      menu.innerHTML = `
        <button type="button" class="og-acct-item og-acct-item--primary" role="menuitem" data-og-action="signin"><span>Sign In</span></button>
        ${installMenuItem()}
        ${helpMenuItem()}
      `;
      return;
    }
    const home = ownerHome();
    const backEnd = home ? `<a class="og-acct-item og-acct-item--primary" role="menuitem" href="${esc(home)}"><span>Open Back End</span><span aria-hidden="true">&rarr;</span></a>` : '';
    if (!state.profile) {
      menu.innerHTML = `
        ${isOwner() ? backEnd : '<a class="og-acct-item og-acct-item--primary" role="menuitem" href="/account.html"><span>Account Settings</span><span aria-hidden="true">&rarr;</span></a>'}
        ${profileCheck?.settled
          ? '<button type="button" class="og-acct-item" role="menuitem" data-og-action="retry"><span>Try Again</span></button>'
          : '<button type="button" class="og-acct-item" role="menuitem" disabled><span>Loading...</span></button>'}
        ${installMenuItem()}
        ${helpMenuItem()}
        <button type="button" class="og-acct-item og-acct-item--danger" role="menuitem" data-og-action="signout"><span>Sign Out</span></button>
      `;
      return;
    }
    const p = state.profile;
    const displayName = p.fullName || 'Oilgate Member';
    const email = p.email || '';
    const bg = safeHexColor(p.avatarColor, '#012342');
    const avatarUrl = safeHttpsUrl(p.avatarUrl);
    const avatarLg = avatarUrl
      ? `<span class="og-acct-avatar-lg"><img src="${esc(avatarUrl)}" alt=""></span>`
      : `<span class="og-acct-avatar-lg" style="background:${esc(bg)}">${esc(initialsOf(displayName, email))}</span>`;
    const items = isOwner() ? backEnd : `
      <a class="og-acct-item og-acct-item--primary" role="menuitem" href="/account.html"><span>Account Settings</span><span aria-hidden="true">&rarr;</span></a>`;
    menu.innerHTML = `
      <div class="og-acct-menu-head">
        ${avatarLg}
        <div>
          <div class="og-acct-name">${esc(displayName)}</div>
          <div class="og-acct-email">${esc(email)}</div>
        </div>
      </div>
      ${items}
      ${installMenuItem()}
      ${helpMenuItem()}
      <button type="button" class="og-acct-item og-acct-item--danger" role="menuitem" data-og-action="signout"><span>Sign Out</span></button>
    `;
  };

  /**
   * The shared OG-ID card in this site's dialog. Same window, never a popup. `returnPath` is
   * where the guest lands after signing in (checkout passes its chosen stay); default: this page.
   * The first argument is kept for older callers.
   */
  const openAuthModal = (_legacyTab, options = {}) => {
    closeMenu();
    const returnPath = safeOgIdDest(options.returnPath ?? currentOgIdDest());
    modalBody.innerHTML = `
      <div class="og-auth-card-head"><button type="button" class="og-auth-close" data-og-close aria-label="Close">&times;</button></div>
      <div data-og-card></div>
    `;
    modalBody.querySelector('[data-og-close]')?.addEventListener('click', closeModal);
    mountOgIdLoginCard(modalBody.querySelector('[data-og-card]'), { returnPath, inline: true, onInstall: closeModal });
    backdrop.classList.add('og-auth-backdrop--card');
    backdrop.hidden = false;
    modalBody.querySelector('[data-testid="ogl-ogid"]')?.focus();
  };

  btn.addEventListener('click', () => {
    const nextOpen = menu.hidden;
    if (nextOpen) renderMenu();
    menu.hidden = !nextOpen;
    btn.setAttribute('aria-expanded', String(nextOpen));
  });

  menu.addEventListener('click', e => {
    const item = e.target.closest('[data-og-action]');
    if (!item) return;
    const action = item.getAttribute('data-og-action');
    if (action === 'signout') { closeMenu(); signOut(); return; }
    if (action === 'signin') { openAuthModal(); return; }
    if (action === 'retry') { loadGuestProfile(); renderMenu(); return; }
    if (action === 'help') { closeMenu(); openHelp(btn); return; }
    if (action === 'install') { closeMenu(); triggerOgIdInstall({ appName: APP_NAME, returnFocus: btn }); }
  });

  document.addEventListener('click', e => { if (!menu.hidden && !wrap.contains(e.target)) closeMenu(); });
  backdrop.addEventListener('click', e => { if (e.target === backdrop) closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (!menu.hidden) { closeMenu(); btn.focus(); } closeModal(); } });

  let shownSignedIn = Boolean(state.session);
  listeners.add(() => {
    const signedIn = Boolean(state.session);
    // Signing in or out (here or in another tab) takes any open card or account panel away.
    if (shownSignedIn !== signedIn) { closeMenu(); closeModal(); forgetOgIdHelp(); menu.innerHTML = ''; }
    shownSignedIn = signedIn;
    renderButton();
    if (!menu.hidden) renderMenu();
  });
  window.OilgateAccount.openAuthModal = openAuthModal;
  renderButton();
}

// The public API pages use (account page, checkout). openAuthModal is replaced once the header
// mounts; before that (or on a page without the header) it shows the card in a plain dialog.
window.OilgateAccount = {
  signOut,
  getState,
  getToken,
  openAuthModal: (_tab, options = {}) => {
    const holder = document.createElement('div');
    holder.className = 'og-auth-backdrop og-auth-backdrop--card';
    holder.setAttribute('role', 'dialog');
    holder.setAttribute('aria-modal', 'true');
    holder.innerHTML = '<div class="og-auth-modal"><div class="og-auth-card-head"><button type="button" class="og-auth-close" aria-label="Close">&times;</button></div><div data-og-card></div></div>';
    document.body.appendChild(holder);
    holder.querySelector('.og-auth-close')?.addEventListener('click', () => holder.remove());
    mountOgIdLoginCard(holder.querySelector('[data-og-card]'), { returnPath: options.returnPath, inline: true, onInstall: () => holder.remove() });
  },
  openHelp,
  refreshProfile: loadGuestProfile,
  onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
};

function startSession() {
  // Another tab signed in or out (a null key means all storage was cleared).
  window.addEventListener('storage', (e) => { if (e.key === null || e.key === OG_ID_STORAGE_KEY) followStoredSession(); });
  // Here again without a finished sign-in: nothing of it is kept, on a fresh load or after Back.
  // After Back, someone may also have signed out somewhere else.
  const forgetUnfinishedSignIn = () => { takePendingOgIdDest(); dropUnfinishedSignInDraft(); };
  forgetUnfinishedSignIn();
  window.addEventListener('pageshow', (e) => { if (e.persisted) { forgetUnfinishedSignIn(); followStoredSession(); } });
  // Checkout reads its own kept details; on any other page an unfinished sign-in's are dropped.
  if (!document.querySelector('[data-universal-checkout]')) clearSignInDraft();
  const fresh = takeFreshSignIn();
  if (state.session) (fresh ? finishSignIn : loadGuestProfile)();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { mountAccountUi(); startSession(); });
} else {
  mountAccountUi();
  startSession();
}
