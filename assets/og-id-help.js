// OG-ID Get Help / Report Issue for a static site: the shared button's form in plain JavaScript.
// Ported from oilgate-ai/src/components/og-id/og-id-help.tsx (change it there first). Reports go to
// the OG-ID hub's support list. The page address is sent without its query, codes or guest links.

import { OGID_PUBLIC_KEY, OG_ID_SUPABASE_URL } from './og-id.js?v=20261231phones1';

export const OG_ID_HELP_LABEL = 'Get Help / Report Issue';
const MAX_MESSAGE = 2000;
const SEND_TIMEOUT_MS = 20000;
const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

const CSS = `
.ogh-root{--ogh-bg:#ffffff;--ogh-ink:#0f172a;--ogh-soft:#475569;--ogh-field:#f8fafc;--ogh-line:#94a3b8;--ogh-track:#e2e8f0;--ogh-accent:#2563eb;--ogh-accent-ink:#ffffff;--ogh-err:#b91c1c;--ogh-ok:#15803d;color-scheme:light;font-family:SANS_FONT;color:var(--ogh-ink);text-align:left}
.ogh-root,.ogh-root *{box-sizing:border-box}
.ogh-backdrop{position:fixed;inset:0;z-index:2147483600;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,23,0.6);overflow-y:auto;overscroll-behavior:contain}
.ogh-dialog{position:relative;width:min(400px,100%);margin:auto;padding:16px;border-radius:16px;background:var(--ogh-bg);box-shadow:0 24px 60px rgba(2,6,23,0.4)}
.ogh-top{display:flex;align-items:center;gap:8px;margin-bottom:14px}
.ogh-root .ogh-kinds{flex:1 1 auto;display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;border-radius:12px;background:var(--ogh-track)}
.ogh-root .ogh-kind{appearance:none;min-height:40px;margin:0;padding:0 8px;border:0;border-radius:9px;background:transparent;color:var(--ogh-soft);font:600 14px/1.2 SANS_FONT;cursor:pointer}
.ogh-root .ogh-kind[aria-checked="true"]{background:var(--ogh-bg);color:var(--ogh-ink);box-shadow:0 1px 3px rgba(2,6,23,0.22)}
.ogh-root .ogh-x{appearance:none;flex:none;display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;margin:0;padding:0;border:0;border-radius:12px;background:transparent;color:var(--ogh-soft);cursor:pointer}
.ogh-root .ogh-x:hover{background:var(--ogh-track);color:var(--ogh-ink)}
.ogh-form{display:grid;gap:10px;width:100%;margin:0}
.ogh-root .ogh-input{appearance:none;display:block;width:100%;margin:0;padding:11px 12px;border:1px solid var(--ogh-line);border-radius:10px;background:var(--ogh-field);color:var(--ogh-ink);font:400 16px/1.45 SANS_FONT;box-shadow:none}
.ogh-root .ogh-input::placeholder{color:var(--ogh-soft);opacity:1}
.ogh-root textarea.ogh-input{min-height:132px;max-height:40dvh;resize:vertical}
.ogh-root .ogh-send{appearance:none;display:flex;align-items:center;justify-content:center;width:100%;min-height:46px;margin:0;padding:0 16px;border:0;border-radius:10px;background:var(--ogh-accent);color:var(--ogh-accent-ink);font:600 15px/1.2 SANS_FONT;cursor:pointer}
.ogh-root .ogh-send:hover:not(:disabled){filter:brightness(1.08)}
.ogh-root .ogh-send:disabled{opacity:.6;cursor:default}
.ogh-root .ogh-err{margin:0;color:var(--ogh-err);font:500 14px/1.4 SANS_FONT}
.ogh-root .ogh-sent{display:grid;justify-items:center;gap:14px;padding:18px 0 4px}
.ogh-root .ogh-sent-word{margin:0;color:var(--ogh-ink);font:700 18px/1.3 SANS_FONT}
.ogh-root .ogh-sent svg{color:var(--ogh-ok)}
.ogh-root :is(button,input,textarea):focus-visible{outline:3px solid var(--ogh-accent);outline-offset:2px}
@media (max-width:480px){.ogh-backdrop{align-items:flex-start;padding:12px}.ogh-dialog{margin:0 auto}}
`.replaceAll('SANS_FONT', SANS);

const cleanEmail = (v) => String(v || '').trim().slice(0, 160);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);

