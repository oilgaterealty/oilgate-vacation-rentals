// Supabase Edge Function: stay-quote
// Read-only server-authoritative Lodgify quote endpoint for direct checkout.
// Zero secrets in responses; light per-IP rate limit and NO success cache (Cache-Control: no-store).

import { checkLodgifyAvailability, LODGIFY_ROOM_TYPES } from '../_shared/lodgify.ts';
import { fetchLodgifyStayPrice, validateStayParams, validateDepositOnlyDates, PRICE_UNAVAILABLE_MESSAGE } from '../_shared/stay-price.ts';
import { computeCustomStayPrice, needsLodgifyQuoteForCustom, resolveSealedQuoteOverride } from '../_shared/guest-link.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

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

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 60;

const ipHits = new Map<string, number[]>();

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders(origin),
      ...extraHeaders
    }
  });
}

function checkRateLimit(req: Request, nowMs: number): boolean {
  const ip =
    (req.headers.get('cf-connecting-ip') || '').trim() ||
    (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown';
  const prev = ipHits.get(ip) || [];
  const fresh = prev.filter((t) => nowMs - t < RATE_WINDOW_MS);
  if (fresh.length >= RATE_MAX_REQ) {
    ipHits.set(ip, fresh);
    return false;
  }
  fresh.push(nowMs);
  ipHits.set(ip, fresh);
  if (ipHits.size > 500) {
    for (const [k, v] of ipHits.entries()) {
      if (v.every((t) => nowMs - t >= RATE_WINDOW_MS)) ipHits.delete(k);
    }
  }
  return true;
}

async function loadDepositTiers(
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
        active: true
      }))
      .sort((a, b) => a.min_nights - b.min_nights);
    if (valid.length === 0) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    return { tiers: valid, source: 'db' };
  } catch {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
}

function calcDeposit(nights: number, tiers: DepositPolicyTier[], source: 'db' | 'fallback') {
  const matched =
    tiers.find((t) => nights >= t.min_nights && (t.max_nights == null || nights <= t.max_nights)) ||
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
      nights,
      source
    }
  };
}

export interface StayQuoteDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
  bypassRateLimit?: boolean;
  bypassCache?: boolean;
}

