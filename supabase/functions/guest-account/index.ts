// Supabase Edge Function: guest-account
// Authenticated via canonical Oilgate ID JWT (qapbcjvcslablonfpuyd.supabase.co).
// Auto-provisions ovr_loyalty_accounts (with unique OG-XXXXXX referral code & $25 welcome bonus tracker),
// and returns live profile, upcoming/past stays (joined with guest_id_verifications), loyalty balance/ledger,
// and affiliate referral link + stats from Supabase (ylvgptemlfdjcnjmhgta).

import { isOwnerProfile, ownerAccountBody, readOilgateProfile } from '../_shared/owner-account.ts';
import { escapePostgrestIlike } from '../_shared/postgrest.ts';
import { visibleStays } from '../_shared/guest-stays.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

const PROP_META: Record<string, { name: string; photo: string; address: string; streetAddress: string }> = {
  '603326': { name: 'Oakdale / Unit 1', photo: '/v4-preview/photos/u1/hero.webp', address: 'Akron, OH', streetAddress: '205 Oakdale Ave, Unit 1, Akron, OH 44302' },
  '603323': { name: 'Oakdale / Unit 2', photo: '/v4-preview/photos/u2/hero.webp', address: 'Akron, OH', streetAddress: '205 Oakdale Ave, Unit 2, Akron, OH 44302' },
  '728474': { name: 'Oilgate at Parkgate', photo: '/v4-preview/photos/pg/hero.webp', address: 'Akron, OH', streetAddress: '1535 Parkgate Ave, Akron, OH 44313' }
};

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
}

