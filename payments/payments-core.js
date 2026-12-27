/**
 * Oilgate Universal Online Payments — Core Logic (Isomorphic ES Module)
 *
 * Pure, dependency-free pricing, refundable security deposit quotes, config validation,
 * Stripe Elements option builders, refund validation, webhook refund resolution,
 * Lodgify fallback URL builder, and Web Crypto HMAC-SHA256 webhook signature verifier.
 * Reusable across static GitHub Pages sites, booking-site-starter, and Pam's Site Builder.
 */

export const DEFAULT_TAX_RATE = 0.1225; // Summit County + Ohio lodging/sales tax estimate
export const AKRON_TIME_ZONE = 'America/New_York';
export const MAX_NIGHTS = 90;
export const DEPOSIT_MIN_CENTS = 10000;
export const DEFAULT_DEPOSIT_CENTS = 10000;
export const MIN_DEPOSIT_CENTS = 2500;
export const MAX_DEPOSIT_CENTS = 500000;

export const DEFAULT_DEPOSIT_POLICY_TIERS = Object.freeze([
  Object.freeze({
    tier_code: 'short_stay', min_nights: 1, max_nights: 6, deposit_cents: 10000,
    label: '1\u20136 nights', description: '$100 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5, active: true
  }),
  Object.freeze({
    tier_code: 'weekly_stay', min_nights: 7, max_nights: 27, deposit_cents: 50000,
    label: '7\u201327 nights', description: '$500 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5, active: true
  }),
  Object.freeze({
    tier_code: 'monthly_stay', min_nights: 28, max_nights: null, deposit_cents: 100000,
    label: '28+ nights', description: '$1,000 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5, active: true
  })
]);

export function calculateSecurityDepositCents({ nights = 1, tiers = DEFAULT_DEPOSIT_POLICY_TIERS } = {}) {
  const safeNights = Number.isInteger(Number(nights)) && Number(nights) >= 1 ? Number(nights) : 1;
  const activeTiers = (Array.isArray(tiers) && tiers.length > 0 ? tiers : DEFAULT_DEPOSIT_POLICY_TIERS)
    .filter((t) => t && t.active !== false && Number.isInteger(Number(t.min_nights)) && Number.isInteger(Number(t.deposit_cents)))
    .slice()
    .sort((a, b) => Number(a.min_nights) - Number(b.min_nights));
  const pool = activeTiers.length > 0 ? activeTiers : DEFAULT_DEPOSIT_POLICY_TIERS;
  const matched =
    pool.find((t) => safeNights >= Number(t.min_nights) && (t.max_nights == null || safeNights <= Number(t.max_nights))) ||
    pool[pool.length - 1] ||
    DEFAULT_DEPOSIT_POLICY_TIERS[0];
  return {
    depositCents: Number(matched.deposit_cents),
    tier: String(matched.tier_code),
    tierCode: String(matched.tier_code),
    label: String(matched.label || ''),
    description: String(matched.description || ''),
    minNights: Number(matched.min_nights),
    maxNights: matched.max_nights == null ? null : Number(matched.max_nights),
    nights: safeNights,
    ruleLabel: String(matched.label || '')
  };
}

export const DEFAULT_AUTO_REFUND_DELAY_HOURS = 48;
export const DEFAULT_CHECKOUT_HOUR_UTC = 16; // 11:00 AM Akron EST checkout -> +48h
export const MAX_AUTO_REFUND_DELAY_HOURS = 336;

export const CHANNEL_SOURCES = Object.freeze([
  'direct',
  'airbnb',
  'vrbo',
  'booking_com',
  'lodgify'
]);

export const DEPOSIT_STATUSES = Object.freeze([
  'not_applicable',
  'none',
  'pending',
  'collected',
  'held',
  'inspection_pending',
  'refunded_full',
  'refunded_partial',
  'released',
  'retained',
  'deducted',
  'failed'
]);

export const CHECKOUT_MODES = Object.freeze([
  'stay_with_deposit',
  'security_deposit_only',
  'stay_only'
]);

const REFUNDABLE_DEPOSIT_STATUSES = new Set([
  'collected',
  'inspection_pending',
  'refunded_partial'
]);

export const PROPERTIES = Object.freeze({
  '603326': {
    id: '603326',
    name: 'Oakdale / Unit 1',
    slug: 'unit-1-at-oilgate-at-oakdale',
    streetAddress: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
    subtitle: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
    location: 'Akron, Ohio',
    fallbackNightlyUsd: 113.02,
    baseNightlyUsd: 125,
    cleaningFeeUsd: 0,
    securityDepositUsd: 100,
    securityDepositCents: 10000,
    maxGuests: 6,
    minAge: 18,
    image: '../v4-preview/photos/u1/hero.webp',
    pageUrl: '../unit-1-at-oilgate-at-oakdale.html'
  },
  '603323': {
    id: '603323',
    name: 'Oakdale / Unit 2',
    slug: 'unit-2-at-oilgate-at-oakdale',
    streetAddress: '205 Oakdale Ave, Unit 2, Akron, OH 44302',
    subtitle: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
    location: 'Akron, Ohio',
    fallbackNightlyUsd: 116.74,
    baseNightlyUsd: 130,
    cleaningFeeUsd: 0,
    securityDepositUsd: 100,
    securityDepositCents: 10000,
    maxGuests: 6,
    minAge: 18,
    image: '../v4-preview/photos/u2/hero.webp',
    pageUrl: '../unit-2-at-oilgate-at-oakdale.html'
  },
  '728474': {
    id: '728474',
    name: 'Oilgate at Parkgate',
    slug: 'oilgate-at-parkgate',
    streetAddress: '1535 Parkgate Ave, Akron, OH 44313',
    subtitle: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
    location: 'Akron, Ohio',
    fallbackNightlyUsd: 117.38,
    baseNightlyUsd: 133,
    cleaningFeeUsd: 0,
    securityDepositUsd: 100,
    securityDepositCents: 10000,
    maxGuests: 6,
    minAge: 18,
    image: '../v4-preview/photos/pg/hero.webp',
    pageUrl: '../oilgate-at-parkgate.html'
  }
});

const SECRET_KEY_PATTERN = /^(sk|rk|whsec)_(test|live)_/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Compute scheduled automatic deposit refund timestamp (`checkoutDate + delayHours`).
 * Date-only values (`YYYY-MM-DD`) anchor to Akron 11:00 AM EST checkout (`16:00:00Z`).
 */
