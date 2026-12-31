// Oilgate ID — Universal 27px Account Circle + Real Supabase Auth & Guest Profile
// Connects directly to canonical Oilgate ID (qapbcjvcslablonfpuyd.supabase.co)
// and persists guest profile / Stripe customer / stays on Oilgate Realty Supabase.

const OGID_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';
const GUEST_PROFILE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-profile';
const STORAGE_KEY = 'ogid:ovr:session:v1';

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

const GOOGLE_G_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.5c-.2 1.3-1 2.4-2.1 3.1v2.6h3.4c2-1.8 3-4.5 3-7.6z"/>' +
  '<path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.6c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.7C4.5 19.8 8 22 12 22z"/>' +
  '<path fill="#FBBC05" d="M6.3 13.7c-.2-.6-.3-1.2-.3-1.7s.1-1.2.3-1.7V7.6H2.8C2.1 9 1.7 10.4 1.7 12s.4 3 1.1 4.4l3.5-2.7z"/>' +
  '<path fill="#EA4335" d="M12 6.1c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3.1 14.8 2 12 2 8 2 4.5 4.2 2.8 7.6l3.5 2.7C7.1 7.9 9.4 6.1 12 6.1z"/>' +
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

function readStoredSession() {
  try { const raw = localStorage.getItem(STORAGE_KEY); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
function writeStoredSession(session) {
  try {
    if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* ignore */ }
}

const listeners = new Set();
const state = { session: null, profile: null, savedCards: [], stays: [] };

// Every sign-in and sign-out starts a new session number, so an answer that
// arrives late for an earlier session is ignored.
let sessionNumber = 0;
function startSession(session) {
  sessionNumber += 1;
  state.session = session; state.profile = null; state.savedCards = []; state.stays = [];
  profileCheck = null;
  writeStoredSession(session);
}

// The server decides owner or guest (guest-profile answers 403 owner_account).
// session.owner is its last answer: unset = not asked yet, null = guest,
// { home, email, name } = owner. The page asks again on every load.
let profileCheck = null; // { promise, done }: done once the server has answered owner or guest
const isOwner = () => Boolean(state.session?.access_token && state.session.owner);
const ownerHome = () => {
  const url = isOwner() ? String(state.session.owner.home || '') : '';
  return url.startsWith('https://') ? url : null;
};
function setOwner(owner) {
  state.session = { ...state.session, owner };
  writeStoredSession(state.session);
}

// The rest of the site never gets an owner's token. While the first answer for a
// session is on its way, wait for it.
async function getToken() {
  for (let check; state.session?.owner === undefined && check !== profileCheck;) {
    check = profileCheck;
    await check?.promise;
  }
  return isOwner() ? null : refreshSessionIfNeeded();
}

// To the rest of the site an owner is not a signed-in guest.
function getState() {
  if (isOwner()) {
    return {
      signedIn: false, user: null, profile: null, savedCards: [], stays: [],
      owner: true, ownerChecked: Boolean(profileCheck?.done), ownerHome: ownerHome()
    };
  }
  return {
    signedIn: Boolean(state.session?.access_token),
    user: state.session?.user || null,
    profile: state.profile,
    savedCards: state.savedCards,
    stays: state.stays
  };
}

function notify() {
  const snapshot = getState();
  listeners.forEach(fn => { try { fn(snapshot); } catch { /* ignore */ } });
  window.dispatchEvent(new CustomEvent('og-account:changed', { detail: snapshot }));
}

async function authFetch(path, opts = {}) {
  const res = await fetch(`${OGID_URL}${path}`, {
    ...opts,
    headers: { 'apikey': OGID_ANON_KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error_description || data.msg || data.error || `Auth error (${res.status})`);
  return data;
}

let refreshing = null;
async function refreshSessionIfNeeded() {
  const s = state.session;
  if (!s?.access_token) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (s.expires_at && s.expires_at > nowSec + 60) return s.access_token;
  if (!s.refresh_token) return s.access_token;
  if (refreshing?.session !== sessionNumber) {
    refreshing = { session: sessionNumber, promise: refreshSession(s, sessionNumber, nowSec) };
  }
  const mine = refreshing;
  try { return await mine.promise; } finally { if (refreshing === mine) refreshing = null; }
}

async function refreshSession(s, number, nowSec) {
  try {
    const next = await authFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: s.refresh_token })
    });
    if (number !== sessionNumber) return null;
    state.session = {
      ...state.session,
      access_token: next.access_token,
      refresh_token: next.refresh_token || s.refresh_token,
      expires_at: next.expires_at || (nowSec + Number(next.expires_in || 3600)),
      user: next.user || s.user
    };
    writeStoredSession(state.session);
    return state.session.access_token;
  } catch {
    if (number === sessionNumber) startSession(null);
    return null;
  }
}

