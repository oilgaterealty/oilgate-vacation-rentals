// Oilgate Vacation Rentals - Guest Account, Stays, Loyalty & Affiliate Portal

const GUEST_ACCOUNT_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account';
const DIDIT_SESSION_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/didit-create-session';

const PREVIEW_DATA = {
  preview: true,
  profile: {
    oilgate_user_id: 'preview-guest-001',
    name: 'Jordan Taylor',
    email: 'jordan.taylor@example.com',
    phone: '(330) 555-0194',
    avatar_url: null,
    avatar_color: '#012342',
    id_verified: true,
    id_verified_at: '2026-12-18T14:20:00Z',
    saved_payment_methods: [
      { id: 'pm_preview_1', brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2029 }
    ]
  },
  stays: {
    upcoming: [
      {
        booking_ref: 'OVR-270108-U1',
        property_id: '603326',
        unit_name: 'Oakdale / Unit 1',
        photo_url: '/v4-preview/photos/u1/hero.webp',
        address: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
        property_address: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
        street_address: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
        check_in: '2027-01-08',
        check_out: '2027-01-10',
        nights: 2,
        guests: 4,
        total_cents: 26800,
        deposit_cents: 10000,
        deposit_status: 'held',
        deposit_released_at: null,
        id_verified: true,
        id_verification_status: 'approved',
        didit_url: null,
        door_code_eligible: true,
        door_code_status: 'Activates at 2:45 PM on check-in day',
        check_in_time: '3:00 PM',
        check_out_time: '11:00 AM',
        status: 'confirmed'
      }
    ],
    past: [
      {
        booking_ref: 'OVR-261016-PG',
        property_id: '728474',
        unit_name: 'Oilgate at Parkgate',
        photo_url: '/v4-preview/photos/pg/hero.webp',
        address: '1535 Parkgate Ave, Akron, OH 44313',
        property_address: '1535 Parkgate Ave, Akron, OH 44313',
        street_address: '1535 Parkgate Ave, Akron, OH 44313',
        check_in: '2026-10-16',
        check_out: '2026-10-18',
        nights: 2,
        guests: 3,
        total_cents: 27400,
        deposit_cents: 10000,
        deposit_status: 'released',
        deposit_released_at: '2026-10-20T16:00:00Z',
        id_verified: true,
        id_verification_status: 'approved',
        didit_url: null,
        door_code_eligible: true,
        door_code_status: 'Completed stay',
        check_in_time: '3:00 PM',
        check_out_time: '11:00 AM',
        status: 'completed'
      }
    ]
  },
  loyalty: {
    program_name: 'Oilgate ID Rewards',
    points_balance: 34500,
    lifetime_points_earned: 34500,
    dollar_value_cents: 1725,
    earn_rate_pts_per_dollar: 100,
    redeem_pts_per_dollar: 2000,
    max_redemption_percent: 100,
    pending_welcome_bonus_cents: 2500,
    welcome_bonus_unlocked: false,
    ledger: [
      {
        id: 'led-1',
        booking_ref: 'OVR-270108-U1',
        entry_type: 'stay_earn',
        points_delta: 26800,
        usd_value_cents: 1340,
        status: 'pending_checkout',
        note: 'Oakdale / Unit 1 stay (awards after checkout)',
        created_at: '2026-12-18T14:15:00Z'
      },
      {
        id: 'led-2',
        booking_ref: 'OVR-261016-PG',
        entry_type: 'stay_earn',
        points_delta: 27400,
        usd_value_cents: 1370,
        status: 'awarded',
        note: 'Oilgate at Parkgate completed stay',
        created_at: '2026-10-18T16:00:00Z'
      },
      {
        id: 'led-3',
        booking_ref: null,
        entry_type: 'adjustment',
        points_delta: 7100,
        usd_value_cents: 355,
        status: 'awarded',
        note: 'Direct booking loyalty bonus',
        created_at: '2026-10-18T16:05:00Z'
      }
    ]
  },
  referrals: {
    referral_code: 'OG-JORD4829',
    referral_url: 'https://vacationrentals.oilgaterealty.com/direct/?ref=OG-JORD4829',
    reward_points_per_referral: 50000,
    reward_usd_per_referral: 25,
    stats: { total: 2, clicked: 0, booked: 1, completed: 0, awarded: 1, friends_booked: 2, completed_awarded: 1, total_points_earned: 50000 },
    items: []
  }
};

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
function renderSignedOut(root) {
  root.innerHTML = `
    <section class="acct-gate" data-acct-signed-out>
      <h2>Sign in with Oilgate ID</h2>
      <p>View your upcoming Akron stays, smart-lock door code status, refundable security deposit tracker, Oilgate ID Rewards points, and personal referral link in one place.</p>
      <div class="acct-gate-perks">
        <div class="acct-perk"><strong>Stays &amp; Door Codes</strong><span>Photo ID badge, live refundable deposit status, and 2:45 PM smart-lock activation.</span></div>
        <div class="acct-perk"><strong>Oilgate ID Rewards</strong><span>Included automatically with Oilgate ID &mdash; 100 pts/$1 earned, 2,000 pts = $1 redeemed, plus $25 Welcome Bonus.</span></div>
        <div class="acct-perk"><strong>Refer &amp; Earn</strong><span>Share your personal link and earn 50,000 pts ($25) per completed stay.</span></div>
      </div>
      <div class="acct-gate-actions">
        <button type="button" class="acct-btn acct-btn--primary" data-acct-signin>Sign in with Oilgate ID</button>
        <button type="button" class="acct-btn acct-btn--outline" data-acct-signup>Create Oilgate ID</button>
      </div>
    </section>
  `;
  root.querySelector('[data-acct-signin]')?.addEventListener('click', () => window.OilgateAccount?.openAuthModal?.('signin'));
  root.querySelector('[data-acct-signup]')?.addEventListener('click', () => window.OilgateAccount?.openAuthModal?.('signup'));
}

