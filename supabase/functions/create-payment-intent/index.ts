import { checkLodgifyAvailability } from '../_shared/lodgify.ts';
// Supabase Edge Function: create-payment-intent
// Server-authoritative Stripe PaymentIntent creation with automatic_payment_methods
// supporting Cards, Apple Pay, Google Pay, Cash App Pay, and PayPal.
// Option A: Always uses capture_method=automatic (real captured charge, never an
// expiring 5-day pre-authorization hold) for stays + refundable security deposits
// and standalone deposit links for Lodgify-synced OTA stays.

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const PROPERTIES: Record<string, { name: string; streetAddress: string; nightlyCents: number; maxGuests: number }> = {
  '603326': { name: 'Oakdale / Unit 1', streetAddress: '205 Oakdale Ave, Unit 1, Akron, OH 44302', nightlyCents: 11302, maxGuests: 6 },
  '603323': { name: 'Oakdale / Unit 2', streetAddress: '205 Oakdale Ave, Unit 2, Akron, OH 44302', nightlyCents: 11674, maxGuests: 6 },
  '728474': { name: 'Oilgate at Parkgate', streetAddress: '1535 Parkgate Ave, Akron, OH 44313', nightlyCents: 11738, maxGuests: 6 }
};

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
const VALID_CHANNELS = new Set(['direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify']);
const DEPOSIT_MIN_CENTS = 10000;
type DepositPolicyTier = {
  tier_code: string;
  min_nights: number;
  max_nights: number | null;
  deposit_cents: number;
  label: string;
  description: string;
  policy_summary?: string;
  release_window_days?: number;
  active?: boolean;
};

const DEFAULT_DEPOSIT_POLICY_TIERS: DepositPolicyTier[] = [
  {
    tier_code: 'short_stay',
    min_nights: 1,
    max_nights: 6,
    deposit_cents: 10000,
    label: '1–6 nights',
    description: '$100 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5,
    active: true
  },
  {
    tier_code: 'weekly_stay',
    min_nights: 7,
    max_nights: 27,
    deposit_cents: 50000,
    label: '7–27 nights',
    description: '$500 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5,
    active: true
  },
  {
    tier_code: 'monthly_stay',
    min_nights: 28,
    max_nights: null,
    deposit_cents: 100000,
    label: '28+ nights',
    description: '$1,000 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5,
    active: true
  }
];
const MIN_DEPOSIT_CENTS = 2500;
const MAX_DEPOSIT_CENTS = 500000;
const DEFAULT_AUTO_REFUND_DELAY_HOURS = 48;
const DEFAULT_CHECKOUT_HOUR_UTC = 16; // 11:00 AM Akron EST checkout -> +48h = 2 days post-checkout
const MAX_AUTO_REFUND_DELAY_HOURS = 336;
const POINTS_PER_DOLLAR_REDEEM = 2000;
function normalizeReferralCode(raw: unknown): string | null {
  const clean = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
  return clean.length >= 3 ? clean : null;
}

const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

async function verifyOilgateUser(authHeader: string | null): Promise<{ id: string; email: string; fullName: string; phone: string } | null> {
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
    return {
      id: String(u.id),
      email: String(u.email).trim().toLowerCase(),
      fullName: String(meta.full_name || meta.name || '').trim(),
      phone: String(u.phone || meta.phone || '').trim()
    };
  } catch {
    return null;
  }
}

