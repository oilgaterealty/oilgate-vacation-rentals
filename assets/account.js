// Oilgate Vacation Rentals - Guest Account, Stays, Loyalty & Affiliate Portal
// Signed out: the shared OG-ID card (./og-id.js). What an account may see is decided by the
// guest-account function from the session token, never by this page.
import { getOgIdClient, mountOgIdLoginCard } from './og-id.js?v=20261231phones1';

const GUEST_ACCOUNT_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account';
const DIDIT_SESSION_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/didit-create-session';

const GUEST_PROFILE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-profile';
const ACCOUNT_WAIT_MS = 15000;

const HOMES = [
  { label: 'Book Oakdale Unit 1', href: '/unit-1-at-oilgate-at-oakdale.html#availability', photo: '/assets/home-oakdale-1.webp', alt: 'Oakdale house from the front' },
  { label: 'Book Oakdale Unit 2', href: '/unit-2-at-oilgate-at-oakdale.html#availability', photo: '/assets/home-oakdale-2.webp', alt: 'Oakdale house from the side' },
  { label: 'Book Parkgate', href: '/oilgate-at-parkgate.html#availability', photo: '/assets/home-parkgate.webp', alt: 'Parkgate house from the front' }
];

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtUsd(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00Z' : iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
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
function safeDiditUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.origin === 'https://verification.didit.me' ? u.href : null;
  } catch {
    return null;
  }
}
function initialsOf(name, email) {
  const clean = String(name || '').replace(/[^\p{L}\s]/gu, '').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return email ? String(email)[0].toUpperCase() : 'OG';
}
function formatDepositBadge(status, depositCents, releasedAt) {
  const rawCents = Number(depositCents);
  const cents = Number.isFinite(rawCents) ? rawCents : 0;
  const s = String(status || (cents > 0 ? 'held' : 'none')).toLowerCase();
  if (cents <= 0 || s === 'none' || s === 'not_applicable') {
    return '<span class="acct-badge acct-badge--muted">$0 Deposit Waived</span>';
  }
  const amt = cents % 100 === 0 ? ('$' + (cents / 100)) : fmtUsd(cents);
  if (s === 'inspection_pending') {
    return `<span class="acct-badge acct-badge--navy">${esc(amt)} Deposit &middot; Inspection pending</span>`;
  }
  if (s === 'held' || s === 'collected') {
    return `<span class="acct-badge acct-badge--navy">${esc(amt)} Refundable Deposit &middot; Held</span>`;
  }
  if (s === 'released' || s === 'refunded_full') {
    const relDate = releasedAt ? ' on ' + fmtDate(releasedAt) : '';
    return `<span class="acct-badge acct-badge--verified">${esc(amt)} Deposit &middot; Released${esc(relDate)}</span>`;
  }
  if (s === 'refunded_partial') {
    return `<span class="acct-badge acct-badge--verified">${esc(amt)} Deposit &middot; Partially Released</span>`;
  }
  if (s === 'deducted' || s === 'retained') {
    return `<span class="acct-badge acct-badge--pending">${esc(amt)} Deposit &middot; Deducted</span>`;
  }
  return `<span class="acct-badge acct-badge--muted">${esc(amt)} Refundable Deposit &middot; Pending</span>`;
}
function renderStayCard(stay, isPast) {
  const idBadge = stay.id_verified
    ? '<span class="acct-badge acct-badge--verified">Photo ID Verified &#10003;</span>'
    : '<span class="acct-badge acct-badge--pending">Photo ID Needed</span>';
  const doorLine = isPast
    ? `<strong>Stay completed</strong> &middot; Check-in ${esc(stay.check_in_time || '3:00 PM')} / Check-out ${esc(stay.check_out_time || '11:00 AM')}`
    : `<strong>Check-in ${esc(stay.check_in_time || '3:00 PM')}</strong> &middot; Door code: ${esc(stay.door_code_status || 'Activates at 2:45 PM on check-in day')}`;

  const resolvedStreetAddr = stay.property_address || stay.street_address || '';
  const streetAddr = stay.id_verified && resolvedStreetAddr
    ? `<p class="acct-stay-addr" data-acct-stay-address><strong>Address:</strong> ${esc(resolvedStreetAddr)}</p>`
    : '';
  return `
    <article class="acct-stay-card" data-stay-ref="${esc(stay.booking_ref)}">
      <img class="acct-stay-photo" src="${esc(stay.photo_url || '/v4-preview/photos/u1/hero.webp')}" alt="${esc(stay.unit_name)}" width="336" height="264" loading="lazy">
      <div class="acct-stay-body">
        <div class="acct-stay-top">
          <div>
            <h3 class="acct-stay-unit">${esc(stay.unit_name)}</h3>
            ${streetAddr}
            <p class="acct-stay-dates">${esc(fmtDate(stay.check_in))} &ndash; ${esc(fmtDate(stay.check_out))} &middot; ${esc(stay.nights)} ${Number(stay.nights) === 1 ? 'night' : 'nights'} &middot; ${esc(stay.guests)} ${Number(stay.guests) === 1 ? 'guest' : 'guests'}</p>
          </div>
          <span class="acct-stay-ref">Ref ${esc(stay.booking_ref)} &middot; ${esc(fmtUsd(stay.total_cents))}</span>
        </div>
        <div class="acct-stay-meta">${idBadge}${formatDepositBadge(stay.deposit_status, stay.deposit_cents, stay.deposit_released_at)}</div>
        <div class="acct-stay-door">${doorLine}</div>
      </div>
    </article>
  `;
}
function homesHtml() {
  return `<div class="acct-homes">${HOMES.map(h => `
    <a class="acct-home" href="${h.href}">
      <img src="${h.photo}" alt="${esc(h.alt)}" width="880" height="550" loading="lazy" decoding="async">
      <span class="acct-btn acct-btn--gold">${esc(h.label)}</span>
    </a>`).join('')}</div>`;
}
// The date the guest created their account, straight from OG-ID. Blank when OG-ID did not give one.
function memberSinceText() {
  const joined = new Date(window.OilgateAccount?.getState?.()?.user?.created_at || NaN);
  if (Number.isNaN(joined.getTime())) return '';
  return 'Member since ' + joined.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/New_York' });
}
function infoButton(id, label) {
  return `<button type="button" class="acct-info" popovertarget="${id}" aria-label="${label}">i</button>`;
}
function skeletonHtml() {
  return '<div class="acct-stack acct-skeleton" role="status" aria-label="Loading your account"><div class="acct-card"></div><div class="acct-card"></div><div class="acct-card"></div></div>';
}
// Calls the guest-profile function as the signed-in guest.
async function profileApi(method, { body, query = '' } = {}) {
  const token = await window.OilgateAccount?.getToken?.();
  if (!token) throw new Error('Please sign in again.');
  const res = await fetch(GUEST_PROFILE_URL + query, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not go through. Please try again.');
  return data;
}

let view = 0; // goes up with every new screen, so a late answer never draws over it

function renderSignedOut(root) {
  view += 1;
  document.body.classList.add('acct-signin-view');
  root.innerHTML = '<div class="acct-signin" data-acct-signed-out></div>';
  mountOgIdLoginCard(root.querySelector('[data-acct-signed-out]'), { returnPath: '/account.html', inline: true });
}

/** A check that did not answer: offer Try Again. Never shown as signed out, never shows data. */
function renderCheckFailed(root, retry = () => loadAndRender(root)) {
  root.innerHTML = '<section class="acct-gate"><h2>Couldn&#39;t load your account</h2><div class="acct-gate-actions"><button type="button" class="acct-btn acct-btn--primary" data-acct-retry>Try Again</button></div></section>';
  root.querySelector('[data-acct-retry]')?.addEventListener('click', retry);
}

function renderDashboard(root, data) {
  const p = data.profile || {};
  const stays = data.stays || { upcoming: [], past: [] };
  const loy = data.loyalty || {};
  const ref = data.referrals || {};

  const safeAvatarUrl = safeHttpsUrl(p.avatar_url);
  const avatarHtml = safeAvatarUrl
    ? `<img src="${esc(safeAvatarUrl)}" alt="">`
    : `<span>${esc(initialsOf(p.name, p.email))}</span>`;
  const idControlHtml = p.id_verified
    ? VERIFIED_BADGE
    : '<button type="button" class="acct-btn acct-btn--gold" data-acct-verify-id>Verify Photo ID (30 sec)</button>';
  const hasStays = Boolean(stays.upcoming?.length || stays.past?.length);
  const upcomingHtml = stays.upcoming?.length
    ? `<div class="acct-stays-list">${stays.upcoming.map(s => renderStayCard(s, false)).join('')}</div>`
    : '';
  const pastHtml = stays.past?.length
    ? `<h3 class="acct-subhead">Past Stays</h3><div class="acct-stays-list">${stays.past.map(s => renderStayCard(s, true)).join('')}</div>`
    : '';

  const ptsBalance = Number(loy.points_balance || 0);
  const valUsd = fmtUsd(loy.dollar_value_cents ?? Math.floor((ptsBalance / 2000) * 100));
  const welcomeUnlocked = Boolean(loy.welcome_bonus_unlocked);
  const hasUpcoming = (stays.upcoming?.length || 0) > 0;
  const welcomePct = welcomeUnlocked ? 100 : (hasUpcoming ? 60 : 0);
  const welcomeStatus = welcomeUnlocked
    ? '<span class="acct-badge acct-badge--verified">Unlocked &#10003;</span>'
    : (hasUpcoming ? '<span class="acct-badge acct-badge--pending">Unlocks at Checkout</span>' : '<span class="acct-badge acct-badge--muted">Locked</span>');
  const ledgerRows = Array.isArray(loy.ledger) && loy.ledger.length
    ? loy.ledger.map(item => {
        const delta = Number(item.points_delta || 0);
        const sign = delta >= 0 ? '+' : '';
        const cls = item.status === 'pending_checkout' ? 'is-pend' : (delta >= 0 ? 'is-pos' : 'is-neg');
        const stLabel = String(item.status || 'awarded').replace(/_/g, ' ');
        return `<div class="acct-ledger-row"><div><div class="acct-ledger-note">${esc(item.note || item.entry_type)}</div><div class="acct-ledger-date">${esc(fmtDate(item.created_at))} &middot; ${esc(stLabel)}</div></div><div class="acct-ledger-pts ${cls}">${sign}${delta.toLocaleString('en-US')} pts</div></div>`;
      }).join('')
    : '';

  const refUrl = ref.referral_url || 'https://vacationrentals.oilgaterealty.com/direct/';
  const refStats = ref.stats || { total: 0, awarded: 0, total_points_earned: 0 };
  root.innerHTML = `
    <div class="acct-stack" data-acct-signed-in>
      <section class="acct-card" aria-label="Your account">
        <div class="acct-profile-row">
          <div class="acct-profile-id">
            <div class="acct-avatar" style="background:${esc(safeHexColor(p.avatar_color, '#012342'))}">${avatarHtml}</div>
            <div>
              <h2 class="acct-name" data-acct-name>${esc(p.name || 'Oilgate Guest')}</h2>
              <p class="acct-email">${esc(p.email || '')}</p>
              <p class="acct-since" data-acct-since>${esc(memberSinceText())}</p>
            </div>
          </div>
          <div class="acct-profile-actions">
            ${idControlHtml}
            <button type="button" class="acct-btn acct-btn--outline" data-acct-help>Get Help / Report Issue</button>
            <button type="button" class="acct-btn acct-btn--danger" data-acct-signout>Sign Out</button>
          </div>
        </div>
        <p class="acct-msg" data-acct-didit-msg role="status" aria-live="polite"></p>
      </section>

      <section class="acct-card" id="stays" aria-labelledby="acct-stays-heading">
        <h2 class="acct-card-title" id="acct-stays-heading">My Stays</h2>
        ${upcomingHtml}
        ${pastHtml}
        ${hasStays ? '<h3 class="acct-subhead">Book Another Stay</h3>' : ''}
        ${homesHtml()}
      </section>

      <div class="acct-two-col acct-two-col--even">
        <section class="acct-card" id="profile" aria-labelledby="acct-profile-heading">
          <h2 class="acct-card-title" id="acct-profile-heading">Profile &amp; Phone</h2>
          <form class="acct-form" data-acct-profile-form>
            <label for="acct-p-name">Full Name</label>
            <input id="acct-p-name" name="fullName" type="text" autocomplete="name" maxlength="120" required value="${esc(p.name || '')}">
            <label for="acct-p-phone">Mobile Phone</label>
            <input id="acct-p-phone" name="phone" type="tel" autocomplete="tel" maxlength="40" value="${esc(p.phone || '')}">
            <button type="submit" class="acct-btn acct-btn--primary">Save</button>
            <p class="acct-msg" data-acct-profile-msg role="status" aria-live="polite"></p>
          </form>
        </section>
        <section class="acct-card" id="cards" aria-labelledby="acct-cards-heading">
          <h2 class="acct-card-title" id="acct-cards-heading" tabindex="-1">Saved Cards</h2>
          <div data-acct-cards></div>
          <p class="acct-msg" data-acct-cards-msg role="status" aria-live="polite"></p>
        </section>
      </div>

      <div class="acct-two-col">
        <section class="acct-card" id="rewards" aria-labelledby="acct-rewards-heading">
          <div class="acct-card-head">
            <h2 class="acct-card-title" id="acct-rewards-heading">OG-ID Rewards</h2>
            ${infoButton('acct-rewards-info', 'How rewards work')}
          </div>
          <div class="acct-loyalty-hero">
            <div>
              <div class="acct-pts-big" data-acct-points>${ptsBalance.toLocaleString('en-US')} pts</div>
              <div class="acct-pts-val">${esc(valUsd)} to spend on stays</div>
            </div>
            <div class="acct-pts-rate">5% Back</div>
          </div>
          <div class="acct-welcome-box">
            <div class="acct-welcome-top"><span>$25 Welcome Bonus</span>${welcomeStatus}</div>
            <div class="acct-progress-track" role="progressbar" aria-label="Welcome bonus progress" aria-valuenow="${welcomePct}" aria-valuemin="0" aria-valuemax="100">
              <div class="acct-progress-fill" style="width:${welcomePct}%"></div>
            </div>
          </div>
          ${ledgerRows ? `<h3 class="acct-subhead">Recent Points</h3><div class="acct-ledger">${ledgerRows}</div>` : ''}
          <div class="acct-popover" id="acct-rewards-info" popover>
            <p>100 pts/$1 earned. 2,000 pts = $1 redeemed, up to 100% of any stay.</p>
            <p>Your $25 Welcome Bonus (50,000 pts) unlocks after your first completed stay, or when a friend you referred completes theirs.</p>
            <p>Points are added after checkout. They can be taken back for broken house rules or damage.</p>
          </div>
        </section>

        <section class="acct-card" id="refer" aria-labelledby="acct-refer-heading">
          <div class="acct-card-head">
            <h2 class="acct-card-title" id="acct-refer-heading">Refer &amp; Earn $25</h2>
            ${infoButton('acct-refer-info', 'How referrals work')}
          </div>
          <div class="acct-ref-input-row">
            <input id="acct-ref-url" class="acct-ref-input" type="text" readonly value="${esc(refUrl)}" aria-label="Your referral link">
            <button type="button" class="acct-btn acct-btn--gold" data-acct-copy-ref>Copy Link</button>
          </div>
          <div class="acct-ref-stats">
            <div class="acct-stat"><span class="acct-stat-val" data-acct-ref-booked>${Number(refStats.friends_booked ?? ((refStats.booked || 0) + (refStats.completed || 0) + (refStats.awarded || 0)))}</span><span class="acct-stat-lbl">Friends Booked</span></div>
            <div class="acct-stat"><span class="acct-stat-val" data-acct-ref-completed>${Number(refStats.completed_awarded ?? ((refStats.completed || 0) + (refStats.awarded || 0)))}</span><span class="acct-stat-lbl">Completed &amp; Awarded</span></div>
            <div class="acct-stat"><span class="acct-stat-val" data-acct-ref-points>${Number(refStats.total_points_earned || 0).toLocaleString('en-US')}</span><span class="acct-stat-lbl">Bonus Pts</span></div>
          </div>
          <div class="acct-popover" id="acct-refer-info" popover>
            <p>When a friend books direct through your link and completes their stay, you get 50,000 pts ($25).</p>
          </div>
        </section>
      </div>
    </div>
  `;
  wireProfileForm(root);
  wireSavedCards(root, p.saved_payment_methods);

  const copyBtn = root.querySelector('[data-acct-copy-ref]');
  const refInput = root.querySelector('#acct-ref-url');
  copyBtn?.addEventListener('click', async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(refUrl);
      else if (refInput) { refInput.select(); document.execCommand('copy'); }
      copyBtn.textContent = 'Copied \u2713';
      setTimeout(() => { copyBtn.textContent = 'Copy Link'; }, 2200);
    } catch { if (refInput) refInput.select(); }
  });

  root.querySelector('[data-acct-help]')?.addEventListener('click', (e) => window.OilgateAccount?.openHelp?.(e.currentTarget));

  root.querySelector('[data-acct-signout]')?.addEventListener('click', () => {
    window.OilgateAccount?.signOut?.(); // the change event below draws the signed-out screen
  });

  const verifyBtn = root.querySelector('[data-acct-verify-id]');
  const diditMsg = root.querySelector('[data-acct-didit-msg]');
  verifyBtn?.addEventListener('click', async () => {
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Opening Photo ID Check...';
    diditMsg.textContent = '';
    try {
      const token = await window.OilgateAccount?.getToken?.();
      // The names here are the ones didit-create-session reads. No phone, so no text is sent.
      const res = await fetch(DIDIT_SESSION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { 'Authorization': `Bearer ${token}` } : {}) },
        body: JSON.stringify({
          guestEmail: p.email, guestName: p.name, oilgateUserId: p.oilgate_user_id,
          returnUrl: `${window.location.origin}/account.html?didit_return=1`
        })
      });
      const out = await res.json().catch(() => ({}));
      if (out.alreadyVerified) { verifyBtn.outerHTML = VERIFIED_BADGE; return; }
      const safeDidit = safeDiditUrl(out.verificationUrl);
      if (!res.ok || !safeDidit) throw new Error('unavailable');
      window.location.href = safeDidit;
    } catch {
      diditMsg.textContent = 'The photo ID check could not open. Please try again.';
      verifyBtn.disabled = false;
      verifyBtn.textContent = 'Verify Photo ID (30 sec)';
    }
  });
}