/** Page address with plain page words only: no query, fragment, id or token ever leaves. */
export function cleanHelpAddress(href) {
  try {
    const url = new URL(href);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    const path = url.pathname.split('/').map((part) => (/^([a-z0-9][a-z0-9-]{0,48}(\.html)?)?$/i.test(part) && !/[a-z0-9]{21,}/i.test(part) ? part : ':id')).join('/');
    return `${url.origin}${path}`.slice(0, 600);
  } catch {
    return '';
  }
}

/** A link pasted into the message keeps its address, never its query or fragment. */
export function cleanHelpMessage(message) {
  return String(message)
    .replace(/\b(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1')
    .replace(/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, ':removed')
    .trim()
    .slice(0, MAX_MESSAGE);
}

/** The person id inside a hub session token, only when it belongs to the person who opened the form. */
function hubUserId(token, email) {
  try {
    const body = JSON.parse(atob(String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    const mine = body.iss === `${OG_ID_SUPABASE_URL}/auth/v1` && body.role === 'authenticated' && email && cleanEmail(body.email).toLowerCase() === email.toLowerCase();
    return mine && typeof body.sub === 'string' && body.exp * 1000 > Date.now() ? body.sub : null;
  } catch {
    return null;
  }
}

async function post(report, token) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), SEND_TIMEOUT_MS);
  try {
    return await fetch(`${OG_ID_SUPABASE_URL}/rest/v1/support_feedback`, {
      method: 'POST',
      headers: { apikey: OGID_PUBLIC_KEY, ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify(report),
      signal: stop.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

// The same report sent twice carries the same id, so a lost answer never stores it twice.
const stored = async (res) => res.ok || (res.status === 409 && (await res.json().catch(() => null))?.code === '23505');

export function buildHelpReport({ id, kind, message, email }, env) {
  return {
    id,
    fleet_slug: 'vacation-rentals',
    app_surface: 'public',
    page_url: cleanHelpAddress(env.href),
    category: kind === 'issue' ? 'bug' : 'support',
    message: cleanHelpMessage(message),
    contact_email: cleanEmail(email) || null,
    user_agent: String(env.userAgent || '').slice(0, 300),
    status: 'new',
    owner_section: '28-security-vision',
    metadata: { source: 'og-id-help', app: 'Vacation Rentals', host: env.hostname, screen: `${env.width}x${env.height}` }
  };
}

/** True once the report is saved. A refused sign-in is sent again without it. */
export async function sendHelpReport(report, signedInAs, getToken) {
  try {
    const token = signedInAs ? await Promise.resolve(getToken?.()).catch(() => null) : null;
    const userId = token && hubUserId(token, signedInAs);
    if (userId) {
      const own = await post({ ...report, user_id: userId }, token);
      if (await stored(own)) return true;
      if (own.status !== 401 && own.status !== 403) return false;
    }
    return await stored(await post(report));
  } catch {
    return false;
  }
}

// Kept while the page is open, for one person: closing by mistake never loses what was typed.
const emptyDraft = (owner) => ({ owner, kind: 'help', message: '', email: null, id: '', sentText: '', sending: null });
let draft = emptyDraft('');
let open = null;

export function closeOgIdHelp() {
  if (!open) return;
  const { el, onKey, back } = open;
  open = null;
  document.removeEventListener('keydown', onKey, true);
  el.remove();
  if (back?.isConnected) back.focus();
}

/** Signing out or switching accounts takes the form and what was typed away. */
export function forgetOgIdHelp() {
  draft = emptyDraft('');
  if (open) { open.back = null; closeOgIdHelp(); }
}

/** Opens the form. `email`: the signed-in person's email, or empty. `getToken`: their OG-ID session. */
export function openOgIdHelp({ email = '', getToken, returnFocus } = {}) {
  closeOgIdHelp();
  const person = cleanEmail(email);
  if (draft.owner !== person.toLowerCase()) draft = emptyDraft(person.toLowerCase());
  const mine = draft;
  if (!document.getElementById('ogh-help')) {
    const style = document.createElement('style');
    style.id = 'ogh-help';
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  const el = document.createElement('div');
  el.className = 'ogh-root ogh-backdrop';
  el.dataset.testid = 'og-id-help-dialog';
  el.innerHTML = `
    <div class="ogh-dialog" role="dialog" aria-modal="true" aria-label="${OG_ID_HELP_LABEL}" data-testid="og-id-help">
      <form class="ogh-form" novalidate>
        <div class="ogh-top" style="margin-bottom:4px">
          <div class="ogh-kinds" role="radiogroup" aria-label="What this is">
            <button type="button" role="radio" class="ogh-kind" data-kind="help" data-testid="og-id-help-help">Get Help</button>
            <button type="button" role="radio" class="ogh-kind" data-kind="issue" data-testid="og-id-help-issue">Report Issue</button>
          </div>
          <button type="button" class="ogh-x" aria-label="Close" data-testid="og-id-help-close"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
        </div>
        <textarea class="ogh-input" name="message" maxlength="${MAX_MESSAGE}"></textarea>
        <input class="ogh-input" type="email" name="email" autocomplete="email" inputmode="email" maxlength="160" aria-label="Email" placeholder="Email">
        <p class="ogh-err" role="alert" hidden></p>
        <button type="submit" class="ogh-send" data-testid="og-id-help-send">Send</button>
      </form>
    </div>`;
  const form = el.querySelector('form');
  const text = el.querySelector('textarea');
  const mail = el.querySelector('input');
  const err = el.querySelector('.ogh-err');
  const send = el.querySelector('.ogh-send');
  const kinds = [...el.querySelectorAll('.ogh-kind')];
  text.value = mine.message;
  mail.value = mine.email ?? person;

  const say = (words) => { err.textContent = words; err.hidden = !words; };
  const draw = () => {
    for (const k of kinds) {
      const on = k.dataset.kind === mine.kind;
      k.setAttribute('aria-checked', String(on));
      k.tabIndex = on ? 0 : -1;
      k.disabled = Boolean(mine.sending);
    }
    const ask = mine.kind === 'issue' ? 'What went wrong?' : 'What do you need?';
    text.placeholder = ask;
    text.setAttribute('aria-label', ask);
    text.readOnly = mail.readOnly = send.disabled = Boolean(mine.sending);
    send.textContent = mine.sending ? 'Sending…' : 'Send';
  };
  const pick = (kind) => { mine.kind = kind; say(''); draw(); };
  const follow = () => mine.sending?.then((ok) => {
    if (!el.isConnected) return;
    draw();
    if (!ok) { say("Couldn't confirm it sent. Try again."); return; }
    form.outerHTML = '<div class="ogh-sent" role="status"><svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.7 2.7L16 9.6"/></svg><p class="ogh-sent-word">Sent</p><button type="button" class="ogh-send" data-testid="og-id-help-done">Done</button></div>';
    const done = el.querySelector('[data-testid="og-id-help-done"]');
    done.addEventListener('click', closeOgIdHelp);
    done.focus();
  });

  for (const k of kinds) {
    k.addEventListener('click', () => pick(k.dataset.kind));
    k.addEventListener('keydown', (e) => {
      if (!/^Arrow/.test(e.key)) return;
      e.preventDefault();
      pick(mine.kind === 'help' ? 'issue' : 'help');
      kinds.find((x) => x.dataset.kind === mine.kind).focus();
    });
  }
  text.addEventListener('input', () => { mine.message = text.value; say(''); });
  mail.addEventListener('input', () => { mine.email = mail.value; say(''); });
  el.querySelector('.ogh-x').addEventListener('click', closeOgIdHelp);
  el.addEventListener('mousedown', (e) => { if (e.target === el) closeOgIdHelp(); });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (mine.sending) return;
    if (!text.value.trim()) { say(mine.kind === 'issue' ? 'Say what went wrong.' : 'Say what you need.'); text.focus(); return; }
    const contact = cleanEmail(mail.value);
    if (contact ? !isEmail(contact) : mine.kind === 'help') { say('Enter an email we can answer.'); mail.focus(); return; }
    const words = JSON.stringify([mine.kind, text.value, contact]);
    if (mine.sentText !== words) { mine.sentText = words; mine.id = crypto.randomUUID(); }
    say('');
    const report = buildHelpReport({ id: mine.id, kind: mine.kind, message: text.value, email: contact },
      { href: location.href, hostname: location.hostname, userAgent: navigator.userAgent, width: innerWidth, height: innerHeight });
    mine.sending = sendHelpReport(report, person, getToken).then((ok) => {
      mine.sending = null;
      if (ok && draft === mine) draft = emptyDraft(mine.owner);
      return ok;
    });
    draw();
    follow();
  });

  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeOgIdHelp(); return; }
    if (e.key !== 'Tab') return;
    const stops = [...el.querySelectorAll('button:not([disabled]):not([tabindex="-1"]), textarea, input')];
    const first = stops[0];
    const last = stops[stops.length - 1];
    const at = document.activeElement;
    if (!el.contains(at)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
  };
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(el);
  open = { el, onKey, back: returnFocus };
  draw();
  text.focus();
  follow();
}