async function verifyOilgateToken(authHeader: string | null) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetch(`${OGID_SUPABASE_URL}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': OGID_ANON_KEY }
    });
    if (!res.ok) return null;
    const u = await res.json();
    if (!u?.id || !u?.email) return null;
    const meta = u.user_metadata || {};
    let fullName = String(meta.full_name || meta.name || '').trim();
    let avatarUrl = typeof meta.avatar_url === 'string' ? meta.avatar_url : null;
    let avatarColor = typeof meta.avatar_color === 'string' ? meta.avatar_color : null;
    const me = await readOilgateProfile(OGID_SUPABASE_URL, token);
    if (me?.person?.name) fullName = String(me.person.name).trim();
    if (me?.person?.avatar_url) avatarUrl = String(me.person.avatar_url);
    if (me?.person?.avatar_color) avatarColor = String(me.person.avatar_color);
    return {
      id: String(u.id),
      email: String(u.email).trim().toLowerCase(),
      emailConfirmed: Boolean(u.email_confirmed_at ?? u.confirmed_at),
      fullName,
      phone: String(u.phone || meta.phone || '').trim(),
      avatarUrl,
      avatarColor,
      isOwner: isOwnerProfile(me)
    };
  } catch {
    return null;
  }
}

function generateReferralCode(seedName: string): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const prefix = String(seedName || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  const randBytes = new Uint8Array(6);
  crypto.getRandomValues(randBytes);
  let suffix = '';
  for (let i = 0; i < 6; i++) suffix += alphabet[randBytes[i] % alphabet.length];
  return prefix.length >= 2 ? `OG-${prefix}${suffix.slice(0, 4)}` : `OG-${suffix}`;
}

async function listSavedCards(stripeSecret: string, customerId: string) {
  if (!stripeSecret || !customerId) return [];
  try {
    const res = await fetch(
      `https://api.stripe.com/v1/payment_methods?customer=${encodeURIComponent(customerId)}&type=card&limit=10`,
      { headers: { 'Authorization': `Bearer ${stripeSecret}` } }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (Array.isArray(data?.data) ? data.data : []).map((pm: Record<string, unknown>) => {
      const card = (pm.card || {}) as Record<string, unknown>;
      return {
        id: String(pm.id || ''),
        brand: String(card.brand || 'card'),
        last4: String(card.last4 || ''),
        exp_month: Number(card.exp_month || 0),
        exp_year: Number(card.exp_year || 0)
      };
    });
  } catch {
    return [];
  }
}
Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const ogUser = await verifyOilgateToken(req.headers.get('authorization'));
  if (!ogUser) {
    return jsonResponse({ error: 'Valid Oilgate ID session required.' }, 401, origin);
  }
  // The owner's own emails get no guest account, so nothing below runs for them.
  if (ogUser.isOwner) return jsonResponse(ownerAccountBody(ogUser, Deno.env.get('OVR_OWNER_HOME_URL')), 403, origin);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Database configuration unavailable.' }, 503, origin);
  }

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  let profileRow: Record<string, unknown> | null = null;
  const profRes = await fetch(
    `${supabaseUrl}/rest/v1/guest_payment_profiles?ogid_user_id=eq.${encodeURIComponent(ogUser.id)}&select=*`,
    { headers: dbHeaders }
  );
  if (profRes.ok) {
    const rows = await profRes.json().catch(() => []);
    if (Array.isArray(rows) && rows[0]) profileRow = rows[0];
  }
  if (!profileRow) {
    const upsertProf = await fetch(`${supabaseUrl}/rest/v1/guest_payment_profiles?on_conflict=ogid_user_id`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'return=representation,resolution=merge-duplicates' },
      body: JSON.stringify({
        ogid_user_id: ogUser.id,
        email: ogUser.email,
        full_name: ogUser.fullName || null,
        phone: ogUser.phone || null,
        avatar_url: ogUser.avatarUrl || null,
        avatar_color: ogUser.avatarColor || null,
        updated_at: new Date().toISOString()
      })
    });
    if (upsertProf.ok) {
      const rows = await upsertProf.json().catch(() => []);
      if (Array.isArray(rows) && rows[0]) profileRow = rows[0];
    }
  }

  let loyaltyRow: Record<string, unknown> | null = null;
  const loyRes = await fetch(
    `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}&select=*`,
    { headers: dbHeaders }
  );
  if (loyRes.ok) {
    const rows = await loyRes.json().catch(() => []);
    if (Array.isArray(rows) && rows[0]) loyaltyRow = rows[0];
  }
  if (!loyaltyRow) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const code = generateReferralCode(ogUser.fullName || ogUser.email.split('@')[0]);
      const createRes = await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_accounts`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'return=representation' },
        body: JSON.stringify({
          oilgate_user_id: ogUser.id,
          guest_email: ogUser.email,
          points_balance: 0,
          lifetime_points_earned: 0,
          pending_welcome_bonus_cents: 2500,
          welcome_bonus_unlocked: false,
          referral_code: code,
          tier: 'Member'
        })
      });
      if (createRes.ok) {
        const rows = await createRes.json().catch(() => []);
        if (Array.isArray(rows) && rows[0]) { loyaltyRow = rows[0]; break; }
      }
      const retryRes = await fetch(
        `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}&select=*`,
        { headers: dbHeaders }
      );
      if (retryRes.ok) {
        const rows = await retryRes.json().catch(() => []);
        if (Array.isArray(rows) && rows[0]) { loyaltyRow = rows[0]; break; }
      }
    }
  }

  const escapedEmail = escapePostgrestIlike(ogUser.email);
  const bookingsFilter = ogUser.emailConfirmed === true
    ? `or=(oilgate_user_id.eq.${encodeURIComponent(ogUser.id)},guest_email.ilike.${encodeURIComponent(escapedEmail)})`
    : `oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}`;
  const idVerifFilter = ogUser.emailConfirmed === true
    ? `or=(oilgate_user_id.eq.${encodeURIComponent(ogUser.id)},guest_email.ilike.${encodeURIComponent(escapedEmail)})`
    : `oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}`;
  // Backfill oilgate_user_id onto confirmed email-matched rows missing it
  if (ogUser.emailConfirmed === true) {
    await Promise.all([
      fetch(`${supabaseUrl}/rest/v1/ovr_bookings?oilgate_user_id=is.null&guest_email=ilike.${encodeURIComponent(escapedEmail)}`, {
        method: 'PATCH',
        headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ oilgate_user_id: ogUser.id, updated_at: new Date().toISOString() })
      }).catch((e) => console.warn('[guest-account] booking user backfill failed:', e)),
      fetch(`${supabaseUrl}/rest/v1/guest_id_verifications?oilgate_user_id=is.null&guest_email=ilike.${encodeURIComponent(escapedEmail)}`, {
        method: 'PATCH',
        headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ oilgate_user_id: ogUser.id, updated_at: new Date().toISOString() })
      }).catch((e) => console.warn('[guest-account] verif user backfill failed:', e))
    ]);
  }

  const [bookingsRes, verifsRes, ledgerRes, referralsRes, savedCards] = await Promise.all([
    fetch(
      `${supabaseUrl}/rest/v1/ovr_bookings?${bookingsFilter}&order=arrival.desc&limit=1000&select=lodgify_booking_id,lodgify_reservation_id,stripe_payment_intent_id,paypal_order_id,booking_ref,property_id,unit_name,property_address,arrival,departure,check_in,check_out,nights,guests,total_cents,deposit_amount_cents,deposit_cents,deposit_status,deposit_released_at,deposit_refund_id,refunded_at,points_redeemed,points_discount_cents,referral_code,payment_status,status,id_verified,id_verification_status,door_code_eligible,didit_session_id,created_at`,
      { headers: dbHeaders }
    ),
    fetch(
      `${supabaseUrl}/rest/v1/guest_id_verifications?${idVerifFilter}&order=created_at.desc&limit=30&select=booking_ref,status,verified_at,didit_url,door_code_eligible`,
      { headers: dbHeaders }
    ),
    fetch(
      `${supabaseUrl}/rest/v1/ovr_loyalty_ledger?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}&order=created_at.desc&limit=25&select=id,booking_ref,entry_type,points_delta,usd_value_cents,status,note,created_at`,
      { headers: dbHeaders }
    ),
    fetch(
      `${supabaseUrl}/rest/v1/ovr_referrals?referrer_user_id=eq.${encodeURIComponent(ogUser.id)}&order=created_at.desc&limit=50&select=id,referral_code,referred_email,booking_ref,status,reward_points,created_at,completed_at`,
      { headers: dbHeaders }
    ),
    profileRow?.stripe_customer_id
      ? listSavedCards(stripeSecret, String(profileRow.stripe_customer_id))
      : Promise.resolve([])
  ]);

  const bookingsRaw = await visibleStays(bookingsRes.ok ? await bookingsRes.json().catch(() => []) : [], { supabaseUrl, dbHeaders, stripeSecret });
  const verifsRaw: Array<Record<string, unknown>> = verifsRes.ok ? await verifsRes.json().catch(() => []) : [];
  const ledgerRaw: Array<Record<string, unknown>> = ledgerRes.ok ? await ledgerRes.json().catch(() => []) : [];
  const referralsRaw: Array<Record<string, unknown>> = referralsRes.ok ? await referralsRes.json().catch(() => []) : [];

  const verifByRef = new Map<string, Record<string, unknown>>();
  let latestApprovedVerif: Record<string, unknown> | null = null;
  for (const v of Array.isArray(verifsRaw) ? verifsRaw : []) {
    const ref = String(v.booking_ref || '');
    if (ref && !verifByRef.has(ref)) verifByRef.set(ref, v);
    if (v.status === 'approved' && !latestApprovedVerif) latestApprovedVerif = v;
  }

  const accountIdVerified = Boolean(profileRow?.id_verified) || Boolean(latestApprovedVerif);
  const accountIdVerifiedAt = (profileRow?.id_verified_at as string | null)
    || (latestApprovedVerif?.verified_at as string | null)
    || null;

  const todayIso = new Date().toISOString().slice(0, 10);
  const upcoming: Array<Record<string, unknown>> = [];
  const past: Array<Record<string, unknown>> = [];

  for (const b of Array.isArray(bookingsRaw) ? bookingsRaw : []) {
    const ref = String(b.booking_ref || '');
    const propId = String(b.property_id || '');
    const meta = PROP_META[propId] || { name: String(b.unit_name || propId || 'Oilgate Stay'), photo: '/v4-preview/photos/u1/hero.webp', address: 'Akron, OH' };
    const checkIn = String(b.check_in || b.arrival || '');
    const checkOut = String(b.check_out || b.departure || '');
    const v = verifByRef.get(ref);
    const idVerified = Boolean(b.id_verified)
      || b.id_verification_status === 'approved'
      || v?.status === 'approved'
      || accountIdVerified;
    const doorCodeEligible = Boolean(b.door_code_eligible) || Boolean(v?.door_code_eligible) || idVerified;
    const rawDeposit = b.deposit_cents != null ? Number(b.deposit_cents) : (b.deposit_amount_cents != null ? Number(b.deposit_amount_cents) : 0);
    const depositCents = Number.isFinite(rawDeposit) && rawDeposit >= 0 ? rawDeposit : 0;
    const rawDepStatus = String(b.deposit_status || '').trim().toLowerCase();
    const depositStatus = depositCents === 0 && (!rawDepStatus || rawDepStatus === 'not_applicable') ? 'none' : (rawDepStatus || (depositCents > 0 ? 'held' : 'none'));
    const depositReleasedAt = (b.deposit_released_at as string | null) || (b.refunded_at as string | null) || null;
    const stayStatus = String(b.status || (b.payment_status === 'paid' ? 'confirmed' : b.payment_status) || 'confirmed');
    const isPaid = b.payment_status === 'paid' || stayStatus === 'confirmed' || stayStatus === 'completed';
    const verifiedStreetAddress = idVerified && isPaid
      ? (String(b.property_address || (meta as { streetAddress?: string }).streetAddress || '').trim() || null)
      : null;

    const item = {
      booking_ref: ref,
      property_id: propId,
      unit_name: String(b.unit_name || meta.name),
      photo_url: meta.photo,
      address: meta.address,
      property_address: verifiedStreetAddress,
      check_in: checkIn,
      check_out: checkOut,
      nights: Number(b.nights || 1),
      guests: Number(b.guests || 1),
      total_cents: Number(b.total_cents || 0),
      deposit_cents: depositCents,
      deposit_status: depositStatus,
      deposit_released_at: depositReleasedAt,
      deposit_refund_id: (b.deposit_refund_id as string | null) || null,
      points_redeemed: Number(b.points_redeemed || 0),
      points_discount_cents: Number(b.points_discount_cents || 0),
      referral_code: (b.referral_code as string | null) || null,
      id_verified: idVerified,
      id_verification_status: idVerified ? 'approved' : String(v?.status || b.id_verification_status || 'pending'),
      didit_url: (v?.didit_url as string | null) || null,
      door_code_eligible: doorCodeEligible,
      door_code_status: 'Activates at 2:45 PM on check-in day',
      check_in_time: '3:00 PM',
      check_out_time: '11:00 AM',
      status: stayStatus
    };

    if (checkOut && checkOut < todayIso) past.push(item);
    else upcoming.push(item);
  }

  const pointsBalance = Number(loyaltyRow?.points_balance || 0);
  const lifetimePoints = Number(loyaltyRow?.lifetime_points_earned || 0);
  const dollarValueCents = Math.floor((pointsBalance / 2000) * 100);
  const pendingWelcomeCents = Number(loyaltyRow?.pending_welcome_bonus_cents ?? 2500);
  const welcomeUnlocked = Boolean(loyaltyRow?.welcome_bonus_unlocked);
  const referralCode = String(loyaltyRow?.referral_code || generateReferralCode(ogUser.fullName));

  const referralsList = Array.isArray(referralsRaw) ? referralsRaw : [];
  const refStats = { total: referralsList.length, clicked: 0, booked: 0, completed: 0, awarded: 0, friends_booked: 0, completed_awarded: 0, total_points_earned: 0 };
  for (const r of referralsList) {
    const st = String(r.status || 'clicked').toLowerCase();
    if (st === 'clicked') refStats.clicked++;
    else if (st === 'booked') { refStats.booked++; refStats.friends_booked++; }
    else if (st === 'completed') { refStats.completed++; refStats.friends_booked++; refStats.completed_awarded++; refStats.total_points_earned += Number(r.reward_points || 0); }
    else if (st === 'awarded') {
      refStats.awarded++;
      refStats.friends_booked++;
      refStats.completed_awarded++;
      refStats.total_points_earned += Number(r.reward_points || 0);
    }
  }

  return jsonResponse({
    profile: {
      oilgate_user_id: ogUser.id,
      name: String(profileRow?.full_name || ogUser.fullName || ''),
      email: String(profileRow?.email || ogUser.email),
      phone: String(profileRow?.phone || ogUser.phone || ''),
      avatar_url: (profileRow?.avatar_url as string | null) || ogUser.avatarUrl || null,
      avatar_color: (profileRow?.avatar_color as string | null) || ogUser.avatarColor || '#012342',
      id_verified: accountIdVerified,
      id_verified_at: accountIdVerifiedAt,
      saved_payment_methods: savedCards
    },
    stays: { upcoming, past },
    loyalty: {
      program_name: 'Oilgate ID Rewards',
      points_balance: pointsBalance,
      lifetime_points_earned: lifetimePoints,
      dollar_value_cents: dollarValueCents,
      earn_rate_pts_per_dollar: 100,
      redeem_pts_per_dollar: 2000,
      max_redemption_percent: 100,
      pending_welcome_bonus_cents: pendingWelcomeCents,
      welcome_bonus_unlocked: welcomeUnlocked,
      ledger: Array.isArray(ledgerRaw) ? ledgerRaw : []
    },
    referrals: {
      referral_code: referralCode,
      referral_url: `https://vacationrentals.oilgaterealty.com/direct/?ref=${encodeURIComponent(referralCode)}`,
      reward_points_per_referral: 50000,
      reward_usd_per_referral: 25,
      stats: refStats,
      items: referralsList
    }
  }, 200, origin);
});