function loadGuestProfile() {
  const check = { done: false };
  profileCheck = check;
  check.promise = askForProfile(check);
  return check.promise;
}

async function askForProfile(check) {
  const number = sessionNumber;
  const token = await refreshSessionIfNeeded();
  if (!token) {
    if (state.session) return null;
    state.profile = null; state.savedCards = []; state.stays = [];
    notify();
    return null;
  }
  try {
    const res = await fetch(GUEST_PROFILE_URL, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: AbortSignal.timeout?.(8000)
    });
    const data = res.ok ? await res.json() : await res.json().catch(() => ({}));
    if (number !== sessionNumber) return null;
    if (res.ok) {
      setOwner(null);
      check.done = true;
      state.profile = data.profile || null;
      state.savedCards = Array.isArray(data.savedCards) ? data.savedCards : [];
      state.stays = Array.isArray(data.stays) ? data.stays : [];
      notify();
      return data;
    }
    if (res.status === 403 && data.error === 'owner_account') {
      setOwner({ home: data.ownerHome || null, email: data.email || '', name: data.fullName || '' });
      check.done = true;
    }
  } catch { /* fallback */ }
  if (number !== sessionNumber) return null;
  const u = state.session?.user || {};
  const meta = u.user_metadata || {};
  const owner = state.session?.owner || {};
  state.profile = {
    ogidUserId: u.id || '', email: owner.email || u.email || '',
    fullName: owner.name || meta.full_name || meta.name || '', phone: u.phone || meta.phone || '',
    stripeCustomerId: null, avatarUrl: meta.avatar_url || null, avatarColor: meta.avatar_color || null
  };
  if (isOwner()) { state.savedCards = []; state.stays = []; }
  notify();
  return { profile: state.profile, savedCards: [], stays: [] };
}

// Right after a sign-in: guests stay on the page, the owner goes to the back end.
// The account page sends the owner on by itself.
async function finishSignIn() {
  await loadGuestProfile();
  const home = ownerHome();
  if (home && !/\/account(\.html)?$/.test(window.location.pathname)) window.location.assign(home);
}

function captureOAuthHash() {
  const hash = window.location.hash || '';
  if (!hash.includes('access_token=')) return false;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const accessToken = params.get('access_token');
  if (!accessToken) return false;
  startSession({
    access_token: accessToken,
    refresh_token: params.get('refresh_token') || '',
    expires_at: Math.floor(Date.now() / 1000) + Number(params.get('expires_in') || 3600),
    user: null
  });
  try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch { /* ignore */ }
  return true;
}

function renderAvatarInner() {
  if (!state.session?.access_token) return BLANK_AVATAR_SVG;
  const p = state.profile;
  const u = state.session?.user;
  const name = p?.fullName || u?.user_metadata?.full_name || u?.user_metadata?.name || '';
  const email = p?.email || u?.email || '';
  const avatarUrl = safeHttpsUrl(p?.avatarUrl);
  return avatarUrl ? `<img src="${esc(avatarUrl)}" alt="">` : `<span>${esc(initialsOf(name, email))}</span>`;
}

