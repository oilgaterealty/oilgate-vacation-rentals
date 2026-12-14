// Oilgate ID for Oilgate Vacation Rentals (owner, 2026-12-12, Phase 1).
//
// One sign-in for every Oilgate app: this talks to the live Oilgate ID hub (Supabase
// project qapbcjvcslablonfpuyd), the same hub oilgateai.com and ops.oilgaterealty.com use.
// Signed out: a quiet "Sign in" button in the header's top-right slot. Signed in: the
// person's circle (photo from Oilgate ID /me, or initials), with name, email, account
// settings, their other Oilgate apps, a Phase-2 teaser and sign out.
//
// Visitors who never sign in never download supabase-js: it loads only when a saved
// session exists, the page is returning from a sign-in, or someone opens the sign-in box.
// The key below is the hub's public browser (anon) key, the same one oilgateai.com ships.

export const HUB_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
export const HUB_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';
export const ID_ME_URL = `${HUB_URL}/functions/v1/oilgate-id/me`;
export const ACCOUNT_URL = 'https://oilgateai.com/account';
export const APP_SLUG = 'vacation-rentals';
export const STORAGE_KEY = 'sb-qapbcjvcslablonfpuyd-auth-token';
const SUPABASE_CDN = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

/** Same rule as oilgateai.com AccountCircle: two initials from a full name, else one. */
export function initialsFor(name, email) {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length > 1) return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (String(email ?? '').match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase();
}

/** The person's other Oilgate apps: never this app, only real https links. */
export function otherApps(apps, selfSlug = APP_SLUG) {
  return (Array.isArray(apps) ? apps : []).filter(
    (app) => app && app.slug !== selfSlug && typeof app.url === 'string' && /^https:\/\//.test(app.url) && app.name,
  );
}

/** Where a sign-in returns: this exact page, minus any leftover sign-in parameters. */
export function returnUrl(href) {
  const url = new URL(href);
  for (const key of ['code', 'error', 'error_code', 'error_description', 'state']) url.searchParams.delete(key);
  url.hash = '';
  return url.toString();
}

