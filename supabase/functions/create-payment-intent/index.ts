import { boundedDepositFetch, depositAvailable, depositBusy, depositRetry, lockDeposit } from '../_shared/deposit-checkout.ts';
import { handlePaypalCaptureOrder } from '../_shared/paypal-capture.ts';
import { checkLodgifyAvailability, LODGIFY_ROOM_TYPES, normalizeGuestName, normalizeGuestEmail, cleanGuestPhone } from '../_shared/lodgify.ts';
import { checkLocalBookingOverlap, checkReservationDeposit, fetchLodgifyStayPrice, validateStayParams, validateDepositOnlyDates, resolveServerAutoRefundDelayHours, parseIsoUtc, PRICE_UNAVAILABLE_MESSAGE } from '../_shared/stay-price.ts';
import { computeCustomStayPrice, needsLodgifyQuoteForCustom, resolveSealedQuoteOverride } from '../_shared/guest-link.ts';
import { safeErrorPayload, safeLog } from '../_shared/safe-error.ts';
import { findOpenAttemptPointsReservations, moveAttemptPointsReservations, releasePointsReservation, reservePoints } from '../_shared/loyalty-redemption.ts';
import { isStaleOp, listOpsByChargeId, readOp, sha256Hex, transitionOp, tryClaimOp } from '../_shared/op-journal.ts';
import { isTemporaryProviderStatus } from '../_shared/deposit-refund.ts';
// Supabase Edge Function: create-payment-intent
// Server-authoritative Stripe PaymentIntent creation with immediate payment methods
// supporting Cards, Apple Pay, Google Pay, Cash App Pay, and PayPal.
// Stay pricing comes strictly from Lodgify /v2/quote via _shared/stay-price.ts
// (never hardcoded or averaged rates). Always uses capture_method=automatic.

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const PROPERTIES: Record<string, { name: string; streetAddress: string; maxGuests: number }> = {
  '603326': { name: 'Oakdale / Unit 1', streetAddress: '205 Oakdale Ave, Unit 1, Akron, OH 44302', maxGuests: 6 },
  '603323': { name: 'Oakdale / Unit 2', streetAddress: '205 Oakdale Ave, Unit 2, Akron, OH 44302', maxGuests: 6 },
  '728474': { name: 'Oilgate at Parkgate', streetAddress: '1535 Parkgate Ave, Akron, OH 44313', maxGuests: 6 }
};

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
const VALID_CHANNELS = new Set(['direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify']);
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
    label: '1-6 nights',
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
    label: '7-27 nights',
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