async function resolveOrCreateStripeCustomer(opts: {
  stripeSecret: string;
  supabaseUrl: string;
  serviceRoleKey: string;
  ogUser: { id: string; email: string; fullName: string; phone: string } | null;
  guestName: string;
  guestEmail: string;
  guestPhone: string;
  saveCard: boolean;
}): Promise<{ customerId: string | null; customerSessionClientSecret: string | null }> {
  const { stripeSecret, supabaseUrl, serviceRoleKey, ogUser, guestName, guestEmail, guestPhone, saveCard } = opts;
  if (!ogUser && !saveCard) return { customerId: null, customerSessionClientSecret: null };
  const effectiveEmail = (ogUser?.email || guestEmail || '').trim().toLowerCase();
  if (!effectiveEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effectiveEmail)) {
    return { customerId: null, customerSessionClientSecret: null };
  }
  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  let existingCustomerId: string | null = null;
  if (supabaseUrl && serviceRoleKey && ogUser) {
    const profRes = await fetch(
      `${supabaseUrl}/rest/v1/guest_payment_profiles?ogid_user_id=eq.${encodeURIComponent(ogUser.id)}&select=stripe_customer_id`,
      { headers: dbHeaders }
    ).catch(() => null);
    if (profRes?.ok) {
      const rows = await profRes.json().catch(() => []);
      if (Array.isArray(rows) && rows[0]?.stripe_customer_id) {
        existingCustomerId = String(rows[0].stripe_customer_id);
      }
    }
  }

  let customerId = existingCustomerId;
  if (!customerId) {
    const listRes = await fetch(
      `https://api.stripe.com/v1/customers?email=${encodeURIComponent(effectiveEmail)}&limit=1`,
      { headers: { 'Authorization': `Bearer ${stripeSecret}` } }
    ).catch(() => null);
    if (listRes?.ok) {
      const listJson = await listRes.json().catch(() => null);
      if (Array.isArray(listJson?.data) && listJson.data[0]?.id) {
        customerId = String(listJson.data[0].id);
      }
    }
  }

  if (!customerId) {
    const cForm = new URLSearchParams();
    cForm.set('email', effectiveEmail);
    if (guestName || ogUser?.fullName) cForm.set('name', guestName || ogUser?.fullName || '');
    if (guestPhone || ogUser?.phone) cForm.set('phone', guestPhone || ogUser?.phone || '');
    if (ogUser?.id) cForm.set('metadata[ogid_user_id]', ogUser.id);
    const createRes = await fetch('https://api.stripe.com/v1/customers', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: cForm.toString()
    }).catch(() => null);
    if (createRes?.ok) {
      const created = await createRes.json().catch(() => null);
      if (created?.id) customerId = String(created.id);
    }
  }

  if (customerId && supabaseUrl && serviceRoleKey && ogUser) {
    await fetch(`${supabaseUrl}/rest/v1/guest_payment_profiles?on_conflict=ogid_user_id`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'resolution=merge-duplicates' },
      body: JSON.stringify({
        ogid_user_id: ogUser.id,
        email: effectiveEmail,
        full_name: guestName || ogUser.fullName || null,
        phone: guestPhone || ogUser.phone || null,
        stripe_customer_id: customerId,
        updated_at: new Date().toISOString()
      })
    }).catch(() => undefined);
  }

  let customerSessionClientSecret: string | null = null;
  if (customerId) {
    const csForm = new URLSearchParams();
    csForm.set('customer', customerId);
    csForm.set('components[payment_element][enabled]', 'true');
    csForm.set('components[payment_element][features][payment_method_redisplay]', 'enabled');
    csForm.set('components[payment_element][features][payment_method_save]', 'enabled');
    csForm.set('components[payment_element][features][payment_method_save_usage]', 'off_session');
    const csRes = await fetch('https://api.stripe.com/v1/customer_sessions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: csForm.toString()
    }).catch(() => null);
    if (csRes?.ok) {
      const csJson = await csRes.json().catch(() => null);
      if (csJson?.client_secret) customerSessionClientSecret = String(csJson.client_secret);
    }
  }

  return { customerId, customerSessionClientSecret };
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function parseIsoUtc(val: unknown): number | null {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return null;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime();
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin)
    }
  });
}

function resolveDefaultDepositCents(): number {
  const raw = Number(Deno.env.get('OVR_DEFAULT_DEPOSIT_CENTS') || String(DEPOSIT_MIN_CENTS));
  if (Number.isInteger(raw) && raw >= MIN_DEPOSIT_CENTS && raw <= MAX_DEPOSIT_CENTS) {
    return raw;
  }
  return DEPOSIT_MIN_CENTS;
}

type DepositRule = {
  tier: string;
  tierCode: string;
  label: string;
  description: string;
  minNights: number;
  maxNights: number | null;
  nights: number;
  source: 'db' | 'fallback' | 'explicit_override';
};