const VERIFIED_BADGE = '<span class="acct-badge acct-badge--verified" data-acct-id-verified>Photo ID Verified &#10003;</span>';

// Back from the photo ID check: the result can take a few seconds to arrive, so look a few times.
async function followPhotoId(root) {
  const url = new URL(window.location.href);
  if (url.searchParams.get('didit_return') !== '1') return;
  history.replaceState(null, '', url.pathname + url.hash);
  for (let look = 0; look < 6; look += 1) {
    const button = root.querySelector('[data-acct-verify-id]');
    if (!button) return;
    button.disabled = true;
    button.textContent = 'Checking Your Photo ID...';
    await new Promise(r => setTimeout(r, 4000));
    const data = await fetchAccount().catch(() => null);
    // Only the button changes, so a name or phone number being typed stays put.
    if (data?.profile?.id_verified) { if (button.isConnected) button.outerHTML = VERIFIED_BADGE; return; }
  }
  const button = root.querySelector('[data-acct-verify-id]');
  if (!button) return;
  button.disabled = false;
  button.textContent = 'Verify Photo ID (30 sec)';
  root.querySelector('[data-acct-didit-msg]').textContent = 'No result yet. If you finished the check, look again in a few minutes.';
}

function wireProfileForm(root) {
  const form = root.querySelector('[data-acct-profile-form]');
  const msg = root.querySelector('[data-acct-profile-msg]');
  const button = form.querySelector('button');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    button.disabled = true;
    msg.className = 'acct-msg';
    msg.textContent = '';
    try {
      const { profile } = await profileApi('PATCH', { body: { fullName: form.elements.fullName.value, phone: form.elements.phone.value } });
      root.querySelector('[data-acct-name]').textContent = profile?.fullName || 'Oilgate Guest';
      msg.textContent = 'Saved';
      window.OilgateAccount?.refreshProfile?.(); // the account button shows the new name too
    } catch (err) {
      msg.className = 'acct-msg is-error';
      msg.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
}

function wireSavedCards(root, saved) {
  const list = root.querySelector('[data-acct-cards]');
  const msg = root.querySelector('[data-acct-cards-msg]');
  const draw = (cards) => {
    list.innerHTML = cards.length
      ? cards.map(c => `
        <div class="acct-saved-card">
          <span><strong>${esc(String(c.brand || 'card').toUpperCase())}</strong> &bull;&bull;&bull;&bull; ${esc(c.last4)}</span>
          <span>${esc(String(c.expMonth ?? c.exp_month).padStart(2, '0'))}/${esc(String(c.expYear ?? c.exp_year).slice(-2))}</span>
          <button type="button" class="acct-btn acct-btn--danger" data-remove-card="${esc(c.id)}" aria-label="Remove card ending ${esc(c.last4)}">Remove</button>
        </div>`).join('')
      : '<p class="acct-none">No saved cards</p>';
  };
  draw(Array.isArray(saved) ? saved : []);
  list.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-remove-card]');
    if (!button) return;
    button.disabled = true;
    msg.className = 'acct-msg';
    msg.textContent = '';
    try {
      const { savedCards } = await profileApi('DELETE', { query: `?paymentMethodId=${encodeURIComponent(button.dataset.removeCard)}` });
      draw(savedCards || []);
      msg.textContent = 'Card removed';
      (list.querySelector('[data-remove-card]') || root.querySelector('#cards h2')).focus();
    } catch (err) {
      button.disabled = false;
      msg.className = 'acct-msg is-error';
      msg.textContent = err.message;
    }
  });
}