function renderDashboard(root, data) {
  const p = data.profile || {};
  const stays = data.stays || { upcoming: [], past: [] };
  const loy = data.loyalty || {};
  const ref = data.referrals || {};
  const isPreview = Boolean(data.preview);

  const previewBanner = document.querySelector('[data-acct-preview-pill]');
  if (previewBanner) previewBanner.hidden = !isPreview;

  const safeAvatarUrl = safeHttpsUrl(p.avatar_url);
  const avatarHtml = safeAvatarUrl
    ? `<img src="${esc(safeAvatarUrl)}" alt="">`
    : `<span>${esc(initialsOf(p.name, p.email))}</span>`;
  const idControlHtml = p.id_verified
    ? '<span class="acct-badge acct-badge--verified" data-acct-id-verified>Photo ID Verified &#10003;</span>'
    : '<button type="button" class="acct-btn acct-btn--gold" data-acct-verify-id>Verify Photo ID (30 sec)</button>';
  const savedCardSummary = Array.isArray(p.saved_payment_methods) && p.saved_payment_methods.length
    ? `<span class="acct-badge acct-badge--muted">${esc(String(p.saved_payment_methods[0].brand || 'Card').toUpperCase())} &bull;&bull;&bull;&bull; ${esc(p.saved_payment_methods[0].last4)}</span>`
    : '';

  const upcomingHtml = stays.upcoming?.length
    ? stays.upcoming.map(s => renderStayCard(s, false)).join('')
    : '<div class="acct-empty"><p>No upcoming stays yet. Book direct for $0 cleaning fees and 5% back in Oilgate ID Rewards.</p><a class="acct-btn acct-btn--primary" href="/#availability">Browse Akron Homes</a></div>';
  const pastHtml = stays.past?.length
    ? `<div style="margin-top:18px"><h3 style="margin:0 0 10px;font-size:15px;color:#535c67;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;">Past Stays</h3><div class="acct-stays-list">${stays.past.map(s => renderStayCard(s, true)).join('')}</div></div>`
    : '';

  const ptsBalance = Number(loy.points_balance || 0);
  const valUsd = fmtUsd(loy.dollar_value_cents ?? Math.floor((ptsBalance / 2000) * 100));
  const welcomeUnlocked = Boolean(loy.welcome_bonus_unlocked);
  const hasUpcoming = (stays.upcoming?.length || 0) > 0;
  const welcomePct = welcomeUnlocked ? 100 : (hasUpcoming ? 60 : 20);
  const welcomeStatus = welcomeUnlocked
    ? '<span class="acct-badge acct-badge--verified">Unlocked &#10003;</span>'
    : (hasUpcoming ? '<span class="acct-badge acct-badge--pending">Unlocks at Checkout</span>' : '<span class="acct-badge acct-badge--muted">Locked</span>');
  const welcomeNote = welcomeUnlocked
    ? 'Your $25 Welcome Bonus (50,000 pts) has been credited to your balance.'
    : 'Unlocks automatically after your first completed stay or completed friend referral.';

  const ledgerRows = Array.isArray(loy.ledger) && loy.ledger.length
    ? loy.ledger.map(item => {
        const delta = Number(item.points_delta || 0);
        const sign = delta >= 0 ? '+' : '';
        const cls = item.status === 'pending_checkout' ? 'is-pend' : (delta >= 0 ? 'is-pos' : 'is-neg');
        const stLabel = String(item.status || 'awarded').replace(/_/g, ' ');
        return `<div class="acct-ledger-row"><div><div class="acct-ledger-note">${esc(item.note || item.entry_type)}</div><div class="acct-ledger-date">${esc(fmtDate(item.created_at))} &middot; ${esc(stLabel)}</div></div><div class="acct-ledger-pts ${cls}">${sign}${delta.toLocaleString('en-US')} pts</div></div>`;
      }).join('')
    : '<p class="acct-policy-foot" style="margin-top:0">No points activity yet. Points appear here once you complete your first direct stay or referral.</p>';

  const refUrl = ref.referral_url || 'https://vacationrentals.oilgaterealty.com/direct/';
  const refStats = ref.stats || { total: 0, awarded: 0, total_points_earned: 0 };
  root.innerHTML = `
    <div class="acct-stack" data-acct-signed-in>
      <section class="acct-card" aria-label="Account header">
        <div class="acct-profile-row">
          <div class="acct-profile-id">
            <div class="acct-avatar" style="background:${esc(safeHexColor(p.avatar_color, '#012342'))}">${avatarHtml}</div>
            <div>
              <h2 class="acct-name">${esc(p.name || 'Oilgate Guest')}</h2>
              <p class="acct-email">${esc(p.email || '')}${p.phone ? ' &middot; ' + esc(p.phone) : ''}</p>
            </div>
          </div>
          <div class="acct-profile-actions">
            ${idControlHtml}
            ${savedCardSummary}
            <button type="button" class="acct-btn acct-btn--danger" data-acct-signout>${isPreview ? 'Exit Preview' : 'Sign Out'}</button>
          </div>
        </div>
        <div class="acct-policy-foot" data-acct-didit-msg role="status" aria-live="polite" hidden></div>
      </section>

      <section class="acct-card" aria-labelledby="acct-stays-heading">
        <div class="acct-card-head">
          <div>
            <h2 class="acct-card-title" id="acct-stays-heading">My Stays</h2>
            <p class="acct-card-sub">Upcoming &amp; past reservations, smart-lock door code status, and live refundable security deposit status.</p>
          </div>
          <a class="acct-btn acct-btn--outline" href="/#availability">Book Another Stay</a>
        </div>
        <div class="acct-stays-list">${upcomingHtml}</div>
        ${pastHtml}
      </section>

      <div class="acct-two-col">
        <section class="acct-card" aria-labelledby="acct-rewards-heading">
          <div class="acct-card-head">
            <div>
              <h2 class="acct-card-title" id="acct-rewards-heading">Oilgate ID Rewards</h2>
              <p class="acct-card-sub">Automatically included with every Oilgate ID &mdash; no separate signup.</p>
            </div>
            <span class="acct-badge acct-badge--navy">5% Back</span>
          </div>
          <div class="acct-loyalty-hero">
            <div>
              <div class="acct-pts-big" data-acct-points>${ptsBalance.toLocaleString('en-US')} pts</div>
              <div class="acct-pts-val">${esc(valUsd)} redeemable stay credit</div>
            </div>
          </div>
          <p class="acct-loyalty-rule">100 pts/$1 earned &middot; 2,000 pts = $1 redeemed &mdash; up to 100% of any stay.</p>
          <div class="acct-welcome-box">
            <div class="acct-welcome-top"><span>$25 Welcome Bonus</span>${welcomeStatus}</div>
            <div class="acct-progress-track" role="progressbar" aria-valuenow="${welcomePct}" aria-valuemin="0" aria-valuemax="100">
              <div class="acct-progress-fill" style="width:${welcomePct}%"></div>
            </div>
            <p class="acct-welcome-note">${esc(welcomeNote)}</p>
          </div>
          <h3 style="margin:0 0 8px;font-size:14px;color:#012342;">Recent Points Activity</h3>
          <div class="acct-ledger">${ledgerRows}</div>
          <p class="acct-policy-foot">Points award after checkout completes and may be forfeited for house-rule violations or property damage.</p>
        </section>

        <section class="acct-card" aria-labelledby="acct-refer-heading">
          <div class="acct-card-head">
            <div>
              <h2 class="acct-card-title" id="acct-refer-heading">Refer &amp; Earn</h2>
              <p class="acct-card-sub">Earn <strong>50,000 pts ($25)</strong> for every friend who completes a direct stay.</p>
            </div>
            <span class="acct-badge acct-badge--navy">${esc(ref.referral_code || 'OG-MEMBER')}</span>
          </div>
          <label for="acct-ref-url" style="display:block;font-size:12.5px;font-weight:600;color:#17202b;">Your Personal Affiliate Link</label>
          <div class="acct-ref-input-row">
            <input id="acct-ref-url" class="acct-ref-input" type="text" readonly value="${esc(refUrl)}" aria-label="Personal referral link">
            <button type="button" class="acct-btn acct-btn--gold" data-acct-copy-ref>Copy Link</button>
          </div>
          <div class="acct-ref-stats">
            <div class="acct-stat"><span class="acct-stat-val" data-acct-ref-booked>${Number(refStats.friends_booked ?? ((refStats.booked || 0) + (refStats.completed || 0) + (refStats.awarded || 0)))}</span><span class="acct-stat-lbl">Friends Booked</span></div>
            <div class="acct-stat"><span class="acct-stat-val" data-acct-ref-completed>${Number(refStats.completed_awarded ?? ((refStats.completed || 0) + (refStats.awarded || 0)))}</span><span class="acct-stat-lbl">Completed &amp; Awarded</span></div>
            <div class="acct-stat"><span class="acct-stat-val" data-acct-ref-points>${Number(refStats.total_points_earned || 0).toLocaleString('en-US')}</span><span class="acct-stat-lbl">Bonus Pts</span></div>
          </div>
          <p class="acct-policy-foot">Share your link anywhere. When your friend books direct through your link and completes their stay, 50,000 pts ($25) are added to your Oilgate ID Rewards balance.</p>
        </section>
      </div>
    </div>
  `;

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

  root.querySelector('[data-acct-signout]')?.addEventListener('click', () => {
    if (isPreview) { window.location.href = '/account.html'; return; }
    window.OilgateAccount?.signOut?.();
    renderSignedOut(root);
  });

  const verifyBtn = root.querySelector('[data-acct-verify-id]');
  const diditMsg = root.querySelector('[data-acct-didit-msg]');
  verifyBtn?.addEventListener('click', async () => {
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Starting Photo ID check...';
    if (diditMsg) { diditMsg.hidden = false; diditMsg.textContent = 'Connecting to secure photo ID verification...'; }
    try {
      const token = await window.OilgateAccount?.getToken?.();
      const firstStay = stays.upcoming?.[0];
      const res = await fetch(DIDIT_SESSION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { 'Authorization': `Bearer ${token}` } : {}) },
        body: JSON.stringify({
          booking_ref: firstStay?.booking_ref || null,
          guest_email: p.email, guest_name: p.name, guest_phone: p.phone,
          oilgate_user_id: p.oilgate_user_id,
          return_url: `${window.location.origin}/account.html?didit_return=1`
        })
      });
      const out = await res.json().catch(() => ({}));
      if (out.already_verified) { await loadAndRender(root); return; }
      const safeDidit = safeDiditUrl(out.didit_url);
      if (safeDidit) { window.location.href = safeDidit; return; }
      if (out.didit_url) { throw new Error('Invalid verification link received.'); }
      throw new Error(out.error || 'Unable to start verification right now.');
    } catch (err) {
      if (diditMsg) { diditMsg.hidden = false; diditMsg.textContent = err?.message || 'Unable to start Photo ID verification right now.'; }
      verifyBtn.disabled = false;
      verifyBtn.textContent = 'Verify Photo ID (30 sec)';
    }
  });
}