async function loadActiveDepositTiers(
  supabaseUrl: string,
  serviceRoleKey: string
): Promise<{ tiers: DepositPolicyTier[]; source: 'db' | 'fallback' }> {
  if (!supabaseUrl || !serviceRoleKey) {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/ovr_deposit_policy_tiers?active=eq.true&order=min_nights.asc&select=tier_code,min_nights,max_nights,deposit_cents,label,description,policy_summary,release_window_days,active`,
      {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          Accept: 'application/json'
        }
      }
    );
    if (!res.ok) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    }
    const valid: DepositPolicyTier[] = rows
      .filter((r: Record<string, unknown>) =>
        typeof r?.tier_code === 'string' &&
        Number.isInteger(Number(r?.min_nights)) &&
        Number.isInteger(Number(r?.deposit_cents)) &&
        Number(r?.deposit_cents) >= 0
      )
      .map((r: Record<string, unknown>) => ({
        tier_code: String(r.tier_code),
        min_nights: Number(r.min_nights),
        max_nights: r.max_nights == null ? null : Number(r.max_nights),
        deposit_cents: Number(r.deposit_cents),
        label: String(r.label || ''),
        description: String(r.description || ''),
        policy_summary: typeof r.policy_summary === 'string' ? r.policy_summary : undefined,
        release_window_days: r.release_window_days == null ? 5 : Number(r.release_window_days),
        active: true
      }))
      .sort((a, b) => a.min_nights - b.min_nights);
    if (valid.length === 0) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    return { tiers: valid, source: 'db' };
  } catch {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
}

function calculateSecurityDepositCents(
  nights: number,
  tiers: DepositPolicyTier[] = DEFAULT_DEPOSIT_POLICY_TIERS,
  source: 'db' | 'fallback' = 'fallback'
): { depositAmountCents: number; depositRule: DepositRule } {
  const safeNights = Number.isInteger(nights) && nights >= 1 ? nights : 1;
  const activeTiers = (Array.isArray(tiers) && tiers.length > 0 ? tiers : DEFAULT_DEPOSIT_POLICY_TIERS)
    .slice()
    .sort((a, b) => a.min_nights - b.min_nights);
  const matched =
    activeTiers.find((t) => safeNights >= t.min_nights && (t.max_nights == null || safeNights <= t.max_nights)) ||
    activeTiers[activeTiers.length - 1] ||
    DEFAULT_DEPOSIT_POLICY_TIERS[0];
  return {
    depositAmountCents: matched.deposit_cents,
    depositRule: {
      tier: matched.tier_code,
      tierCode: matched.tier_code,
      label: matched.label,
      description: matched.description,
      minNights: matched.min_nights,
      maxNights: matched.max_nights,
      nights: safeNights,
      source
    }
  };
}

function resolveAutoRefundDelayHours(requested: unknown): number {
  const envDefaultRaw = Number(Deno.env.get('OVR_AUTO_REFUND_DELAY_HOURS') || String(DEFAULT_AUTO_REFUND_DELAY_HOURS));
  const envDefault =
    Number.isInteger(envDefaultRaw) && envDefaultRaw >= 1 && envDefaultRaw <= MAX_AUTO_REFUND_DELAY_HOURS
      ? envDefaultRaw
      : DEFAULT_AUTO_REFUND_DELAY_HOURS;

  if (requested == null || requested === '') return envDefault;
  const parsed = Number(requested);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_AUTO_REFUND_DELAY_HOURS) {
    return parsed;
  }
  return envDefault;
}

function computeAutoRefundAt(checkoutDate: string, delayHours: number): string | null {
  const checkoutMs = parseIsoUtc(checkoutDate);
  if (checkoutMs === null) return null;
  const refundMs = checkoutMs + (DEFAULT_CHECKOUT_HOUR_UTC + delayHours) * 3600000;
  return new Date(refundMs).toISOString();
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method === 'GET') {
    const supabaseUrlGet = Deno.env.get('SUPABASE_URL') || '';
    const serviceRoleKeyGet = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const { tiers, source } = await loadActiveDepositTiers(supabaseUrlGet, serviceRoleKeyGet);
    return jsonResponse({ ok: true, source, tiers }, 200, origin);
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  const stripeMode = Deno.env.get('STRIPE_MODE') === 'live' ? 'live' : 'test';
  if (!stripeSecret) {
    return jsonResponse({ error: 'Stripe secret key is not configured.' }, 503, origin);
  }
  if (stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
    return jsonResponse({ error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' }, 500, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const requestedMode = String(body.mode || body.checkoutMode || 'stay_with_deposit').trim();
  if (!VALID_MODES.has(requestedMode)) {
    return jsonResponse({ error: 'Unsupported checkout mode.' }, 400, origin);
  }
  const checkoutMode = requestedMode as 'stay_with_deposit' | 'security_deposit_only' | 'stay_only';

  const propertyId = String(body.propertyId || '');
  const prop = PROPERTIES[propertyId];
  if (!prop) {
    return jsonResponse({ error: 'Unsupported property selection.' }, 400, origin);
  }

  const defaultChannel = checkoutMode === 'security_deposit_only' ? 'lodgify' : 'direct';
  const channelSourceRaw = String(body.channelSource || defaultChannel).trim().toLowerCase();
  if (!VALID_CHANNELS.has(channelSourceRaw)) {
    return jsonResponse({ error: 'Unsupported booking channel source.' }, 400, origin);
  }
  const channelSource = channelSourceRaw;

  const lodgifyReservationId = String(body.lodgifyReservationId || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 80);

  if (checkoutMode === 'security_deposit_only' && !lodgifyReservationId) {
    return jsonResponse({ error: 'Lodgify reservation ID is required for standalone security deposits.' }, 400, origin);
  }

  const arrival = String(body.checkinDate || body.checkin_date || body.arrival || '').trim();
  const departure = String(body.checkoutDate || body.checkout_date || body.departure || '').trim();
  const autoRefundDelayHours = resolveAutoRefundDelayHours(body.autoRefundDelayHours ?? body.auto_refund_delay_hours);
  const taxRateRaw = Number(Deno.env.get('OVR_TAX_RATE') || '0.1225');
  const taxRate = Number.isFinite(taxRateRaw) && taxRateRaw >= 0 && taxRateRaw <= 0.35 ? taxRateRaw : 0.1225;
  let nights = 0;
  let guests = Number(body.guests || 2);
  let lodgingSubtotalCents = 0;
  const cleaningFeeCents = 0;
  let estimatedTaxCents = 0;
  let depositAmountCents = 0;
  let depositRule: DepositRule | null = null;
  let totalCents = 0;
  const supabaseUrlTiers = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKeyTiers = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const loadedTiers = await loadActiveDepositTiers(supabaseUrlTiers, serviceRoleKeyTiers);

  if (checkoutMode === 'security_deposit_only') {
    const endMs = parseIsoUtc(departure);
    if (!endMs) {
      return jsonResponse({ error: 'A valid check-out date (YYYY-MM-DD) is required to schedule automatic deposit refund.' }, 400, origin);
    }
    if (arrival) {
      const startMs = parseIsoUtc(arrival);
      if (!startMs || endMs <= startMs) {
        return jsonResponse({ error: 'If provided, check-out date must be after check-in date.' }, 400, origin);
      }
      nights = Math.round((endMs - startMs) / 86400000);
    }
    if (body.depositAmountCents != null) {
      depositAmountCents = Number(body.depositAmountCents);
      if (
        !Number.isInteger(depositAmountCents) ||
        depositAmountCents < MIN_DEPOSIT_CENTS ||
        depositAmountCents > MAX_DEPOSIT_CENTS
      ) {
        return jsonResponse(
          { error: `Refundable security deposit must be between ${MIN_DEPOSIT_CENTS} and ${MAX_DEPOSIT_CENTS} cents.` },
          400,
          origin
        );
      }
      depositRule = {
        tier: 'explicit_override',
        tierCode: 'explicit_override',
        label: 'Custom deposit',
        description: 'Custom refundable security deposit',
        minNights: nights || 1,
        maxNights: nights || null,
        nights: nights || 1,
        source: 'explicit_override'
      };
    } else if (nights >= 1 && nights <= 90) {
      const calc = calculateSecurityDepositCents(nights, loadedTiers.tiers, loadedTiers.source);
      depositAmountCents = calc.depositAmountCents;
      depositRule = calc.depositRule;
    } else {
      const calc = calculateSecurityDepositCents(1, loadedTiers.tiers, loadedTiers.source);
      depositAmountCents = calc.depositAmountCents;
      depositRule = calc.depositRule;
    }
    totalCents = depositAmountCents;
  } else {
    const startMs = parseIsoUtc(arrival);
    const endMs = parseIsoUtc(departure);
    if (!startMs || !endMs || endMs <= startMs) {
      return jsonResponse({ error: 'Valid check-in and check-out dates are required.' }, 400, origin);
    }

    nights = Math.round((endMs - startMs) / 86400000);
    if (nights < 1 || nights > 90) {
      return jsonResponse({ error: 'Stay length must be between 1 and 90 nights.' }, 400, origin);
    }

    if (!Number.isInteger(guests) || guests < 1 || guests > prop.maxGuests) {
      return jsonResponse({ error: `Guest count must be between 1 and ${prop.maxGuests}.` }, 400, origin);
    }

    const liveAvail = await checkLodgifyAvailability(
      propertyId,
      arrival,
      departure,
      Deno.env.get('LODGIFY_API_KEY') || ''
    );
    if (!liveAvail.available) {
      return jsonResponse(
        {
          error: liveAvail.reason || 'Selected dates are no longer available. Please choose different dates.',
          code: 'dates_unavailable'
        },
        409,
        origin
      );
    }

    lodgingSubtotalCents = prop.nightlyCents * nights;
    estimatedTaxCents = Math.round(lodgingSubtotalCents * taxRate);
    const stayTotalWithTaxCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;
    if (checkoutMode === 'stay_with_deposit') {
      const calc = calculateSecurityDepositCents(nights, loadedTiers.tiers, loadedTiers.source);
      depositAmountCents = calc.depositAmountCents;
      depositRule = calc.depositRule;
    }
    totalCents = stayTotalWithTaxCents + depositAmountCents;
  }

  const guestName = String(body.guestName || '').trim().slice(0, 120);
  const guestEmail = String(body.guestEmail || '').trim().slice(0, 160);
  const guestPhone = String(body.guestPhone || '').trim().slice(0, 40);
  const saveCard = body.saveCard === true;
  const referralCode = normalizeReferralCode(body.referralCode ?? body.referral_code);
  const wantsRedeemPoints = Boolean(body.redeemPoints || body.redeem_points);
  const requestedPointsRaw = Number(body.redeemPointsAmount ?? body.pointsToRedeem ?? body.redeemPoints);
  const ogUser = await verifyOilgateUser(req.headers.get('authorization'));
  const supabaseUrlPre = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKeyPre = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

  let pointsRedeemed = 0;
  let pointsDiscountCents = 0;
  let verifiedPointsBalance = 0;
  if (wantsRedeemPoints && ogUser && checkoutMode !== 'security_deposit_only' && supabaseUrlPre && serviceRoleKeyPre) {
    const preHeaders = { 'apikey': serviceRoleKeyPre, 'Authorization': `Bearer ${serviceRoleKeyPre}`, 'Content-Type': 'application/json' };
    const loyRes = await fetch(`${supabaseUrlPre}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}&select=points_balance&limit=1`, { headers: preHeaders }).catch(() => null);
    if (loyRes?.ok) {
      const rows = await loyRes.json().catch(() => []);
      const bal = Array.isArray(rows) && rows[0] ? Number(rows[0].points_balance || 0) : 0;
      verifiedPointsBalance = Number.isFinite(bal) && bal > 0 ? Math.floor(bal) : 0;
    }
    if (verifiedPointsBalance >= POINTS_PER_DOLLAR_REDEEM) {
      const staySubtotalWithTaxCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;
      const availableDollars = Math.floor(verifiedPointsBalance / POINTS_PER_DOLLAR_REDEEM);
      const requestedDollars = Number.isFinite(requestedPointsRaw) && requestedPointsRaw >= POINTS_PER_DOLLAR_REDEEM
        ? Math.floor(requestedPointsRaw / POINTS_PER_DOLLAR_REDEEM)
        : availableDollars;
      const maxAllowableDiscountCents = depositAmountCents >= 50 ? staySubtotalWithTaxCents : Math.max(0, staySubtotalWithTaxCents - 50);
      const effectiveDollars = Math.min(availableDollars, requestedDollars, Math.floor(maxAllowableDiscountCents / 100));
      if (effectiveDollars > 0) {
        pointsDiscountCents = effectiveDollars * 100;
        pointsRedeemed = effectiveDollars * POINTS_PER_DOLLAR_REDEEM;
        totalCents = Math.max(50, staySubtotalWithTaxCents - pointsDiscountCents + depositAmountCents);
      }
    }
  }
  const { customerId, customerSessionClientSecret } = await resolveOrCreateStripeCustomer({
    stripeSecret,
    supabaseUrl: supabaseUrlPre,
    serviceRoleKey: serviceRoleKeyPre,
    ogUser,
    guestName,
    guestEmail,
    guestPhone,
    saveCard
  });

  const dateTag = arrival ? arrival.replace(/-/g, '') : new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomSuffix = crypto.randomUUID().slice(0, 6).toUpperCase();
  const bookingRef = checkoutMode === 'security_deposit_only'
    ? null
    : `OVR-${propertyId}-${dateTag}-${randomSuffix}`;
  const depositRef = depositAmountCents > 0
    ? `OVR-DEP-${propertyId}-${dateTag}-${randomSuffix}`
    : null;

  const autoRefundAt = depositAmountCents > 0 ? computeAutoRefundAt(departure, autoRefundDelayHours) : null;
  if (depositAmountCents > 0 && !autoRefundAt) {
    return jsonResponse({ error: 'A valid check-out date is required to schedule automatic security deposit refund.' }, 400, origin);
  }

  const description = checkoutMode === 'security_deposit_only'
    ? `Refundable security deposit - ${prop.name} (Reservation ${lodgifyReservationId}, ${channelSource})`
    : `${prop.name} (${arrival} to ${departure}, ${guests} guests${depositAmountCents > 0 ? ', includes refundable security deposit' : ''})`;

  const formParams = new URLSearchParams();
  formParams.set('amount', String(totalCents));
  formParams.set('currency', 'usd');
  // Option A: Standard immediate capture (never expiring 5-day card pre-auth holds)
  formParams.set('capture_method', 'automatic');
  formParams.set('automatic_payment_methods[enabled]', 'true');
  formParams.set('automatic_payment_methods[allow_redirects]', 'always');
  formParams.set('description', description);
  if (customerId) formParams.set('customer', customerId);
  if (saveCard && customerId) formParams.set('setup_future_usage', 'off_session');
  if (guestEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
    formParams.set('receipt_email', guestEmail);
  }

  formParams.set('metadata[purpose]', depositAmountCents > 0 ? 'refundable_security_deposit' : 'direct_stay');
  formParams.set('metadata[checkout_mode]', checkoutMode);
  formParams.set('metadata[property_id]', propertyId);
  formParams.set('metadata[property_name]', prop.name);
  formParams.set('metadata[channel_source]', channelSource);
  formParams.set('metadata[deposit_amount_cents]', String(depositAmountCents));
  if (depositRule?.tierCode) formParams.set('metadata[deposit_tier]', depositRule.tierCode);
  if (pointsRedeemed > 0) {
    formParams.set('metadata[points_redeemed]', String(pointsRedeemed));
    formParams.set('metadata[points_discount_cents]', String(pointsDiscountCents));
  }
  if (referralCode) formParams.set('metadata[referral_code]', referralCode);
  if (lodgifyReservationId) {
    formParams.set('metadata[lodgify_reservation_id]', lodgifyReservationId);
  }
  if (depositRef) {
    formParams.set('metadata[deposit_ref]', depositRef);
  }
  if (bookingRef) {
    formParams.set('metadata[booking_ref]', bookingRef);
  }
  if (arrival) {
    formParams.set('metadata[arrival]', arrival);
    formParams.set('metadata[checkin_date]', arrival);
  }
  if (departure) {
    formParams.set('metadata[departure]', departure);
    formParams.set('metadata[checkout_date]', departure);
  }
  if (autoRefundAt) {
    formParams.set('metadata[auto_refund_at]', autoRefundAt);
    formParams.set('metadata[auto_refund_delay_hours]', String(autoRefundDelayHours));
  }
  if (nights > 0) formParams.set('metadata[nights]', String(nights));
  if (checkoutMode !== 'security_deposit_only') {
    formParams.set('metadata[guests]', String(guests));
  }

  const idempotencyKey = `ovr3-${checkoutMode}-${propertyId}-${lodgifyReservationId || `${arrival}-${departure}-${guests}`}-${depositAmountCents}-pts${pointsRedeemed}-${saveCard ? 'save' : 'once'}-${randomSuffix}`
    .slice(0, 120);

  const stripeRes = await fetch('https://api.stripe.com/v1/payment_intents', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${stripeSecret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': idempotencyKey
    },
    body: formParams.toString()
  });

  const stripeJson = await stripeRes.json();
  if (!stripeRes.ok || !stripeJson.client_secret) {
    return jsonResponse(
      { error: stripeJson?.error?.message || 'Unable to initialize Stripe PaymentIntent.' },
      stripeRes.status >= 400 ? stripeRes.status : 502,
      origin
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (supabaseUrl && serviceRoleKey) {
    const dbHeaders = {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json'
    };

    let createdBookingId: string | null = null;
    if (bookingRef) {
      const bookingRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings`, {
        method: 'POST',
        headers: {
          ...dbHeaders,
          'Prefer': 'return=representation,resolution=ignore-duplicates'
        },
        body: JSON.stringify({
          booking_ref: bookingRef,
          oilgate_user_id: ogUser?.id || null,
          property_id: propertyId,
          unit_name: prop.name,
          property_address: prop.streetAddress,
          check_in: arrival,
          check_out: departure,
          channel_source: channelSource,
          lodgify_reservation_id: lodgifyReservationId || null,
          checkout_mode: checkoutMode,
          arrival,
          departure,
          nights,
          guests,
          guest_name: guestName || 'Pending Guest Details',
          guest_email: guestEmail || 'pending@example.invalid',
          guest_phone: guestPhone || null,
          nightly_rate_cents: prop.nightlyCents,
          lodging_subtotal_cents: lodgingSubtotalCents,
          cleaning_fee_cents: 0,
          estimated_tax_cents: estimatedTaxCents,
          points_redeemed: pointsRedeemed,
          points_discount_cents: pointsDiscountCents,
          referral_code: referralCode,
          deposit_amount_cents: depositAmountCents,
          deposit_cents: depositAmountCents,
          deposit_status: depositAmountCents > 0 ? 'pending' : 'none',
          deposit_payment_intent_id: depositAmountCents > 0 ? stripeJson.id : null,
          auto_refund_at: autoRefundAt,
          claim_hold: false,
          total_cents: totalCents,
          currency: 'usd',
          stripe_payment_intent_id: stripeJson.id,
          stripe_mode: stripeMode,
          payment_status: 'pending_payment'
        })
      });
      if (bookingRes.ok) {
        const rows = await bookingRes.json().catch(() => []);
        if (Array.isArray(rows) && rows[0]?.id) createdBookingId = String(rows[0].id);
      }

      if (pointsRedeemed > 0 && ogUser) {
        await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_ledger`, {
          method: 'POST',
          headers: dbHeaders,
          body: JSON.stringify({
            oilgate_user_id: ogUser.id,
            booking_ref: bookingRef,
            entry_type: 'redemption',
            points_delta: -pointsRedeemed,
            usd_value_cents: pointsDiscountCents,
            status: 'redeemed',
            note: `Redeemed ${pointsRedeemed.toLocaleString('en-US')} pts (${(pointsDiscountCents / 100).toFixed(2)}) toward ${prop.name}`
          })
        }).catch(() => undefined);

        const nextBalance = Math.max(0, verifiedPointsBalance - pointsRedeemed);
        await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({ points_balance: nextBalance, updated_at: new Date().toISOString() })
        }).catch(() => undefined);
      }

      if (referralCode) {
        const refLookup = await fetch(
          `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?referral_code=eq.${encodeURIComponent(referralCode)}&select=oilgate_user_id,guest_email,referral_code&limit=1`,
          { headers: dbHeaders }
        ).catch(() => null);
        if (refLookup?.ok) {
          const refRows = await refLookup.json().catch(() => []);
          const referrer = Array.isArray(refRows) && refRows[0] ? refRows[0] : null;
          const guestEffectiveEmail = (ogUser?.email || guestEmail || '').trim().toLowerCase();
          const isSelfReferral = Boolean(referrer) && (
            (ogUser?.id && String(referrer.oilgate_user_id) === ogUser.id) ||
            (guestEffectiveEmail && String(referrer.guest_email || '').trim().toLowerCase() === guestEffectiveEmail)
          );
          if (referrer && !isSelfReferral) {
            await fetch(`${supabaseUrl}/rest/v1/ovr_referrals?on_conflict=booking_ref`, {
              method: 'POST',
              headers: { ...dbHeaders, 'Prefer': 'resolution=merge-duplicates' },
              body: JSON.stringify({
                referrer_user_id: String(referrer.oilgate_user_id),
                referral_code: String(referrer.referral_code),
                referred_email: guestEffectiveEmail || null,
                booking_ref: bookingRef,
                status: 'booked',
                reward_points: 50000
              })
            }).catch(() => undefined);
          }
        }
      }
    }

    if (depositAmountCents > 0 && depositRef) {
      await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits`, {
        method: 'POST',
        headers: {
          ...dbHeaders,
          'Prefer': 'resolution=ignore-duplicates'
        },
        body: JSON.stringify({
          deposit_ref: depositRef,
          booking_id: createdBookingId,
          booking_ref: bookingRef,
          property_id: propertyId,
          channel_source: channelSource,
          lodgify_reservation_id: lodgifyReservationId || null,
          arrival: arrival || null,
          departure: departure || null,
          checkin_date: arrival || null,
          checkout_date: departure || null,
          auto_refund_at: autoRefundAt,
          claim_hold: false,
          guest_name: guestName || 'Pending Guest Details',
          guest_email: guestEmail || 'pending@example.invalid',
          guest_phone: guestPhone || null,
          deposit_amount_cents: depositAmountCents,
          currency: 'usd',
          capture_method: 'automatic',
          stripe_mode: stripeMode,
          deposit_status: 'pending',
          deposit_payment_intent_id: stripeJson.id
        })
      });
    }
  }

  return jsonResponse({
    clientSecret: stripeJson.client_secret,
    paymentIntentId: stripeJson.id,
    bookingRef,
    depositRef,
    checkoutMode,
    captureMethod: 'automatic',
    channelSource,
    lodgifyReservationId: lodgifyReservationId || null,
    checkinDate: arrival || null,
    checkoutDate: departure || null,
    autoRefundAt,
    autoRefundDelayHours: depositAmountCents > 0 ? autoRefundDelayHours : null,
    mode: stripeMode,
    stripeCustomerId: customerId,
    customerSessionClientSecret,
    saveCardEnabled: Boolean(saveCard && customerId),
    referralCode,
    pointsRedeemed,
    pointsDiscountCents,
    quote: {
      nights,
      nightlyRateCents: checkoutMode === 'security_deposit_only' ? 0 : prop.nightlyCents,
      lodgingSubtotalCents,
      cleaningFeeCents: 0,
      estimatedTaxCents,
      pointsRedeemed,
      pointsDiscountCents,
      depositAmountCents,
      depositRule,
      totalCents
    }
  }, 200, origin);
});