export function computeAutoRefundAt({
  checkoutDate,
  delayHours = DEFAULT_AUTO_REFUND_DELAY_HOURS,
  checkoutHourUtc = DEFAULT_CHECKOUT_HOUR_UTC
} = {}) {
  const numericDelay = Number(delayHours);
  if (!Number.isFinite(numericDelay) || numericDelay < 1 || numericDelay > MAX_AUTO_REFUND_DELAY_HOURS) {
    return null;
  }

  const cleanDate = typeof checkoutDate === 'string' ? checkoutDate.trim() : '';
  if (!cleanDate) return null;

  const midnightMs = parseIsoDateUtc(cleanDate);
  if (midnightMs !== null) {
    const hourOffset = Number.isFinite(Number(checkoutHourUtc)) ? Number(checkoutHourUtc) : DEFAULT_CHECKOUT_HOUR_UTC;
    return new Date(midnightMs + (hourOffset + numericDelay) * 3600000).toISOString();
  }

  const parsedMs = Date.parse(cleanDate);
  if (!Number.isFinite(parsedMs)) return null;
  return new Date(parsedMs + numericDelay * 3600000).toISOString();
}

/**
 * Build deterministic Stripe Refunds Idempotency-Key for automatic deposit refunds.
 */
export function buildAutoRefundIdempotencyKey(depositId) {
  const cleanId = String(depositId || '')
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '')
    .slice(0, 100);
  if (!cleanId) return null;
  return `ovr-auto-refund-${cleanId}`;
}

/**
 * Evaluate whether a collected security deposit is eligible for scheduled automatic refund.
 * Skips any deposit with `claim_hold = true`, prior `stripe_refund_id`, or future `auto_refund_at`.
 */
export function evaluateAutoRefundEligibility(
  deposit = {},
  { now = new Date(), stripeMode = 'test', stripeSecretKey = '' } = {}
) {
  const normalizedMode = stripeMode === 'live' ? 'live' : 'test';
  if (normalizedMode !== 'live' && typeof stripeSecretKey === 'string' && stripeSecretKey.startsWith('sk_live_')) {
    return {
      eligible: false,
      reason: 'live_key_blocked',
      error: 'Refused live Stripe secret key while STRIPE_MODE is not live.'
    };
  }

  const status = String(deposit?.deposit_status ?? deposit?.depositStatus ?? deposit?.status ?? '').trim();
  if (status !== 'collected') {
    return { eligible: false, reason: 'invalid_status', status };
  }

  const existingRefundId =
    deposit?.stripe_refund_id ?? deposit?.stripeRefundId ?? deposit?.deposit_refund_id ?? deposit?.depositRefundId ?? null;
  if (existingRefundId) {
    return { eligible: false, reason: 'already_refunded', refundId: String(existingRefundId) };
  }

  if (deposit?.claim_hold === true || deposit?.claimHold === true) {
    return { eligible: false, reason: 'claim_hold_active' };
  }

  const autoRefundAtRaw = deposit?.auto_refund_at ?? deposit?.autoRefundAt ?? null;
  const scheduledMs = typeof autoRefundAtRaw === 'string' ? Date.parse(autoRefundAtRaw) : Number(autoRefundAtRaw);
  if (!Number.isFinite(scheduledMs)) {
    return { eligible: false, reason: 'missing_auto_refund_at' };
  }

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  if (!Number.isFinite(nowMs) || nowMs < scheduledMs) {
    return { eligible: false, reason: 'before_auto_refund_at' };
  }

  const totalCollected = Number(deposit?.deposit_amount_cents ?? deposit?.depositAmountCents ?? 0);
  const alreadyRefunded = Number(deposit?.refunded_amount_cents ?? deposit?.refundedAmountCents ?? 0);
  const remainingCents = totalCollected - alreadyRefunded;
  if (!Number.isInteger(totalCollected) || !Number.isInteger(remainingCents) || remainingCents <= 0) {
    return { eligible: false, reason: 'zero_remaining_balance' };
  }

  const idempotencyKey = buildAutoRefundIdempotencyKey(deposit?.id ?? deposit?.depositId ?? deposit?.deposit_ref ?? deposit?.depositRef);
  if (!idempotencyKey) {
    return { eligible: false, reason: 'missing_deposit_id' };
  }

  return {
    eligible: true,
    reason: 'eligible',
    refundAmountCents: remainingCents,
    idempotencyKey
  };
}

/**
 * Format cents as USD currency string.
 */
export function formatUsd(cents) {
  const dollars = (Number(cents) || 0) / 100;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(dollars);
}

/**
 * Parse YYYY-MM-DD strictly to UTC midnight timestamp, returning null if invalid.
 */