async function verifyOilgateUser(
  authHeader: string | null,
  fetchImpl: typeof fetch
): Promise<{ id: string; email: string; fullName: string; phone: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetchImpl(`${OGID_SUPABASE_URL}/auth/v1/user`, {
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
  fetchImpl: typeof fetch;
}): Promise<{ customerId: string | null; customerSessionClientSecret: string | null }> {
  const { stripeSecret, supabaseUrl, serviceRoleKey, ogUser, guestName, guestEmail, guestPhone, saveCard, fetchImpl } = opts;
  // Security (Finding 19): never look up or attach a Stripe customer by email alone.
  // Only verified Oilgate ID accounts may use an owned customer profile or saved payment methods.
  if (!ogUser || !supabaseUrl || !serviceRoleKey) {
    return { customerId: null, customerSessionClientSecret: null };
  }
  const effectiveEmail = (ogUser.email || '').trim().toLowerCase();
  if (!effectiveEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effectiveEmail)) {
    return { customerId: null, customerSessionClientSecret: null };
  }
  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  let existingCustomerId: string | null = null;
  const profRes = await fetchImpl(
    `${supabaseUrl}/rest/v1/guest_payment_profiles?ogid_user_id=eq.${encodeURIComponent(ogUser.id)}&select=stripe_customer_id`,
    { headers: dbHeaders }
  ).catch(() => null);
  if (profRes?.ok) {
    const rows = await profRes.json().catch(() => []);
    if (Array.isArray(rows) && rows[0]?.stripe_customer_id) {
      existingCustomerId = String(rows[0].stripe_customer_id);
    }
  }

  let customerId = existingCustomerId;
  if (!customerId && saveCard) {
    const cForm = new URLSearchParams();
    cForm.set('email', effectiveEmail);
    if (guestName || ogUser.fullName) cForm.set('name', guestName || ogUser.fullName || '');
    if (guestPhone || ogUser.phone) cForm.set('phone', guestPhone || ogUser.phone || '');
    cForm.set('metadata[ogid_user_id]', ogUser.id);
    const createRes = await fetchImpl('https://api.stripe.com/v1/customers', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: cForm.toString()
    }).catch(() => null);
    if (createRes?.ok) {
      const created = await createRes.json().catch(() => null);
      if (created?.id) customerId = String(created.id);
    }
  }

  if (customerId) {
    await fetchImpl(`${supabaseUrl}/rest/v1/guest_payment_profiles?on_conflict=ogid_user_id`, {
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
  if (customerId && (existingCustomerId || saveCard)) {
    const csForm = new URLSearchParams();
    csForm.set('customer', customerId);
    csForm.set('components[payment_element][enabled]', 'true');
    csForm.set('components[payment_element][features][payment_method_redisplay]', 'enabled');
    csForm.set('components[payment_element][features][payment_method_save]', saveCard ? 'enabled' : 'disabled');
    if (saveCard) {
      csForm.set('components[payment_element][features][payment_method_save_usage]', 'off_session');
    }
    const csRes = await fetchImpl('https://api.stripe.com/v1/customer_sessions', {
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
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info',
    'Vary': 'Origin'
  };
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
  serviceRoleKey: string,
  fetchImpl: typeof fetch
): Promise<{ tiers: DepositPolicyTier[]; source: 'db' | 'fallback' }> {
  if (!supabaseUrl || !serviceRoleKey) {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
  try {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_deposit_policy_tiers?active=eq.true&order=min_nights.asc&select=tier_code,min_nights,max_nights,deposit_cents,label,description,policy_summary,release_window_days,active`,
      {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          Accept: 'application/json'
        }
      }
    );
    if (!res.ok) {
      console.warn(`[create-payment-intent] deposit policy DB HTTP ${res.status}; using canonical fallback tiers`);
      return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    }
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      console.warn('[create-payment-intent] deposit policy DB empty; using canonical fallback tiers');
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

function computeAutoRefundAt(checkoutDate: string, delayHours: number): string | null {
  const checkoutMs = parseIsoUtc(checkoutDate);
  if (checkoutMs === null) return null;
  const refundMs = checkoutMs + (DEFAULT_CHECKOUT_HOUR_UTC + delayHours) * 3600000;
  return new Date(refundMs).toISOString();
}

export interface CreatePaymentIntentDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handleCreatePaymentIntent(
  req: Request,
  deps: CreatePaymentIntentDeps = {}
): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  let fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now ? deps.now() : new Date();
  const origin = req.headers.get('origin');

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method === 'GET') {
    const { tiers, source } = await loadActiveDepositTiers(
      getEnv('SUPABASE_URL') || '',
      getEnv('SUPABASE_SERVICE_ROLE_KEY') || '',
      fetchImpl
    );
    return jsonResponse({ ok: true, source, tiers }, 200, origin);
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const stripeSecret = getEnv('STRIPE_SECRET_KEY') || '';
  const stripeMode = getEnv('STRIPE_MODE') === 'live' ? 'live' : 'test';
  if (!stripeSecret) {
    return jsonResponse({ error: 'Stripe secret key is not configured.' }, 503, origin);
  }
  const requiredDbUrl = getEnv('SUPABASE_URL') || '';
  const requiredDbKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!requiredDbUrl || !requiredDbKey) {
    safeLog('error', { op: 'stripe_pi_init', status: 503, code: 'db_not_configured' });
    return jsonResponse(safeErrorPayload('db_not_configured', 'Checkout is temporarily unavailable. Please try again shortly.'), 503, origin);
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

  if (body.action === 'booking_status') {
    const ref = String(body.bookingRef || '').trim();
    const pi = String(body.paymentIntentId || '').trim();
    if (!ref || !pi.startsWith('pi_')) return jsonResponse({ status: 'unknown' }, 400, origin);
    const query = new URLSearchParams({
      booking_ref: 'eq.' + ref, stripe_payment_intent_id: 'eq.' + pi,
      select: 'payment_status,lodgify_sync_status', limit: '1'
    });
    const res = await fetchImpl(`${requiredDbUrl}/rest/v1/ovr_bookings?${query}`, {
      headers: { apikey: requiredDbKey, Authorization: `Bearer ${requiredDbKey}` }
    }).catch(() => null);
    const rows = res?.ok ? await res.json().catch(() => null) : null;
    if (!Array.isArray(rows)) return jsonResponse({ status: 'unknown' }, 503, origin);
    const status = rows[0]?.payment_status === 'paid' ? rows[0].lodgify_sync_status : null;
    return jsonResponse({ status: status === 'synced' || status === 'needs_review' ? status : 'pending' }, 200, origin);
  }

  const cancelUnpaidIntentAndReleasePoints = async (
    targetPiId: string,
    ogUserForOwner: { id: string } | null,
    reason: string
  ): Promise<{ canceled: boolean; alreadySubmitted: boolean; status: number }> => {
    if (!targetPiId || !targetPiId.startsWith('pi_')) {
      return { canceled: false, alreadySubmitted: false, status: 400 };
    }
    const dbHdrs = {
      apikey: requiredDbKey,
      Authorization: `Bearer ${requiredDbKey}`,
      'Content-Type': 'application/json'
    };
    const sbLocal = { supabaseUrl: requiredDbUrl, dbHeaders: dbHdrs, fetchImpl };
    const oldBkRes = await fetchImpl(
      `${requiredDbUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(targetPiId)}&limit=1`,
      { headers: dbHdrs }
    ).catch(() => null);
    const oldBkRows = oldBkRes?.ok ? ((await oldBkRes.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
    const oldBk = Array.isArray(oldBkRows) ? oldBkRows[0] : null;
    const ownerMatches = oldBk && (
      (!oldBk.oilgate_user_id && !ogUserForOwner?.id) ||
      (Boolean(oldBk.oilgate_user_id) && Boolean(ogUserForOwner?.id) && String(oldBk.oilgate_user_id) === String(ogUserForOwner!.id))
    );
    const oldStatus = String(oldBk?.payment_status || '');
    if (oldBk && (oldStatus === 'paid' || oldStatus === 'processing')) {
      return { canceled: false, alreadySubmitted: true, status: 409 };
    }
    if (!oldBk || !ownerMatches || (oldStatus !== 'pending_payment' && oldStatus !== 'failed' && oldStatus !== 'canceled')) {
      return { canceled: false, alreadySubmitted: false, status: oldBk && !ownerMatches ? 403 : 404 };
    }
    const piCheckRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(targetPiId)}`, {
      headers: { Authorization: `Bearer ${stripeSecret}` }
    }).catch(() => null);
    if (!piCheckRes || isTemporaryProviderStatus(piCheckRes.status)) {
      return { canceled: false, alreadySubmitted: false, status: 503 };
    }
    const piCheck = piCheckRes.ok ? await piCheckRes.json().catch(() => null) : null;
    const st = String(piCheck?.status || '');
    if (st === 'succeeded' || st === 'processing') {
      return { canceled: false, alreadySubmitted: true, status: 409 };
    }
    const cancelable = st === 'requires_payment_method' || st === 'requires_confirmation' || st === 'requires_action';
    let canceledOk = st === 'canceled';
    if (cancelable) {
      const cancelRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(targetPiId)}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${stripeSecret}` }
      }).catch(() => null);
      canceledOk = Boolean(cancelRes?.ok);
    }
    if (!canceledOk) {
      return { canceled: false, alreadySubmitted: false, status: 503 };
    }
    await fetchImpl(
      `${requiredDbUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(targetPiId)}&payment_status=in.(pending_payment,failed)`,
      {
        method: 'PATCH',
        headers: { ...dbHdrs, Prefer: 'return=minimal' },
        body: JSON.stringify({ payment_status: 'canceled', updated_at: now.toISOString() })
      }
    ).catch(() => null);
    await fetchImpl(
      `${requiredDbUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(targetPiId)}&deposit_status=eq.pending`,
      {
        method: 'PATCH',
        headers: { ...dbHdrs, Prefer: 'return=minimal' },
        body: JSON.stringify({ deposit_status: 'failed', updated_at: now.toISOString() })
      }
    ).catch(() => null);
    if (oldBk.booking_ref && oldBk.oilgate_user_id) {
      await releasePointsReservation(sbLocal, {
        bookingRef: String(oldBk.booking_ref),
        oilgateUserId: String(oldBk.oilgate_user_id),
        reason,
        nowIso: now.toISOString()
      });
    }
    return { canceled: true, alreadySubmitted: false, status: 200 };
  };

  // Explicit unpaid intent cancel endpoint used when rapid toggles abandon an in-flight PI (Item 6).
  if (String(body.action || '').trim() === 'cancel_intent') {
    const targetPiId = typeof body.paymentIntentId === 'string' ? body.paymentIntentId.trim().slice(0, 120) : '';
    if (!targetPiId || !targetPiId.startsWith('pi_')) {
      return jsonResponse({ error: 'Valid paymentIntentId is required.' }, 400, origin);
    }
    const cancelUser = await verifyOilgateUser(req.headers.get('authorization'), fetchImpl);
    const out = await cancelUnpaidIntentAndReleasePoints(targetPiId, cancelUser, 'client_superseded');
    if (out.alreadySubmitted) {
      return jsonResponse(safeErrorPayload('payment_already_submitted', 'Payment has already been submitted and cannot be canceled.'), 409, origin);
    }
    if (!out.canceled) {
      return jsonResponse(safeErrorPayload('cancel_failed', 'Unable to cancel previous checkout right now.'), out.status, origin);
    }
    return jsonResponse({ ok: true, canceled: true, paymentIntentId: targetPiId }, 200, origin);
  }

  // Helper: refuse when another payment for the same cart attempt is already paid/processing (Item 3b).
  const checkAttemptPeersSubmitted = async (
    cartAttemptIdToCheck: string,
    excludePiId: string | null = null
  ): Promise<{ ok: boolean; blocked: boolean; status: number }> => {
    if (!cartAttemptIdToCheck) return { ok: true, blocked: false, status: 200 };
    const dbHdrs = { apikey: requiredDbKey, Authorization: `Bearer ${requiredDbKey}`, 'Content-Type': 'application/json' };
    const sbLocal = { supabaseUrl: requiredDbUrl, dbHeaders: dbHdrs, fetchImpl };
    const listed = await listOpsByChargeId(sbLocal, `att:${cartAttemptIdToCheck}`);
    if (!listed.ok) return { ok: false, blocked: false, status: 503 };
    for (const op of listed.rows) {
      const key = String(op.stripe_event_id || '');
      const sum = op.payload_summary || {};
      if (key.startsWith('op:checkout:paypal:') && sum.order_id) {
        const oid = String(sum.order_id);
        const ppOp = await readOp(sbLocal, `op:paypal:${oid}`);
        if (!ppOp.ok) return { ok: false, blocked: false, status: 503 };
        if (ppOp.row?.event_type === 'op_paypal:processing' || ppOp.row?.event_type === 'op_paypal:finalizing') {
          // Reuse the signed recovery and booking path. This internal call cannot initiate capture.
          const s = ppOp.row.payload_summary || {};
          const result = await handlePaypalCaptureOrder(new Request(req.url, {
            method: 'POST', body: JSON.stringify({
              orderId: oid, propertyId: s.property_id, mode: s.checkout_mode, guests: s.guests,
              arrival: s.arrival, departure: s.departure, lodgifyReservationId: s.lodgify_reservation_id,
              channelSource: s.channel_source, fundingSource: s.funding_source
            })
          }), { fetchImpl, env: getEnv, now: () => now, recoveryOnly: true }).catch(() => null);
          if (result?.status !== 409 || (await result.json().catch(() => null))?.code !== 'paypal_order_closed') {
            return { ok: true, blocked: true, status: 409 };
          }
        } else if (ppOp.row?.event_type === 'op_paypal:paid') {
          return { ok: true, blocked: true, status: 409 };
        }
        const bkRes = await fetchImpl(
          `${requiredDbUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(oid)}&select=payment_status&limit=1`,
          { headers: dbHdrs }
        ).catch(() => null);
        if (bkRes?.ok) {
          const bkRows = (await bkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          if (bkRows[0] && ['paid', 'processing', 'refunded'].includes(String(bkRows[0].payment_status || ''))) {
            return { ok: true, blocked: true, status: 409 };
          }
        }
      } else if (key.startsWith('op:checkout:stripe:') && op.payment_intent_id) {
        const peerPi = String(op.payment_intent_id);
        if (excludePiId && peerPi === excludePiId) continue;
        const bkRes = await fetchImpl(
          `${requiredDbUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(peerPi)}&select=payment_status&limit=1`,
          { headers: dbHdrs }
        ).catch(() => null);
        if (bkRes?.ok) {
          const bkRows = (await bkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          if (bkRows[0] && ['paid', 'processing', 'refunded'].includes(String(bkRows[0].payment_status || ''))) {
            return { ok: true, blocked: true, status: 409 };
          }
        }
      }
    }
    return { ok: true, blocked: false, status: 200 };
  };

  // Pre-confirm server check (Item 3c): verify dates, overlap, total & persist current guest details/referral/saveCard.
  if (String(body.action || '').trim() === 'prepare_confirm' || String(body.mode || '').trim() === 'prepare_confirm') {
    const targetPiId = typeof body.paymentIntentId === 'string' ? body.paymentIntentId.trim().slice(0, 120) : '';
    if (!targetPiId || !targetPiId.startsWith('pi_')) {
      return jsonResponse({ error: 'Valid paymentIntentId is required.' }, 400, origin);
    }
    const prepModeRaw = String(
      body.checkoutMode || (String(body.mode || '') !== 'prepare_confirm' ? body.mode : '') || 'stay_with_deposit'
    ).trim();
    if (!VALID_MODES.has(prepModeRaw)) {
      return jsonResponse({ error: 'Unsupported checkout mode.' }, 400, origin);
    }
    let prepMode = prepModeRaw as 'stay_with_deposit' | 'security_deposit_only' | 'stay_only';
    const prepGuestLinkToken = String(body.guestLinkToken || body.guestLink || '').trim();
    const prepPropId = String(body.propertyId || '').trim();
    if (!PROPERTIES[prepPropId]) {
      return jsonResponse({ error: 'Unsupported property selection.' }, 400, origin);
    }
    const prepArr = String(body.checkinDate || body.checkin_date || body.arrival || '').trim();
    const prepDep = String(body.checkoutDate || body.checkout_date || body.departure || '').trim();
    const prepDbHdrs = { apikey: requiredDbKey, Authorization: `Bearer ${requiredDbKey}`, 'Content-Type': 'application/json' };
    const prepSb = { supabaseUrl: requiredDbUrl, dbHeaders: prepDbHdrs, fetchImpl };
    const prepOgUser = await verifyOilgateUser(req.headers.get('authorization'), fetchImpl);
    const prepRawAttemptKey = typeof body.attemptKey === 'string'
      ? body.attemptKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
      : '';
    const prepCartAttemptId = prepRawAttemptKey
      ? (await sha256Hex(`attempt:${prepRawAttemptKey}`)).slice(0, 32)
      : '';

    const piGetRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(targetPiId)}`, {
      headers: { Authorization: `Bearer ${stripeSecret}` }
    }).catch(() => null);
    if (!piGetRes || !piGetRes.ok) {
      return jsonResponse(safeErrorPayload('pi_unavailable', 'Unable to verify your payment session. Please try again.'), 503, origin);
    }
    const piObj = await piGetRes.json().catch(() => null);
    const piSt = String(piObj?.status || '');
    if (piSt === 'canceled') {
      return jsonResponse(safeErrorPayload('payment_canceled', 'Your previous checkout session expired. Please refresh and confirm again.'), 409, origin);
    }
    if (piSt === 'succeeded' || piSt === 'processing') {
      return jsonResponse(safeErrorPayload('payment_already_submitted', 'Your payment has already been submitted. Please do not pay again.'), 409, origin);
    }

    const piOwnerId = String(piObj?.metadata?.oilgate_user_id || '').trim();
    const callerUserId = String(prepOgUser?.id || '').trim();
    let prepBookingRow: Record<string, unknown> | null = null;
    if (prepMode !== 'security_deposit_only') {
      const prepBkRes = await fetchImpl(
        `${requiredDbUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(targetPiId)}&select=oilgate_user_id,points_discount_cents,points_redeemed&limit=1`,
        { headers: prepDbHdrs }
      ).catch(() => null);
      if (!prepBkRes || !prepBkRes.ok) {
        return jsonResponse(safeErrorPayload('booking_unavailable', 'Unable to verify your payment session. Please try again.'), 503, origin);
      }
      const prepBkRows = (await prepBkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      prepBookingRow = Array.isArray(prepBkRows) ? (prepBkRows[0] || null) : null;
    }
    const bookingOwnerId = String(prepBookingRow?.oilgate_user_id || '').trim();
    const ownerConflict = Boolean(piOwnerId && bookingOwnerId && piOwnerId !== bookingOwnerId);
    const effectiveOwnerId = piOwnerId || bookingOwnerId;
    const ownerMatches = !ownerConflict && (
      (!effectiveOwnerId && !callerUserId) ||
      (Boolean(effectiveOwnerId) && Boolean(callerUserId) && effectiveOwnerId === callerUserId)
    );
    if (!ownerMatches) {
      safeLog('error', { op: 'prepare_confirm_owner_mismatch', status: 403, code: 'payment_owner_mismatch', id: targetPiId });
      return jsonResponse(
        safeErrorPayload('payment_owner_mismatch', 'You are not authorized to modify this payment session.'),
        403,
        origin
      );
    }

    // 3b peer check
    const peers = await checkAttemptPeersSubmitted(prepCartAttemptId, targetPiId);
    if (!peers.ok) return jsonResponse(safeErrorPayload('availability_unavailable', 'Unable to verify checkout state right now.'), 503, origin);
    if (peers.blocked) {
      if (prepMode === 'security_deposit_only') return jsonResponse(depositBusy, 409, origin);
      return jsonResponse(safeErrorPayload('payment_already_submitted', 'A payment for this checkout has already been submitted. Please do not pay again.'), 409, origin);
    }

    const prepTiers = await loadActiveDepositTiers(requiredDbUrl, requiredDbKey, fetchImpl);
    let prepTotalCents = 0;
    let prepDepositCents = 0;
    let prepStayTotalCents = 0;
    let prepQuote: Record<string, unknown> | null = null;
    if (prepMode === 'security_deposit_only') {
      const reservation = String(piObj?.metadata?.lodgify_reservation_id || '');
      if (!reservation || piObj.metadata.property_id !== prepPropId) return jsonResponse(depositRetry, 503, origin);
      const available = await depositAvailable(prepSb, prepPropId, reservation, stripeSecret, 'inspect');
      if (available !== true) return jsonResponse(available.body, available.status, origin);
      const dd = validateDepositOnlyDates({ arrival: prepArr, departure: prepDep, now });
      if (!dd.ok) return jsonResponse({ error: dd.error, code: dd.code }, dd.status, origin);
      const calc = calculateSecurityDepositCents(dd.arrival && dd.nights ? dd.nights : 1, prepTiers.tiers, prepTiers.source);
      prepDepositCents = calc.depositAmountCents;
      prepTotalCents = prepDepositCents;
      prepQuote = {
        source: 'deposit_tiers', propertyId: prepPropId, arrival: prepArr || null, departure: prepDep || null,
        nights: dd.nights ?? 0, guests: null, currency: 'USD', depositAmountCents: prepDepositCents, totalCents: prepTotalCents
      };
    } else {
      const valid = validateStayParams({ propertyId: prepPropId, arrival: prepArr, departure: prepDep, guests: Number(body.guests ?? 2), now });
      if (!valid.ok) return jsonResponse({ error: valid.error, code: valid.code }, valid.status, origin);
      const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';
      let prepSealed: Awaited<ReturnType<typeof resolveSealedQuoteOverride>> | null = null;
      if (prepGuestLinkToken) {
        prepSealed = await resolveSealedQuoteOverride({
          token: prepGuestLinkToken,
          linkSecret: getEnv('OVR_LINK_SECRET') || '',
          propertyId: prepPropId, arrival: prepArr, departure: prepDep, guests: valid.guests, now
        });
        if (!prepSealed.ok) {
          return jsonResponse({ ok: false, code: prepSealed.code, error: prepSealed.error }, prepSealed.status, origin);
        }
        if (prepSealed.waiveDeposit) prepMode = 'stay_only';
      }
      const liveAvail = await checkLodgifyAvailability(prepPropId, prepArr, prepDep, lodgifyApiKey, fetchImpl);
      if (!liveAvail.available) {
        return jsonResponse(
          { error: liveAvail.degraded ? 'Live calendar verification is temporarily unavailable. Please try again shortly.' : 'Selected dates are no longer available. Please choose different dates.', code: liveAvail.degraded ? 'availability_unavailable' : 'dates_unavailable' },
          liveAvail.degraded ? 503 : 409,
          origin
        );
      }
      const localOverlap = await checkLocalBookingOverlap({
        supabaseUrl: requiredDbUrl, dbHeaders: prepDbHdrs, propertyId: prepPropId, arrival: prepArr, departure: prepDep,
        excludePaymentIntentId: targetPiId, fetchImpl
      });
      if (!localOverlap.ok) {
        return jsonResponse(safeErrorPayload('availability_unavailable', 'Unable to verify local calendar availability. Please try again.'), 503, origin);
      }
      if (!localOverlap.available) {
        return jsonResponse(safeErrorPayload('dates_unavailable', 'Selected dates are no longer available. Please choose different dates.'), 409, origin);
      }
      const needPrepLodgify = !prepSealed?.ok || !prepSealed.hasCustomPricing || needsLodgifyQuoteForCustom(prepSealed.claims);
      let prepLodgifyPrice: Awaited<ReturnType<typeof fetchLodgifyStayPrice>> | null = null;
      if (needPrepLodgify) {
        prepLodgifyPrice = await fetchLodgifyStayPrice({
          propertyId: prepPropId, arrival: prepArr, departure: prepDep, guests: valid.guests, apiKey: lodgifyApiKey, fetchImpl, now
        });
        if (!prepLodgifyPrice.ok) {
          return jsonResponse({ error: prepLodgifyPrice.error || PRICE_UNAVAILABLE_MESSAGE, code: prepLodgifyPrice.code || 'price_unavailable' }, prepLodgifyPrice.status || 503, origin);
        }
      }
      const stayPrice = prepSealed?.ok && prepSealed.hasCustomPricing
        ? computeCustomStayPrice(prepSealed.claims, valid, prepLodgifyPrice && prepLodgifyPrice.ok ? prepLodgifyPrice : null)
        : prepLodgifyPrice!;
      prepStayTotalCents = stayPrice.stayTotalCents;
      if (prepMode === 'stay_with_deposit') {
        prepDepositCents = calculateSecurityDepositCents(valid.nights, prepTiers.tiers, prepTiers.source).depositAmountCents;
      }
      const prepPtsDisc = prepBookingRow
        ? Math.max(0, Math.floor(Number(prepBookingRow.points_discount_cents || 0)))
        : 0;
      prepTotalCents = Math.max(50, prepStayTotalCents - prepPtsDisc + prepDepositCents);
      prepQuote = {
        source: 'lodgify', propertyId: prepPropId, arrival: prepArr, departure: prepDep, nights: valid.nights, guests: valid.guests,
        currency: 'USD', roomRateCents: stayPrice.roomRateCents, nightlyRateCents: stayPrice.effectiveNightlyCents,
        discountCents: stayPrice.discountCents, discountName: stayPrice.discountName, feesCents: stayPrice.feesCents,
        lodgingSubtotalCents: stayPrice.lodgingSubtotalCents, taxCents: stayPrice.taxCents, estimatedTaxCents: stayPrice.taxCents,
        stayTotalCents: prepStayTotalCents, pointsDiscountCents: prepPtsDisc, depositAmountCents: prepDepositCents, totalCents: prepTotalCents
      };
    }

    const expectedTotalNum = Number(body.expectedTotalCents ?? body.clientTotalCents);
    const piAmt = Number(piObj?.amount);
    if (
      !Number.isInteger(expectedTotalNum) ||
      expectedTotalNum !== prepTotalCents ||
      (Number.isFinite(piAmt) && piAmt > 0 && piAmt !== prepTotalCents)
    ) {
      return jsonResponse(
        { ok: false, code: 'price_changed', error: 'Your stay price just updated. Please review the new total and confirm again.', quote: prepQuote },
        409,
        origin
      );
    }

    const prepName = normalizeGuestName(body.guestName) || 'Pending Guest Details';
    const prepEmail = normalizeGuestEmail(body.guestEmail);
    const prepPhone = cleanGuestPhone(body.guestPhone) || null;
    const prepReferral = normalizeReferralCode(body.referralCode ?? body.referral_code);
    const prepSaveCard = Boolean(body.saveCard === true && prepOgUser);
    let prepCustomerId: string | null = null;
    if (prepSaveCard && prepOgUser) {
      const custOut = await resolveOrCreateStripeCustomer({
        stripeSecret,
        supabaseUrl: requiredDbUrl,
        serviceRoleKey: requiredDbKey,
        ogUser: prepOgUser,
        guestName: prepName,
        guestEmail: prepEmail,
        guestPhone: prepPhone || '',
        saveCard: true,
        fetchImpl
      });
      prepCustomerId = custOut.customerId;
    }

    const updForm = new URLSearchParams();
    if (prepEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(prepEmail)) {
      updForm.set('receipt_email', prepEmail);
    }
    if (prepSaveCard && prepCustomerId) {
      updForm.set('customer', prepCustomerId);
    }
    updForm.set('metadata[guest_name]', prepName);
    if (prepEmail) updForm.set('metadata[guest_email]', prepEmail);
    if (prepPhone) updForm.set('metadata[guest_phone]', prepPhone);
    if (prepReferral) updForm.set('metadata[referral_code]', prepReferral);
    updForm.set('metadata[save_card]', prepSaveCard && prepCustomerId ? 'true' : 'false');
    updForm.set('setup_future_usage', prepSaveCard && prepCustomerId ? 'off_session' : '');

    const updRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(targetPiId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: updForm.toString()
    }).catch(() => null);
    if (!updRes || !updRes.ok) {
      const statusCode = updRes?.status || 503;
      const errTxt = updRes ? await updRes.text().catch(() => '') : '';
      // Item 9: if Stripe rejects changing setup_future_usage (definite 4xx, never temp 401/408/409/429), cancel and rebuild.
      if (!isTemporaryProviderStatus(statusCode) && statusCode >= 400 && statusCode < 500 && errTxt.includes('setup_future_usage')) {
        await cancelUnpaidIntentAndReleasePoints(targetPiId, prepOgUser, 'consent_changed_rebuild');
        safeLog('error', { op: 'prepare_confirm_consent_rebuild', status: 409, code: 'consent_rebuild_required', id: targetPiId });
        return jsonResponse(
          safeErrorPayload('consent_rebuild_required', 'Your save card choice changed. Please confirm again.'),
          409,
          origin
        );
      }
      safeLog('error', { op: 'prepare_confirm_stripe_update', status: statusCode, code: 'pi_update_failed', id: targetPiId });
      return jsonResponse({ ...safeErrorPayload('pi_update_failed', 'Unable to update your payment session. Please try again.'), retryable: true }, 503, origin);
    }

    const patchFields: Record<string, unknown> = {
      guest_name: prepName,
      guest_email: prepEmail || 'pending@example.invalid',
      guest_phone: prepPhone,
      updated_at: now.toISOString()
    };
    if (prepMode !== 'security_deposit_only') {
      const bkPatchRes = await fetchImpl(
        `${requiredDbUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(targetPiId)}&payment_status=in.(pending_payment,failed)`,
        {
          method: 'PATCH',
          headers: { ...prepDbHdrs, Prefer: 'return=representation' },
          body: JSON.stringify({ ...patchFields, referral_code: prepReferral })
        }
      ).catch(() => null);
      if (!bkPatchRes || !bkPatchRes.ok) {
        return jsonResponse(safeErrorPayload('booking_update_failed', 'Unable to save guest details. Please try again.'), 503, origin);
      }
      const bkPatched = (await bkPatchRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (!Array.isArray(bkPatched) || bkPatched.length !== 1) {
        return jsonResponse(safeErrorPayload('booking_update_failed', 'Unable to verify your reservation record. Please refresh and try again.'), 409, origin);
      }
    }
    if (prepDepositCents > 0) {
      const depPatchRes = await fetchImpl(
        `${requiredDbUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(targetPiId)}&deposit_status=in.(pending,failed)`,
        {
          method: 'PATCH',
          headers: { ...prepDbHdrs, Prefer: 'return=representation' },
          body: JSON.stringify(patchFields)
        }
      ).catch(() => null);
      if (!depPatchRes || !depPatchRes.ok) {
        return jsonResponse(safeErrorPayload('deposit_update_failed', 'Unable to save deposit details. Please try again.'), 503, origin);
      }
      const depPatched = (await depPatchRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (!Array.isArray(depPatched) || depPatched.length !== 1) {
        return jsonResponse(safeErrorPayload('deposit_update_failed', 'Unable to verify your deposit record. Please refresh and try again.'), 409, origin);
      }
    }

    return jsonResponse({ ok: true, paymentIntentId: targetPiId, saveCardEnabled: prepSaveCard, quote: prepQuote }, 200, origin);
  }

  const requestedMode = String(body.mode || body.checkoutMode || 'stay_with_deposit').trim();
  if (!VALID_MODES.has(requestedMode)) {
    return jsonResponse({ error: 'Unsupported checkout mode.' }, 400, origin);
  }
  let checkoutMode = requestedMode as 'stay_with_deposit' | 'security_deposit_only' | 'stay_only';
  const guestLinkToken = String(body.guestLinkToken || body.guestLink || '').trim();
  if (checkoutMode === 'security_deposit_only') fetchImpl = boundedDepositFetch(fetchImpl);

  const propertyId = String(body.propertyId || '').trim();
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
  // Server-only auto-refund delay; browser autoRefundDelayHours is always ignored (Item 13).
  const autoRefundDelayHours = resolveServerAutoRefundDelayHours(
    getEnv('OVR_AUTO_REFUND_DELAY_HOURS')
  );
  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  const loadedTiers = await loadActiveDepositTiers(supabaseUrl, serviceRoleKey, fetchImpl);

  let nights = 0;
  let guests = Number(body.guests ?? 2);
  let roomRateCents = 0;
  let nightlyRateCents = 0;
  let discountCents = 0;
  let discountName: string | null = null;
  let feesCents = 0;
  let lodgingSubtotalCents = 0;
  let cleaningFeeCents = 0;
  let estimatedTaxCents = 0;
  let stayTotalCents = 0;
  let depositAmountCents = 0;
  let depositAttemptSuffix = '';
  let depositRule: DepositRule | null = null;
  let totalCents = 0;

  if (checkoutMode === 'security_deposit_only') {
    const depDates = validateDepositOnlyDates({ arrival, departure, now });
    if (!depDates.ok) {
      return jsonResponse({ error: depDates.error, code: depDates.code }, depDates.status, origin);
    }
    const existing = await checkReservationDeposit(supabaseUrl, serviceRoleKey, propertyId, lodgifyReservationId, fetchImpl);
    if (existing === 'paid') return jsonResponse({ code: 'deposit_already_paid', error: 'Security deposit already paid.' }, 409, origin);
    if (existing === 'unknown') return jsonResponse(depositRetry, 503, origin);
    depositAttemptSuffix = existing.attemptSuffix;
    if (depDates.nights !== null) nights = depDates.nights;
    // SECURITY: Never accept arbitrary client depositAmountCents override;
    // always derive refundable security deposit strictly from server DB tiers.
    // Missing arrival maps to the first tier; supplied 28-90 nights maps to the monthly tier.
    const tierNights = depDates.arrival ? nights : 1;
    const calc = calculateSecurityDepositCents(tierNights, loadedTiers.tiers, loadedTiers.source);
    depositAmountCents = calc.depositAmountCents;
    depositRule = calc.depositRule;
    totalCents = depositAmountCents;
  } else {
    const valid = validateStayParams({ propertyId, arrival, departure, guests, now });
    if (!valid.ok) {
      return jsonResponse({ error: valid.error, code: valid.code }, valid.status, origin);
    }
    nights = valid.nights;
    guests = valid.guests;

    const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';
    let sealedOverride: Awaited<ReturnType<typeof resolveSealedQuoteOverride>> | null = null;
    if (guestLinkToken) {
      sealedOverride = await resolveSealedQuoteOverride({
        token: guestLinkToken,
        linkSecret: getEnv('OVR_LINK_SECRET') || '',
        propertyId, arrival, departure, guests, now
      });
      if (!sealedOverride.ok) {
        return jsonResponse({ ok: false, code: sealedOverride.code, error: sealedOverride.error }, sealedOverride.status, origin);
      }
      if (sealedOverride.waiveDeposit) checkoutMode = 'stay_only';
    }
    const liveAvail = await checkLodgifyAvailability(propertyId, arrival, departure, lodgifyApiKey, fetchImpl);
    if (!liveAvail.available) {
      if (liveAvail.degraded) {
        return jsonResponse(
          {
            error: liveAvail.reason || 'Live calendar verification is temporarily unavailable. Please try again shortly.',
            code: 'availability_unavailable'
          },
          503,
          origin
        );
      }
      return jsonResponse(
        {
          error: liveAvail.reason || 'Selected dates are no longer available. Please choose different dates.',
          code: 'dates_unavailable'
        },
        409,
        origin
      );
    }

    // Item 3a: refuse overlapping paid/processing local bookings (half-open dates).
    const localOverlap = await checkLocalBookingOverlap({
      supabaseUrl,
      dbHeaders: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' },
      propertyId,
      arrival,
      departure,
      fetchImpl
    });
    if (!localOverlap.ok) {
      return jsonResponse(safeErrorPayload('availability_unavailable', 'Live calendar verification is temporarily unavailable. Please try again shortly.'), 503, origin);
    }
    if (!localOverlap.available) {
      return jsonResponse(safeErrorPayload('dates_unavailable', 'Selected dates are no longer available. Please choose different dates.'), 409, origin);
    }

    const needLodgifyPrice = !sealedOverride?.ok || !sealedOverride.hasCustomPricing || needsLodgifyQuoteForCustom(sealedOverride.claims);
    let lodgifyPrice: Awaited<ReturnType<typeof fetchLodgifyStayPrice>> | null = null;
    if (needLodgifyPrice) {
      lodgifyPrice = await fetchLodgifyStayPrice({
        propertyId, arrival, departure, guests, apiKey: lodgifyApiKey, fetchImpl, now
      });
      if (!lodgifyPrice.ok) {
        return jsonResponse(
          { error: lodgifyPrice.error || PRICE_UNAVAILABLE_MESSAGE, code: lodgifyPrice.code || 'price_unavailable' },
          lodgifyPrice.status || 503,
          origin
        );
      }
    }
    const stayPrice = sealedOverride?.ok && sealedOverride.hasCustomPricing
      ? computeCustomStayPrice(sealedOverride.claims, { propertyId, roomTypeId: LODGIFY_ROOM_TYPES[propertyId].roomTypeId, arrival, departure, nights, guests }, lodgifyPrice && lodgifyPrice.ok ? lodgifyPrice : null)
      : lodgifyPrice!;

    roomRateCents = stayPrice.roomRateCents;
    nightlyRateCents = stayPrice.effectiveNightlyCents;
    discountCents = stayPrice.discountCents;
    discountName = stayPrice.discountName;
    feesCents = stayPrice.feesCents;
    cleaningFeeCents = 'cleaningFeeCents' in stayPrice ? Number(stayPrice.cleaningFeeCents || 0) : 0;
    lodgingSubtotalCents = stayPrice.lodgingSubtotalCents;
    estimatedTaxCents = stayPrice.taxCents;
    stayTotalCents = stayPrice.stayTotalCents;

    if (checkoutMode === 'stay_with_deposit') {
      const calc = calculateSecurityDepositCents(nights, loadedTiers.tiers, loadedTiers.source);
      depositAmountCents = calc.depositAmountCents;
      depositRule = calc.depositRule;
    }
    totalCents = stayTotalCents + depositAmountCents;
  }

  const guestName = normalizeGuestName(body.guestName);
  const guestEmail = normalizeGuestEmail(body.guestEmail);
  const guestPhone = cleanGuestPhone(body.guestPhone) || '';
  const saveCard = body.saveCard === true;
  const referralCode = normalizeReferralCode(body.referralCode ?? body.referral_code);
  const wantsRedeemPoints = Boolean(body.redeemPoints || body.redeem_points);
  const requestedPointsRaw = Number(body.redeemPointsAmount ?? body.pointsToRedeem ?? body.redeemPoints);
  const ogUser = await verifyOilgateUser(req.headers.get('authorization'), fetchImpl);

  const ptsDbHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };
  const sbCtx = { supabaseUrl, dbHeaders: ptsDbHeaders, fetchImpl };
  const deviceKey = typeof body.attemptKey === 'string'
    ? body.attemptKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
    : '';
  const standalone = checkoutMode === 'security_deposit_only';
  const rawAttemptKey = standalone ? `deposit:${propertyId}:${lodgifyReservationId}${depositAttemptSuffix}` : deviceKey;
  const cartAttemptId = rawAttemptKey
    ? (await sha256Hex(`attempt:${rawAttemptKey}`)).slice(0, 32)
    : '';
  const previousPiId = typeof body.previousPaymentIntentId === 'string'
    ? body.previousPaymentIntentId.trim().slice(0, 120)
    : '';

  // Safely cancel superseded unpaid PI and release its reserved points BEFORE reading points balance (Finding 15b & Item 6).
  let previousPaymentIntentCanceled = true;
  if (previousPiId && previousPiId.startsWith('pi_')) {
    const cancelOut = await cancelUnpaidIntentAndReleasePoints(previousPiId, ogUser, 'cart_changed_superseded');
    previousPaymentIntentCanceled = cancelOut.canceled;
  }

  let pointsRedeemed = 0;
  let pointsDiscountCents = 0;
  let verifiedPointsBalance = 0;
  if (wantsRedeemPoints && ogUser && checkoutMode !== 'security_deposit_only' && supabaseUrl && serviceRoleKey) {
    const preHeaders = { 'apikey': serviceRoleKey, 'Authorization': `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' };
    const loyRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}&select=points_balance&limit=1`,
      { headers: preHeaders }
    ).catch(() => null);
    if (loyRes?.ok) {
      const rows = await loyRes.json().catch(() => []);
      const bal = Array.isArray(rows) && rows[0] ? Number(rows[0].points_balance || 0) : 0;
      verifiedPointsBalance = Number.isFinite(bal) && bal > 0 ? Math.floor(bal) : 0;
    }
    // Item 5: count the guest's own open points reservation for this same attempt as available.
    if (cartAttemptId) {
      const openRsv = await findOpenAttemptPointsReservations(sbCtx, ogUser.id, cartAttemptId);
      if (!openRsv.ok) {
        return jsonResponse(safeErrorPayload('loyalty_unavailable', 'Unable to verify reward points balance right now.'), 503, origin);
      }
      verifiedPointsBalance += openRsv.totalPoints;
    }
    if (verifiedPointsBalance >= POINTS_PER_DOLLAR_REDEEM) {
      const availableDollars = Math.floor(verifiedPointsBalance / POINTS_PER_DOLLAR_REDEEM);
      const requestedDollars = Number.isFinite(requestedPointsRaw) && requestedPointsRaw >= POINTS_PER_DOLLAR_REDEEM
        ? Math.floor(requestedPointsRaw / POINTS_PER_DOLLAR_REDEEM)
        : availableDollars;
      const maxAllowableDiscountCents = depositAmountCents >= 50 ? stayTotalCents : Math.max(0, stayTotalCents - 50);
      const effectiveDollars = Math.min(availableDollars, requestedDollars, Math.floor(maxAllowableDiscountCents / 100));
      if (effectiveDollars > 0) {
        pointsDiscountCents = effectiveDollars * 100;
        pointsRedeemed = effectiveDollars * POINTS_PER_DOLLAR_REDEEM;
        totalCents = Math.max(50, stayTotalCents - pointsDiscountCents + depositAmountCents);
      }
    }
  }

  const authoritativeQuote = {
    source: checkoutMode === 'security_deposit_only' ? 'deposit_tiers' : 'lodgify',
    propertyId,
    arrival: arrival || null,
    departure: departure || null,
    nights,
    guests: checkoutMode === 'security_deposit_only' ? null : guests,
    currency: 'USD',
    roomRateCents,
    nightlyRateCents: checkoutMode === 'security_deposit_only' ? 0 : nightlyRateCents,
    discountCents,
    discountName,
    feesCents,
    lodgingSubtotalCents,
    cleaningFeeCents,
    taxCents: estimatedTaxCents,
    estimatedTaxCents,
    stayTotalCents,
    pointsRedeemed,
    pointsDiscountCents,
    depositAmountCents,
    depositRule,
    totalCents
  };

  // Refuse payment creation if page is outdated (missing expectedTotalCents) or showed a different total
  // Applies to ALL modes including security_deposit_only.
  {
    const rawExpectedTotal = body.expectedTotalCents ?? body.clientTotalCents;
    const rawExpectedStay = body.expectedStayTotalCents;
    if (rawExpectedTotal === undefined || rawExpectedTotal === null || rawExpectedTotal === '') {
      return jsonResponse(
        {
          error: 'Please refresh this page to see the current price.',
          code: 'page_outdated'
        },
        409,
        origin
      );
    }
    const expectedTotalNum = Number(rawExpectedTotal);
    if (!Number.isInteger(expectedTotalNum) || expectedTotalNum !== totalCents) {
      return jsonResponse(
        {
          error: checkoutMode === 'security_deposit_only'
            ? 'Your deposit amount just updated. Please refresh this page and confirm again.'
            : 'Your stay price just updated. Please review the new total and confirm again.',
          code: 'price_changed',
          quote: authoritativeQuote
        },
        409,
        origin
      );
    }
    if (checkoutMode !== 'security_deposit_only' && rawExpectedStay !== undefined && rawExpectedStay !== null && rawExpectedStay !== '') {
      const expectedStayNum = Number(rawExpectedStay);
      if (!Number.isInteger(expectedStayNum) || expectedStayNum !== stayTotalCents) {
        return jsonResponse(
          {
            error: 'Your stay price just updated. Please review the new total and confirm again.',
            code: 'price_changed',
            quote: authoritativeQuote
          },
          409,
          origin
        );
      }
    }
  }

  const { customerId, customerSessionClientSecret } = await resolveOrCreateStripeCustomer({
    stripeSecret,
    supabaseUrl,
    serviceRoleKey,
    ogUser,
    guestName,
    guestEmail,
    guestPhone,
    saveCard,
    fetchImpl
  });

  const dateTag = arrival ? arrival.replace(/-/g, '') : now.toISOString().slice(0, 10).replace(/-/g, '');
  let attemptHash = '';
  let attemptOpKey: string | null = null;
  let attemptRetrySeq = 1;
  const release = standalone ? await lockDeposit(sbCtx, propertyId, lodgifyReservationId, deps.now?.() ?? new Date()) : null;
  if (release && typeof release !== 'function') return jsonResponse(release.body, release.status, origin);
  try {
    return await issueIntent();
  } finally {
    if (release) await release();
  }

  async function issueIntent(): Promise<Response> {
  if (rawAttemptKey) {
    // Item 3b: refuse card PI if PayPal/Venmo or another PI for this same attempt is already paid/processing.
    const peers = await checkAttemptPeersSubmitted(cartAttemptId);
    if (standalone && peers.blocked) return jsonResponse(depositBusy, 409, origin);
    if (!peers.ok) {
      return jsonResponse(safeErrorPayload('checkout_journal_unavailable', 'Unable to initialize payment. Please try again.'), 503, origin);
    }
    if (peers.blocked) {
      return jsonResponse(safeErrorPayload('payment_already_submitted', 'A payment for this checkout has already been submitted. Please do not pay again.'), 409, origin);
    }
    attemptHash = (await sha256Hex([
      'stripe', rawAttemptKey, checkoutMode, propertyId, arrival || '', departure || '',
      guests, totalCents, depositAmountCents, pointsRedeemed, ogUser?.id || '',
      ...(standalone ? [guestEmail || '', channelSource] : [])
    ].join('|'))).slice(0, 24);
    attemptOpKey = `op:checkout:stripe:${attemptHash}`;
    if (standalone) {
      const prior = await readOp(sbCtx, attemptOpKey);
      const reuse = prior.row?.event_type === 'op_checkout:ready' ? prior.row?.payment_intent_id : null;
      if (!prior.ok) return jsonResponse(depositRetry, 503, origin);
      const available = await depositAvailable(sbCtx, propertyId, lodgifyReservationId, stripeSecret, 'card', reuse || undefined);
      if (available !== true) return jsonResponse(available.body, available.status, origin);
    }
    const claim = await tryClaimOp(sbCtx, {
      key: attemptOpKey,
      state: 'op_checkout:creating',
      chargeId: cartAttemptId ? `att:${cartAttemptId}` : null,
      summary: {
        provider: 'stripe',
        attempt_hash: attemptHash,
        claim_key: cartAttemptId || undefined,
        seq: 1,
        checkout_mode: checkoutMode,
        property_id: propertyId,
        total_cents: totalCents,
        deposit_amount_cents: depositAmountCents,
        points_redeemed: pointsRedeemed,
        oilgate_user_id: ogUser?.id || null
      },
      nowIso: now.toISOString()
    });
    if (claim.error) {
      return jsonResponse(safeErrorPayload('checkout_journal_unavailable', 'Unable to initialize payment. Please try again.'), 503, origin);
    }
    if (!claim.claimed && claim.row) {
      if (claim.row.event_type === 'op_checkout:ready' && claim.row.payment_intent_id) {
        const savedPiId = String(claim.row.payment_intent_id);
        const getRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(savedPiId)}`, {
          headers: { Authorization: `Bearer ${stripeSecret}` }
        }).catch(() => null);
        const savedPi = getRes?.ok ? await getRes.json().catch(() => null) : null;
        const savedStatus = String(savedPi?.status || '');
        if (standalone && (savedPi?.id !== savedPiId || !savedStatus)) return jsonResponse(depositRetry, 503, origin);
        if (standalone && (!['canceled', 'requires_payment_method', 'requires_confirmation', 'requires_action'].includes(savedStatus) ||
            (savedStatus !== 'canceled' && (!savedPi.client_secret || savedPi.amount !== totalCents ||
              savedPi.currency !== 'usd' || savedPi.metadata?.lodgify_reservation_id !== lodgifyReservationId ||
              (savedPi.customer && savedPi.customer !== customerId))))) {
          return jsonResponse(depositBusy, 409, origin);
        }
        if (savedPi?.client_secret && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(savedStatus)) {
          // Item 9: keep setup_future_usage synchronized with current saveCard consent on PI reuse.
          const wantSfu = Boolean(saveCard && customerId);
          const hasSfu = Boolean(savedPi.setup_future_usage);
          let consentOk = true;
          if (wantSfu !== hasSfu) {
            const syncForm = new URLSearchParams();
            if (wantSfu && customerId) syncForm.set('customer', customerId);
            syncForm.set('setup_future_usage', wantSfu ? 'off_session' : '');
            syncForm.set('metadata[save_card]', wantSfu ? 'true' : 'false');
            const syncRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(savedPiId)}`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
              body: syncForm.toString()
            }).catch(() => null);
            if (!syncRes || !syncRes.ok) {
              consentOk = false;
              const canceled = await cancelUnpaidIntentAndReleasePoints(savedPiId, ogUser, 'consent_changed_rebuild');
              if (standalone && !canceled.canceled) return jsonResponse(depositBusy, 409, origin);
            }
          }
          if (consentOk) {
            const sum = claim.row.payload_summary || {};
            return jsonResponse({
              clientSecret: savedPi.client_secret,
              paymentIntentId: savedPi.id || savedPiId,
              bookingRef: (sum.booking_ref as string | null) ?? null,
              depositRef: (sum.deposit_ref as string | null) ?? null,
              checkoutMode,
              captureMethod: 'automatic',
              channelSource,
              lodgifyReservationId: lodgifyReservationId || null,
              checkinDate: arrival || null,
              checkoutDate: departure || null,
              autoRefundAt: depositAmountCents > 0 ? computeAutoRefundAt(departure, autoRefundDelayHours) : null,
              autoRefundDelayHours: depositAmountCents > 0 ? autoRefundDelayHours : null,
              mode: stripeMode,
              stripeCustomerId: customerId,
              customerSessionClientSecret,
              saveCardEnabled: wantSfu,
              referralCode,
              pointsRedeemed,
              pointsDiscountCents,
              quote: authoritativeQuote,
              previousPaymentIntentCanceled,
              replayed: true
            }, 200, origin);
          }
        }
        if (savedStatus === 'succeeded' || savedStatus === 'processing') {
          return jsonResponse(
            safeErrorPayload('payment_already_submitted', 'A payment for this checkout has already been submitted. Please do not pay again.'),
            409,
            origin
          );
        }
        // Saved PI was canceled or is no longer usable -> take over with incremented seq (Item 7).
        const prevSeq = Number(claim.row.payload_summary?.seq ?? 1);
        attemptRetrySeq = Number.isInteger(prevSeq) && prevSeq >= 1 ? prevSeq + 1 : 2;
        const takeReady = await transitionOp(sbCtx, {
          key: attemptOpKey,
          fromStates: ['op_checkout:ready'],
          toState: 'op_checkout:creating',
          receivedAt: now.toISOString(),
          ...(claim.row.received_at ? { extraFilters: { received_at: `eq.${encodeURIComponent(String(claim.row.received_at))}` } } : {}),
          summary: {
            provider: 'stripe',
            attempt_hash: attemptHash,
            seq: attemptRetrySeq,
            checkout_mode: checkoutMode,
            property_id: propertyId,
            total_cents: totalCents,
            deposit_amount_cents: depositAmountCents,
            points_redeemed: pointsRedeemed,
            oilgate_user_id: ogUser?.id || null
          },
          nowIso: now.toISOString()
        });
        if (!takeReady.ok) {
          return jsonResponse(safeErrorPayload('checkout_in_progress', 'Your checkout is already being prepared. Please wait a moment.'), 409, origin);
        }
      } else if (claim.row.event_type === 'op_checkout:failed' || (claim.row.event_type === 'op_checkout:creating' && isStaleOp(claim.row, now.getTime(), 60_000))) {
        const prevSeq = Number(claim.row.payload_summary?.seq ?? 1);
        attemptRetrySeq = Number.isInteger(prevSeq) && prevSeq >= 1 ? prevSeq + 1 : 2;
        const take = await transitionOp(sbCtx, {
          key: attemptOpKey,
          fromStates: [claim.row.event_type],
          toState: 'op_checkout:creating',
          receivedAt: now.toISOString(),
          ...(claim.row.received_at ? { extraFilters: { received_at: `eq.${encodeURIComponent(String(claim.row.received_at))}` } } : {}),
          summary: {
            provider: 'stripe',
            attempt_hash: attemptHash,
            seq: attemptRetrySeq,
            checkout_mode: checkoutMode,
            property_id: propertyId,
            total_cents: totalCents,
            deposit_amount_cents: depositAmountCents,
            points_redeemed: pointsRedeemed,
            oilgate_user_id: ogUser?.id || null
          },
          nowIso: now.toISOString()
        });
        if (!take.ok) {
          return jsonResponse(safeErrorPayload('checkout_in_progress', 'Your checkout is already being prepared. Please wait a moment.'), 409, origin);
        }
      } else if (claim.row.event_type === 'op_checkout:creating') {
        return jsonResponse(safeErrorPayload('checkout_in_progress', 'Your checkout is already being prepared. Please wait a moment.'), 409, origin);
      }
    }
  }

  const randomSuffix = attemptHash
    ? (attemptRetrySeq > 1
      ? (await sha256Hex(`${attemptHash}:r${attemptRetrySeq}`)).slice(0, 6).toUpperCase()
      : attemptHash.slice(0, 6).toUpperCase())
    : crypto.randomUUID().slice(0, 6).toUpperCase();
  const bookingRef = checkoutMode === 'security_deposit_only'
    ? null
    : `OVR-${propertyId}-${dateTag}-${randomSuffix}`;
  const depositRef = depositAmountCents > 0
    ? `OVR-DEP-${propertyId}-${dateTag}-${randomSuffix}`
    : null;

  const autoRefundAt = depositAmountCents > 0 ? computeAutoRefundAt(departure, autoRefundDelayHours) : null;
  const markAttemptFailed = async (errorCode: string) => {
    if (!attemptOpKey) return;
    await transitionOp(sbCtx, {
      key: attemptOpKey,
      fromStates: ['op_checkout:creating'],
      toState: 'op_checkout:failed',
      summary: { provider: 'stripe', attempt_hash: attemptHash, seq: attemptRetrySeq, error_code: errorCode },
      nowIso: now.toISOString()
    }).catch(() => undefined);
  };
  if (depositAmountCents > 0 && !autoRefundAt) {
    await markAttemptFailed('invalid_checkout_date');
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
  for (const method of ['card', 'link', 'cashapp', 'amazon_pay']) {
    formParams.append('payment_method_types[]', method);
  }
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
  if (ogUser?.id) formParams.set('metadata[oilgate_user_id]', ogUser.id);
  if (pointsRedeemed > 0) {
    formParams.set('metadata[points_redeemed]', String(pointsRedeemed));
    formParams.set('metadata[points_discount_cents]', String(pointsDiscountCents));
    formParams.set('metadata[points_pending_deduction]', String(pointsRedeemed));
  }
  if (referralCode) formParams.set('metadata[referral_code]', referralCode);
  if (lodgifyReservationId) formParams.set('metadata[lodgify_reservation_id]', lodgifyReservationId);
  if (depositRef) formParams.set('metadata[deposit_ref]', depositRef);
  if (bookingRef) formParams.set('metadata[booking_ref]', bookingRef);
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

  const idempotencyKey = attemptHash
    ? (attemptRetrySeq > 1 ? `ovr4-att-${attemptHash}-r${attemptRetrySeq}` : `ovr4-att-${attemptHash}`)
    : `ovr4-${bookingRef || depositRef || 'dep'}-${totalCents}-usd-${depositAmountCents}-pts${pointsRedeemed}`.slice(0, 120);

  // Atomically reserve loyalty points BEFORE creating Stripe PI (Finding 10 & Item 5).
  // Two unpaid checkouts can never both spend the same balance; same-attempt points move cleanly.
  let reservedPoints = false;
  if (pointsRedeemed > 0 && bookingRef && ogUser?.id) {
    if (cartAttemptId) {
      const moved = await moveAttemptPointsReservations(sbCtx, {
        oilgateUserId: ogUser.id,
        attemptId: cartAttemptId,
        targetBookingRef: bookingRef,
        nowIso: now.toISOString()
      });
      if (!moved.ok) {
        await markAttemptFailed('points_move_failed');
        return jsonResponse(safeErrorPayload('points_move_failed', 'Unable to update your reward points reservation right now.'), 503, origin);
      }
    }
    const rsv = await reservePoints(
      { supabaseUrl, dbHeaders: ptsDbHeaders, fetchImpl },
      {
        bookingRef,
        oilgateUserId: ogUser.id,
        points: pointsRedeemed,
        discountCents: pointsDiscountCents,
        provider: 'stripe',
        attemptId: cartAttemptId || null,
        nowIso: now.toISOString()
      }
    );
    if (!rsv.ok) {
      await markAttemptFailed(rsv.code);
      return jsonResponse(
        safeErrorPayload(rsv.code, rsv.status === 409 ? 'Your reward points balance changed. Please refresh and try again.' : 'Unable to reserve reward points right now.'),
        rsv.status,
        origin
      );
    }
    reservedPoints = true;
  }

  const releaseReservedPointsIfAny = async (reason: string) => {
    if (!reservedPoints || !bookingRef || !ogUser?.id) return;
    reservedPoints = false;
    await releasePointsReservation(
      { supabaseUrl, dbHeaders: ptsDbHeaders, fetchImpl },
      { bookingRef, oilgateUserId: ogUser.id, reason, nowIso: now.toISOString() }
    );
  };

  let stripeRes: Response;
  try {
    stripeRes = await fetchImpl('https://api.stripe.com/v1/payment_intents', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${stripeSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': idempotencyKey
      },
      body: formParams.toString()
    });
  } catch {
    await releaseReservedPointsIfAny('stripe_create_exception');
    await markAttemptFailed('stripe_pi_create_exception');
    safeLog('error', { op: 'stripe_pi_create', status: 503, code: 'stripe_pi_create_exception' });
    return jsonResponse(safeErrorPayload('stripe_pi_create_failed', 'Unable to initialize payment. Please try again.'), 503, origin);
  }

  const stripeJson = await stripeRes.json().catch(() => null);
  if (!stripeRes.ok || !stripeJson?.client_secret) {
    await releaseReservedPointsIfAny('stripe_create_failed');
    if (attemptOpKey) {
      await transitionOp(sbCtx, {
        key: attemptOpKey,
        fromStates: ['op_checkout:creating'],
        toState: 'op_checkout:failed',
        summary: { provider: 'stripe', attempt_hash: attemptHash, seq: attemptRetrySeq, error_code: 'stripe_pi_create_failed' },
        nowIso: now.toISOString()
      });
    }
    safeLog('error', { op: 'stripe_pi_create', status: stripeRes.status, code: 'stripe_pi_create_failed' });
    const temp = isTemporaryProviderStatus(stripeRes.status);
    return jsonResponse(
      { ...safeErrorPayload('stripe_pi_create_failed', 'Unable to initialize payment. Please try again.'), ...(temp ? { retryable: true } : {}) },
      temp ? 503 : (stripeRes.status >= 400 ? stripeRes.status : 502),
      origin
    );
  }

  const cancelStripeIntentBestEffort = async (piId: string) => {
    await releaseReservedPointsIfAny('db_persist_failed');
    if (attemptOpKey) {
      await transitionOp(sbCtx, {
        key: attemptOpKey,
        fromStates: ['op_checkout:creating'],
        toState: 'op_checkout:failed',
        summary: { provider: 'stripe', attempt_hash: attemptHash, seq: attemptRetrySeq, error_code: 'db_persist_failed' },
        nowIso: now.toISOString()
      });
    }
    await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}&payment_status=eq.pending_payment`,
      {
        method: 'PATCH',
        headers: { ...ptsDbHeaders, Prefer: 'return=minimal' },
        body: JSON.stringify({ payment_status: 'canceled', updated_at: now.toISOString() })
      }
    ).catch(() => {
      safeLog('error', { op: 'stripe_booking_cancel', status: 503, code: 'db_cancel_exception', id: piId });
    });
    await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}/cancel`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${stripeSecret}` }
    }).catch(() => {
      safeLog('error', { op: 'stripe_pi_cancel', status: 503, code: 'stripe_cancel_exception', id: piId });
    });
  };

  {
    const dbHeaders = {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json'
    };

    let createdBookingId: string | null = null;
    if (bookingRef) {
      const bookingRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?on_conflict=stripe_payment_intent_id`, {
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
          nightly_rate_cents: nightlyRateCents,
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
      }).catch(() => null);
      if (!bookingRes || !bookingRes.ok) {
        safeLog('error', { op: 'stripe_persist_booking', status: bookingRes?.status || 503, code: 'db_unavailable', id: stripeJson.id });
        await cancelStripeIntentBestEffort(String(stripeJson.id));
        return jsonResponse(safeErrorPayload('booking_persist_failed', 'Unable to initialize your reservation. No payment was taken.'), 503, origin);
      }
      let rows = (await bookingRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows) || !rows[0]) {
        const readBack = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(String(stripeJson.id))}&select=id,booking_ref,property_id,total_cents,deposit_amount_cents&limit=1`,
          { headers: dbHeaders }
        ).catch(() => null);
        rows = readBack?.ok ? ((await readBack.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
      }
      const bRow = Array.isArray(rows) ? rows[0] : null;
      if (
        !bRow ||
        !bRow.id ||
        String(bRow.property_id) !== String(propertyId) ||
        Number(bRow.total_cents) !== totalCents ||
        Number(bRow.deposit_amount_cents ?? 0) !== depositAmountCents
      ) {
        safeLog('error', { op: 'stripe_verify_booking', status: 503, code: 'booking_readback_mismatch', id: stripeJson.id });
        await cancelStripeIntentBestEffort(String(stripeJson.id));
        return jsonResponse(safeErrorPayload('booking_persist_failed', 'Unable to initialize your reservation. No payment was taken.'), 503, origin);
      }
      createdBookingId = String(bRow.id);

      if (pointsRedeemed > 0 && ogUser) {
        safeLog('log', { op: 'points_pending', code: 'points_awaiting_webhook', id: bookingRef });
      }
    }

    if (depositAmountCents > 0 && depositRef) {
      const depRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?on_conflict=deposit_payment_intent_id`, {
        method: 'POST',
        headers: {
          ...dbHeaders,
          'Prefer': 'return=representation,resolution=ignore-duplicates'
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
      }).catch(() => null);
      if (!depRes || !depRes.ok) {
        safeLog('error', { op: 'stripe_persist_deposit', status: depRes?.status || 503, code: 'db_unavailable', id: stripeJson.id });
        await cancelStripeIntentBestEffort(String(stripeJson.id));
        return jsonResponse(safeErrorPayload('deposit_persist_failed', 'Unable to initialize your deposit. No payment was taken.'), 503, origin);
      }
      let depRows = (await depRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (!Array.isArray(depRows) || !depRows[0]) {
        const readBackDep = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(String(stripeJson.id))}&select=id,deposit_ref,property_id,deposit_amount_cents&limit=1`,
          { headers: dbHeaders }
        ).catch(() => null);
        depRows = readBackDep?.ok ? ((await readBackDep.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
      }
      const dRow = Array.isArray(depRows) ? depRows[0] : null;
      if (
        !dRow ||
        !dRow.id ||
        String(dRow.property_id) !== String(propertyId) ||
        Number(dRow.deposit_amount_cents) !== depositAmountCents
      ) {
        safeLog('error', { op: 'stripe_verify_deposit', status: 503, code: 'deposit_readback_mismatch', id: stripeJson.id });
        await cancelStripeIntentBestEffort(String(stripeJson.id));
        return jsonResponse(safeErrorPayload('deposit_persist_failed', 'Unable to initialize your deposit. No payment was taken.'), 503, origin);
      }
    }
  }

  if (attemptOpKey) {
    const published = await transitionOp(sbCtx, {
      key: attemptOpKey,
      fromStates: ['op_checkout:creating'],
      toState: 'op_checkout:ready',
      paymentIntentId: String(stripeJson.id),
      summary: {
        provider: 'stripe',
        attempt_hash: attemptHash,
        claim_key: cartAttemptId || undefined,
        seq: attemptRetrySeq,
        payment_intent_id: String(stripeJson.id),
        booking_ref: bookingRef,
        deposit_ref: depositRef,
        checkout_mode: checkoutMode,
        property_id: propertyId,
        total_cents: totalCents,
        deposit_amount_cents: depositAmountCents,
        points_redeemed: pointsRedeemed,
        oilgate_user_id: ogUser?.id || null
      },
      nowIso: now.toISOString()
    });
    if (standalone && !published.ok) return jsonResponse(depositRetry, 503, origin);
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
    previousPaymentIntentCanceled,
    quote: authoritativeQuote
  }, 200, origin);
  }
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleCreatePaymentIntent(req));
}