// The owner's own emails have no guest account. This page sends them to the back end.
function leaveToBackEnd(root, home) {
  if (String(home || '').startsWith('https://')) window.location.replace(home);
  else renderSignedOut(root);
}

async function fetchAccount() {
  const token = await window.OilgateAccount?.getToken?.();
  if (!token) return null;
  const res = await fetch(GUEST_ACCOUNT_URL, { headers: { 'Authorization': `Bearer ${token}` }, signal: AbortSignal.timeout?.(ACCOUNT_WAIT_MS) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.error === 'owner_account') return { owner: true, ownerHome: data.ownerHome };
  if (!res.ok) throw new Error('account unavailable');
  return data;
}

async function loadAndRender(root) {
  const mine = ++view;
  document.body.classList.remove('acct-signin-view');
  root.innerHTML = skeletonHtml();
  try {
    const data = await fetchAccount();
    if (mine !== view) return;
    if (!data) {
      // A saved session whose check did not answer is "try again", not "signed out".
      const account = window.OilgateAccount?.getState?.();
      if (account?.owner) return; // the account menu's next answer moves the owner on
      if (account?.signedIn) renderCheckFailed(root);
      else renderSignedOut(root);
      return;
    }
    if (data.owner) { leaveToBackEnd(root, data.ownerHome); return; }
    renderDashboard(root, data);
    // Links such as /account.html#cards: the section exists only now.
    const target = /^#[a-z]+$/.test(window.location.hash) && root.querySelector(window.location.hash);
    if (target) target.scrollIntoView();
    followPhotoId(root);
  } catch {
    if (mine === view) renderCheckFailed(root);
  }
}

function initAccountPage() {
  const root = document.querySelector('[data-acct-root]');
  if (!root) return;
  let shownFor = null;
  const sync = () => {
    const account = window.OilgateAccount?.getState?.();
    if (account?.owner) {
      // Only the server's answer on this load moves the owner; an old mark alone does not.
      view += 1;
      shownFor = null;
      if (account.ownerChecked) leaveToBackEnd(root, account.ownerHome);
      else if (account.ownerAsked) renderCheckFailed(root, () => window.OilgateAccount.refreshProfile());
      return;
    }
    const since = root.querySelector('[data-acct-since]');
    if (since) since.textContent = memberSinceText();
    const next = account?.signedIn ? `in:${account.user?.id || ''}` : 'out';
    const named = shownFor === 'in:' && account?.signedIn; // same person, now with an id
    const same = shownFor === next || named;
    shownFor = next;
    if (same) return;
    if (account?.signedIn) loadAndRender(root);
    else renderSignedOut(root);
  };
  window.addEventListener('og-account:changed', sync);
  sync();
  // OG-ID was busy and has now renewed the session: carry on without another press.
  getOgIdClient().then((client) => client.auth.onAuthStateChange((event) => {
    if (event === 'TOKEN_REFRESHED') setTimeout(() => root.querySelector('[data-acct-retry]')?.click(), 0);
  })).catch(() => { /* Try Again is still there */ });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAccountPage);
else initAccountPage();