export function parseIsoDateUtc(value) {
  if (typeof value !== 'string' || !ISO_DATE_PATTERN.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt.getTime();
}

/**
 * Return today's calendar date (YYYY-MM-DD) in Akron, Ohio local time (America/New_York).
 */
export function getAkronTodayIso(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AKRON_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

/**
 * Return true if isoDate (YYYY-MM-DD) is strictly before today in Akron local time.
 */
export function isPastAkronDate(isoDate, now = new Date()) {
  if (parseIsoDateUtc(isoDate) === null) return false;
  return isoDate < getAkronTodayIso(now);
}

/**
 * Normalize an authoritative server stay quote response into the client checkout quote shape.
 */
export function normalizeServerStayQuote(serverQuote, { autoRefundDelayHours = DEFAULT_AUTO_REFUND_DELAY_HOURS } = {}) {
  if (!serverQuote || serverQuote.ok !== true) {
    return {
      ok: false,
      code: serverQuote?.code || 'quote_unavailable',
      error: serverQuote?.error || 'Live pricing is temporarily unavailable. Please try again shortly.'
    };
  }
  const prop = PROPERTIES[String(serverQuote.propertyId)];
  if (!prop) {
    return { ok: false, error: 'Please select a valid Akron home.' };
  }
  const arrival = String(serverQuote.arrival || serverQuote.checkinDate || '').trim();
  const departure = String(serverQuote.departure || serverQuote.checkoutDate || '').trim();
  const nights = Number(serverQuote.nights || 0);
  const guests = Number(serverQuote.guests || 2);
  const nightlyRateCents = Number(serverQuote.nightlyRateCents || 0);
  const undiscountedSubtotalCents = Number(serverQuote.undiscountedSubtotalCents ?? serverQuote.lodgingSubtotalCents ?? 0);
  const discountPercent = Number(serverQuote.discountPercent || 0);
  const discountCents = Number(serverQuote.discountCents || 0);
  const lodgingSubtotalCents = Number(serverQuote.lodgingSubtotalCents || 0);
  const cleaningFeeCents = 0;
  const estimatedTaxCents = Number(serverQuote.estimatedTaxCents || 0);
  const stayTotalCents = Number(serverQuote.stayTotalCents ?? (lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents));
  const depositAmountCents = Number(serverQuote.depositAmountCents || 0);
  const totalCents = Number(serverQuote.totalCents ?? (stayTotalCents + depositAmountCents));
  const checkoutMode = serverQuote.checkoutMode || (depositAmountCents > 0 ? 'stay_with_deposit' : 'stay_only');
  const resolvedDelayHours = Number.isInteger(Number(autoRefundDelayHours)) && Number(autoRefundDelayHours) > 0
    ? Number(autoRefundDelayHours)
    : DEFAULT_AUTO_REFUND_DELAY_HOURS;
  const autoRefundAt = depositAmountCents > 0
    ? computeAutoRefundAt({ checkoutDate: departure, delayHours: resolvedDelayHours })
    : null;

  return {
    ok: true,
    source: serverQuote.source || 'lodgify_live',
    checkoutMode,
    captureMethod: 'automatic',
    property: prop,
    propertyId: prop.id,
    arrival,
    departure,
    checkinDate: arrival,
    checkoutDate: departure,
    autoRefundDelayHours: depositAmountCents > 0 ? resolvedDelayHours : null,
    autoRefundAt,
    nights,
    guests,
    currency: 'usd',
    nightlyRatesCents: Array.isArray(serverQuote.nightlyRatesCents) ? serverQuote.nightlyRatesCents : null,
    nightlyRateCents,
    undiscountedSubtotalCents,
    discountPercent,
    discountCents,
    lodgingSubtotalCents,
    cleaningFeeCents,
    taxRate: Number(serverQuote.taxRate ?? DEFAULT_TAX_RATE),
    estimatedTaxCents,
    stayTotalCents,
    depositAmountCents,
    depositRule: serverQuote.depositRule || null,
    totalCents,
    formatted: {
      nightlyRate: formatUsd(nightlyRateCents),
      undiscountedSubtotal: formatUsd(undiscountedSubtotalCents),
      discount: formatUsd(discountCents),
      lodgingSubtotal: formatUsd(lodgingSubtotalCents),
      cleaningFee: formatUsd(cleaningFeeCents),
      estimatedTax: formatUsd(estimatedTaxCents),
      stayTotal: formatUsd(stayTotalCents),
      securityDeposit: formatUsd(depositAmountCents),
      total: formatUsd(totalCents)
    }
  };
}

/**
 * Resolve the effective nightly rate (in cents) for a property from prices.json or fallback.
 */
export function resolveNightlyRateCents(propertyId, pricesData = null) {
  const prop = PROPERTIES[String(propertyId)];
  if (!prop) return null;
  const liveDirect = pricesData?.properties?.[prop.id]?.channels?.direct?.averageNightly;
  const rateUsd =
    typeof liveDirect === 'number' && Number.isFinite(liveDirect) && liveDirect > 0
      ? liveDirect
      : prop.fallbackNightlyUsd;
  return Math.round(rateUsd * 100);
}

/**
 * Calculate a deterministic stay quote with $0 cleaning fee, estimated lodging tax,
 * and optional collected refundable security deposit (Option A: automatic capture).
 */
export function calculateStayQuote({
  propertyId,
  arrival,
  departure,
  guests = 2,
  pricesData = null,
  taxRate = DEFAULT_TAX_RATE,
  includeDeposit = false,
  depositAmountCents = null,
  depositTiers = DEFAULT_DEPOSIT_POLICY_TIERS,
  autoRefundDelayHours = DEFAULT_AUTO_REFUND_DELAY_HOURS,
  todayIso = null,
  rejectPastDates = false
} = {}) {
  const prop = PROPERTIES[String(propertyId)];
  if (!prop) {
    return { ok: false, error: 'Please select a valid Akron home.' };
  }

  const startMs = parseIsoDateUtc(arrival);
  const endMs = parseIsoDateUtc(departure);
  if (!startMs || !endMs) {
    return { ok: false, error: 'Please choose valid check-in and check-out dates.' };
  }

  if (rejectPastDates || typeof todayIso === 'string') {
    const refToday = typeof todayIso === 'string' && parseIsoDateUtc(todayIso) !== null ? todayIso : getAkronTodayIso();
    if (arrival < refToday) {
      return {
        ok: false,
        code: 'past_checkin_date',
        error: 'Check-in date cannot be in the past. Please choose today or a future date.'
      };
    }
  }

  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights < 1) {
    return { ok: false, error: 'Check-out must be at least one night after check-in.' };
  }
  if (nights > MAX_NIGHTS) {
    return { ok: false, error: `Stays over ${MAX_NIGHTS} nights require a direct request.` };
  }

  const guestCount = Number(guests);
  if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > prop.maxGuests) {
    return {
      ok: false,
      error: `Guest count must be between 1 and ${prop.maxGuests} for ${prop.name}.`
    };
  }

  const nightlyRateCents = resolveNightlyRateCents(prop.id, pricesData);
  const lodgingSubtotalCents = nightlyRateCents * nights;
  const cleaningFeeCents = 0;
  const safeTaxRate = Number.isFinite(Number(taxRate)) && Number(taxRate) >= 0 ? Number(taxRate) : DEFAULT_TAX_RATE;
  const estimatedTaxCents = Math.round(lodgingSubtotalCents * safeTaxRate);
  const stayTotalCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;

  let resolvedDepositCents = 0;
  let depositRule = null;
  if (includeDeposit) {
    if (depositAmountCents == null) {
      depositRule = calculateSecurityDepositCents({ nights, tiers: depositTiers });
      resolvedDepositCents = depositRule.depositCents;
    } else {
      resolvedDepositCents = Number(depositAmountCents);
      depositRule = { depositCents: resolvedDepositCents, tier: 'override', tierCode: 'override', label: 'Custom deposit', ruleLabel: 'Custom deposit', nights };
    }
    if (resolvedDepositCents !== 0 && (!Number.isInteger(resolvedDepositCents) || resolvedDepositCents < MIN_DEPOSIT_CENTS || resolvedDepositCents > MAX_DEPOSIT_CENTS)) {
      return { ok: false, error: `Refundable security deposit must be between ${formatUsd(MIN_DEPOSIT_CENTS)} and ${formatUsd(MAX_DEPOSIT_CENTS)}.` };
    }
  }
  const totalCents = stayTotalCents + resolvedDepositCents;
  const checkoutMode = resolvedDepositCents > 0 ? 'stay_with_deposit' : 'stay_only';
  const resolvedDelayHours = Number.isInteger(Number(autoRefundDelayHours)) && Number(autoRefundDelayHours) > 0
    ? Number(autoRefundDelayHours)
    : DEFAULT_AUTO_REFUND_DELAY_HOURS;
  const autoRefundAt = resolvedDepositCents > 0
    ? computeAutoRefundAt({ checkoutDate: departure, delayHours: resolvedDelayHours })
    : null;

  return {
    ok: true,
    checkoutMode,
    captureMethod: 'automatic',
    property: prop,
    propertyId: prop.id,
    arrival,
    departure,
    checkinDate: arrival,
    checkoutDate: departure,
    autoRefundDelayHours: resolvedDepositCents > 0 ? resolvedDelayHours : null,
    autoRefundAt,
    nights,
    guests: guestCount,
    currency: 'usd',
    nightlyRateCents,
    lodgingSubtotalCents,
    cleaningFeeCents,
    taxRate: safeTaxRate,
    estimatedTaxCents,
    stayTotalCents,
    depositAmountCents: resolvedDepositCents,
    depositRule,
    totalCents,
    formatted: {
      nightlyRate: formatUsd(nightlyRateCents),
      lodgingSubtotal: formatUsd(lodgingSubtotalCents),
      cleaningFee: formatUsd(cleaningFeeCents),
      estimatedTax: formatUsd(estimatedTaxCents),
      stayTotal: formatUsd(stayTotalCents),
      securityDeposit: formatUsd(resolvedDepositCents),
      total: formatUsd(totalCents)
    }
  };
}