/** True when the address bar carries a sign-in result that supabase-js must finish. */
export function hasAuthReturn(href) {
  const url = new URL(href);
  return url.searchParams.has('code') || url.searchParams.has('error_description') || /(^|[#&])(access_token|error_description)=/.test(url.hash);
}

/** Name and photo for the circle: Oilgate ID first, then what Google gave at sign-in. */
export function displayIdentity(user, profile) {
  const meta = (user && user.user_metadata) || {};
  const name = profile?.person?.name || meta.full_name || meta.name || null;
  const photoRaw = profile?.person?.avatar_url || meta.avatar_url || meta.picture || null;
  const photo = typeof photoRaw === 'string' && /^https:\/\//.test(photoRaw) ? photoRaw : null;
  return { name, email: user?.email || '', photo };
}

/* ---------------------------------------------------------------------------------------
   Browser wiring (skipped under node --test)
   --------------------------------------------------------------------------------------- */

let clientPromise = null;
function client() {
  if (!clientPromise) {
    clientPromise = import(SUPABASE_CDN).then(({ createClient }) =>
      createClient(HUB_URL, HUB_ANON_KEY, {
        auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: STORAGE_KEY },
      }),
    );
  }
  return clientPromise;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
}

function savedSessionExists() {
  try {
    return Boolean(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

async function fetchProfile(accessToken) {
  const res = await fetch(ID_ME_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.error) throw new Error(body?.error || `oilgate_id_${res.status}`);
  return body;
}

function boot() {
  const slot = document.querySelector('[data-oilgate-id]');
  if (!slot) return;
  let user = null;
  let profile = null;
  let profileFor = null;
  let menuOpen = false;
  let dialog = null;

  const closeMenu = () => {
    menuOpen = false;
    const trigger = slot.querySelector('.og-id-avatar');
    const menu = slot.querySelector('.og-id-menu');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (menu) menu.hidden = true;
  };

  function renderSignedOut() {
    slot.replaceChildren(
      el('button', { type: 'button', class: 'og-id-signin', onclick: openDialog }, [
        el('span', { class: 'og-id-signin-dot', 'aria-hidden': 'true' }),
        el('span', { text: 'Sign in' }),
      ]),
    );
  }

  function avatarNode(identity, size) {
    const circle = el('span', { class: `og-id-circle${size ? ` og-id-circle--${size}` : ''}`, 'aria-hidden': 'true' });
    const initials = el('span', { class: 'og-id-initials', text: initialsFor(identity.name, identity.email) });
    circle.append(initials);
    if (identity.photo) {
      const img = el('img', { src: identity.photo, alt: '', referrerpolicy: 'no-referrer', decoding: 'async' });
      img.addEventListener('load', () => circle.classList.add('has-photo'));
      img.addEventListener('error', () => img.remove());
      circle.append(img);
    }
    return circle;
  }

  function renderSignedIn() {
    const identity = displayIdentity(user, profile);
    const menuId = 'og-id-menu';
    const trigger = el(
      'button',
      {
        type: 'button',
        class: 'og-id-avatar',
        'aria-label': `Oilgate ID account${identity.name ? `: ${identity.name}` : ''}`,
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        'aria-controls': menuId,
        onclick: (event) => {
          event.stopPropagation();
          menuOpen = !menuOpen;
          trigger.setAttribute('aria-expanded', String(menuOpen));
          menu.hidden = !menuOpen;
          if (menuOpen) menu.querySelector('a, button')?.focus();
        },
      },
      [avatarNode(identity)],
    );

    const apps = otherApps(profile?.apps);
    const menu = el('div', { class: 'og-id-menu', id: menuId, role: 'menu', hidden: true }, [
      el('div', { class: 'og-id-who' }, [
        avatarNode(identity, 'lg'),
        el('div', { class: 'og-id-who-text' }, [
          identity.name ? el('p', { class: 'og-id-name', text: identity.name }) : null,
          el('p', { class: 'og-id-email', text: identity.email }),
        ]),
      ]),
      el('div', { class: 'og-id-sep', role: 'separator' }),
      el('a', { class: 'og-id-item', role: 'menuitem', href: ACCOUNT_URL, target: '_blank', rel: 'noopener', text: 'Account settings' }),
      apps.length ? el('div', { class: 'og-id-sep', role: 'separator' }) : null,
      apps.length ? el('p', { class: 'og-id-label', text: 'Your Oilgate apps' }) : null,
      ...apps.map((app) =>
        el('a', { class: 'og-id-item', role: 'menuitem', href: app.url, target: '_blank', rel: 'noopener', text: app.name }),
      ),
      el('div', { class: 'og-id-sep', role: 'separator' }),
      el('div', { class: 'og-id-soon' }, [
        el('p', { class: 'og-id-label', text: 'Coming soon' }),
        el('p', { class: 'og-id-soon-item' }, [el('strong', { text: 'My Stays & Inbox' }), el('span', { text: 'Your bookings and messages with us, in one place.' })]),
        el('p', { class: 'og-id-soon-item' }, [el('strong', { text: 'Oilgate Points & Referral Link' }), el('span', { text: 'Earn on every stay and every friend you send.' })]),
      ]),
      el('div', { class: 'og-id-sep', role: 'separator' }),
      el('button', {
        type: 'button',
        class: 'og-id-item og-id-signout',
        role: 'menuitem',
        text: 'Sign out',
        onclick: async () => {
          closeMenu();
          const sb = await client();
          await sb.auth.signOut().catch(() => undefined);
        },
      }),
    ]);
    menu.addEventListener('click', (event) => event.stopPropagation());
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeMenu();
        trigger.focus();
      }
    });
    slot.replaceChildren(trigger, menu);
  }

  function renderPending() {
    slot.replaceChildren(el('span', { class: 'og-id-circle og-id-circle--pending', 'aria-hidden': 'true' }));
  }

  async function applySession(session) {
    user = session?.user || null;
    if (!user) {
      profile = null;
      profileFor = null;
      renderSignedOut();
      return;
    }
    if (dialog?.open) dialog.close();
    if (profile && profileFor === user.id) return; // already drawn for this person
    renderSignedIn();
    try {
      const loaded = await fetchProfile(session.access_token);
      if (user && user.id === session.user.id) {
        profile = loaded;
        profileFor = user.id;
        renderSignedIn();
      }
    } catch {
      // Oilgate ID profile unavailable right now: keep the Google name/photo and initials.
    }
  }

  async function startClient() {
    const sb = await client();
    const { data } = await sb.auth.getSession();
    await applySession(data.session);
    if (hasAuthReturn(window.location.href)) {
      const clean = returnUrl(window.location.href);
      if (clean !== window.location.href) window.history.replaceState(window.history.state, '', clean);
    }
    sb.auth.onAuthStateChange((_event, session) => {
      void applySession(session);
    });
    return sb;
  }

  // Start the hub client once per page; later calls reuse it.
  let started = null;
  function start() {
    if (!started) {
      started = startClient().catch(() => {
        started = null;
        if (!user) renderSignedOut();
      });
    }
    return started;
  }

  function buildDialog() {
    const status = el('p', { class: 'og-id-status', role: 'status', 'aria-live': 'polite' });
    const email = el('input', { type: 'email', name: 'email', autocomplete: 'email', required: true, placeholder: 'you@example.com', id: 'og-id-email' });
    const password = el('input', { type: 'password', name: 'password', autocomplete: 'current-password', placeholder: 'Password (optional)', id: 'og-id-password' });
    const say = (text, tone) => {
      status.textContent = text;
      status.dataset.tone = tone || '';
    };
    const busy = (on) => dialog.querySelectorAll('button').forEach((b) => (b.disabled = on));

    const form = el('form', {
      class: 'og-id-form',
      novalidate: true,
      onsubmit: async (event) => {
        event.preventDefault();
        const value = email.value.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          say('Enter a valid email address.', 'error');
          email.focus();
          return;
        }
        busy(true);
        try {
          const sb = await client();
          if (password.value) {
            say('Signing you in...');
            const { error } = await sb.auth.signInWithPassword({ email: value, password: password.value });
            if (error) throw error;
            say('Signed in.', 'ok');
          } else {
            say('Sending your sign-in link...');
            const { error } = await sb.auth.signInWithOtp({ email: value, options: { emailRedirectTo: returnUrl(window.location.href) } });
            if (error) throw error;
            say(`Check ${value} for your sign-in link. Open it on this device.`, 'ok');
          }
        } catch (err) {
          say(err?.message ? `Could not sign in: ${err.message}` : 'Could not sign in. Try again.', 'error');
        } finally {
          busy(false);
        }
      },
    }, [
      el('label', { class: 'og-id-field', for: 'og-id-email' }, [el('span', { text: 'Email' }), email]),
      el('label', { class: 'og-id-field', for: 'og-id-password' }, [el('span', { text: 'Password' }), password]),
      el('button', { type: 'submit', class: 'og-id-primary', text: 'Continue with email' }),
      el('p', { class: 'og-id-hint', text: 'Leave the password empty and we will email you a one-tap sign-in link.' }),
    ]);

    dialog = el('dialog', { class: 'og-id-dialog', 'aria-labelledby': 'og-id-title' }, [
      el('div', { class: 'og-id-card' }, [
        el('button', { type: 'button', class: 'og-id-close', 'aria-label': 'Close', text: '×', onclick: () => dialog.close() }),
        el('p', { class: 'og-id-kicker', text: 'Oilgate ID' }),
        el('h2', { id: 'og-id-title', class: 'og-id-title', text: 'Sign in' }),
        el('p', { class: 'og-id-sub', text: 'One account for every Oilgate app.' }),
        el('button', {
          type: 'button',
          class: 'og-id-google',
          onclick: async () => {
            busy(true);
            say('Opening Google...');
            try {
              const sb = await client();
              const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: returnUrl(window.location.href) } });
              if (error) throw error;
            } catch (err) {
              say(err?.message ? `Could not open Google: ${err.message}` : 'Could not open Google. Try again.', 'error');
              busy(false);
            }
          },
        }, [googleMark(), el('span', { text: 'Continue with Google' })]),
        el('div', { class: 'og-id-or', 'aria-hidden': 'true' }, [el('span', { text: 'or' })]),
        form,
        status,
      ]),
    ]);
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    document.body.append(dialog);
    return dialog;
  }

  function googleMark() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 48 48');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('aria-hidden', 'true');
    for (const [fill, d] of [
      ['#FFC107', 'M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z'],
      ['#FF3D00', 'M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z'],
      ['#4CAF50', 'M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z'],
      ['#1976D2', 'M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z'],
    ]) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('fill', fill);
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  function openDialog() {
    if (!dialog) buildDialog();
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    dialog.querySelector('.og-id-google')?.focus();
    void start(); // load supabase-js and listen, so an in-tab password sign-in updates the header
  }

  document.addEventListener('click', () => menuOpen && closeMenu());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menuOpen) closeMenu();
  });

  if (savedSessionExists() || hasAuthReturn(window.location.href)) {
    renderPending();
    start();
  } else {
    renderSignedOut();
    // Pick up a sign-in finished in another tab without loading supabase-js up front.
    window.addEventListener('storage', (event) => {
      if (event.key === STORAGE_KEY && event.newValue && !user) start();
    });
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}