function mountAccountUi() {
  const topInner = document.querySelector('header.top .top-inner');
  if (!topInner || topInner.querySelector('.og-acct-wrap')) return;

  const nav = topInner.querySelector('nav');
  const wrap = document.createElement('div');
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
  const closeModal = () => { backdrop.hidden = true; };

  const renderButton = () => {
    const signedIn = Boolean(state.session?.access_token);
    const p = state.profile;
    const avatarUrl = safeHttpsUrl(p?.avatarUrl);
    btn.innerHTML = renderAvatarInner();
    if (signedIn) {
      btn.style.background = avatarUrl ? '#ffffff' : safeHexColor(p?.avatarColor, '#012342');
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
    const p = state.profile || {};
    const displayName = p.fullName || 'Oilgate Member';
    const email = p.email || state.session?.user?.email || '';
    const bg = safeHexColor(p.avatarColor, '#012342');
    const avatarUrl = safeHttpsUrl(p.avatarUrl);
    const avatarLg = avatarUrl
      ? `<span class="og-acct-avatar-lg"><img src="${esc(avatarUrl)}" alt=""></span>`
      : `<span class="og-acct-avatar-lg" style="background:${esc(bg)}">${esc(initialsOf(displayName, email))}</span>`;
    const home = ownerHome();
    const items = isOwner()
      ? (home ? `<a class="og-acct-item og-acct-item--primary" role="menuitem" href="${esc(home)}"><span>Open Back End</span><span aria-hidden="true">&rarr;</span></a>` : '')
      : `
      <a class="og-acct-item og-acct-item--primary" role="menuitem" href="/account.html"><span>My Account &amp; Stays</span><span aria-hidden="true">&rarr;</span></a>
      <button type="button" class="og-acct-item" role="menuitem" data-og-action="profile"><span>Profile &amp; Phone</span></button>
      <button type="button" class="og-acct-item" role="menuitem" data-og-action="cards"><span>Saved Cards</span><span>${state.savedCards.length || ''}</span></button>
      <button type="button" class="og-acct-item" role="menuitem" data-og-action="stays"><span>My Stays</span><span>${state.stays.length || ''}</span></button>`;
    menu.innerHTML = `
      <div class="og-acct-menu-head">
        ${avatarLg}
        <div>
          <div class="og-acct-name">${esc(displayName)}</div>
          <div class="og-acct-email">${esc(email)}</div>
        </div>
      </div>
      ${items}
      <button type="button" class="og-acct-item og-acct-item--danger" role="menuitem" data-og-action="signout"><span>Sign Out</span></button>
    `;
  };

  const openAuthModal = (initialTab = 'signin') => {
    closeMenu();
    let tab = initialTab;
    const renderAuth = () => {
      modalBody.innerHTML = `
        <div class="og-auth-head">
          <h2 class="og-auth-title">Oilgate ID</h2>
          <button type="button" class="og-auth-close" data-og-close aria-label="Close">&times;</button>
        </div>
        <p class="og-auth-sub">Sign in once across Oilgate to pre-fill guest details, save cards for future stays, and view your reservations.</p>
        <div class="og-auth-tabs" role="tablist">
          <button type="button" class="og-auth-tab ${tab === 'signin' ? 'is-active' : ''}" data-og-tab="signin">Sign In</button>
          <button type="button" class="og-auth-tab ${tab === 'signup' ? 'is-active' : ''}" data-og-tab="signup">Create Account</button>
          <button type="button" class="og-auth-tab ${tab === 'magic' ? 'is-active' : ''}" data-og-tab="magic">Magic Link</button>
        </div>
        <form data-og-auth-form>
          ${tab === 'signup' ? '<div class="og-auth-field"><label for="og-auth-name">Full name</label><input id="og-auth-name" name="fullName" type="text" autocomplete="name" required placeholder="Your full name"></div>' : ''}
          <div class="og-auth-field"><label for="og-auth-email">Email</label><input id="og-auth-email" name="email" type="email" autocomplete="email" required placeholder="you@example.com"></div>
          ${tab !== 'magic' ? `<div class="og-auth-field"><label for="og-auth-pass">Password</label><input id="og-auth-pass" name="password" type="password" autocomplete="${tab === 'signup' ? 'new-password' : 'current-password'}" required minlength="6" placeholder="Password"></div>` : ''}
          <button type="submit" class="og-auth-submit" data-og-submit>${tab === 'signup' ? 'Create Oilgate ID' : tab === 'magic' ? 'Send Sign-In Link' : 'Sign In'}</button>
        </form>
        <button type="button" class="og-auth-google" data-og-google>${GOOGLE_G_SVG}<span>Continue with Google</span></button>
        <div class="og-auth-msg" data-og-auth-msg role="status" aria-live="polite"></div>
      `;
      modalBody.querySelector('[data-og-close]')?.addEventListener('click', closeModal);
      modalBody.querySelectorAll('[data-og-tab]').forEach(tBtn => {
        tBtn.addEventListener('click', () => { tab = tBtn.getAttribute('data-og-tab'); renderAuth(); });
      });
      modalBody.querySelector('[data-og-google]')?.addEventListener('click', () => {
        const redirectTo = encodeURIComponent(window.location.href.split('#')[0]);
        window.location.href = `${OGID_URL}/auth/v1/authorize?provider=google&redirect_to=${redirectTo}`;
      });
      const form = modalBody.querySelector('[data-og-auth-form]');
      const msg = modalBody.querySelector('[data-og-auth-msg]');
      const submitBtn = modalBody.querySelector('[data-og-submit]');
      form?.addEventListener('submit', async e => {
        e.preventDefault();
        const fd = new FormData(form);
        const email = String(fd.get('email') || '').trim();
        const password = String(fd.get('password') || '');
        const fullName = String(fd.get('fullName') || '').trim();
        submitBtn.disabled = true;
        msg.className = 'og-auth-msg';
        msg.textContent = 'Connecting to Oilgate ID...';
        try {
          if (tab === 'magic') {
            await authFetch('/auth/v1/otp', {
              method: 'POST',
              body: JSON.stringify({ email, create_user: true, options: { emailRedirectTo: window.location.href.split('#')[0] } })
            });
            msg.className = 'og-auth-msg is-success';
            msg.textContent = 'Check your email for your Oilgate ID sign-in link.';
          } else if (tab === 'signup') {
            const data = await authFetch('/auth/v1/signup', {
              method: 'POST',
              body: JSON.stringify({ email, password, data: { full_name: fullName } })
            });
            if (data.access_token) {
              startSession({
                access_token: data.access_token, refresh_token: data.refresh_token || '',
                expires_at: data.expires_at || (Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600)),
                user: data.user || { email }
              });
              await finishSignIn();
              closeModal();
            } else {
              msg.className = 'og-auth-msg is-success';
              msg.textContent = 'Account created. Check your email to verify, then sign in.';
            }
          } else {
            const data = await authFetch('/auth/v1/token?grant_type=password', {
              method: 'POST',
              body: JSON.stringify({ email, password })
            });
            startSession({
              access_token: data.access_token, refresh_token: data.refresh_token || '',
              expires_at: data.expires_at || (Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600)),
              user: data.user || { email }
            });
            await finishSignIn();
            closeModal();
          }
        } catch (err) {
          msg.className = 'og-auth-msg is-error';
          msg.textContent = err?.message || 'Unable to sign in right now.';
        } finally {
          submitBtn.disabled = false;
        }
      });
    };
    renderAuth();
    backdrop.hidden = false;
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
        const token = await refreshSessionIfNeeded();
        if (!token) return openAuthModal('signin');
        const fd = new FormData(pForm);
        pMsg.className = 'og-auth-msg'; pMsg.textContent = 'Saving...';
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
          pMsg.className = 'og-auth-msg is-success'; pMsg.textContent = 'Profile saved.';
        } catch (err) {
          pMsg.className = 'og-auth-msg is-error'; pMsg.textContent = err?.message || 'Unable to save profile.';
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
            const token = await refreshSessionIfNeeded();
            if (!token) return;
            rBtn.disabled = true;
            const res = await fetch(`${GUEST_PROFILE_URL}?paymentMethodId=${encodeURIComponent(rBtn.getAttribute('data-remove-pm'))}`, {
              method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` }
            });
            if (res.ok) {
              const d = await res.json();
              state.savedCards = d.savedCards || [];
              notify(); renderCards();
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

  btn.addEventListener('click', () => {
    if (!state.session?.access_token) return openAuthModal('signin');
    const nextOpen = menu.hidden;
    if (nextOpen) renderMenu();
    menu.hidden = !nextOpen;
    btn.setAttribute('aria-expanded', String(nextOpen));
  });

  menu.addEventListener('click', e => {
    const item = e.target.closest('[data-og-action]');
    if (!item) return;
    const action = item.getAttribute('data-og-action');
    if (action === 'signout') {
      signOut();
      return;
    }
    openPanelModal(action);
  });

  document.addEventListener('click', e => { if (!menu.hidden && !wrap.contains(e.target)) closeMenu(); });
  backdrop.addEventListener('click', e => { if (e.target === backdrop) closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenu(); closeModal(); } });

  listeners.add(() => { renderButton(); if (!menu.hidden) renderMenu(); });
  const signOut = () => {
    closeMenu();
    const token = state.session?.access_token;
    if (token) {
      fetch(`${OGID_URL}/auth/v1/logout`, {
        method: 'POST', headers: { 'apikey': OGID_ANON_KEY, 'Authorization': `Bearer ${token}` }
      }).catch(() => undefined);
    }
    startSession(null);
    notify();
  };
  window.OilgateAccount = {
    signOut,
    getState, openAuthModal,
    getToken, refreshProfile: loadGuestProfile,
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
  };
  renderButton();
}

const hadHash = captureOAuthHash();
if (!hadHash) state.session = readStoredSession();
const start = () => {
  mountAccountUi();
  if (state.session?.access_token) (hadHash ? finishSignIn : loadGuestProfile)();
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