/**
 * Calculate a standalone refundable security deposit quote for Lodgify/OTA stays
 * (Option A: real captured charge, tied to stay dates and auto-refunded after checkout).
 */
export function calculateDepositQuote({
  propertyId = '603326',
  depositAmountCents = null,
  depositTiers = DEFAULT_DEPOSIT_POLICY_TIERS,
  pricesData = null,
  taxRate = DEFAULT_TAX_RATE,
  lodgifyReservationId = '',
  channelSource = 'lodgify',
  arrival = '',
  departure = '',
  checkinDate = '',
  checkoutDate = '',
  autoRefundDelayHours = DEFAULT_AUTO_REFUND_DELAY_HOURS
} = {}) {
  const prop = PROPERTIES[String(propertyId)];
  if (!prop) {
    return { ok: false, error: 'Please select a valid Akron home.' };
  }

  const cleanChannel = String(channelSource || 'lodgify').trim().toLowerCase();
  if (!CHANNEL_SOURCES.includes(cleanChannel)) {
    return { ok: false, error: 'Please select a valid booking channel.' };
  }

  const cleanReservationId = String(lodgifyReservationId || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 80);
  if (!cleanReservationId) {
    return { ok: false, error: 'Enter your reservation confirmation ID.' };
  }

  let nights = 0;
  const cleanArrival = String(checkinDate || arrival || '').trim();
  const cleanDeparture = String(checkoutDate || departure || '').trim();
  const endMs = parseIsoDateUtc(cleanDeparture);
  if (!endMs) {
    return { ok: false, error: 'Enter your stay check-out date so your deposit refund can be scheduled automatically.' };
  }
  if (cleanArrival) {
    const startMs = parseIsoDateUtc(cleanArrival);
    if (!startMs || endMs <= startMs) return { ok: false, error: 'Check-out date must be after check-in date.' };
    nights = Math.round((endMs - startMs) / 86400000);
  }
  let resolvedDepositCents;
  let depositRule = null;
  if (depositAmountCents != null) {
    resolvedDepositCents = Number(depositAmountCents);
    depositRule = { depositCents: resolvedDepositCents, tier: 'override', tierCode: 'override', label: 'Custom deposit', ruleLabel: 'Custom deposit', nights: nights || 1 };
  } else {
    depositRule = calculateSecurityDepositCents({ nights: nights > 0 ? nights : 1, tiers: depositTiers });
    resolvedDepositCents = depositRule.depositCents;
  }
  if (!Number.isInteger(resolvedDepositCents) || resolvedDepositCents < MIN_DEPOSIT_CENTS || resolvedDepositCents > MAX_DEPOSIT_CENTS) {
    return { ok: false, error: `Refundable security deposit must be between ${formatUsd(MIN_DEPOSIT_CENTS)} and ${formatUsd(MAX_DEPOSIT_CENTS)}.` };
  }

  const resolvedDelayHours = Number.isInteger(Number(autoRefundDelayHours)) && Number(autoRefundDelayHours) > 0
    ? Number(autoRefundDelayHours)
    : DEFAULT_AUTO_REFUND_DELAY_HOURS;
  const autoRefundAt = computeAutoRefundAt({
    checkoutDate: cleanDeparture,
    delayHours: resolvedDelayHours
  });

  return {
    ok: true,
    checkoutMode: 'security_deposit_only',
    captureMethod: 'automatic',
    property: prop,
    propertyId: prop.id,
    lodgifyReservationId: cleanReservationId,
    channelSource: cleanChannel,
    arrival: cleanArrival,
    departure: cleanDeparture,
    checkinDate: cleanArrival,
    checkoutDate: cleanDeparture,
    autoRefundDelayHours: resolvedDelayHours,
    autoRefundAt,
    nights,
    currency: 'usd',
    lodgingSubtotalCents: 0,
    cleaningFeeCents: 0,
    estimatedTaxCents: 0,
    stayTotalCents: 0,
    depositAmountCents: resolvedDepositCents,
    depositRule,
    totalCents: resolvedDepositCents,
    formatted: {
      securityDeposit: formatUsd(resolvedDepositCents),
      cleaningFee: formatUsd(0),
      stayTotal: formatUsd(0),
      total: formatUsd(resolvedDepositCents)
    }
  };
}

/**
 * Parse checkout query parameters for direct stay or standalone deposit mode.
 */
