// Supabase Edge Function: paypal-create-order
// Server-authoritative PayPal / Venmo order creation.
// Computes exact stay total from Lodgify /v2/quote (or deposit tier for deposit-only mode),
// refuses stale/mismatched expectedTotalCents with 409 price_changed, and binds order fields
// into a signed HMAC custom_id verified before capture in paypal-capture-order.

import { depositAvailable, depositRetry } from '../_shared/deposit-checkout.ts';
import { LODGIFY_ROOM_TYPES, checkLodgifyAvailability } from '../_shared/lodgify.ts';
import { checkLocalBookingOverlap, checkReservationDeposit, fetchLodgifyStayPrice, validateStayParams, validateDepositOnlyDates, resolveServerAutoRefundDelayHours, PRICE_UNAVAILABLE_MESSAGE } from '../_shared/stay-price.ts';
import { computeCustomStayPrice, needsLodgifyQuoteForCustom, resolveSealedQuoteOverride } from '../_shared/guest-link.ts';
import { safeErrorPayload, safeLog } from '../_shared/safe-error.ts';
import { enforceEdgeRateLimit } from '../_shared/rate-limit.ts';
import { isTemporaryProviderStatus } from '../_shared/deposit-refund.ts';
import { derivePaypalRefs, signOrderBinding } from '../_shared/paypal-binding.ts';
import { isStaleOp, listOpsByChargeId, readOp, sha256Hex, transitionOp, tryClaimOp } from '../_shared/op-journal.ts';
import { findOpenAttemptPointsReservations } from '../_shared/loyalty-redemption.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
const POINTS_PER_DOLLAR_REDEEM = 2000;
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

type DepositPolicyTier = {
  tier_code: string;
  min_nights: number;
  max_nights: number | null;
  deposit_cents: number;
  label: string;
  description: string;
  active?: boolean;
};

const DEFAULT_DEPOSIT_POLICY_TIERS: DepositPolicyTier[] = [
  { tier_code: 'short_stay', min_nights: 1, max_nights: 6, deposit_cents: 10000, label: '1\u20136 nights', description: '$100 refundable security deposit', active: true },
  { tier_code: 'weekly_stay', min_nights: 7, max_nights: 27, deposit_cents: 50000, label: '7\u201327 nights', description: '$500 refundable security deposit', active: true },
  { tier_code: 'monthly_stay', min_nights: 28, max_nights: null, deposit_cents: 100000, label: '28+ nights', description: '$1,000 refundable security deposit', active: true }
];

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin'
  };
}

function jsonResponse(payload: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' }
  });
}

