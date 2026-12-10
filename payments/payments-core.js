/**
 * Oilgate Universal Online Payments — Core Logic (Isomorphic ES Module)
 *
 * Pure, dependency-free pricing, config validation, Stripe Elements option builders,
 * Lodgify fallback URL builder, and Web Crypto HMAC-SHA256 webhook signature verifier.
 * Reusable across static GitHub Pages sites, booking-site-starter, and Pam's Site Builder.
 */

export const DEFAULT_TAX_RATE = 0.1225; // Summit County + Ohio lodging/sales tax estimate
export const MAX_NIGHTS = 90;

export const PROPERTIES = Object.freeze({
  '603326': {
    id: '603326',
    name: 'Oakdale / Unit 1',
    slug: 'unit-1-at-oilgate-at-oakdale',
    subtitle: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
    location: 'Akron, Ohio',
    fallbackNightlyUsd: 113.02,
    baseNightlyUsd: 125,
    cleaningFeeUsd: 0,
    maxGuests: 6,
    minAge: 18,
    image: '../v4-preview/photos/u1/hero.webp',
    pageUrl: '../unit-1-at-oilgate-at-oakdale.html'
  },
  '603323': {
    id: '603323',
    name: 'Oakdale / Unit 2',
    slug: 'unit-2-at-oilgate-at-oakdale',
    subtitle: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
    location: 'Akron, Ohio',
    fallbackNightlyUsd: 116.74,
    baseNightlyUsd: 130,
    cleaningFeeUsd: 0,
    maxGuests: 6,
    minAge: 18,
    image: '../v4-preview/photos/u2/hero.webp',
    pageUrl: '../unit-2-at-oilgate-at-oakdale.html'
  },
  '728474': {
    id: '728474',
    name: 'Oilgate at Parkgate',
    slug: 'oilgate-at-parkgate',
    subtitle: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
    location: 'Akron, Ohio',
    fallbackNightlyUsd: 117.38,
    baseNightlyUsd: 133,
    cleaningFeeUsd: 0,
    maxGuests: 6,
    minAge: 18,
    image: '../v4-preview/photos/pg/hero.webp',
    pageUrl: '../oilgate-at-parkgate.html'
  }
});

const SECRET_KEY_PATTERN = /^(sk|rk|whsec)_(test|live)_/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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
 * Calculate a deterministic stay quote with $0 cleaning fee and estimated lodging tax.
 */
export function calculateStayQuote({
  propertyId,
  arrival,
  departure,
  guests = 2,
  pricesData = null,
  taxRate = DEFAULT_TAX_RATE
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
  const totalCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;

  return {
    ok: true,
    property: prop,
    propertyId: prop.id,
    arrival,
    departure,
    nights,
    guests: guestCount,
    currency: 'usd',
    nightlyRateCents,
    lodgingSubtotalCents,
    cleaningFeeCents,
    taxRate: safeTaxRate,
    estimatedTaxCents,
    totalCents,
    formatted: {
      nightlyRate: formatUsd(nightlyRateCents),
      lodgingSubtotal: formatUsd(lodgingSubtotalCents),
      cleaningFee: formatUsd(cleaningFeeCents),
      estimatedTax: formatUsd(estimatedTaxCents),
      total: formatUsd(totalCents)
    }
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
  const wallets = {
    cards: config?.wallets?.cards !== false,
    applePay: config?.wallets?.applePay !== false,
    googlePay: config?.wallets?.googlePay !== false,
    cashAppPay: config?.wallets?.cashAppPay !== false,
    paypal: config?.wallets?.paypal !== false,
    venmoReady: Boolean(paypalClientId) || config?.wallets?.venmo === 'ready_via_paypal_sdk'
  };

  const readyForStripe = errors.length === 0 && Boolean(pk) && Boolean(endpoint);

  return {
    valid: errors.length === 0,
    readyForStripe,
    mode,
    errors,
    capabilities: {
      stripePaymentElement: readyForStripe,
      expressCheckoutElement: readyForStripe && (wallets.applePay || wallets.googlePay),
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
  if (wallets.cashAppPay !== false) order.push('cashapp');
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
  wallets = {}
} = {}) {
  return {
    buttonType: {
      applePay: buttonType,
      googlePay: buttonType,
      paypal: buttonType === 'book' ? 'checkout' : buttonType
    },
    buttonHeight: 48,
    layout: {
      maxColumns: 2,
      maxRows: 2,
      overflow: 'auto'
    },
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