export function parseCheckoutUrlMode(search = '') {
  const raw = typeof search === 'string' ? search : '';
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const modeParam = (params.get('mode') || '').trim().toLowerCase();

  let checkoutMode = 'stay_with_deposit';
  if (modeParam === 'deposit' || modeParam === 'security_deposit_only') {
    checkoutMode = 'security_deposit_only';
  } else if (modeParam === 'stay_only') {
    checkoutMode = 'stay_only';
  }

  const stayParam = (params.get('stay') || '').trim();
  const propertyId = PROPERTIES[stayParam] ? stayParam : null;

  const reservation = (params.get('reservation') || params.get('lodgify_reservation_id') || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 80);

  const channelRaw = (params.get('channel') || '').trim().toLowerCase();
  const channelSource = CHANNEL_SOURCES.includes(channelRaw)
    ? channelRaw
    : checkoutMode === 'security_deposit_only'
      ? 'lodgify'
      : 'direct';

  let depositAmountCents = null;
  const amountCentsParam = params.get('amountCents');
  const amountDollarsParam = params.get('amount');
  if (amountCentsParam !== null && amountCentsParam !== '') {
    const parsed = Number(amountCentsParam);
    if (Number.isInteger(parsed) && parsed >= MIN_DEPOSIT_CENTS && parsed <= MAX_DEPOSIT_CENTS) {
      depositAmountCents = parsed;
    }
  } else if (amountDollarsParam !== null && amountDollarsParam !== '') {
    const parsedCents = Math.round(Number(amountDollarsParam) * 100);
    if (Number.isInteger(parsedCents) && parsedCents >= MIN_DEPOSIT_CENTS && parsedCents <= MAX_DEPOSIT_CENTS) {
      depositAmountCents = parsedCents;
    }
  }

  const warnings = [];
  const guestsParam = params.get('guests');
  const guestsRaw = guestsParam !== null && guestsParam.trim() !== '' ? Number(guestsParam) : NaN;
  const guests = Number.isInteger(guestsRaw) && guestsRaw >= 1 && guestsRaw <= 6 ? guestsRaw : null;
  const invalidGuests = guestsParam !== null && guestsParam.trim() !== '' && guests === null;
  if (invalidGuests) {
    warnings.push('Guest count in this link is invalid. Please choose 1 to 6 guests.');
  }

  const arrivalRaw = (params.get('checkin_date') || params.get('checkin') || params.get('arrival') || '').trim();
  const departureRaw = (params.get('checkout_date') || params.get('checkout') || params.get('departure') || '').trim();
  const safeArrival = parseIsoDateUtc(arrivalRaw) ? arrivalRaw : '';
  const safeDeparture = parseIsoDateUtc(departureRaw) ? departureRaw : '';
  const invalidArrival = Boolean(arrivalRaw) && !safeArrival;
  const invalidDeparture = Boolean(departureRaw) && !safeDeparture;
  if (invalidArrival) {
    warnings.push('The check-in date in this link is not valid. Please choose valid dates.');
  }
  if (invalidDeparture) {
    warnings.push('The check-out date in this link is not valid. Please choose valid dates.');
  }

  let invalidDateRange = false;
  if (safeArrival && safeDeparture) {
    const startMs = parseIsoDateUtc(safeArrival);
    const endMs = parseIsoDateUtc(safeDeparture);
    if (endMs <= startMs) {
      invalidDateRange = true;
      warnings.push('Check-out date must be after check-in date.');
    } else if (Math.round((endMs - startMs) / 86400000) > MAX_NIGHTS) {
      invalidDateRange = true;
      warnings.push(`Stays over ${MAX_NIGHTS} nights require a direct request.`);
    }
  }

  const refRaw = (params.get('ref') || params.get('referral') || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);

  return {
    checkoutMode,
    propertyId,
    lodgifyReservationId: reservation,
    channelSource,
    depositAmountCents,
    arrival: safeArrival,
    departure: safeDeparture,
    checkinDate: safeArrival,
    checkoutDate: safeDeparture,
    guests,
    referralCode: refRaw,
    warnings,
    invalidArrival,
    invalidDeparture,
    invalidDateRange,
    invalidGuests
  };
}

/**
 * Build request payload + metadata contract for creating a Stripe charge intent.
 * Option A enforces captureMethod='automatic' (never expiring manual pre-auth).
 */