async function verifyOilgateUser(authHeader: string | null, fetchImpl: typeof fetch): Promise<{ id: string; email: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetchImpl(`${OGID_SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: OGID_ANON_KEY }
    });
    if (!res.ok) return null;
    const u = await res.json().catch(() => null);
    if (!u?.id || !u?.email) return null;
    return { id: String(u.id), email: String(u.email).trim().toLowerCase() };
  } catch {
    return null;
  }
}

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
      `${supabaseUrl}/rest/v1/ovr_deposit_policy_tiers?active=eq.true&order=min_nights.asc&select=tier_code,min_nights,max_nights,deposit_cents,label,description,active`,
      { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, Accept: 'application/json' } }
    );
    if (!res.ok) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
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
        active: true
      }))
      .sort((a, b) => a.min_nights - b.min_nights);
    return valid.length > 0 ? { tiers: valid, source: 'db' } : { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  } catch {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
}

function calcDeposit(nights: number, tiers: DepositPolicyTier[], source: 'db' | 'fallback') {
  const safeNights = Number.isInteger(nights) && nights >= 1 ? nights : 1;
  const matched =
    tiers.find((t) => safeNights >= t.min_nights && (t.max_nights == null || safeNights <= t.max_nights)) ||
    tiers[tiers.length - 1] ||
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

async function getPayPalAccessToken(
  clientId: string,
  clientSecret: string,
  apiBase: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetchImpl(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

export interface PaypalCreateOrderDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handlePaypalCreateOrder(
  req: Request,
  deps: PaypalCreateOrderDeps = {}
): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now ? deps.now() : new Date();
  const origin = req.headers.get('origin');

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405, origin);

  const limited = await enforceEdgeRateLimit(
    req,
    { scope: 'ovr:paypal-create-order', tier: 'strict', windowSeconds: 60, maxRequests: 15 },
    corsHeaders(origin),
    {
      supabaseUrl: getEnv('SUPABASE_URL') || '',
      serviceRoleKey: getEnv('SUPABASE_SERVICE_ROLE_KEY') || '',
      fetchImpl,
      nowMs: now.getTime(),
    },
  );
  if (limited) return limited;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const guestLinkToken = String(body.guestLinkToken || body.guestLink || '').trim();
  let checkoutMode = String(body.mode || body.checkoutMode || 'stay_with_deposit').trim();
  if (!VALID_MODES.has(checkoutMode)) return jsonResponse({ error: 'Unsupported checkout mode.' }, 400, origin);

  const propertyId = String(body.propertyId || '').trim();
  const propMap = LODGIFY_ROOM_TYPES[propertyId];
  if (!propMap) return jsonResponse({ error: 'Unsupported propertyId.' }, 400, origin);

  const arrival = String(body.checkinDate || body.arrival || '').trim().slice(0, 10);
  const departure = String(body.checkoutDate || body.departure || '').trim().slice(0, 10);
  const lodgifyReservationId = String(body.lodgifyReservationId || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);

  if (checkoutMode === 'security_deposit_only' && !lodgifyReservationId) {
    return jsonResponse({ error: 'Lodgify reservation ID is required for standalone security deposits.' }, 400, origin);
  }

  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) {
    safeLog('error', { op: 'paypal_create_init', status: 503, code: 'db_not_configured' });
    return jsonResponse(safeErrorPayload('db_not_configured', 'Checkout is temporarily unavailable. Please try again shortly.'), 503, origin);
  }
  const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';
  const paypalClientId = getEnv('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = getEnv('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = getEnv('PAYPAL_API_BASE') || 'https://api-m.paypal.com';
  const signingSecret = getEnv('OVR_ORDER_SIGNING_SECRET') || paypalClientSecret;
  const paypalMode = paypalApiBase.toLowerCase().includes('sandbox') ? 'sandbox' : 'live';

  if (!paypalClientId || !paypalClientSecret) {
    return jsonResponse({ error: 'PayPal server credentials are not configured.' }, 503, origin);
  }

  const loadedTiers = await loadActiveDepositTiers(supabaseUrl, serviceRoleKey, fetchImpl);

  let nights = 0;
  let guests = Number(body.guests ?? 2);
  let roomRateCents = 0;
  let nightlyRateCents = 0;
  let discountCents = 0;
  let discountName: string | null = null;
  let feesCents = 0;
  let lodgingSubtotalCents = 0;
  let taxCents = 0;
  let stayTotalCents = 0;
  let depositAmountCents = 0;
  let depositAttemptSuffix = '';
  let depositRule = null;
  let totalCents = 0;

  const autoRefundDelayHours = resolveServerAutoRefundDelayHours(getEnv('OVR_AUTO_REFUND_DELAY_HOURS'));
  if (checkoutMode === 'security_deposit_only') {
    const depDates = validateDepositOnlyDates({ arrival, departure, now });
    if (!depDates.ok) {
      return jsonResponse({ error: depDates.error, code: depDates.code }, depDates.status, origin);
    }
    const existing = await checkReservationDeposit(supabaseUrl, serviceRoleKey, propertyId, lodgifyReservationId, fetchImpl);
    if (existing === 'paid') return jsonResponse({ code: 'deposit_already_paid', error: 'Security deposit already paid.' }, 409, origin);
    if (existing === 'unknown') return jsonResponse(depositRetry, 503, origin);
    depositAttemptSuffix = existing.attemptSuffix;
    const sb = { supabaseUrl, dbHeaders: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }, fetchImpl };
    const available = await depositAvailable(sb, propertyId, lodgifyReservationId, getEnv('STRIPE_SECRET_KEY') || '', 'inspect');
    if (available !== true) return jsonResponse(available.body, available.status, origin);
    if (depDates.nights !== null) nights = depDates.nights;
    const tierNights = depDates.arrival ? nights : 1;
    const dep = calcDeposit(tierNights, loadedTiers.tiers, loadedTiers.source);
    depositAmountCents = dep.depositAmountCents;
    depositRule = dep.depositRule;
    guests = 0;
    totalCents = depositAmountCents;
  } else {
    const valid = validateStayParams({ propertyId, arrival, departure, guests, now });
    if (!valid.ok) {
      return jsonResponse({ error: valid.error, code: valid.code }, valid.status, origin);
    }
    nights = valid.nights;
    guests = valid.guests;

    let sealedOverride: Awaited<ReturnType<typeof resolveSealedQuoteOverride>> | null = null;
    if (guestLinkToken) {
      sealedOverride = await resolveSealedQuoteOverride({
        token: guestLinkToken,
        linkSecret: getEnv('OVR_LINK_SECRET') || '',
        propertyId, arrival, departure, guests, now,
        supabaseUrl, serviceRoleKey, fetchImpl
      });
      if (!sealedOverride.ok) {
        return jsonResponse({ error: sealedOverride.error, code: sealedOverride.code }, sealedOverride.status, origin);
      }
      if (sealedOverride.waiveDeposit) checkoutMode = 'stay_only';
    }

    const avail = await checkLodgifyAvailability(propertyId, arrival, departure, lodgifyApiKey, fetchImpl);
    if (!avail.available) {
      if (avail.degraded) {
        return jsonResponse({ error: PRICE_UNAVAILABLE_MESSAGE, code: 'availability_unavailable' }, 503, origin);
      }
      return jsonResponse({ error: avail.reason || 'Selected dates are no longer available.', code: 'dates_unavailable' }, 409, origin);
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
      return jsonResponse(safeErrorPayload('availability_unavailable', PRICE_UNAVAILABLE_MESSAGE), 503, origin);
    }
    if (!localOverlap.available) {
      return jsonResponse(safeErrorPayload('dates_unavailable', 'Selected dates are no longer available.'), 409, origin);
    }

    const needLodgifyPrice = !sealedOverride?.ok || !sealedOverride.hasCustomPricing || needsLodgifyQuoteForCustom(sealedOverride.claims);
    let lodgifyPrice: Awaited<ReturnType<typeof fetchLodgifyStayPrice>> | null = null;
    if (needLodgifyPrice) {
      lodgifyPrice = await fetchLodgifyStayPrice({
        propertyId, arrival, departure, guests, apiKey: lodgifyApiKey, fetchImpl, now
      });
      if (!lodgifyPrice.ok) {
        return jsonResponse({ error: lodgifyPrice.error || PRICE_UNAVAILABLE_MESSAGE, code: lodgifyPrice.code || 'price_unavailable' }, lodgifyPrice.status || 503, origin);
      }
    }
    const stayPrice = sealedOverride?.ok && sealedOverride.hasCustomPricing
      ? computeCustomStayPrice(sealedOverride.claims, valid, lodgifyPrice && lodgifyPrice.ok ? lodgifyPrice : null)
      : lodgifyPrice!;

    roomRateCents = stayPrice.roomRateCents;
    nightlyRateCents = stayPrice.effectiveNightlyCents;
    discountCents = stayPrice.discountCents;
    discountName = stayPrice.discountName;
    feesCents = stayPrice.feesCents;
    lodgingSubtotalCents = stayPrice.lodgingSubtotalCents;
    taxCents = stayPrice.taxCents;
    stayTotalCents = stayPrice.stayTotalCents;

    if (checkoutMode === 'stay_with_deposit') {
      const dep = calcDeposit(nights, loadedTiers.tiers, loadedTiers.source);
      depositAmountCents = dep.depositAmountCents;
      depositRule = dep.depositRule;
    }
    totalCents = stayTotalCents + depositAmountCents;
  }

  const rawAttemptKey = typeof body.attemptKey === 'string'
    ? body.attemptKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
    : '';
  const cartAttemptId = checkoutMode === 'security_deposit_only'
    ? (await sha256Hex(`attempt:deposit:${propertyId}:${lodgifyReservationId}${depositAttemptSuffix}`)).slice(0, 32)
    : rawAttemptKey
    ? (await sha256Hex(`attempt:${rawAttemptKey}`)).slice(0, 32)
    : '';
  const dbHeadersPre = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };
  const sbCtxPre = { supabaseUrl, dbHeaders: dbHeadersPre, fetchImpl };

  // Always verify Oilgate ID when an Authorization bearer token is present (Item 11)
  // so signed-in guests keep oilgate_user_id on orders/bookings even without redeeming points.
  const ogUser = await verifyOilgateUser(req.headers.get('authorization'), fetchImpl);
  const verifiedOgUserId: string | null = ogUser ? ogUser.id : null;

  // Reward points redemption (server-verified; Item 5 counts open same-attempt reservation as available)
  let pointsRedeemed = 0;
  let pointsDiscountCents = 0;
  const wantsRedeemPoints = Boolean(body.redeemPoints || body.redeem_points);
  if (wantsRedeemPoints && ogUser && checkoutMode !== 'security_deposit_only' && supabaseUrl && serviceRoleKey) {
    if (ogUser) {
      const loyRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(ogUser.id)}&select=points_balance&limit=1`,
        { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, Accept: 'application/json' } }
      ).catch(() => null);
      if (loyRes?.ok) {
        const rows = await loyRes.json().catch(() => []);
        let bal = Array.isArray(rows) && rows[0] ? Math.floor(Number(rows[0].points_balance || 0)) : 0;
        if (!Number.isFinite(bal) || bal < 0) bal = 0;
        if (cartAttemptId) {
          const openRsv = await findOpenAttemptPointsReservations(sbCtxPre, ogUser.id, cartAttemptId);
          if (!openRsv.ok) {
            return jsonResponse(safeErrorPayload('loyalty_unavailable', 'Unable to verify reward points balance right now.'), 503, origin);
          }
          bal += openRsv.totalPoints;
        }
        if (bal >= POINTS_PER_DOLLAR_REDEEM) {
          const availableDollars = Math.floor(bal / POINTS_PER_DOLLAR_REDEEM);
          const reqRaw = Number(body.redeemPointsAmount ?? body.pointsToRedeem ?? body.redeemPoints);
          const requestedDollars = Number.isFinite(reqRaw) && reqRaw >= POINTS_PER_DOLLAR_REDEEM
            ? Math.floor(reqRaw / POINTS_PER_DOLLAR_REDEEM)
            : availableDollars;
          const maxDiscCents = depositAmountCents >= 50 ? stayTotalCents : Math.max(0, stayTotalCents - 50);
          const effDollars = Math.min(availableDollars, requestedDollars, Math.floor(maxDiscCents / 100));
          if (effDollars > 0) {
            pointsDiscountCents = effDollars * 100;
            pointsRedeemed = effDollars * POINTS_PER_DOLLAR_REDEEM;
            totalCents = Math.max(50, stayTotalCents - pointsDiscountCents + depositAmountCents);
          }
        }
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
    cleaningFeeCents: 0,
    taxCents,
    estimatedTaxCents: taxCents,
    stayTotalCents,
    pointsRedeemed,
    pointsDiscountCents,
    depositAmountCents,
    depositRule,
    totalCents
  };

  {
    const rawExpectedTotal = body.expectedTotalCents ?? body.clientTotalCents;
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
    const expectedNum = Number(rawExpectedTotal);
    if (!Number.isInteger(expectedNum) || expectedNum !== totalCents) {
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
  }

  const customId = await signOrderBinding(
    {
      mode: checkoutMode,
      propertyId,
      arrival,
      departure,
      guests,
      totalCents,
      depositAmountCents,
      pointsDiscountCents,
      lodgifyReservationId: lodgifyReservationId || null,
      oilgateUserId: verifiedOgUserId,
      currency: 'USD'
    },
    signingSecret
  );

  let attemptHash = '';
  let attemptOpKey: string | null = null;
  let attemptRetrySeq = 1;
  if (rawAttemptKey) {
    // Item 3b: refuse PayPal order if card PI for the same attempt is already paid/processing.
    if (cartAttemptId) {
      const peerOps = await listOpsByChargeId(sbCtxPre, `att:${cartAttemptId}`);
      if (!peerOps.ok) {
        return jsonResponse(safeErrorPayload('checkout_journal_unavailable', 'Unable to initialize PayPal order. Please try again.'), 503, origin);
      }
      const stripeSecret = getEnv('STRIPE_SECRET_KEY') || '';
      for (const op of peerOps.rows) {
        if (!String(op.stripe_event_id || '').startsWith('op:checkout:stripe:') || !op.payment_intent_id) continue;
        const peerPi = String(op.payment_intent_id);
        const bkRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(peerPi)}&select=payment_status&limit=1`,
          { headers: dbHeadersPre }
        ).catch(() => null);
        if (bkRes?.ok) {
          const bkRows = (await bkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          if (bkRows[0] && ['paid', 'processing', 'refunded'].includes(String(bkRows[0].payment_status || ''))) {
            return jsonResponse(safeErrorPayload('payment_already_submitted', 'A payment for this checkout has already been submitted. Please do not pay again.'), 409, origin);
          }
        }
        if (stripeSecret) {
          const piRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(peerPi)}`, {
            headers: { Authorization: `Bearer ${stripeSecret}` }
          }).catch(() => null);
          if (piRes?.ok) {
            const piJson = await piRes.json().catch(() => null);
            const piSt = String(piJson?.status || '');
            if (piSt === 'succeeded' || piSt === 'processing') {
              return jsonResponse(safeErrorPayload('payment_already_submitted', 'A payment for this checkout has already been submitted. Please do not pay again.'), 409, origin);
            }
          }
        }
      }
    }
    attemptHash = (await sha256Hex([
      'paypal', rawAttemptKey, checkoutMode, propertyId, ...(checkoutMode === 'security_deposit_only' ? [lodgifyReservationId + depositAttemptSuffix] : []), arrival || '', departure || '',
      guests, totalCents, depositAmountCents, pointsRedeemed, verifiedOgUserId || ''
    ].join('|'))).slice(0, 24);
    attemptOpKey = `op:checkout:paypal:${attemptHash}`;
    const attClaim = await tryClaimOp(sbCtxPre, {
      key: attemptOpKey,
      state: 'op_checkout:creating',
      chargeId: cartAttemptId ? `att:${cartAttemptId}` : null,
      summary: {
        provider: 'paypal',
        attempt_hash: attemptHash,
        claim_key: cartAttemptId || undefined,
        seq: 1,
        checkout_mode: checkoutMode,
        property_id: propertyId,
        total_cents: totalCents,
        deposit_amount_cents: depositAmountCents,
        points_redeemed: pointsRedeemed,
        oilgate_user_id: verifiedOgUserId
      },
      nowIso: now.toISOString()
    });
    if (attClaim.error) {
      return jsonResponse(safeErrorPayload('checkout_journal_unavailable', 'Unable to initialize PayPal order. Please try again.'), 503, origin);
    }
    if (!attClaim.claimed && attClaim.row) {
      if (attClaim.row.event_type === 'op_checkout:ready' && attClaim.row.payload_summary?.order_id) {
        const sum = attClaim.row.payload_summary;
        const savedOrderId = String(sum.order_id);
        const reuseToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
        if (!reuseToken) {
          return jsonResponse(safeErrorPayload('paypal_auth_failed', 'Failed to verify PayPal order state. Please try again.'), 502, origin);
        }
        let getRes: Response | null = null;
        try {
          getRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(savedOrderId)}`, {
            headers: { Authorization: `Bearer ${reuseToken}`, Accept: 'application/json' }
          });
        } catch {
          getRes = null;
        }
        if (!getRes || isTemporaryProviderStatus(getRes.status)) {
          safeLog('error', { op: 'paypal_reuse_get_order', status: getRes?.status || 503, code: 'paypal_unavailable', id: savedOrderId });
          return jsonResponse(
            { ...safeErrorPayload('paypal_unavailable', 'PayPal is temporarily unavailable. Please try again in a moment.'), retryable: true },
            503,
            origin
          );
        }
        if (getRes.ok) {
          const existingOrder = await getRes.json().catch(() => null);
          const existingStatus = String(existingOrder?.status || '').toUpperCase();
          const journal = await readOp(sbCtxPre, `op:paypal:${savedOrderId}`);
          if (!journal.ok) return jsonResponse({ error: 'Unable to check PayPal. Please try again.' }, 503, origin);
          const closed = ['op_paypal:watch', 'op_paypal:returned', 'op_paypal:closed'].includes(journal.row?.event_type || '');
          const exPu = existingOrder?.purchase_units?.[0];
          const exCurr = String(exPu?.amount?.currency_code || '').toUpperCase();
          const exVal = Number(exPu?.amount?.value);
          const exAmtCents = Number.isFinite(exVal) ? Math.round(exVal * 100) : NaN;
          const exCaps = Array.isArray(exPu?.payments?.captures) ? exPu.payments.captures : [];
          const hasSubmittedCap = exCaps.some((c: Record<string, unknown>) =>
            ['COMPLETED', 'PENDING'].includes(String(c?.status || '').toUpperCase())
          );
          // PayPal keeps the order COMPLETED after a full refund. A watch or
          // local closure alone is never proof that a submitted capture was returned.
          const state = journal.row?.event_type;
          const cap = exCaps.length === 1 && existingOrder?.purchase_units?.length === 1 ? exCaps[0] : null;
          const returned = existingOrder?.id === savedOrderId && cap?.id &&
            ((['op_paypal:returned', 'op_paypal:closed'].includes(state || '') && cap.status === 'REFUNDED') ||
             (state === 'op_paypal:returned' && cap.status === 'COMPLETED' && journal.row?.refund_id &&
              journal.row.payload_summary?.capture_id === cap.id));
          if (!returned && (existingStatus === 'COMPLETED' || hasSubmittedCap)) {
            return jsonResponse(
              safeErrorPayload('payment_already_submitted', 'A payment for this checkout has already been submitted. Please do not pay again.'),
              409,
              origin
            );
          }
          if (
            !closed && (checkoutMode !== 'security_deposit_only' || journal.row) &&
            (existingStatus === 'CREATED' || existingStatus === 'APPROVED') &&
            exCurr === 'USD' &&
            Number.isInteger(exAmtCents) &&
            exAmtCents === totalCents
          ) {
            return jsonResponse(
              {
                ok: true,
                orderId: savedOrderId,
                bookingRef: (sum.booking_ref as string | null) ?? null,
                depositRef: (sum.deposit_ref as string | null) ?? null,
                status: existingStatus,
                mode: paypalMode,
                quote: authoritativeQuote,
                replayed: true
              },
              200,
              origin
            );
          }
        }
        // Existing order is voided, expired, mismatched, or missing -> take over with incremented seq (Item 8).
        const prevSeq = Number(sum.seq ?? 1);
        attemptRetrySeq = Number.isInteger(prevSeq) && prevSeq >= 1 ? prevSeq + 1 : 2;
        const takeReady = await transitionOp(sbCtxPre, {
          key: attemptOpKey,
          fromStates: ['op_checkout:ready'],
          toState: 'op_checkout:creating',
          receivedAt: now.toISOString(),
          ...(attClaim.row.received_at ? { extraFilters: { received_at: `eq.${encodeURIComponent(String(attClaim.row.received_at))}` } } : {}),
          summary: {
            provider: 'paypal',
            attempt_hash: attemptHash,
            seq: attemptRetrySeq,
            checkout_mode: checkoutMode,
            property_id: propertyId,
            total_cents: totalCents,
            deposit_amount_cents: depositAmountCents,
            points_redeemed: pointsRedeemed,
            oilgate_user_id: verifiedOgUserId
          },
          nowIso: now.toISOString()
        });
        if (!takeReady.ok) {
          return jsonResponse(safeErrorPayload('checkout_in_progress', 'Your checkout is already being prepared. Please wait a moment.'), 409, origin);
        }
      } else if (attClaim.row.event_type === 'op_checkout:failed' || (attClaim.row.event_type === 'op_checkout:creating' && isStaleOp(attClaim.row, now.getTime(), 60_000))) {
        const prevSeq = Number(attClaim.row.payload_summary?.seq ?? 1);
        attemptRetrySeq = Number.isInteger(prevSeq) && prevSeq >= 1 ? prevSeq + 1 : 2;
        const take = await transitionOp(sbCtxPre, {
          key: attemptOpKey,
          fromStates: [attClaim.row.event_type],
          toState: 'op_checkout:creating',
          receivedAt: now.toISOString(),
          ...(attClaim.row.received_at ? { extraFilters: { received_at: `eq.${encodeURIComponent(String(attClaim.row.received_at))}` } } : {}),
          summary: {
            provider: 'paypal',
            attempt_hash: attemptHash,
            seq: attemptRetrySeq,
            checkout_mode: checkoutMode,
            property_id: propertyId,
            total_cents: totalCents,
            deposit_amount_cents: depositAmountCents,
            points_redeemed: pointsRedeemed,
            oilgate_user_id: verifiedOgUserId
          },
          nowIso: now.toISOString()
        });
        if (!take.ok) {
          return jsonResponse(safeErrorPayload('checkout_in_progress', 'Your checkout is already being prepared. Please wait a moment.'), 409, origin);
        }
      } else if (attClaim.row.event_type === 'op_checkout:creating') {
        return jsonResponse(safeErrorPayload('checkout_in_progress', 'Your checkout is already being prepared. Please wait a moment.'), 409, origin);
      }
    }
  }

  const markAttemptFailed = async (errorCode: string, tsIso = now.toISOString()) => {
    if (!attemptOpKey) return;
    await transitionOp(sbCtxPre, {
      key: attemptOpKey,
      fromStates: ['op_checkout:creating'],
      toState: 'op_checkout:failed',
      summary: { provider: 'paypal', attempt_hash: attemptHash, seq: attemptRetrySeq, error_code: errorCode },
      nowIso: tsIso
    }).catch(() => undefined);
  };

  let token: string | null = null;
  try {
    token = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
  } catch {
    token = null;
  }
  if (!token) {
    await markAttemptFailed('paypal_auth_failed');
    return jsonResponse({ error: 'Failed to authenticate with PayPal API.' }, 502, origin);
  }

  const description = checkoutMode === 'security_deposit_only'
    ? `Refundable security deposit - ${propMap.name} (${lodgifyReservationId})`
    : `${propMap.name} (${arrival} to ${departure}, ${guests} guests)`;

  const orderHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (attemptHash) {
    orderHeaders['PayPal-Request-Id'] = attemptRetrySeq > 1
      ? `ovr-pp-att-${attemptHash}-r${attemptRetrySeq}`
      : `ovr-pp-att-${attemptHash}`;
  }
  let orderRes: Response;
  try {
    orderRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders`, {
      method: 'POST',
      headers: orderHeaders,
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [
          {
            description: description.slice(0, 127),
            custom_id: customId,
            amount: {
              currency_code: 'USD',
              value: (totalCents / 100).toFixed(2)
            }
          }
        ]
      })
    });
  } catch {
    await markAttemptFailed('paypal_order_create_exception');
    safeLog('error', { op: 'paypal_create_order', status: 503, code: 'paypal_order_create_exception' });
    return jsonResponse(safeErrorPayload('paypal_order_create_failed', 'Unable to create PayPal order. Please try again.'), 503, origin);
  }

  if (!orderRes.ok) {
    await markAttemptFailed('paypal_order_create_failed');
    safeLog('error', { op: 'paypal_create_order', status: orderRes.status, code: 'paypal_order_create_failed' });
    const temp = isTemporaryProviderStatus(orderRes.status);
    return jsonResponse(
      { ...safeErrorPayload('paypal_order_create_failed', 'Unable to create PayPal order. Please try again.'), ...(temp ? { retryable: true } : {}) },
      temp ? 503 : 502,
      origin
    );
  }
  const orderData = await orderRes.json().catch(() => null);
  const orderId = orderData?.id ? String(orderData.id) : '';
  if (!orderId) {
    await markAttemptFailed('paypal_missing_order_id');
    return jsonResponse({ error: 'PayPal did not return an order ID.' }, 502, origin);
  }

  // Derive deterministic booking/deposit references from the FULL PayPal order ID (ignore client refs).
  const { bookingRef, depositRef } = await derivePaypalRefs(orderId);
  const nowIso = now.toISOString();
  const dbStripeMode = paypalMode === 'live' ? 'live' : 'test';
  const dbHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };
  const channelSourceRaw = String(body.channelSource || (checkoutMode === 'security_deposit_only' ? 'lodgify' : 'direct')).trim().toLowerCase();
  const channelSource = ['direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify'].includes(channelSourceRaw) ? channelSourceRaw : 'direct';

  // Validate DB invariants before persisting pending rows (Finding 2).
  if (checkoutMode !== 'security_deposit_only') {
    if (
      !Number.isInteger(nightlyRateCents) || nightlyRateCents <= 0 ||
      !Number.isInteger(lodgingSubtotalCents) || lodgingSubtotalCents <= 0 ||
      !Number.isInteger(totalCents) || totalCents <= 0 ||
      !Number.isInteger(nights) || nights < 1 || nights > 90 ||
      !Number.isInteger(guests) || guests < 1 || guests > 6 ||
      !arrival || !departure || departure <= arrival
    ) {
      safeLog('error', { op: 'paypal_pre_persist_validate', status: 400, code: 'invalid_booking_breakdown', id: orderId });
      await markAttemptFailed('invalid_booking_breakdown', nowIso);
      return jsonResponse(safeErrorPayload('invalid_booking_breakdown', PRICE_UNAVAILABLE_MESSAGE), 400, origin);
    }
  } else if (!Number.isInteger(depositAmountCents) || depositAmountCents <= 0) {
    await markAttemptFailed('invalid_deposit_amount', nowIso);
    return jsonResponse(safeErrorPayload('invalid_deposit_amount', PRICE_UNAVAILABLE_MESSAGE), 400, origin);
  }

  // Persist authoritative breakdown in op:paypal:<orderId> (Finding 13: lossless recovery without repricing).
  const opClaim = await tryClaimOp(
    { supabaseUrl, dbHeaders, fetchImpl },
    {
      key: `op:paypal:${orderId}`,
      state: 'op_paypal:pending',
      paymentIntentId: `paypal-order:${orderId}`,
      chargeId: verifiedOgUserId ? `ogid:${verifiedOgUserId}` : null,
      nowIso,
      summary: {
        provider: 'paypal',
        order_id: orderId,
        booking_ref: checkoutMode === 'security_deposit_only' ? null : bookingRef,
        deposit_ref: depositAmountCents > 0 ? depositRef : null,
        checkout_mode: checkoutMode,
        property_id: propertyId,
        arrival: arrival || null,
        departure: departure || null,
        nights,
        guests: checkoutMode === 'security_deposit_only' ? 0 : guests,
        channel_source: channelSource,
        lodgify_reservation_id: lodgifyReservationId || null,
        currency: 'USD',
        nightly_rate_cents: checkoutMode === 'security_deposit_only' ? 0 : nightlyRateCents,
        lodging_subtotal_cents: checkoutMode === 'security_deposit_only' ? 0 : lodgingSubtotalCents,
        cleaning_fee_cents: 0,
        estimated_tax_cents: checkoutMode === 'security_deposit_only' ? 0 : taxCents,
        deposit_amount_cents: depositAmountCents,
        total_cents: totalCents,
        points_redeemed: pointsRedeemed,
        points_discount_cents: pointsDiscountCents,
        oilgate_user_id: verifiedOgUserId,
        ...(cartAttemptId ? { claim_key: cartAttemptId } : {})
      }
    }
  );
  if (opClaim.error) {
    await markAttemptFailed('order_persist_failed', nowIso);
    safeLog('error', { op: 'paypal_persist_op', status: opClaim.status, code: 'db_unavailable', id: orderId });
    return jsonResponse(safeErrorPayload('order_persist_failed', 'Unable to initialize your order. No payment was taken.'), 503, origin);
  }

  let createdBookingId: string | null = null;
  if (checkoutMode !== 'security_deposit_only') {
    const depAutoRefundAt = depositAmountCents > 0
      ? new Date(Date.parse(`${departure}T16:00:00Z`) + autoRefundDelayHours * 3600000).toISOString()
      : null;
    const bRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings`, {
      method: 'POST',
      headers: { ...dbHeaders, Prefer: 'return=representation' },
      body: JSON.stringify({
        booking_ref: bookingRef,
        oilgate_user_id: verifiedOgUserId,
        property_id: propertyId,
        unit_name: propMap.name,
        channel_source: channelSource,
        lodgify_reservation_id: lodgifyReservationId || null,
        checkout_mode: checkoutMode,
        arrival,
        departure,
        check_in: arrival,
        check_out: departure,
        nights,
        guests,
        guest_name: 'Pending Guest Details',
        guest_email: 'pending@example.invalid',
        nightly_rate_cents: nightlyRateCents,
        lodging_subtotal_cents: lodgingSubtotalCents,
        cleaning_fee_cents: 0,
        estimated_tax_cents: taxCents,
        points_redeemed: pointsRedeemed,
        points_discount_cents: pointsDiscountCents,
        deposit_amount_cents: depositAmountCents,
        deposit_cents: depositAmountCents,
        deposit_status: depositAmountCents > 0 ? 'pending' : 'none',
        auto_refund_at: depAutoRefundAt,
        total_cents: totalCents,
        currency: 'usd',
        stripe_mode: dbStripeMode,
        payment_status: 'pending_payment',
        payment_method_type: 'paypal',
        paypal_order_id: orderId,
        agreed_terms_at: nowIso,
        updated_at: nowIso
      })
    }).catch(() => null);
    if (!bRes || (!bRes.ok && bRes.status !== 409)) {
      await markAttemptFailed('booking_persist_failed', nowIso);
      safeLog('error', { op: 'paypal_persist_pending_booking', status: bRes?.status || 503, code: 'db_unavailable', id: orderId });
      return jsonResponse(safeErrorPayload('booking_persist_failed', 'Unable to initialize your reservation. No payment was taken.'), 503, origin);
    }
    const bRows = bRes.ok ? ((await bRes.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
    if (bRes.ok && Array.isArray(bRows) && bRows[0]?.id) {
      createdBookingId = String(bRows[0].id);
    } else {
      const checkB = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,paypal_order_id,property_id,arrival,departure,total_cents,lodging_subtotal_cents,estimated_tax_cents,deposit_amount_cents,points_discount_cents&limit=1`,
        { headers: dbHeaders }
      ).catch(() => null);
      const existingB = checkB?.ok ? ((await checkB.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
      const existingRow = existingB[0];
      const matchesOrder = Boolean(
        existingRow?.id &&
        String(existingRow.paypal_order_id || '') === orderId &&
        String(existingRow.booking_ref || '') === bookingRef &&
        String(existingRow.property_id || '') === propertyId &&
        String(existingRow.arrival || '').slice(0, 10) === arrival &&
        String(existingRow.departure || '').slice(0, 10) === departure &&
        Number(existingRow.total_cents) === totalCents &&
        Number(existingRow.lodging_subtotal_cents ?? 0) === lodgingSubtotalCents &&
        Number(existingRow.estimated_tax_cents ?? 0) === taxCents &&
        Number(existingRow.deposit_amount_cents ?? 0) === depositAmountCents &&
        Number(existingRow.points_discount_cents ?? 0) === pointsDiscountCents
      );
      if (!matchesOrder) {
        await markAttemptFailed('booking_conflict_mismatch', nowIso);
        safeLog('error', { op: 'paypal_verify_existing_booking', status: bRes.status === 409 ? 409 : 503, code: 'booking_conflict_mismatch', id: orderId });
        return jsonResponse(safeErrorPayload('booking_persist_failed', 'Unable to initialize your reservation. No payment was taken.'), 503, origin);
      }
      createdBookingId = String(existingRow.id);
    }
  }

  if (depositAmountCents > 0) {
    const depAutoRefundAt = new Date(Date.parse(`${departure}T16:00:00Z`) + autoRefundDelayHours * 3600000).toISOString();
    const dRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?on_conflict=deposit_payment_intent_id`, {
      method: 'POST',
      headers: { ...dbHeaders, Prefer: 'return=representation,resolution=ignore-duplicates' },
      body: JSON.stringify({
        deposit_ref: depositRef,
        booking_id: createdBookingId,
        booking_ref: checkoutMode === 'security_deposit_only' ? null : bookingRef,
        property_id: propertyId,
        channel_source: channelSource,
        lodgify_reservation_id: lodgifyReservationId || null,
        arrival: arrival || null,
        departure: departure || null,
        checkin_date: arrival || null,
        checkout_date: departure || null,
        auto_refund_at: depAutoRefundAt,
        claim_hold: false,
        guest_name: 'Pending Guest Details',
        guest_email: 'pending@example.invalid',
        deposit_amount_cents: depositAmountCents,
        refunded_amount_cents: 0,
        currency: 'usd',
        capture_method: 'automatic',
        stripe_mode: dbStripeMode,
        deposit_status: 'pending',
        deposit_payment_intent_id: `paypal-order:${orderId}`,
        updated_at: nowIso
      })
    }).catch(() => null);
    if (!dRes || !dRes.ok) {
      await markAttemptFailed('deposit_persist_failed', nowIso);
      safeLog('error', { op: 'paypal_persist_pending_deposit', status: dRes?.status || 503, code: 'db_unavailable', id: orderId });
      return jsonResponse(safeErrorPayload('deposit_persist_failed', 'Unable to initialize your deposit. No payment was taken.'), 503, origin);
    }
  }

  if (attemptOpKey) {
    await transitionOp(sbCtxPre, {
      key: attemptOpKey,
      fromStates: ['op_checkout:creating'],
      toState: 'op_checkout:ready',
      paymentIntentId: `paypal-order:${orderId}`,
      summary: {
        provider: 'paypal',
        attempt_hash: attemptHash,
        claim_key: cartAttemptId || undefined,
        seq: attemptRetrySeq,
        order_id: orderId,
        booking_ref: checkoutMode === 'security_deposit_only' ? null : bookingRef,
        deposit_ref: depositAmountCents > 0 ? depositRef : null,
        checkout_mode: checkoutMode,
        property_id: propertyId,
        total_cents: totalCents,
        deposit_amount_cents: depositAmountCents,
        points_redeemed: pointsRedeemed,
        oilgate_user_id: verifiedOgUserId
      },
      nowIso
    });
  }

  return jsonResponse(
    {
      ok: true,
      orderId,
      bookingRef: checkoutMode === 'security_deposit_only' ? null : bookingRef,
      depositRef: depositAmountCents > 0 ? depositRef : null,
      status: String(orderData?.status || 'CREATED'),
      mode: paypalMode,
      quote: authoritativeQuote
    },
    200,
    origin
  );
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handlePaypalCreateOrder(req));
}