// The owner's own emails have no guest account. This page sends them to the back end.
function leaveToBackEnd(root, home) {
  if (String(home || '').startsWith('https://')) window.location.replace(home);
  else renderSignedOut(root);
}

async function loadAndRender(root) {
  const params = new URLSearchParams(window.location.search);
  if (params.get('preview_signed_in') === '1') { renderDashboard(root, PREVIEW_DATA); return; }
  const token = await window.OilgateAccount?.getToken?.();
  if (!token) { renderSignedOut(root); return; }

  root.innerHTML = '<div class="acct-card acct-loading">Loading your Oilgate account, stays &amp; rewards...</div>';
  try {
    const res = await fetch(GUEST_ACCOUNT_URL, { headers: { 'Authorization': `Bearer ${token}` } });
    if (res.status === 401) { renderSignedOut(root); return; }
    if (res.status === 403) {
      const { error, ownerHome } = await res.json().catch(() => ({}));
      if (error === 'owner_account') { leaveToBackEnd(root, ownerHome); return; }
    }
    if (!res.ok) throw new Error('Unable to load your account right now.');
    const data = await res.json();
    renderDashboard(root, data);
  } catch (err) {
    root.innerHTML = `<section class="acct-gate"><h2>Couldn&#39;t load your account</h2><p>${esc(err?.message || 'Please refresh to try again.')}</p><div class="acct-gate-actions"><button type="button" class="acct-btn acct-btn--primary" data-acct-reload>Try Again</button></div></section>`;
    root.querySelector('[data-acct-reload]')?.addEventListener('click', () => window.location.reload());
  }
}

function initAccountPage() {
  const root = document.querySelector('[data-acct-root]');
  if (!root) return;
  const params = new URLSearchParams(window.location.search);
  if (params.get('preview_signed_in') === '1') { renderDashboard(root, PREVIEW_DATA); return; }
  let loadedForSignedIn = null;
  const sync = () => {
    const account = window.OilgateAccount?.getState?.();
    if (account?.owner) {
      if (account.ownerChecked) leaveToBackEnd(root, account.ownerHome);
      return;
    }
    const isSignedIn = Boolean(account?.signedIn);
    if (loadedForSignedIn === isSignedIn) return;
    loadedForSignedIn = isSignedIn;
    loadAndRender(root);
  };
  window.addEventListener('og-account:changed', sync);
  setTimeout(sync, 120);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAccountPage);
else initAccountPage();