export async function handleStayQuote(req: Request, deps: StayQuoteDeps = {}): Promise<Response> {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'GET') {
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, origin);
  }

  const now = deps.now ? deps.now() : new Date();
  const nowMs = now.getTime();
  if (!deps.bypassRateLimit && !checkRateLimit(req, nowMs)) {
    return jsonResponse({ ok: false, code: 'rate_limited', error: 'Too many quote requests. Please wait a moment and try again.' }, 429, origin);
  }

  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;

  const url = new URL(req.url);
  const propertyId = url.searchParams.get('propertyId') || url.searchParams.get('stay') || '';
  const arrival = url.searchParams.get('arrival') || url.searchParams.get('checkin') || url.searchParams.get('checkin_date') || '';
  const departure = url.searchParams.get('departure') || url.searchParams.get('checkout') || url.searchParams.get('checkout_date') || '';
  const guestsParam = url.searchParams.get('guests');
  const guests = guestsParam === null ? 2 : guestsParam;
  const modeParam = (url.searchParams.get('checkoutMode') || url.searchParams.get('mode') || 'stay_with_deposit').trim().toLowerCase();
  const isDepositOnly = modeParam === 'security_deposit_only';
  const guestLinkToken = (url.searchParams.get('guestLinkToken') || url.searchParams.get('g') || '').trim();
  // Only a verified sealed waiveDeposit guest link may waive the security deposit.
  let includeDeposit = true;

  if (isDepositOnly) {
    const cleanProp = String(propertyId || '').trim();
    if (!LODGIFY_ROOM_TYPES[cleanProp]) {
      return jsonResponse({ ok: false, code: 'invalid_property', error: 'Unsupported property ID.' }, 400, origin);
    }
    const depDates = validateDepositOnlyDates({ arrival, departure, now });
    if (!depDates.ok) {
      return jsonResponse({ ok: false, code: depDates.code, error: depDates.error }, depDates.status, origin);
    }
    const depNights = depDates.nights;
    const loaded = await loadDepositTiers(getEnv('SUPABASE_URL') || '', getEnv('SUPABASE_SERVICE_ROLE_KEY') || '', fetchImpl);
    const tierNights = depNights === null ? 1 : depNights;
    const dep = calcDeposit(tierNights, loaded.tiers, loaded.source);
    return jsonResponse({
      ok: true,
      available: true,
      source: dep.depositRule.source,
      checkoutMode: 'security_deposit_only',
      propertyId: cleanProp,
      arrival: arrival || null,
      departure,
      nights: depNights,
      currency: 'USD',
      roomRateCents: 0,
      nightlyRateCents: 0,
      discountCents: 0,
      feesCents: 0,
      taxCents: 0,
      lodgingSubtotalCents: 0,
      stayTotalCents: 0,
      depositAmountCents: dep.depositAmountCents,
      depositRule: dep.depositRule,
      totalCents: dep.depositAmountCents
    }, 200, origin, { 'Cache-Control': 'no-store' });
  }

  const valid = validateStayParams({ propertyId, arrival, departure, guests, now });
  if (!valid.ok) {
    return jsonResponse({ ok: false, code: valid.code, error: valid.error }, valid.status, origin);
  }

  let sealedOverride: Awaited<ReturnType<typeof resolveSealedQuoteOverride>> | null = null;
  if (guestLinkToken) {
    sealedOverride = await resolveSealedQuoteOverride({
      token: guestLinkToken,
      linkSecret: getEnv('OVR_LINK_SECRET') || '',
      propertyId: valid.propertyId,
      arrival: valid.arrival,
      departure: valid.departure,
      guests: valid.guests,
      now,
      supabaseUrl: getEnv('SUPABASE_URL') || '',
      serviceRoleKey: getEnv('SUPABASE_SERVICE_ROLE_KEY') || '',
      fetchImpl
    });
    if (!sealedOverride.ok) {
      return jsonResponse({ ok: false, code: sealedOverride.code, error: sealedOverride.error }, sealedOverride.status, origin);
    }
    if (sealedOverride.waiveDeposit) includeDeposit = false;
  }

  const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';
  const avail = await checkLodgifyAvailability(valid.propertyId, valid.arrival, valid.departure, lodgifyApiKey, fetchImpl);
  if (!avail.available) {
    if (avail.degraded) {
      return jsonResponse(
        { ok: false, available: false, code: 'price_unavailable', error: PRICE_UNAVAILABLE_MESSAGE },
        503,
        origin
      );
    }
    return jsonResponse(
      { ok: false, available: false, code: 'dates_unavailable', error: avail.reason || 'Selected dates are no longer available. Please choose different dates.' },
      409,
      origin
    );
  }

  const needLodgifyPrice = !sealedOverride?.ok || !sealedOverride.hasCustomPricing || needsLodgifyQuoteForCustom(sealedOverride.claims);
  let lodgifyPrice: Awaited<ReturnType<typeof fetchLodgifyStayPrice>> | null = null;
  if (needLodgifyPrice) {
    lodgifyPrice = await fetchLodgifyStayPrice({
      propertyId: valid.propertyId,
      arrival: valid.arrival,
      departure: valid.departure,
      guests: valid.guests,
      apiKey: lodgifyApiKey,
      fetchImpl,
      now
    });
    if (!lodgifyPrice.ok) {
      return jsonResponse({ ok: false, code: lodgifyPrice.code, error: lodgifyPrice.error }, lodgifyPrice.status, origin);
    }
  }
  const price = sealedOverride?.ok && sealedOverride.hasCustomPricing
    ? computeCustomStayPrice(sealedOverride.claims, valid, lodgifyPrice && lodgifyPrice.ok ? lodgifyPrice : null)
    : lodgifyPrice!;

  let depositAmountCents = 0;
  let depositRule = null;
  if (includeDeposit) {
    const loaded = await loadDepositTiers(getEnv('SUPABASE_URL') || '', getEnv('SUPABASE_SERVICE_ROLE_KEY') || '', fetchImpl);
    const dep = calcDeposit(price.nights, loaded.tiers, loaded.source);
    depositAmountCents = dep.depositAmountCents;
    depositRule = dep.depositRule;
  }

  const payload: Record<string, unknown> = {
    ok: true,
    available: true,
    source: price.source,
    checkoutMode: includeDeposit ? 'stay_with_deposit' : 'stay_only',
    waiveDeposit: Boolean(sealedOverride?.ok && sealedOverride.waiveDeposit),
    customQuote: Boolean(sealedOverride?.ok && sealedOverride.hasCustomPricing),
    ...(sealedOverride?.ok && sealedOverride.label ? { label: sealedOverride.label } : {}),
    propertyId: price.propertyId,
    roomTypeId: price.roomTypeId,
    arrival: price.arrival,
    departure: price.departure,
    nights: price.nights,
    guests: price.guests,
    currency: 'USD',
    roomRateCents: price.roomRateCents,
    nightlyRateCents: price.effectiveNightlyCents,
    discountCents: price.discountCents,
    discountName: price.discountName,
    feesCents: price.feesCents,
    cleaningFeeCents: 'cleaningFeeCents' in price ? Number(price.cleaningFeeCents || 0) : 0,
    taxCents: price.taxCents,
    estimatedTaxCents: price.taxCents,
    lodgingSubtotalCents: price.lodgingSubtotalCents,
    stayTotalCents: price.stayTotalCents,
    depositAmountCents,
    depositRule,
    totalCents: price.stayTotalCents + depositAmountCents
  };

  return jsonResponse(payload, 200, origin, { 'Cache-Control': 'no-store' });
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleStayQuote(req));
}