export function buildPaymentIntentPayload({
  checkoutMode = 'stay_with_deposit',
  propertyId = '603326',
  arrival = '',
  departure = '',
  checkinDate = '',
  checkoutDate = '',
  autoRefundDelayHours = DEFAULT_AUTO_REFUND_DELAY_HOURS,
  guests = 2,
  guestName = '',
  guestEmail = '',
  guestPhone = '',
  termsAccepted = false,
  depositAmountCents = DEFAULT_DEPOSIT_CENTS,
  lodgifyReservationId = '',
  channelSource = 'direct',
  saveCard = false,
  referralCode = '',
  redeemPoints = 0
} = {}) {
  const mode = CHECKOUT_MODES.includes(checkoutMode) ? checkoutMode : 'stay_with_deposit';
  const cleanChannel = CHANNEL_SOURCES.includes(channelSource)
    ? channelSource
    : mode === 'security_deposit_only'
      ? 'lodgify'
      : 'direct';
  const cleanReferral = String(referralCode || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  const safeRedeemPoints = Math.max(0, Math.floor(Number(redeemPoints) || 0));
  const cleanReservation = String(lodgifyReservationId || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 80);
  const resolvedDepositCents = mode === 'stay_only' ? 0 : Number(depositAmountCents ?? DEFAULT_DEPOSIT_CENTS);
  const resolvedCheckin = String(checkinDate || arrival || '').trim();
  const resolvedCheckout = String(checkoutDate || departure || '').trim();
  const resolvedDelayHours = Number.isInteger(Number(autoRefundDelayHours)) && Number(autoRefundDelayHours) > 0
    ? Number(autoRefundDelayHours)
    : DEFAULT_AUTO_REFUND_DELAY_HOURS;
  const autoRefundAt = resolvedDepositCents > 0
    ? computeAutoRefundAt({ checkoutDate: resolvedCheckout, delayHours: resolvedDelayHours })
    : null;

  return {
    mode,
    checkoutMode: mode,
    captureMethod: 'automatic',
    propertyId: String(propertyId),
    arrival: resolvedCheckin,
    departure: resolvedCheckout,
    checkinDate: resolvedCheckin,
    checkoutDate: resolvedCheckout,
    autoRefundDelayHours: resolvedDepositCents > 0 ? resolvedDelayHours : null,
    autoRefundAt,
    guests: Number(guests) || 2,
    guestName: String(guestName || '').trim(),
    guestEmail: String(guestEmail || '').trim(),
    guestPhone: String(guestPhone || '').trim(),
    termsAccepted: Boolean(termsAccepted),
    saveCard: Boolean(saveCard),
    referralCode: cleanReferral,
    redeemPoints: safeRedeemPoints,
    depositAmountCents: resolvedDepositCents,
    lodgifyReservationId: cleanReservation,
    channelSource: cleanChannel,
    metadata: {
      purpose: resolvedDepositCents > 0 ? 'refundable_security_deposit' : 'direct_stay',
      checkout_mode: mode,
      property_id: String(propertyId),
      channel_source: cleanChannel,
      lodgify_reservation_id: cleanReservation,
      deposit_amount_cents: String(resolvedDepositCents),
      checkin_date: resolvedCheckin,
      checkout_date: resolvedCheckout,
      auto_refund_at: autoRefundAt || '',
      auto_refund_delay_hours: resolvedDepositCents > 0 ? String(resolvedDelayHours) : '',
      referral_code: cleanReferral,
      points_redeemed: String(safeRedeemPoints)
    }
  };
}

/**
 * Validate 1-click "Pause Auto-Refund (Damage Claim)" toggle and damage claim resolution actions.
 * Clean stays require zero manual intervention; partial refunds and retentions are allowed ONLY
 * when `claimHold === true`.
 */
export function validateClaimHoldAction({
  action = 'pause_claim_hold',
  depositStatus = 'collected',
  claimHold = false,
  claimHoldReason = '',
  inspectionNotes = '',
  depositAmountCents = 0,
  previouslyRefundedCents = 0,
  refundAmountCents = null,
  stripeMode = 'test',
  stripeSecretKey = ''
} = {}) {
  const normalizedMode = stripeMode === 'live' ? 'live' : 'test';
  if (normalizedMode !== 'live' && typeof stripeSecretKey === 'string' && stripeSecretKey.startsWith('sk_live_')) {
    return { ok: false, error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' };
  }

  const rawAction = String(action || 'pause_claim_hold').trim().toLowerCase();
  const normalizedAction =
    rawAction === 'pause' || rawAction === 'claim_hold'
      ? 'pause_claim_hold'
      : rawAction === 'release' || rawAction === 'resume'
        ? 'release_claim_hold'
        : rawAction === 'partial_refund' || rawAction === 'resolve_refund'
          ? 'resolve_partial_refund'
          : rawAction === 'resolve_retain'
            ? 'retain'
            : rawAction;

  if (normalizedAction === 'refund') {
    return {
      ok: false,
      error:
        'Manual refunds on clean stays are eliminated. Clean stays auto-refund after checkout; activate Pause Auto-Refund (Damage Claim) first for damage resolution.'
    };
  }

  if (normalizedAction === 'pause_claim_hold') {
    if (depositStatus !== 'collected') {
      return { ok: false, error: `Cannot pause auto-refund for deposit in status "${depositStatus}".` };
    }
    return {
      ok: true,
      action: 'pause_claim_hold',
      nextClaimHold: true,
      claimHoldReason: String(claimHoldReason || inspectionNotes || '').trim() || null
    };
  }

  if (!REFUNDABLE_DEPOSIT_STATUSES.has(depositStatus)) {
    return { ok: false, error: `Deposit in status "${depositStatus}" cannot be modified.` };
  }

  if (normalizedAction === 'release_claim_hold') {
    if (!claimHold) {
      return { ok: false, error: 'Claim hold is not active on this deposit.' };
    }
    return {
      ok: true,
      action: 'release_claim_hold',
      nextClaimHold: false,
      claimHoldReason: null
    };
  }

  if (normalizedAction === 'retain') {
    if (!claimHold) {
      return { ok: false, error: 'Pause Auto-Refund (Damage Claim) must be active before retaining a deposit.' };
    }
    const cleanNotes = String(claimHoldReason || inspectionNotes || '').trim();
    if (!cleanNotes) {
      return { ok: false, error: 'Damage claim notes are required when retaining a security deposit.' };
    }
    return {
      ok: true,
      action: 'retain',
      nextDepositStatus: 'retained',
      nextClaimHold: true,
      refundAmountCents: 0,
      totalRefundedCents: Number(previouslyRefundedCents) || 0,
      remainingRefundableCents: 0,
      inspectionNotes: cleanNotes
    };
  }

  if (normalizedAction !== 'resolve_partial_refund') {
    return {
      ok: false,
      error: 'Unsupported action. Use "pause_claim_hold", "release_claim_hold", "resolve_partial_refund", or "retain".'
    };
  }

  if (!claimHold) {
    return {
      ok: false,
      error: 'Claim hold must be active (Pause Auto-Refund) before resolving a damage claim refund.'
    };
  }

  const totalCollected = Number(depositAmountCents);
  const alreadyRefunded = Number(previouslyRefundedCents || 0);
  if (!Number.isInteger(totalCollected) || totalCollected <= 0) {
    return { ok: false, error: 'Collected deposit amount must be a positive integer.' };
  }
  if (!Number.isInteger(alreadyRefunded) || alreadyRefunded < 0 || alreadyRefunded > totalCollected) {
    return { ok: false, error: 'Invalid previously refunded amount.' };
  }

  const remaining = totalCollected - alreadyRefunded;
  if (remaining <= 0) {
    return { ok: false, error: 'Security deposit has already been refunded in full.' };
  }

  const requestedRefund = refundAmountCents == null ? remaining : Number(refundAmountCents);
  if (!Number.isInteger(requestedRefund) || requestedRefund <= 0) {
    return { ok: false, error: 'Refund amount must be a positive integer in cents.' };
  }
  if (requestedRefund > remaining) {
    return {
      ok: false,
      error: `Refund amount (${requestedRefund}) cannot exceed remaining collected deposit (${remaining}).`
    };
  }

  const newTotalRefunded = alreadyRefunded + requestedRefund;
  const isFullRefund = newTotalRefunded >= totalCollected;
  const nextDepositStatus = isFullRefund ? 'refunded_full' : 'refunded_partial';

  return {
    ok: true,
    action: 'resolve_partial_refund',
    nextDepositStatus,
    nextClaimHold: !isFullRefund,
    refundAmountCents: requestedRefund,
    totalRefundedCents: newTotalRefunded,
    remainingRefundableCents: totalCollected - newTotalRefunded
  };
}

/**
 * Validate a damage-claim resolution action (manual refunds on clean stays are refused).
 */
export function validateSecurityDepositRefund({
  depositAmountCents,
  previouslyRefundedCents = 0,
  refundAmountCents = null,
  depositStatus = 'collected',
  claimHold = false,
  action = 'resolve_partial_refund',
  inspectionNotes = '',
  claimHoldReason = '',
  stripeMode = 'test',
  stripeSecretKey = ''
} = {}) {
  return validateClaimHoldAction({
    action,
    depositStatus,
    claimHold,
    claimHoldReason,
    inspectionNotes,
    depositAmountCents,
    previouslyRefundedCents,
    refundAmountCents,
    stripeMode,
    stripeSecretKey
  });
}

/**
 * Resolve idempotent Supabase updates for Stripe refund webhook events
 * (`charge.refunded`, `charge.refund.updated`, `refund.updated`).
 */
export function resolveRefundWebhookUpdate({
  eventType,
  eventObject = {},
  existingDeposit = null
} = {}) {
  const type = String(eventType || '');
  const obj = eventObject || {};

  if (type === 'charge.refunded') {
    const amountRefunded = Number(obj.amount_refunded || 0);
    const amountTotal = Number(obj.amount || 0);
    const refundId = obj.refunds?.data?.[0]?.id || null;
    const depositCap = existingDeposit ? Number(existingDeposit.deposit_amount_cents || 0) : amountRefunded;
    const effectiveDepositRefunded = existingDeposit ? Math.min(amountRefunded, depositCap) : amountRefunded;

    const nextDepositStatus = existingDeposit
      ? (effectiveDepositRefunded >= depositCap
          ? 'refunded_full'
          : effectiveDepositRefunded > 0
            ? 'refunded_partial'
            : existingDeposit.deposit_status)
      : (obj.refunded === true ? 'refunded_full' : 'refunded_partial');

    const isFullChargeRefund = obj.refunded === true || (amountTotal > 0 && amountRefunded >= amountTotal);

    return {
      shouldUpdateDeposit: Boolean(existingDeposit) || effectiveDepositRefunded > 0,
      nextDepositStatus,
      refundedAmountCents: effectiveDepositRefunded,
      refundId,
      bookingPaymentStatus: isFullChargeRefund ? 'refunded' : null
    };
  }

  if (type === 'charge.refund.updated' || type === 'refund.updated') {
    const status = String(obj.status || '').toLowerCase();
    if (status !== 'succeeded' || !existingDeposit) {
      return {
        shouldUpdateDeposit: false,
        nextDepositStatus: existingDeposit?.deposit_status || null,
        refundedAmountCents: existingDeposit?.refunded_amount_cents || 0,
        refundId: obj.id || null,
        bookingPaymentStatus: null
      };
    }
    const depositCap = Number(existingDeposit.deposit_amount_cents || 0);
    const prevRefunded = Number(existingDeposit.refunded_amount_cents || 0);
    const newRefunded = Math.min(depositCap, Math.max(prevRefunded, Number(obj.amount || 0)));
    const nextDepositStatus = newRefunded >= depositCap ? 'refunded_full' : 'refunded_partial';

    return {
      shouldUpdateDeposit: true,
      nextDepositStatus,
      refundedAmountCents: newRefunded,
      refundId: obj.id || null,
      bookingPaymentStatus: null
    };
  }

  return {
    shouldUpdateDeposit: false,
    nextDepositStatus: null,
    refundedAmountCents: 0,
    refundId: null,
    bookingPaymentStatus: null
  };
}

/**
 * Validate browser-side payments configuration and enforce safety guards:
 * - Never allow secret/restricted Stripe keys in browser config
 * - Refuse pk_live_ keys when mode !== 'live'
 * - Validate HTTPS (or localhost dev) endpoints
 */
export function validatePaymentsConfig(config = {}) {
  const errors = [];
  const mode = config?.mode === 'live' ? 'live' : 'test';
  const pk = typeof config?.stripePublishableKey === 'string' ? config.stripePublishableKey.trim() : '';
  const endpoint = typeof config?.paymentIntentEndpoint === 'string' ? config.paymentIntentEndpoint.trim() : '';

  if (SECRET_KEY_PATTERN.test(pk)) {
    errors.push('Secret or restricted Stripe keys must never be placed in browser configuration.');
  }

  if (pk) {
    if (mode !== 'live' && pk.startsWith('pk_live_')) {
      errors.push('Live publishable keys are blocked while checkout is in test mode.');
    } else if (!/^pk_(test|live)_[A-Za-z0-9]+$/.test(pk)) {
      errors.push('Stripe publishable key must start with pk_test_ or pk_live_.');
    }
  }

  if (endpoint) {
    try {
      const parsed = new URL(endpoint);
      const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
      if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
        errors.push('Payment endpoint URL must use HTTPS.');
      }
    } catch {
      errors.push('Payment endpoint URL is not a valid URL.');
    }
  }

  const paypalClientId = typeof config?.paypalVenmo?.clientId === 'string' ? config.paypalVenmo.clientId.trim() : '';
  const cashAppEnabled = config?.wallets?.cashAppPay !== false && config?.wallets?.cashapp !== false;
  const venmoEnabled = config?.wallets?.venmo !== false && Boolean(config?.paypalVenmo?.enabled && paypalClientId);
  const wallets = {
    cards: config?.wallets?.cards !== false,
    applePay: config?.wallets?.applePay !== false,
    googlePay: config?.wallets?.googlePay !== false,
    amazonPay: config?.wallets?.amazonPay !== false,
    cashAppPay: cashAppEnabled,
    cashapp: cashAppEnabled,
    paypal: config?.wallets?.paypal === true || Boolean(config?.paypalVenmo?.enabled && paypalClientId),
    venmo: venmoEnabled,
    venmoReady: venmoEnabled,
    usBankAccount: config?.wallets?.usBankAccount === true,
    bankTransfer: config?.wallets?.bankTransfer === true
  };

  const readyForStripe = errors.length === 0 && Boolean(pk) && Boolean(endpoint);

  return {
    valid: errors.length === 0,
    readyForStripe,
    mode,
    errors,
    capabilities: {
      stripePaymentElement: readyForStripe,
      expressCheckoutElement: readyForStripe && (wallets.applePay || wallets.googlePay || wallets.amazonPay),
      paypalSdkReady: Boolean(config?.paypalVenmo?.enabled && paypalClientId),
      wallets
    }
  };
}

/**
 * Build Stripe Elements Appearance config mapped from brand tokens.
 */
export function buildStripeAppearance(brandTokens = {}) {
  const primary = brandTokens.primary || '#012342';
  const accent = brandTokens.accent || '#FEA802';
  const background = brandTokens.surface || '#ffffff';
  const text = brandTokens.ink || '#17202b';
  const muted = brandTokens.muted || '#535c67';
  const border = brandTokens.border || '#ddd6ca';
  const fontFamily = brandTokens.fontFamily || 'Inter, system-ui, -apple-system, sans-serif';

  return {
    theme: 'stripe',
    variables: {
      colorPrimary: primary,
      colorBackground: background,
      colorText: text,
      colorTextSecondary: muted,
      colorDanger: '#b42318',
      colorSuccess: '#0f6b47',
      fontFamily,
      fontSizeBase: '15px',
      spacingUnit: '4px',
      borderRadius: '8px',
      focusBoxShadow: `0 0 0 3px ${accent}55`,
      focusOutline: `2px solid ${accent}`
    },
    rules: {
      '.Input': {
        border: `1px solid ${border}`,
        padding: '12px',
        boxShadow: 'none'
      },
      '.Input:focus': {
        borderColor: primary
      },
      '.Tab': {
        border: `1px solid ${border}`,
        borderRadius: '8px'
      },
      '.Tab--selected': {
        borderColor: primary,
        backgroundColor: '#f7f4ee'
      },
      '.Label': {
        fontWeight: '600',
        fontSize: '12px',
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: muted
      }
    }
  };
}

/**
 * Build Stripe Payment Element options supporting Cards, Apple Pay, Google Pay,
 * Cash App Pay, and PayPal (when enabled on the Stripe account).
 */
export function buildPaymentElementOptions({
  brandName = 'Oilgate Vacation Rentals',
  wallets = {},
  defaultValues = {}
} = {}) {
  const order = [];
  if (wallets.applePay !== false) order.push('apple_pay');
  if (wallets.googlePay !== false) order.push('google_pay');
  if (wallets.cards !== false) order.push('card');
  if (wallets.cashAppPay !== false && wallets.cashapp !== false) order.push('cashapp');
  if (wallets.usBankAccount === true) order.push('us_bank_account');
  if (wallets.bankTransfer === true) order.push('customer_balance');
  if (wallets.paypal !== false) order.push('paypal');
  order.push('link');

  return {
    layout: {
      type: 'tabs',
      defaultCollapsed: false,
      radios: false,
      spacedAccordionItems: false
    },
    paymentMethodOrder: order,
    wallets: {
      applePay: wallets.applePay === false ? 'never' : 'auto',
      googlePay: wallets.googlePay === false ? 'never' : 'auto'
    },
    business: {
      name: brandName
    },
    defaultValues: {
      billingDetails: {
        name: defaultValues.name || '',
        email: defaultValues.email || '',
        phone: defaultValues.phone || ''
      }
    }
  };
}

/**
 * Build Stripe Express Checkout Element options for one-tap wallets.
 */
export function buildExpressCheckoutOptions({
  buttonType = 'book',
  wallets = {},
  targetWallet = null
} = {}) {
  const base = {
    buttonType: {
      applePay: buttonType,
      googlePay: buttonType,
      paypal: buttonType === 'book' ? 'checkout' : buttonType
    },
    buttonHeight: 48,
    layout: {
      maxColumns: targetWallet ? 1 : 2,
      maxRows: targetWallet ? 1 : 2,
      overflow: 'auto'
    }
  };
  if (targetWallet === 'google-pay') {
    return { ...base, paymentMethods: { googlePay: 'always', amazonPay: 'never', applePay: 'never', link: 'never' } };
  }
  if (targetWallet === 'amazon-pay') {
    return { ...base, paymentMethods: { amazonPay: 'auto', googlePay: 'never', applePay: 'never', link: 'never' } };
  }
  if (targetWallet === 'apple-pay') {
    return { ...base, paymentMethods: { applePay: 'always', googlePay: 'never', amazonPay: 'never', link: 'never' } };
  }
  return {
    ...base,
    wallets: {
      applePay: wallets.applePay === false ? 'never' : 'auto',
      googlePay: wallets.googlePay === false ? 'never' : 'auto'
    }
  };
}

/**
 * Build canonical Lodgify direct-checkout fallback URL.
 */
export function buildLodgifyFallbackUrl({ propertyId = '603326', arrival = '', departure = '', guests = 2 } = {}) {
  const stay = PROPERTIES[String(propertyId)] ? String(propertyId) : '603326';
  const url = new URL(`https://checkout.lodgify.com/en/ogr/${encodeURIComponent(stay)}/reservation`);
  url.searchParams.set('currency', 'USD');
  if (ISO_DATE_PATTERN.test(arrival)) url.searchParams.set('arrival', arrival);
  if (ISO_DATE_PATTERN.test(departure)) url.searchParams.set('departure', departure);
  const guestNum = Number(guests);
  url.searchParams.set('adults', String(Number.isInteger(guestNum) && guestNum >= 1 && guestNum <= 6 ? guestNum : 2));
  return url.toString();
}

/**
 * Constant-time hex equality check.
 */
function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verify Stripe-Signature HMAC-SHA256 header using Web Crypto (works in Node 20+ & Deno).
 */
export async function verifyStripeWebhookSignature({
  payload,
  sigHeader,
  secret,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = 300
} = {}) {
  if (typeof payload !== 'string' || typeof sigHeader !== 'string' || typeof secret !== 'string' || !secret) {
    return { valid: false, reason: 'Missing payload, signature header, or webhook secret.' };
  }

  const parts = sigHeader.split(',').map(p => p.trim()).filter(Boolean);
  let timestamp = null;
  const signatures = [];

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx);
    const val = part.slice(eqIdx + 1);
    if (key === 't') timestamp = Number(val);
    else if (key === 'v1' && /^[a-f0-9]{64}$/i.test(val)) signatures.push(val.toLowerCase());
  }

  if (!Number.isFinite(timestamp) || signatures.length === 0) {
    return { valid: false, reason: 'Malformed Stripe-Signature header.' };
  }

  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    return { valid: false, reason: 'Stripe webhook timestamp outside replay tolerance.' };
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signedBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const expectedHex = Array.from(new Uint8Array(signedBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  const matched = signatures.some(sig => timingSafeEqualHex(sig, expectedHex));
  return matched
    ? { valid: true, timestamp }
    : { valid: false, reason: 'Stripe-Signature HMAC mismatch.' };
}
