/**
 * Oilgate Universal Online Payments — Browser Adapter
 *
 * Mounts Stay Review first, followed by Guest Details, interactive logo-only
 * Payment Method selector + Stripe Express Checkout & Payment Element, and
 * Confirm & Pay last at the bottom.
 */

import {
  PROPERTIES,
  formatUsd,
  DEFAULT_DEPOSIT_CENTS,
  DEFAULT_AUTO_REFUND_DELAY_HOURS,
  calculateStayQuote,
  calculateDepositQuote,
  parseCheckoutUrlMode,
  buildPaymentIntentPayload,
  validatePaymentsConfig,
  buildStripeAppearance,
  buildPaymentElementOptions,
  buildExpressCheckoutOptions,
  buildLodgifyFallbackUrl
} from './payments-core.js?v=20261218dep1';

let stripeScriptPromise = null;
let paypalScriptPromise = null;

const DEPOSIT_POLICY_FALLBACK_NOTE =
  'Refundable security deposit (25% of stay total, $100 minimum) is released after checkout inspection (bank posting times vary, typically up to 7 days).';

function formatDepositPolicyNote(depositCents, depositRule) {
  const amt = Number.isInteger(depositCents) && depositCents > 0
    ? (depositCents % 100 === 0 ? '

const CHANNEL_LABELS = Object.freeze({
  lodgify: 'Lodgify',
  airbnb: 'Airbnb',
  vrbo: 'Vrbo',
  booking_com: 'Booking.com'
});

const METHOD_DISPLAY_NAMES = Object.freeze({
  card: 'Card',
  'apple-pay': 'Apple Pay',
  'google-pay': 'Google Pay',
  'amazon-pay': 'Amazon Pay',
  cashapp: 'Cash App',
  bank: 'Bank / ACH',
  paypal: 'PayPal',
  venmo: 'Venmo'
});

function loadExternalScript(src, cacheRef) {
  if (cacheRef === 'stripe' && stripeScriptPromise) return stripeScriptPromise;
  if (cacheRef === 'paypal' && paypalScriptPromise) return paypalScriptPromise;

  const promise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (cacheRef === 'stripe' && window.Stripe) return resolve(window.Stripe);
      if (cacheRef === 'paypal' && window.paypal) return resolve(window.paypal);
      existing.addEventListener('load', () => resolve(cacheRef === 'stripe' ? window.Stripe : window.paypal), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Unable to load ${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve(cacheRef === 'stripe' ? window.Stripe : window.paypal);
    script.onerror = () => reject(new Error(`Unable to load ${src}`));
    document.head.appendChild(script);
  });

  if (cacheRef === 'stripe') stripeScriptPromise = promise;
  if (cacheRef === 'paypal') paypalScriptPromise = promise;
  return promise;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function addDaysIso(isoDate, days) {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function defaultDates() {
  const now = new Date();
  const inDt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 14));
  const outDt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 17));
  return {
    arrival: inDt.toISOString().slice(0, 10),
    departure: outDt.toISOString().slice(0, 10)
  };
}

function isApplePayBrowserSupported() {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.ApplePaySession === 'function' &&
      typeof window.ApplePaySession.canMakePayments === 'function' &&
      Boolean(window.ApplePaySession.canMakePayments())
    );
  } catch {
    return false;
  }
}

function renderMethodButtons(wallets) {
  const items = [];
  if (wallets.cards) {
    items.push({
      id: 'card',
      ariaLabel: 'Pay with Card (Visa, Mastercard, American Express)',
      svg:
        '<span class="up-method-card-label">Card</span>' +
        '<span class="up-method-card-marks" aria-hidden="true">' +
        '<svg class="up-brand-visa" viewBox="0 0 42 18" width="34" height="15" aria-hidden="true"><text x="21" y="14" text-anchor="middle" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="800" font-style="italic" font-size="14" letter-spacing="-0.5" fill="#1A1F71">VISA</text></svg>' +
        '<svg class="up-brand-mc" viewBox="0 0 30 18" width="24" height="15" aria-hidden="true"><circle cx="11" cy="9" r="6.5" fill="#EB001B"/><circle cx="19" cy="9" r="6.5" fill="#F79E1B"/><path d="M15 3.9a6.5 6.5 0 0 0 0 10.2 6.5 6.5 0 0 0 0-10.2z" fill="#FF5F00"/></svg>' +
        '<svg class="up-brand-amex" viewBox="0 0 36 18" width="28" height="15" aria-hidden="true"><rect width="36" height="18" rx="3" fill="#2E77BC"/><text x="18" y="12" text-anchor="middle" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="800" font-size="8" letter-spacing="0.25" fill="#FFFFFF">AMEX</text></svg>' +
        '</span>'
    });
  }
  if (wallets.applePay && isApplePayBrowserSupported()) {
    items.push({
      id: 'apple-pay',
      ariaLabel: 'Pay with Apple Pay',
      svg:
        '<svg class="up-brand-applepay" viewBox="0 0 56 24" width="56" height="24" aria-hidden="true">' +
        '<path fill="#000000" d="M13.3 12.6c0-1.9 1.6-2.9 1.7-2.9-.9-1.3-2.3-1.5-2.8-1.5-1.2-.1-2.3.7-2.9.7-.6 0-1.5-.7-2.5-.7-1.3 0-2.5.8-3.2 2-1.4 2.4-.4 5.9 1 7.8.6.9 1.4 2 2.4 1.9 1 0 1.4-.6 2.5-.6 1.2 0 1.5.6 2.6.6 1.1 0 1.7-.9 2.4-1.9.7-1.1 1-2.2 1.1-2.2-.1 0-2.3-.9-2.3-3.2zM11.4 6.9c.5-.7.9-1.6.8-2.5-.8 0-1.8.5-2.4 1.2-.5.6-.9 1.5-.8 2.4.9.1 1.8-.4 2.4-1.1z"/>' +
        '<text x="20.5" y="17.5" font-family="-apple-system,BlinkMacSystemFont,Inter,Helvetica,Arial,sans-serif" font-weight="600" font-size="14.5" letter-spacing="-0.3" fill="#000000">Pay</text>' +
        '</svg>'
    });
  }
  if (wallets.googlePay) {
    items.push({
      id: 'google-pay',
      ariaLabel: 'Pay with Google Pay',
      svg:
        '<svg class="up-brand-gpay" viewBox="0 0 58 24" width="58" height="24" aria-hidden="true">' +
        '<g transform="translate(2 2) scale(0.8333)">' +
        '<path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.5c-.2 1.3-1 2.4-2.1 3.1v2.6h3.4c2-1.8 3-4.5 3-7.6z"/>' +
        '<path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.6c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.7C4.5 19.8 8 22 12 22z"/>' +
        '<path fill="#FBBC05" d="M6.3 13.7c-.2-.6-.3-1.2-.3-1.7s.1-1.2.3-1.7V7.6H2.8C2.1 9 1.7 10.4 1.7 12s.4 3 1.1 4.4l3.5-2.7z"/>' +
        '<path fill="#EA4335" d="M12 6.1c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3.1 14.8 2 12 2 8 2 4.5 4.2 2.8 7.6l3.5 2.7C7.1 7.9 9.4 6.1 12 6.1z"/>' +
        '</g>' +
        '<text x="24.5" y="17.2" font-family="Inter,Roboto,Arial,sans-serif" font-weight="500" font-size="14" letter-spacing="-0.2" fill="#5F6368">Pay</text>' +
        '</svg>'
    });
  }
  if (wallets.amazonPay) {
    items.push({
      id: 'amazon-pay',
      ariaLabel: 'Pay with Amazon Pay',
      svg:
        '<svg class="up-brand-amazonpay" viewBox="0 0 88 24" width="84" height="24" aria-hidden="true">' +
        '<text x="3" y="15.5" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="700" font-size="12.5" letter-spacing="-0.3" fill="#232F3E">amazon</text>' +
        '<text x="53.5" y="15.5" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="500" font-size="12.5" letter-spacing="-0.2" fill="#232F3E">pay</text>' +
        '<path d="M5 18.8c12.5 4.2 27.5 4.2 40.5-.4" fill="none" stroke="#FF9900" stroke-width="2" stroke-linecap="round"/>' +
        '<path d="M43.2 17.2l4.2.5-1.9 3.7" fill="none" stroke="#FF9900" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
        '</svg>'
    });
  }
  if (wallets.cashAppPay) {
    items.push({
      id: 'cashapp',
      ariaLabel: 'Pay with Cash App',
      svg:
        '<svg class="up-brand-cashapp" viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">' +
        '<rect width="32" height="32" rx="7.5" fill="#00D632"/>' +
        '<path fill="#FFFFFF" d="M21.4 11.7l1.2-1.5c.2-.3.2-.7-.1-.9-.8-.6-1.8-1-2.9-1.2l.4-1.5c.1-.4-.1-.7-.5-.8l-1.5-.3c-.4-.1-.7.1-.8.5l-.4 1.5c-2.6.2-4.6 1.7-5 4-.4 2.2 1 3.7 3.6 4.6l1.3.4c1.4.4 2 .9 1.8 1.8-.2 1-1.2 1.5-2.7 1.4-1.3-.1-2.5-.6-3.4-1.4-.3-.2-.7-.2-.9.1l-1.2 1.5c-.2.3-.2.7.1.9 1 .9 2.3 1.5 3.8 1.7l-.4 1.5c-.1.4.1.7.5.8l1.5.3c.4.1.7-.1.8-.5l.4-1.5c2.9-.2 5-1.8 5.4-4.2.4-2.3-1-3.8-3.8-4.7l-1.2-.4c-1.3-.4-1.8-.9-1.7-1.6.2-.9 1.1-1.4 2.4-1.3 1.1.1 2 .5 2.7 1 .3.2.7.2.9-.1z"/>' +
        '</svg>'
    });
  }
  if (wallets.usBankAccount || wallets.bankTransfer) {
    items.push({
      id: 'bank',
      ariaLabel: 'Pay with Bank or ACH Direct Debit',
      svg:
        '<svg class="up-brand-bank" viewBox="0 0 64 24" width="60" height="24" aria-hidden="true">' +
        '<path fill="#012342" d="M12 4L3 8.5V10h18V8.5L12 4zm-7 7.5v6h2.2v-6H5zm4.1 0v6h2.2v-6H9.1zm4.1 0v6h2.2v-6h-2.2zm4.1 0v6H19.5v-6h-2.2zM3 19v1.8h18V19H3z"/>' +
        '<text x="25" y="16" font-family="Inter,Arial,sans-serif" font-weight="700" font-size="11.5" fill="#012342">Bank</text>' +
        '</svg>'
    });
  }
  if (wallets.paypal) {
    items.push({
      id: 'paypal',
      ariaLabel: 'Pay with PayPal',
      svg:
        '<svg class="up-brand-paypal" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
        '<path fill="#003087" d="M7.7 19.6H4.9c-.4 0-.7-.4-.6-.8L6.5 4.9c.1-.6.6-1.1 1.2-1.1h5.8c2.6 0 4.3 1.3 3.9 3.9-.5 3.1-2.5 4.7-5.5 4.7H9.6l-.9 6.3c-.1.5-.5.9-1 .9z"/>' +
        '<path fill="#0079C1" d="M10.4 20.5H8.1c-.4 0-.6-.3-.6-.7l1.7-10.7c.1-.5.5-.9 1-.9h4.6c2.2 0 3.7 1.1 3.3 3.4-.4 2.7-2.2 4.1-4.8 4.1h-2l-.7 4.1c-.1.4-.4.7-.8.7z"/>' +
        '<path fill="#001C64" d="M9.6 12.4h2.3c2.4 0 4.1-1.1 4.9-3.1-.4-.7-1.2-1.1-2.4-1.1H10.2c-.5 0-.9.4-1 .9l-.5 3.3h.9z"/>' +
        '</svg>'
    });
  }
  if (wallets.venmoReady) {
    items.push({
      id: 'venmo',
      ariaLabel: 'Pay with Venmo',
      svg:
        '<svg class="up-brand-venmo" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
        '<rect width="24" height="24" rx="5.5" fill="#008CFF"/>' +
        '<path fill="#FFFFFF" d="M16.9 6.2c.5.8.7 1.7.7 2.8 0 3.5-3 8-5.4 11.2H8.1L6.5 6.8l3.6-.3.9 7.6c.9-1.5 2.1-4 2.1-5.6 0-.9-.2-1.5-.4-2l4.2-.3z"/>' +
        '</svg>'
    });
  }
  return items
    .map(
      item =>
        `<button type="button" class="up-method-btn" data-method="${item.id}" aria-label="${item.ariaLabel}" aria-pressed="false">${item.svg}</button>`
    )
    .join('');
}

export async function mountUniversalCheckout({
  root,
  config = null,
  pricesData = null,
  initialSelection = null,
  brandTokens = null,
  quoteResolver = null
} = {}) {
  if (!root) throw new Error('Checkout container element is required.');

  const configUrl = root.getAttribute('data-config-url') || '../payments/payments-config.json';
  const pricesUrl = root.getAttribute('data-prices-url') || '../data/prices.json';

  const resolvedConfig =
    config ||
    (await fetch(configUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : {}))
      .catch(() => ({})));

  const resolvedPrices =
    pricesData ||
    (await fetch(pricesUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null));

  const validation = validatePaymentsConfig(resolvedConfig);
  const urlParams = new URLSearchParams(window.location.search);
  const urlMode = parseCheckoutUrlMode(window.location.search);
  const fallbackDates = defaultDates();

  const checkoutMode = initialSelection?.checkoutMode || urlMode.checkoutMode || 'stay_with_deposit';
  const isDepositOnly = checkoutMode === 'security_deposit_only';
  const includeDeposit =
    checkoutMode !== 'stay_only' && resolvedConfig?.securityDeposit?.enabled !== false;

  const configuredDepositCents = Number(resolvedConfig?.securityDeposit?.defaultAmountCents);
  const defaultDepositCents =
    Number.isInteger(configuredDepositCents) && configuredDepositCents > 0
      ? configuredDepositCents
      : DEFAULT_DEPOSIT_CENTS;

  const configuredDelayHours = Number(resolvedConfig?.securityDeposit?.autoRefundDelayHours);
  const autoRefundDelayHours =
    Number.isInteger(configuredDelayHours) && configuredDelayHours > 0
      ? configuredDelayHours
      : DEFAULT_AUTO_REFUND_DELAY_HOURS;

  const state = {
    checkoutMode,
    propertyId:
      urlMode.propertyId ||
      (PROPERTIES[initialSelection?.propertyId] ? initialSelection.propertyId : '603326'),
    arrival: urlMode.arrival || initialSelection?.arrival || fallbackDates.arrival,
    departure: urlMode.departure || initialSelection?.departure || fallbackDates.departure,
    guests: Number(urlMode.guests || initialSelection?.guests || 2),
    lodgifyReservationId: urlMode.lodgifyReservationId || initialSelection?.lodgifyReservationId || '',
    channelSource:
      urlMode.channelSource ||
      initialSelection?.channelSource ||
      (isDepositOnly ? 'lodgify' : 'direct'),
    explicitDepositAmountCents:
      urlMode.depositAmountCents ||
      initialSelection?.depositAmountCents ||
      null,
    depositAmountCents:
      urlMode.depositAmountCents ||
      initialSelection?.depositAmountCents ||
      defaultDepositCents,
    autoRefundDelayHours,
    guestName: '',
    guestEmail: '',
    guestPhone: '',
    termsAccepted: false,
    saveCard: false,
    referralCode: '',
    pointsBalance: 0,
    redeemRewards: false,
    redeemPoints: 0,
    pointsDiscountCents: 0,
    submitting: false,
    stripeReady: false,
    selectedMethod: 'card',
    expressAvailable: false,
    expressMethods: null,
    expressReady: { 'google-pay': false, 'amazon-pay': false, 'apple-pay': false },
    expressLoaded: { 'google-pay': false, 'amazon-pay': false, 'apple-pay': false },
    expressElements: {},
    paypalMounted: false,
    venmoDirectMounted: false,
    stripeInstance: null,
    elements: null,
    paymentElement: null,
    activeBookingRef: null,
    activeDepositRef: null
  };

  if (!Number.isInteger(state.guests) || state.guests < 1 || state.guests > 6) {
    state.guests = 2;
  }
  if (state.departure <= state.arrival) {
    state.departure = addDaysIso(state.arrival, 3);
  }

  const OVR_REFERRAL_KEY = 'ovr_referral_code';
  const sanitizeRef = (raw) => String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  try {
    const fromUrl = sanitizeRef(urlMode.referralCode || urlParams.get('ref') || urlParams.get('referral') || '');
    if (fromUrl) {
      state.referralCode = fromUrl;
      window.localStorage?.setItem(OVR_REFERRAL_KEY, fromUrl);
    } else {
      state.referralCode = sanitizeRef(window.localStorage?.getItem(OVR_REFERRAL_KEY) || '');
    }
  } catch (_) {
    state.referralCode = sanitizeRef(urlMode.referralCode || '');
  }

  const heroTitleEl = document.querySelector('[data-checkout-hero-title]');
  const heroLeadEl = document.querySelector('[data-checkout-hero-lead]');
  if (isDepositOnly) {
    if (heroTitleEl) heroTitleEl.textContent = 'Refundable security deposit';
    if (heroLeadEl) {
      heroLeadEl.textContent =
        'Refundable security deposit (25% of stay total, $100 min) released after checkout inspection \u00b7 No cleaning fees, ever';
    }
  }

  const computeQuote = () => {
    if (typeof quoteResolver === 'function') {
      return quoteResolver({ ...state, pricesData: resolvedPrices });
    }
    if (isDepositOnly) {
      return calculateDepositQuote({
        propertyId: state.propertyId,
        depositAmountCents: state.explicitDepositAmountCents || undefined,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource,
        arrival: state.arrival,
        departure: state.departure,
        pricesData: resolvedPrices,
        autoRefundDelayHours: state.autoRefundDelayHours
      });
    }
    return calculateStayQuote({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests,
      pricesData: resolvedPrices,
      includeDeposit,
      autoRefundDelayHours: state.autoRefundDelayHours
    });
  };

  const propertyOptionsHtml = Object.values(PROPERTIES)
    .map(p => `<option value="${escapeHtml(p.id)}"${p.id === state.propertyId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`)
    .join('');

  const guestOptionsHtml = [1, 2, 3, 4, 5, 6]
    .map(n => `<option value="${n}"${n === state.guests ? ' selected' : ''}>${n} ${n === 1 ? 'guest' : 'guests'}</option>`)
    .join('');

  const channelOptionsHtml = Object.entries(CHANNEL_LABELS)
    .map(([val, label]) => `<option value="${escapeHtml(val)}"${val === state.channelSource ? ' selected' : ''}>${escapeHtml(label)}</option>`)
    .join('');

  const testBadgeHtml = validation.mode === 'test'
    ? '<span class="up-mode-pill is-test">Test Mode</span>'
    : '';

  const panelTitle = isDepositOnly
    ? 'Pay your refundable security deposit'
    : 'Complete your reservation';
  const panelLead = isDepositOnly
    ? DEPOSIT_POLICY_FALLBACK_NOTE
    : 'Enter your details and choose how you would like to pay.';

  root.innerHTML = `
    <div class="up-shell">
      <div class="up-grid">
        <aside class="up-summary" data-up-stay-review aria-labelledby="up-summary-title">
          <div class="up-summary-card">
            <h2 id="up-summary-title" class="up-summary-heading">${isDepositOnly ? 'Deposit summary' : 'Review your stay'}</h2>
            <div class="up-stay-hero">
              <img data-up-prop-img src="../v4-preview/photos/u1/hero.webp" width="320" height="200" alt="Oakdale / Unit 1">
              <div>
                <strong data-up-prop-name>Oakdale / Unit 1</strong>
                <span data-up-prop-meta>3 Bedrooms &middot; 3 Beds &middot; 1 Bathroom &middot; Up to 6 guests</span>
              </div>
            </div>

            <div class="up-stay-controls">
              <div class="up-field">
                <label for="up-stay-select">Home</label>
                <select id="up-stay-select" name="stay">${propertyOptionsHtml}</select>
              </div>
              <div data-up-stay-dates-wrap>
                <div class="up-fields-two">
                  <div class="up-field">
                    <label for="up-arrival">Check in</label>
                    <input id="up-arrival" name="arrival" type="date" value="${escapeHtml(state.arrival)}">
                  </div>
                  <div class="up-field">
                    <label for="up-departure">Check out</label>
                    <input id="up-departure" name="departure" type="date" required value="${escapeHtml(state.departure)}">
                    <p class="up-field-error" id="up-err-departure" hidden></p>
                  </div>
                </div>
                <div class="up-field" data-up-guests-wrap ${isDepositOnly ? 'hidden' : ''}>
                  <label for="up-guests">Guests</label>
                  <select id="up-guests" name="guests">${guestOptionsHtml}</select>
                </div>
              </div>
            </div>

            <dl class="up-breakdown" data-up-breakdown>
              <div data-up-rate-row ${isDepositOnly ? 'hidden' : ''}><dt data-up-rate-label>3 nights</dt><dd data-up-subtotal>$0.00</dd></div>
              <div><dt>Cleaning fee</dt><dd class="up-free">$0.00</dd></div>
              <div data-up-tax-row ${isDepositOnly ? 'hidden' : ''}><dt>Estimated lodging &amp; local taxes</dt><dd data-up-tax>$0.00</dd></div>
              <div data-up-points-row hidden>
                <dt data-up-points-label>Oilgate ID Rewards</dt>
                <dd class="up-free" data-up-points-discount>-$0.00</dd>
              </div>
              <div data-up-deposit-row ${includeDeposit || isDepositOnly ? '' : 'hidden'}>
                <dt data-up-deposit-label>Refundable security deposit</dt>
                <dd data-up-deposit>$100.00</dd>
              </div>
              <div class="up-total-row"><dt>Total due today (USD)</dt><dd data-up-total>$0.00</dd></div>
            </dl>

            <ul class="up-policy-bullets" data-up-policy-bullets>
              <li data-up-deposit-card ${includeDeposit || isDepositOnly ? '' : 'hidden'}>${DEPOSIT_POLICY_FALLBACK_NOTE}</li>
              <li>Check-in 3:00 PM &middot; Check-out 11:00 AM &middot; Door code sent at 2:45 PM.</li>
              <li>Quick photo ID + selfie check required after booking before your door code activates (one-time for Oilgate ID guests).</li>
            </ul>
          </div>
        </aside>

        <section class="up-panel" aria-labelledby="up-checkout-title">
          <div class="up-panel-head">
            <h2 id="up-checkout-title" class="up-title">${escapeHtml(panelTitle)}</h2>
            ${testBadgeHtml}
          </div>
          <p class="up-lead">${escapeHtml(panelLead)}</p>

          <div class="up-status-banner" data-up-return-status hidden role="status" aria-live="polite"></div>
          <div class="up-didit-card" data-up-didit-card hidden role="region" aria-live="polite" aria-label="Booking confirmation and photo ID verification"></div>

          <form class="up-form" data-up-form novalidate>
            <div class="up-section" data-up-guest-section>
              <h3 class="up-section-title">1. Guest details</h3>
              <div class="up-ogid-bar" data-up-ogid-bar>
                <span data-up-ogid-status>Have an Oilgate ID? Sign in to pre-fill details &amp; save your card.</span>
                <button type="button" class="up-ogid-link" data-up-ogid-signin>Sign in with Oilgate ID</button>
              </div>
              ${
                isDepositOnly
                  ? `
              <div class="up-fields-two">
                <div class="up-field">
                  <label for="up-reservation-id">Reservation confirmation ID</label>
                  <input id="up-reservation-id" name="lodgifyReservationId" type="text" required value="${escapeHtml(state.lodgifyReservationId)}" placeholder="LDG-12345">
                  <p class="up-field-error" id="up-err-reservation" hidden></p>
                </div>
                <div class="up-field">
                  <label for="up-channel-source">Booking source</label>
                  <select id="up-channel-source" name="channelSource">${channelOptionsHtml}</select>
                </div>
              </div>
              `
                  : ''
              }
              <div class="up-fields-two">
                <div class="up-field">
                  <label for="up-guest-name">Full name</label>
                  <input id="up-guest-name" name="guestName" type="text" autocomplete="name" required placeholder="Alex Jordan">
                  <p class="up-field-error" id="up-err-name" hidden></p>
                </div>
                <div class="up-field">
                  <label for="up-guest-email">Email for receipt &amp; refund confirmation</label>
                  <input id="up-guest-email" name="guestEmail" type="email" autocomplete="email" required placeholder="alex@example.com">
                  <p class="up-field-error" id="up-err-email" hidden></p>
                </div>
              </div>
              <div class="up-field">
                <label for="up-guest-phone">Mobile phone (required for ID verification &amp; door code texts)</label>
                <input id="up-guest-phone" name="guestPhone" type="tel" autocomplete="tel" required placeholder="(330) 555-0142">
                <p class="up-field-error" id="up-err-phone" hidden></p>
              </div>
              <div class="up-field up-referral-field" data-up-referral-wrap ${isDepositOnly ? 'hidden' : ''}>
                <label for="up-referral-code">Referral code <span class="up-optional">(optional)</span></label>
                <input id="up-referral-code" name="referralCode" type="text" autocomplete="off" maxlength="32" placeholder="e.g. OG-FRIEND12" value="${escapeHtml(state.referralCode)}">
                <p class="up-field-hint" data-up-referral-hint>${state.referralCode ? 'Referral link applied automatically.' : 'Have a friend&#39;s Oilgate referral code? Enter it here.'}</p>
              </div>
              <div class="up-rewards-box" data-up-rewards-box hidden>
                <label class="up-checkbox up-rewards-toggle">
                  <input type="checkbox" id="up-redeem-rewards" name="redeemRewards">
                  <span>
                    <strong>Redeem Oilgate ID Rewards</strong>
                    <span class="up-rewards-sub" data-up-rewards-sub>2,000 pts = $1 &middot; up to 100% of stay subtotal (refundable deposit stays separate).</span>
                  </span>
                </label>
              </div>
            </div>

            <div class="up-section" id="up-payment-section" data-up-payment-section>
              <h3 class="up-section-title">2. Payment method</h3>

              <div class="up-method-grid" data-up-method-grid role="group" aria-label="Choose payment method">
                ${renderMethodButtons(validation.capabilities.wallets)}
              </div>
              <p class="up-method-hint" data-up-method-hint hidden role="status" aria-live="polite"></p>

              <div data-up-stripe-area hidden>
                <div class="up-express-wrap" data-up-express-wrap hidden>
                  <div class="up-express-slot" data-up-express-slot="google-pay" hidden><div id="up-express-google-pay"></div></div>
                  <div class="up-express-slot" data-up-express-slot="amazon-pay" hidden><div id="up-express-amazon-pay"></div></div>
                  <div class="up-express-slot" data-up-express-slot="apple-pay" hidden><div id="up-express-apple-pay"></div></div>
                </div>
                <div id="up-payment-element" class="up-payment-element"></div>
                <div id="up-paypal-venmo-slot" class="up-paypal-slot" hidden></div>
                <div class="up-save-card-row" data-up-save-card-wrap hidden>
                  <label class="up-checkbox">
                    <input type="checkbox" id="up-save-card" name="saveCard" checked>
                    <span>Save card for future stays (Oilgate ID)</span>
                  </label>
                </div>
              </div>

              <div class="up-preview-box" data-up-preview-box>
                <p class="up-preview-title">Test checkout mode</p>
                <p class="up-preview-copy">
                  ${
                    validation.errors.length
                      ? 'Online checkout paused due to configuration validation.'
                      : 'Interactive card and digital wallet test mode is active. No real charge can be made.'
                  }
                </p>
                <div class="up-preview-actions">
                  <button type="button" class="btn-reserve up-submit-btn" data-up-preview-submit>
                    Run test checkout
                  </button>
                  <a class="btn-ghost up-fallback-link" data-up-fallback-link href="${escapeHtml(buildLodgifyFallbackUrl(state))}" target="_blank" rel="noopener noreferrer">
                    Continue to partner checkout
                  </a>
                </div>
              </div>
            </div>

            <div class="up-terms-row">
              <label class="up-checkbox">
                <input type="checkbox" id="up-terms" name="termsAccepted" required>
                <span>I am at least 18 years old and agree to the Akron house rules (smoke-free, pet-free, quiet hours 10 PM &ndash; 10 AM), refundable security deposit terms, and post-booking photo ID check.</span>
              </label>
              <p class="up-field-error" id="up-err-terms" hidden></p>
            </div>

            <div class="up-form-msg" data-up-msg role="status" aria-live="polite"></div>

            <div class="up-submit-row" data-up-stripe-submit-row hidden>
              <button type="submit" class="btn-reserve up-submit-btn" data-up-pay-btn>
                Confirm &amp; Pay <span data-up-btn-total></span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  `;

  const form = root.querySelector('[data-up-form]');
  const staySelect = root.querySelector('#up-stay-select');
  const arrivalInput = root.querySelector('#up-arrival');
  const departureInput = root.querySelector('#up-departure');
  const guestsSelect = root.querySelector('#up-guests');
  const reservationInput = root.querySelector('#up-reservation-id');
  const channelSelect = root.querySelector('#up-channel-source');
  const nameInput = root.querySelector('#up-guest-name');
  const emailInput = root.querySelector('#up-guest-email');
  const phoneInput = root.querySelector('#up-guest-phone');
  const referralInput = root.querySelector('#up-referral-code');
  const referralHintEl = root.querySelector('[data-up-referral-hint]');
  const rewardsBoxEl = root.querySelector('[data-up-rewards-box]');
  const rewardsToggleInput = root.querySelector('#up-redeem-rewards');
  const rewardsSubEl = root.querySelector('[data-up-rewards-sub]');
  const termsInput = root.querySelector('#up-terms');
  const msgEl = root.querySelector('[data-up-msg]');
  const returnStatusEl = root.querySelector('[data-up-return-status]');
  const diditCardEl = root.querySelector('[data-up-didit-card]');
  const OVR_LAST_BOOKING_KEY = 'ovr_last_booking';

  function getDiditEndpoint() {
    return resolvedConfig.diditSessionEndpoint || 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/didit-create-session';
  }

  function getCurrentOilgateUserId() {
    try {
      const acc = window.OilgateAccount;
      return (acc?.getSession?.() || acc?.session)?.user?.id || acc?.user?.id || null;
    } catch { return null; }
  }

  function savePendingBookingContext(overrideRef) {
    try {
      const ctx = {
        bookingRef: overrideRef || state.activeBookingRef || state.activeDepositRef || '',
        guestName: state.guestName || '',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        oilgateUserId: getCurrentOilgateUserId() || '',
        propertyId: state.propertyId || '',
        arrival: state.arrival || '',
        departure: state.departure || '',
        depositCents: Number(computeQuote()?.depositAmountCents || 0),
        isDepositOnly: Boolean(isDepositOnly),
        savedAt: new Date().toISOString()
      };
      window.sessionStorage?.setItem(OVR_LAST_BOOKING_KEY, JSON.stringify(ctx));
      return ctx;
    } catch { return null; }
  }

  function loadPendingBookingContext() {
    try {
      const raw = window.sessionStorage?.getItem(OVR_LAST_BOOKING_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  const shellEl = root.querySelector('.up-shell');
  const summaryAsideEl = root.querySelector('[data-up-stay-review]');
  const panelHeadEl = root.querySelector('.up-panel-head');
  const panelLeadEl = root.querySelector('.up-lead');

  function formatShortDateUtc(iso) {
    if (!iso) return '';
    const d = new Date(String(iso).length === 10 ? iso + 'T12:00:00Z' : iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function formatDepositStatusText(depositCents, depositStatus, depositReleasedAt) {
    const cents = Number.isFinite(Number(depositCents)) ? Number(depositCents) : 0;
    const s = String(depositStatus || (cents > 0 ? 'held' : 'none')).toLowerCase();
    if (cents <= 0 || s === 'none' || s === 'not_applicable') return '$0 (security deposit waived)';
    const amt = cents % 100 === 0 ? '$' + (cents / 100) : formatUsd(cents);
    if (s === 'released' || s === 'refunded_full') return amt + ' refundable deposit · Released' + (depositReleasedAt ? ' on ' + formatShortDateUtc(depositReleasedAt) : '');
    if (s === 'refunded_partial') return amt + ' refundable deposit · Partially released';
    if (s === 'inspection_pending') return amt + ' refundable deposit · Inspection pending';
    if (s === 'deducted' || s === 'retained') return amt + ' refundable deposit · Deducted';
    if (s === 'pending') return amt + ' refundable deposit · Pending';
    return amt + ' refundable deposit · Held (releases after checkout inspection)';
  }
  function formatStaySummaryData(model = {}) {
    const saved = loadPendingBookingContext() || {};
    const propId = model.propertyId || saved.propertyId || state.propertyId || '603326';
    const prop = PROPERTIES[propId] || PROPERTIES['603326'] || { name: 'Oakdale / Unit 1' };
    const arrival = model.arrival || saved.arrival || state.arrival || '';
    const departure = model.departure || saved.departure || state.departure || '';
    const guests = Number(model.guests || saved.guests || state.guests || 2);
    let q = null;
    try { q = computeQuote(); } catch {}
    let totalDisplay = model.totalDisplay || saved.totalDisplay || '';
    if (!totalDisplay) totalDisplay = q?.formatted?.total || '';
    const rawDep = model.depositCents ?? saved.depositCents ?? q?.depositAmountCents;
    const depositCents = Number.isFinite(Number(rawDep)) ? Number(rawDep) : 0;
    const depositStatus = model.depositStatus || saved.depositStatus || (depositCents > 0 ? 'held' : 'none');
    const depositReleasedAt = model.depositReleasedAt || saved.depositReleasedAt || null;
    return { propertyName: model.propertyName || prop.name || 'Oilgate Vacation Rentals', streetAddress: model.streetAddress || prop.streetAddress || '', arrival, departure, guests, totalDisplay, depositCents, depositStatus, depositReleasedAt, hasDates: Boolean(arrival && departure) };
  }

  function enterConfirmedView(isVerified) {
    if (shellEl) shellEl.classList.add('is-confirmed-view');
    if (summaryAsideEl) summaryAsideEl.hidden = true;
    if (panelHeadEl) panelHeadEl.hidden = true;
    if (panelLeadEl) panelLeadEl.hidden = true;
    if (form) form.hidden = true;
    if (returnStatusEl) returnStatusEl.hidden = true;
    const ht = document.querySelector('[data-checkout-hero-title]');
    const hl = document.querySelector('[data-checkout-hero-lead]');
    if (ht) ht.textContent = isVerified ? 'Booking confirmed — You’re all set!' : 'Booking confirmed';
    if (hl) hl.textContent = isVerified
      ? 'Photo ID verified · Check-in 3:00 PM · Door code activates 2:45 PM · Check-out 11:00 AM'
      : '1 quick step before check-in: Complete your 30-second photo ID check to activate your smart-lock door code.';
  }

  function renderStaySummaryBlock(stay, { showTotal = true, showStreetAddress = false } = {}) {
    if (!stay) return '';
    const datesLine = stay.hasDates ? escapeHtml(stay.arrival + ' → ' + stay.departure) : 'Confirmed stay dates';
    const guestsLine = escapeHtml(String(stay.guests) + (stay.guests === 1 ? ' guest' : ' guests'));
    const depAmt = stay.depositCents > 0 ? (stay.depositCents % 100 === 0 ? '$' + (stay.depositCents / 100) : formatUsd(stay.depositCents)) : '$0';
    const depNote = stay.depositCents > 0 ? '(includes ' + depAmt + ' refundable deposit)' : '(security deposit waived)';
    const totalLine = showTotal && stay.totalDisplay
      ? '<div><dt>Total paid</dt><dd>' + escapeHtml(stay.totalDisplay) + ' <span class="up-conf-sub">' + escapeHtml(depNote) + '</span></dd></div>' : '';
    const addrLine = showStreetAddress && stay.streetAddress
      ? '<div><dt>Property address</dt><dd data-up-verified-address><strong>' + escapeHtml(stay.streetAddress) + '</strong></dd></div>' : '';
    return '<div class="up-conf-stay" data-up-confirmed-stay><h4 class="up-conf-section-label">Stay summary</h4><dl class="up-conf-dl">' +
      '<div><dt>Home</dt><dd>' + escapeHtml(stay.propertyName) + '</dd></div>' +
      addrLine +
      '<div><dt>Dates</dt><dd>' + datesLine + '</dd></div>' +
      '<div><dt>Guests</dt><dd>' + guestsLine + '</dd></div>' + totalLine + '</dl></div>';
  }

  function renderCheckinGrid(stay = null) {
    const depLine = formatDepositStatusText(stay?.depositCents, stay?.depositStatus, stay?.depositReleasedAt);
    return '<div class="up-conf-checkin" data-up-checkin-card><h4 class="up-conf-section-label">Check-in &amp; stay details</h4><ul class="up-conf-facts">' +
      '<li><strong>Check-in:</strong> 3:00 PM</li>' +
      '<li><strong>Door code activates:</strong> 2:45 PM on check-in day</li>' +
      '<li><strong>Check-out:</strong> 11:00 AM</li>' +
      '<li><strong>Security deposit:</strong> <span data-up-deposit-status>' + escapeHtml(depLine) + '</span></li>' +
      '<li><strong>Included:</strong> Free parking &amp; Wi-Fi</li></ul></div>';
  }

  function renderDiditCard(model = {}) {
    if (!diditCardEl) return;
    const status = String(model.status || 'pending').toLowerCase();
    const alreadyVerified = Boolean(model.alreadyVerified);
    const isVerified = alreadyVerified || status === 'approved';
    const bookingRef = String(model.bookingRef || '').trim();
    const verificationUrl = String(model.verificationUrl || '').trim();
    const configured = model.configured !== false;
    const noteText = String(model.note || '').trim();
    const stay = formatStaySummaryData(model);

    enterConfirmedView(isVerified);
    diditCardEl.hidden = false;
    diditCardEl.dataset.confirmedState = isVerified ? 'verified' : (status === 'in_review' ? 'in_review' : 'pending');
    diditCardEl.className = isVerified ? 'up-didit-card up-confirmed-screen is-verified' : 'up-didit-card up-confirmed-screen is-pending';
    const refHtml = bookingRef ? '<span class="up-didit-ref">Ref: ' + escapeHtml(bookingRef) + '</span>' : '';

    if (isVerified) {
      const subCopy = alreadyVerified
        ? 'Photo ID already verified on your Oilgate ID &mdash; no extra check needed. Your smart-lock door code will activate automatically at 2:45 PM on check-in day.'
        : 'Your photo ID is verified and your stay is ready. Your smart-lock door code will activate automatically at 2:45 PM on check-in day.';
      diditCardEl.innerHTML =
        '<div class="up-didit-head"><span class="up-didit-confirmed is-verified">&#10003; Booking confirmed &middot; Photo ID Verified</span>' + refHtml + '</div>' +
        '<h2 class="up-conf-hero-title">You&#39;re all set!</h2>' +
        '<p class="up-didit-copy">' + subCopy + '</p>' + renderCheckinGrid(stay) +
        (model.showStaySummary !== false ? renderStaySummaryBlock(stay, { showTotal: Boolean(model.totalDisplay || loadPendingBookingContext()?.totalDisplay), showStreetAddress: true }) : '') +
        '<div class="up-conf-footer-links"><a class="up-didit-check-btn" href="../index.html">Back to Oilgate Vacation Rentals</a></div>';
      return;
    }

    const headHtml = '<div class="up-didit-head"><span class="up-didit-confirmed">&#10003; Booking confirmed</span>' + refHtml + '</div>';
    if (status === 'in_review') {
      diditCardEl.innerHTML = headHtml +
        '<div class="up-conf-action-box"><h3 class="up-didit-title">Photo ID submitted &mdash; quick review in progress</h3>' +
        '<p class="up-didit-copy">Thanks for completing your photo ID check! We will notify you by text and email as soon as your door code is ready for 2:45 PM activation on check-in day.</p>' +
        '<div class="up-didit-actions"><button type="button" class="up-didit-check-btn" data-up-didit-check>Refresh verification status</button></div></div>' +
        renderStaySummaryBlock(stay, { showStreetAddress: false }) + renderCheckinGrid(stay);
    } else {
      const bodyCopy = !configured
        ? 'Complete your 30-second photo ID check before check-in so your smart-lock door code activates at 2:45 PM. Check-in is at 3:00 PM; we will text and email your secure link shortly.'
        : 'Complete your 30-second photo ID check now to unlock your stay. Check-in is at 3:00 PM and your smart-lock door code activates at 2:45 PM on check-in day once your photo ID is verified. We also texted and emailed you this link so you can finish anytime before check-in.';
      const primaryBtn = verificationUrl
        ? '<a class="btn-reserve up-didit-btn" href="' + escapeHtml(verificationUrl) + '"' + (verificationUrl.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"') + '>Verify Photo ID Now &rarr;</a>' : '';
      diditCardEl.innerHTML = headHtml +
        '<div class="up-conf-action-box is-amber" data-up-didit-action-box>' +
        '<h3 class="up-didit-title">1 quick step before check-in: Verify your photo ID (30 sec)</h3>' +
        '<p class="up-didit-copy">' + bodyCopy + '</p>' +
        '<div class="up-didit-actions">' + primaryBtn + '<button type="button" class="up-didit-check-btn" data-up-didit-check>I&#39;ve completed ID verification</button></div>' +
        (noteText ? '<p class="up-didit-meta">' + escapeHtml(noteText) + '</p>' : '') +
        '</div>' + renderStaySummaryBlock(stay, { showStreetAddress: false }) + renderCheckinGrid(stay);
    }

    const checkBtn = diditCardEl.querySelector('[data-up-didit-check]');
    if (checkBtn) {
      checkBtn.addEventListener('click', () => {
        checkBtn.disabled = true; checkBtn.textContent = 'Checking status...';
        pollDiditStatus(bookingRef || state.activeBookingRef || '', { autoPoll: false, sessionId: model.sessionId || '', fallbackModel: model });
      });
    }
  }

  async function pollDiditStatus(bookingRef, { autoPoll = false, attempt = 0, sessionId = '', urlStatus = '', fallbackModel = {} } = {}) {
    const saved = loadPendingBookingContext() || {};
    const ref = String(bookingRef || saved.bookingRef || '').trim();
    const sid = String(sessionId || saved.diditSessionId || '').trim();
    const normUrlStatus = String(urlStatus || '').trim().toLowerCase();
    const guestPhone = fallbackModel.guestPhone || saved.guestPhone || state.guestPhone || '';
    if (normUrlStatus === 'approved') {
      renderDiditCard({ bookingRef: ref, sessionId: sid, guestPhone, status: 'approved', configured: true, showStaySummary: Boolean(saved.propertyId || ref) });
    }
    if (!ref && !sid) {
      if (normUrlStatus !== 'approved') {
        renderDiditCard({ bookingRef: '', guestPhone, status: normUrlStatus === 'in_review' ? 'in_review' : 'pending', configured: true, note: 'Returned from photo ID verification. If you just finished, your door code will activate at 2:45 PM on check-in day.' });
      }
      return;
    }
    try {
      const qs = new URLSearchParams();
      if (sid) qs.set('verificationSessionId', sid);
      if (ref) qs.set('bookingRef', ref);
      const res = await fetch(getDiditEndpoint() + '?' + qs.toString(), { method: 'GET', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      const rawDbStatus = String(data.status || '').toLowerCase();
      const effectiveStatus = (normUrlStatus === 'approved' || rawDbStatus === 'approved' || data.doorCodeEligible)
        ? 'approved' : (rawDbStatus || (normUrlStatus === 'in_review' ? 'in_review' : 'pending'));
      renderDiditCard({
        bookingRef: ref, sessionId: data.sessionId || sid, guestPhone, status: effectiveStatus,
        alreadyVerified: Boolean(data.alreadyVerified),
        verificationUrl: data.verificationUrl || saved.diditUrl || fallbackModel.verificationUrl || '',
        configured: effectiveStatus !== 'pending_setup', showStaySummary: Boolean(saved.propertyId || ref),
        note: (effectiveStatus === 'pending' || effectiveStatus === 'in_progress') ? 'Still awaiting verification confirmation. Tap "I’ve completed ID verification" once finished.' : ''
      });
      if (autoPoll && (effectiveStatus === 'pending' || effectiveStatus === 'in_progress') && attempt < 4) {
        window.setTimeout(() => pollDiditStatus(ref, { autoPoll: true, attempt: attempt + 1, sessionId: sid, urlStatus: normUrlStatus, fallbackModel }), 4000);
      }
    } catch {
      if (normUrlStatus !== 'approved') {
        renderDiditCard({ bookingRef: ref, sessionId: sid, guestPhone, status: fallbackModel.status || 'pending', verificationUrl: fallbackModel.verificationUrl || saved.diditUrl || '', configured: true, note: 'Could not refresh status right now. Your link is still active in your text & email.' });
      }
    }
  }

  async function triggerDiditVerification(bookingCtx = {}) {
    const saved = loadPendingBookingContext() || {};
    const bookingRef = String(bookingCtx.bookingRef || saved.bookingRef || state.activeBookingRef || '').trim();
    const guestName = String(bookingCtx.guestName || saved.guestName || state.guestName || '').trim();
    const guestEmail = String(bookingCtx.guestEmail || saved.guestEmail || state.guestEmail || '').trim();
    const guestPhone = String(bookingCtx.guestPhone || saved.guestPhone || state.guestPhone || '').trim();
    const oilgateUserId = String(bookingCtx.oilgateUserId || saved.oilgateUserId || getCurrentOilgateUserId() || '').trim();
    const baseReturn = (resolvedConfig.returnUrl || window.location.href.split('?')[0]).split('?')[0];
    const returnUrl = baseReturn + '?didit_return=1' + (bookingRef ? '&booking_ref=' + encodeURIComponent(bookingRef) : '');
    let totalDisplay = '';
    let liveDepositCents = 0;
    try {
      const liveQ = computeQuote();
      totalDisplay = liveQ?.formatted?.total || '';
      liveDepositCents = Number(liveQ?.depositAmountCents || 0);
    } catch {}
    const depositCents = Number(bookingCtx.depositCents ?? saved.depositCents ?? liveDepositCents ?? 0);
    renderDiditCard({ bookingRef, guestPhone, totalDisplay, depositCents, status: 'pending', configured: true, note: 'Preparing your secure 30-second photo ID link...' });
    try {
      const res = await fetch(getDiditEndpoint(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingRef, guestName, guestEmail, guestPhone, oilgateUserId: oilgateUserId || undefined, depositCents: depositCents > 0 ? depositCents : undefined, returnUrl })
      });
      const data = await res.json().catch(() => ({}));
      if (data.verificationUrl || data.sessionId) {
        try { window.sessionStorage?.setItem(OVR_LAST_BOOKING_KEY, JSON.stringify({ ...saved, bookingRef, guestName, guestEmail, guestPhone, oilgateUserId, totalDisplay, diditSessionId: data.sessionId || saved.diditSessionId || '', diditUrl: data.verificationUrl || saved.diditUrl || '' })); } catch {}
      }
      renderDiditCard({
        bookingRef, sessionId: data.sessionId || '', guestPhone, totalDisplay,
        status: data.status || 'pending', alreadyVerified: Boolean(data.alreadyVerified),
        verificationUrl: data.verificationUrl || '', configured: data.configured !== false,
        note: (data.smsStatus === 'sent' || data.smsStatus === 'dispatched') ? 'Verification link sent to your phone and email.' : ''
      });
    } catch {
      renderDiditCard({ bookingRef, guestPhone, totalDisplay, status: 'pending_setup', configured: false });
    }
  }
  const stripeArea = root.querySelector('[data-up-stripe-area]');
  const stripeSubmitRow = root.querySelector('[data-up-stripe-submit-row]');
  const previewBox = root.querySelector('[data-up-preview-box]');
  const previewBtn = root.querySelector('[data-up-preview-submit]');
  const payBtn = root.querySelector('[data-up-pay-btn]');
  const btnTotal = root.querySelector('[data-up-btn-total]');
  const methodGrid = root.querySelector('[data-up-method-grid]');
  const methodHintEl = root.querySelector('[data-up-method-hint]');
  const paymentSectionEl = root.querySelector('[data-up-payment-section]');
  const expressWrapEl = root.querySelector('[data-up-express-wrap]');
  const paymentMountEl = root.querySelector('#up-payment-element');
  const paypalSlotEl = root.querySelector('#up-paypal-venmo-slot');

  const todayIso = new Date().toISOString().slice(0, 10);
  if (arrivalInput) arrivalInput.min = todayIso;
  if (departureInput) departureInput.min = addDaysIso(todayIso, 1);

  const setFieldError = (inputEl, errId, text) => {
    const errEl = root.querySelector(`#${errId}`);
    if (!errEl) return;
    if (text) {
      inputEl?.setAttribute('aria-invalid', 'true');
      inputEl?.setAttribute('aria-describedby', errId);
      errEl.textContent = text;
      errEl.hidden = false;
    } else {
      inputEl?.removeAttribute('aria-invalid');
      inputEl?.removeAttribute('aria-describedby');
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  const setMethodHint = (text, isWarn = false) => {
    if (!methodHintEl) return;
    if (!text) {
      methodHintEl.textContent = '';
      methodHintEl.hidden = true;
      methodHintEl.classList.remove('is-warn');
      return;
    }
    methodHintEl.textContent = text;
    methodHintEl.hidden = false;
    methodHintEl.classList.toggle('is-warn', Boolean(isWarn));
  };

  const selectPaymentMethod = (method, { userInitiated = false } = {}) => {
    const normalized = method || 'card';
    state.selectedMethod = normalized;
    if (methodGrid) methodGrid.setAttribute('data-selected-method', normalized);
    if (paymentSectionEl) paymentSectionEl.setAttribute('data-selected-method', normalized);

    root.querySelectorAll('.up-method-btn').forEach(btn => {
      const active = btn.getAttribute('data-method') === normalized;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const isCard = normalized === 'card';
    const isExpressWallet = normalized === 'google-pay' || normalized === 'amazon-pay' || normalized === 'apple-pay';
    const isCashApp = normalized === 'cashapp';
    const isBank = normalized === 'bank';
    const isPaypalVenmo = normalized === 'paypal' || normalized === 'venmo';
    const label = METHOD_DISPLAY_NAMES[normalized] || normalized;

    if (expressWrapEl) expressWrapEl.classList.remove('is-highlighted');
    if (paypalSlotEl) paypalSlotEl.classList.remove('is-highlighted');
    if (paymentMountEl) paymentMountEl.classList.remove('is-highlighted', 'is-collapsed');
    root.querySelectorAll('[data-up-express-slot]').forEach(slot => { slot.hidden = true; });

    const canShowSaveCard = Boolean(typeof lastOgSignedIn !== 'undefined' && lastOgSignedIn);

    if (isCard) {
      if (paymentMountEl) paymentMountEl.hidden = false;
      if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = !canShowSaveCard;
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      setMethodHint('', false);
      if (userInitiated) { try { state.paymentElement?.focus?.(); } catch {} }
      return;
    }

    if (isExpressWallet) {
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = true;
      const targetSlot = root.querySelector(`[data-up-express-slot="${normalized}"]`);
      const isReady = Boolean(state.expressReady?.[normalized]);
      const isLoaded = Boolean(state.expressLoaded?.[normalized]);

      if (isReady && targetSlot && expressWrapEl) {
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        expressWrapEl.hidden = false;
        targetSlot.hidden = false;
        expressWrapEl.classList.add('is-highlighted');
        setMethodHint('', false);
      } else {
        if (paymentMountEl) paymentMountEl.hidden = false;
        if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
        if (expressWrapEl) expressWrapEl.hidden = true;
        if (!isLoaded && state.stripeReady) {
          setMethodHint('', false);
        } else {
          setMethodHint(`${label} is not available in this browser \u2014 complete checkout with Card below, or pick another wallet above.`, false);
        }
      }
      return;
    }

    if (isPaypalVenmo) {
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = true;
      const paypalBtnSlot = root.querySelector('[data-up-paypal-slot="paypal"]');
      const venmoBtnSlot = root.querySelector('[data-up-paypal-slot="venmo"]');
      if (paypalSlotEl) { paypalSlotEl.hidden = false; paypalSlotEl.classList.add('is-highlighted'); }

      if (normalized === 'venmo' && state.venmoDirectMounted) {
        if (paypalBtnSlot) paypalBtnSlot.hidden = true;
        if (venmoBtnSlot) venmoBtnSlot.hidden = false;
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        setMethodHint('', false);
      } else if (state.paypalMounted) {
        if (paypalBtnSlot) paypalBtnSlot.hidden = false;
        if (venmoBtnSlot) venmoBtnSlot.hidden = true;
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        if (normalized === 'venmo') {
          setMethodHint('Venmo checkout completes through PayPal below.', false);
        } else {
          setMethodHint('', false);
        }
      } else {
        if (paymentMountEl) paymentMountEl.hidden = false;
        if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
        setMethodHint('', false);
      }
      return;
    }

    if (isCashApp || isBank) {
      if (paymentMountEl) paymentMountEl.hidden = false;
      if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      setMethodHint('', false);
      return;
    }

    setMethodHint(`${label} selected.`, false);
  };

  if (methodGrid) {
    methodGrid.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.up-method-btn');
      if (!btn) return;
      const method = btn.getAttribute('data-method');
      if (method) selectPaymentMethod(method, { userInitiated: true });
    });
  }

  const syncFallbackLinks = () => {
    const href = buildLodgifyFallbackUrl({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests
    });
    root.querySelectorAll('[data-up-fallback-link]').forEach(a => {
      a.href = href;
    });
  };

  const renderQuote = () => {
    const quote = computeQuote();
    const prop = PROPERTIES[state.propertyId];
    if (prop) {
      const img = root.querySelector('[data-up-prop-img]');
      img.src = prop.image;
      img.alt = prop.name;
      root.querySelector('[data-up-prop-name]').textContent = prop.name;
      root.querySelector('[data-up-prop-meta]').textContent = prop.subtitle;
    }

    syncFallbackLinks();

    if (!quote.ok) {
      if (!isDepositOnly) {
        root.querySelector('[data-up-rate-label]').textContent = 'Select valid dates';
        root.querySelector('[data-up-subtotal]').textContent = '\u2014';
        root.querySelector('[data-up-tax]').textContent = '\u2014';
      }
      root.querySelector('[data-up-deposit]').textContent = '\u2014';
      root.querySelector('[data-up-total]').textContent = '\u2014';
      if (btnTotal) btnTotal.textContent = '';
      if (!isDepositOnly || state.lodgifyReservationId) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = quote.error;
      }
      return quote;
    }

    if (msgEl.classList.contains('is-error')) {
      msgEl.textContent = '';
      msgEl.className = 'up-form-msg';
    }

    if (!isDepositOnly) {
      root.querySelector('[data-up-rate-label]').textContent = `${quote.formatted.nightlyRate} \u00d7 ${quote.nights} ${quote.nights === 1 ? 'night' : 'nights'}`;
      root.querySelector('[data-up-subtotal]').textContent = quote.formatted.lodgingSubtotal;
      root.querySelector('[data-up-tax]').textContent = quote.formatted.estimatedTax;
    }

    const depositRow = root.querySelector('[data-up-deposit-row]');
    const depositLabel = root.querySelector('[data-up-deposit-label]');
    const depositCard = root.querySelector('[data-up-deposit-card]');
    const showDeposit = (quote.depositAmountCents || 0) > 0;
    if (depositRow) depositRow.hidden = !showDeposit;
    if (depositCard) depositCard.hidden = !showDeposit;
    if (depositLabel) depositLabel.textContent = formatDepositRowLabel(quote.depositRule);
    root.querySelector('[data-up-deposit]').textContent = quote.formatted.securityDeposit || '$0.00';
    if (depositCard && showDeposit) {
      depositCard.textContent = formatDepositPolicyNote(quote.depositAmountCents, quote.depositRule);
    }
    if (isDepositOnly && heroLeadEl && showDeposit) {
      const amtStr = quote.depositAmountCents % 100 === 0
        ? '

    const pointsRow = root.querySelector('[data-up-points-row]');
    const pointsLabel = root.querySelector('[data-up-points-label]');
    const pointsDiscountEl = root.querySelector('[data-up-points-discount]');
    let appliedDiscountCents = 0;
    let appliedPoints = 0;
    if (!isDepositOnly && state.redeemRewards && state.pointsBalance >= 2000) {
      const maxCentsFromPts = Math.floor((state.pointsBalance * 100) / 2000);
      const staySubtotalCents = Number(quote.stayTotalCents || 0);
      appliedDiscountCents = Math.min(staySubtotalCents, maxCentsFromPts);
      appliedPoints = Math.min(state.pointsBalance, Math.ceil((appliedDiscountCents * 2000) / 100));
    }
    state.pointsDiscountCents = appliedDiscountCents;
    state.redeemPoints = appliedPoints;
    if (pointsRow) pointsRow.hidden = appliedDiscountCents <= 0;
    if (pointsLabel && appliedPoints > 0) pointsLabel.textContent = `Oilgate ID Rewards (${appliedPoints.toLocaleString('en-US')} pts)`;
    if (pointsDiscountEl) pointsDiscountEl.textContent = `-${formatUsd(appliedDiscountCents)}`;

    const effectiveTotalCents = Math.max(0, Number(quote.totalCents || 0) - appliedDiscountCents);
    const effectiveTotalStr = formatUsd(effectiveTotalCents);
    root.querySelector('[data-up-total]').textContent = effectiveTotalStr;
    if (btnTotal) btnTotal.textContent = effectiveTotalStr;
    return { ...quote, pointsRedeemed: appliedPoints, pointsDiscountCents: appliedDiscountCents, totalCents: effectiveTotalCents, formatted: { ...quote.formatted, total: effectiveTotalStr } };
  };

  const validateGuestInputs = () => {
    if (reservationInput) {
      state.lodgifyReservationId = reservationInput.value.trim();
    }
    if (channelSelect) {
      state.channelSource = channelSelect.value;
    }
    state.guestName = nameInput.value.trim();
    state.guestEmail = emailInput.value.trim();
    state.guestPhone = phoneInput.value.trim();
    state.termsAccepted = termsInput.checked;

    let firstInvalid = null;

    if (departureInput) {
      state.departure = departureInput.value.trim();
      if (!state.departure) {
        setFieldError(departureInput, 'up-err-departure', 'Select your check-out date.');
        firstInvalid ||= departureInput;
      } else {
        setFieldError(departureInput, 'up-err-departure', '');
      }
    }

    if (isDepositOnly && reservationInput) {
      if (state.lodgifyReservationId.length < 2) {
        setFieldError(reservationInput, 'up-err-reservation', 'Enter your reservation confirmation ID.');
        firstInvalid ||= reservationInput;
      } else {
        setFieldError(reservationInput, 'up-err-reservation', '');
      }
    }

    if (state.guestName.length < 2) {
      setFieldError(nameInput, 'up-err-name', 'Enter the primary guest name.');
      firstInvalid ||= nameInput;
    } else {
      setFieldError(nameInput, 'up-err-name', '');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.guestEmail)) {
      setFieldError(emailInput, 'up-err-email', 'Enter a valid email address for receipt and refund confirmation.');
      firstInvalid ||= emailInput;
    } else {
      setFieldError(emailInput, 'up-err-email', '');
    }

    const phoneDigits = state.guestPhone.replace(/\D/g, '');
    if (phoneDigits.length < 10) {
      setFieldError(phoneInput, 'up-err-phone', 'Enter a valid 10-digit mobile phone number for check-in updates.');
      firstInvalid ||= phoneInput;
    } else {
      setFieldError(phoneInput, 'up-err-phone', '');
    }

    if (!state.termsAccepted) {
      setFieldError(termsInput, 'up-err-terms', 'Please confirm you are 18+ and accept the house rules.');
      firstInvalid ||= termsInput;
    } else {
      setFieldError(termsInput, 'up-err-terms', '');
    }

    if (firstInvalid) {
      firstInvalid.focus();
      return false;
    }
    return true;
  };

  const initializeStripeElements = async () => {
    if (!validation.readyForStripe) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    stripeArea.hidden = false;
    stripeSubmitRow.hidden = false;
    previewBox.hidden = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Preparing secure payment options\u2026';

    try {
      const StripeCtor = await loadExternalScript('https://js.stripe.com/v3/', 'stripe');
      const stripe = StripeCtor(resolvedConfig.stripePublishableKey);
      state.stripeInstance = stripe;

      const returnedClientSecret = urlParams.get('payment_intent_client_secret');
      if (returnedClientSecret) {
        const { paymentIntent } = await stripe.retrievePaymentIntent(returnedClientSecret);
        if (paymentIntent) {
          returnStatusEl.hidden = false;
          if (paymentIntent.status === 'succeeded') {
            returnStatusEl.className = 'up-status-banner is-success';
            returnStatusEl.textContent = isDepositOnly
              ? `Refundable security deposit received (${paymentIntent.id}). Check your email for confirmation.`
              : `Payment and refundable security deposit received (${paymentIntent.id}). Check your email for arrival details.`;
            const savedCtx = loadPendingBookingContext() || {};
            triggerDiditVerification({
              ...savedCtx,
              bookingRef: savedCtx.bookingRef || paymentIntent.id
            });
          } else if (paymentIntent.status === 'processing') {
            returnStatusEl.className = 'up-status-banner is-info';
            returnStatusEl.textContent = 'Your payment is processing. Confirmation will arrive by email shortly.';
          } else {
            returnStatusEl.className = 'up-status-banner is-error';
            returnStatusEl.textContent = 'Payment was not completed. Please choose a payment method and try again.';
          }
        }
      }

      const payload = buildPaymentIntentPayload({
        checkoutMode: state.checkoutMode,
        propertyId: state.propertyId,
        arrival: state.arrival,
        departure: state.departure,
        checkinDate: state.arrival,
        checkoutDate: state.departure,
        autoRefundDelayHours: state.autoRefundDelayHours,
        guests: state.guests,
        guestName: state.guestName || 'Guest Checkout',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        termsAccepted: state.termsAccepted,
        saveCard: state.saveCard,
        referralCode: state.referralCode,
        redeemPoints: state.redeemRewards ? state.redeemPoints : 0,
        depositAmountCents: quote.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource
      });

      let authToken = null;
      try { authToken = await window.OilgateAccount?.getToken?.(); } catch (_) {}
      const reqHeaders = { 'Content-Type': 'application/json' };
      if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;

      const response = await fetch(resolvedConfig.paymentIntentEndpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload)
      });

      const data = await response.json();
      if (!response.ok || !data.clientSecret) {
        throw new Error(data.error || 'Unable to initialize online payment.');
      }

      state.activeBookingRef = data.bookingRef || null;
      state.activeDepositRef = data.depositRef || null;
      const appearance = buildStripeAppearance(brandTokens || {});
      const elements = stripe.elements({
        clientSecret: data.clientSecret,
        appearance
      });
      state.elements = elements;

      const mountTargetedExpress = (targetWallet, mountSelector, readyKey) => {
        const mountEl = root.querySelector(mountSelector);
        if (!mountEl || !expressWrapEl) return;
        const opts = buildExpressCheckoutOptions({
          buttonType: isDepositOnly ? 'pay' : 'book',
          wallets: resolvedConfig.wallets,
          targetWallet
        });
        let walletElements = null;
        let expressEl = null;
        try {
          walletElements = stripe.elements({
            clientSecret: data.clientSecret,
            appearance
          });
          state.expressElements[targetWallet] = walletElements;
          expressEl = walletElements.create('expressCheckout', opts);
        } catch {
          state.expressLoaded[targetWallet] = true;
          state.expressReady[targetWallet] = false;
          return;
        }
        expressEl.on('ready', ({ availablePaymentMethods }) => {
          state.expressLoaded[targetWallet] = true;
          const avail = Boolean(availablePaymentMethods && availablePaymentMethods[readyKey]);
          state.expressReady[targetWallet] = avail;
          state.expressMethods = { ...(state.expressMethods || {}), [readyKey]: avail };
          if (avail) state.expressAvailable = true;
          selectPaymentMethod(state.selectedMethod || 'card');
        });
        expressEl.on('click', (event) => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before paying.';
            event?.reject?.();
            return;
          }
          msgEl.textContent = '';
          msgEl.className = 'up-form-msg';
          event?.resolve?.({
            emailRequired: true,
            phoneNumberRequired: true
          });
        });
        expressEl.on('confirm', async () => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before confirming.';
            return;
          }
          savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
          const { error } = await stripe.confirmPayment({
            elements: walletElements,
            confirmParams: {
              return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
              payment_method_data: {
                billing_details: {
                  name: state.guestName,
                  email: state.guestEmail,
                  phone: state.guestPhone
                }
              }
            }
          });
          if (error) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = error.message || 'Payment could not be completed.';
          }
        });
        expressEl.mount(mountEl);
      };

      if (validation.capabilities.expressCheckoutElement && expressWrapEl) {
        if (validation.capabilities.wallets.googlePay) mountTargetedExpress('google-pay', '#up-express-google-pay', 'googlePay');
        if (validation.capabilities.wallets.amazonPay) mountTargetedExpress('amazon-pay', '#up-express-amazon-pay', 'amazonPay');
        if (validation.capabilities.wallets.applePay && isApplePayBrowserSupported()) mountTargetedExpress('apple-pay', '#up-express-apple-pay', 'applePay');
      }

      const paymentEl = elements.create(
        'payment',
        buildPaymentElementOptions({
          brandName: resolvedConfig.brandName || 'Oilgate Vacation Rentals',
          wallets: resolvedConfig.wallets,
          defaultValues: {
            name: state.guestName,
            email: state.guestEmail,
            phone: state.guestPhone
          }
        })
      );
      state.paymentElement = paymentEl;
      paymentEl.mount(paymentMountEl);
      state.stripeReady = true;
      msgEl.textContent = '';
      selectPaymentMethod(state.selectedMethod || 'card');

      if (validation.capabilities.paypalSdkReady) {
        await mountPaypalVenmoButtons(quote);
      }
    } catch (err) {
      state.stripeReady = false;
      stripeArea.hidden = true;
      stripeSubmitRow.hidden = true;
      previewBox.hidden = false;
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Online checkout is temporarily unavailable. Use partner checkout below.');
    }
  };

  const mountPaypalVenmoButtons = async (quote) => {
    const slot = root.querySelector('#up-paypal-venmo-slot');
    if (!slot || !resolvedConfig?.paypalVenmo?.clientId) return;
    try {
      const sdkUrl = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(resolvedConfig.paypalVenmo.clientId)}&currency=USD&enable-funding=venmo`;
      const paypal = await loadExternalScript(sdkUrl, 'paypal');
      if (!paypal?.Buttons) return;
      slot.innerHTML = '<div id="up-paypal-btn-slot" data-up-paypal-slot="paypal"></div><div id="up-venmo-btn-slot" data-up-paypal-slot="venmo" hidden></div>';
      const sharedPaypalConfig = {
        style: { shape: 'rect', height: 46 },
        onClick: (_data, actions) => {
          if (!validateGuestInputs()) return actions.reject();
          return actions.resolve();
        },
        createOrder: (_data, actions) => {
          if (!validateGuestInputs()) return Promise.reject(new Error('Complete guest details first.'));
          const latestQuote = renderQuote();
          if (!latestQuote?.ok) return Promise.reject(new Error(latestQuote?.error || 'Invalid stay selection.'));
          return actions.order.create({
            purchase_units: [{
              description: isDepositOnly
                ? `Refundable security deposit - ${latestQuote.property.name} (${latestQuote.lodgifyReservationId})`
                : `${latestQuote.property.name} (${latestQuote.arrival} to ${latestQuote.departure})`,
              amount: { currency_code: 'USD', value: (latestQuote.totalCents / 100).toFixed(2) }
            }]
          });
        },
        onApprove: async (_data, actions) => {
          const details = await actions.order.capture();
          const orderId = details?.id || 'confirmed';
          returnStatusEl.hidden = false;
          returnStatusEl.className = 'up-status-banner is-success';
          returnStatusEl.textContent = isDepositOnly
            ? `Refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for confirmation.`
            : `Payment and refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for arrival details.`;
          msgEl.className = 'up-form-msg is-success';
          msgEl.textContent = 'Payment captured cleanly.';
          savePendingBookingContext(orderId);
          triggerDiditVerification({
            bookingRef: orderId,
            guestName: state.guestName,
            guestEmail: state.guestEmail,
            guestPhone: state.guestPhone,
            oilgateUserId: getCurrentOilgateUserId()
          });
          (diditCardEl || returnStatusEl).scrollIntoView({ behavior: 'smooth', block: 'center' });
        },
        onError: (err) => {
          msgEl.className = 'up-form-msg is-error';
          msgEl.textContent = sanitizeUserError(err, 'PayPal / Venmo checkout could not be completed. Please try again.');
        }
      };

      const paypalButtons = paypal.FUNDING?.PAYPAL
        ? paypal.Buttons({ ...sharedPaypalConfig, fundingSource: paypal.FUNDING.PAYPAL })
        : paypal.Buttons(sharedPaypalConfig);
      if (!paypalButtons.isEligible || paypalButtons.isEligible()) {
        await paypalButtons.render('#up-paypal-btn-slot');
        state.paypalMounted = true;
      }

      if (paypal.FUNDING?.VENMO) {
        try {
          const venmoButtons = paypal.Buttons({
            ...sharedPaypalConfig,
            fundingSource: paypal.FUNDING.VENMO
          });
          if (venmoButtons.isEligible && venmoButtons.isEligible()) {
            await venmoButtons.render('#up-venmo-btn-slot');
            state.venmoDirectMounted = true;
          }
        } catch {
          state.venmoDirectMounted = false;
        }
      }

      selectPaymentMethod(state.selectedMethod || 'card');
    } catch {
      // Keep Stripe Payment Element active without blocking checkout
    }
  };

  // Oilgate ID sign-in & pre-fill wiring
  const ogidStatusEl = root.querySelector('[data-up-ogid-status]');
  const ogidSigninBtn = root.querySelector('[data-up-ogid-signin]');
  const saveCardWrap = root.querySelector('[data-up-save-card-wrap]');
  const saveCardInput = root.querySelector('#up-save-card');

  if (ogidSigninBtn) {
    ogidSigninBtn.addEventListener('click', () => {
      window.OilgateAccount?.openAuthModal?.('signin');
    });
  }

  const GUEST_ACCOUNT_ENDPOINT = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account';
  const syncRewardsBox = () => {
    if (!rewardsBoxEl) return;
    const canRedeem = !isDepositOnly && lastOgSignedIn && state.pointsBalance >= 2000;
    rewardsBoxEl.hidden = !canRedeem;
    if (!canRedeem) {
      state.redeemRewards = false;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      return;
    }
    const dollarVal = formatUsd(Math.floor((state.pointsBalance * 100) / 2000));
    if (rewardsSubEl) {
      rewardsSubEl.textContent = `${state.pointsBalance.toLocaleString('en-US')} pts available (${dollarVal} value · 2,000 pts = $1, up to 100% of stay subtotal; refundable deposit stays separate).`;
    }
  };
  const fetchGuestRewardsBalance = async () => {
    try {
      const token = await window.OilgateAccount?.getToken?.();
      if (!token) { state.pointsBalance = 0; syncRewardsBox(); return; }
      const res = await fetch(GUEST_ACCOUNT_ENDPOINT, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      state.pointsBalance = Math.max(0, Math.floor(Number(data?.loyalty?.points_balance || 0)));
      syncRewardsBox();
      renderQuote();
    } catch (_) {}
  };

  let lastOgSignedIn = false;
  const applyOilgateAccountState = (acct, allowReinit = false) => {
    const signedIn = Boolean(acct?.signedIn);
    const prof = acct?.profile;
    if (signedIn) {
      if (ogidStatusEl) {
        const who = prof?.fullName || prof?.email || 'Oilgate ID';
        ogidStatusEl.textContent = `Signed in with Oilgate ID (${who}) \u2014 details pre-filled.`;
      }
      if (ogidSigninBtn) ogidSigninBtn.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = (state.selectedMethod || 'card') !== 'card';
      if (saveCardInput && !lastOgSignedIn) {
        saveCardInput.checked = true;
        state.saveCard = true;
      }
      if (prof?.fullName && !nameInput.value.trim()) {
        nameInput.value = prof.fullName;
        state.guestName = prof.fullName;
      }
      if (prof?.email && !emailInput.value.trim()) {
        emailInput.value = prof.email;
        state.guestEmail = prof.email;
      }
      if (prof?.phone && !phoneInput.value.trim()) {
        phoneInput.value = prof.phone;
        state.guestPhone = prof.phone;
      }
      fetchGuestRewardsBalance();
    } else {
      if (ogidStatusEl) ogidStatusEl.textContent = 'Have an Oilgate ID? Sign in to pre-fill details & save your card.';
      if (ogidSigninBtn) ogidSigninBtn.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = true;
      state.saveCard = false;
      state.pointsBalance = 0;
      state.redeemRewards = false;
      if (rewardsBoxEl) rewardsBoxEl.hidden = true;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      renderQuote();
    }
    const changedAuth = signedIn !== lastOgSignedIn;
    lastOgSignedIn = signedIn;
    if (allowReinit && changedAuth && validation.readyForStripe) {
      initializeStripeElements();
    }
  };

  if (saveCardInput) {
    saveCardInput.addEventListener('change', () => {
      state.saveCard = Boolean(saveCardInput.checked);
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (rewardsToggleInput) {
    rewardsToggleInput.addEventListener('change', () => {
      state.redeemRewards = Boolean(rewardsToggleInput.checked);
      renderQuote();
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (referralInput) {
    const syncReferral = (reinit = false) => {
      const cleaned = sanitizeRef(referralInput.value);
      if (referralInput.value !== cleaned) referralInput.value = cleaned;
      const changed = cleaned !== state.referralCode;
      state.referralCode = cleaned;
      try {
        if (cleaned) window.localStorage?.setItem(OVR_REFERRAL_KEY, cleaned);
        else window.localStorage?.removeItem(OVR_REFERRAL_KEY);
      } catch (_) {}
      if (referralHintEl) {
        referralHintEl.textContent = cleaned
          ? `Referral code ${cleaned} will be linked to your booking.`
          : 'Have a friend\u2019s Oilgate referral code? Enter it here.';
      }
      if (reinit && changed && validation.readyForStripe) {
        initializeStripeElements();
      }
    };
    referralInput.addEventListener('input', () => syncReferral(false));
    referralInput.addEventListener('change', () => syncReferral(true));
  }

  if (window.OilgateAccount?.getState) {
    applyOilgateAccountState(window.OilgateAccount.getState(), false);
  }
  window.addEventListener('og-account:changed', (ev) => {
    applyOilgateAccountState(ev.detail, true);
  });

  // Event wiring for live stay & deposit updates
  staySelect.addEventListener('change', () => {
    state.propertyId = staySelect.value;
    renderQuote();
  });

  if (arrivalInput) {
    arrivalInput.addEventListener('change', () => {
      if (arrivalInput.value) {
        state.arrival = arrivalInput.value;
        const nextIso = addDaysIso(state.arrival, 1);
        if (departureInput) {
          departureInput.min = nextIso;
          if (!departureInput.value || departureInput.value <= state.arrival) {
            state.departure = nextIso;
            departureInput.value = nextIso;
          }
        }
      }
      renderQuote();
    });
  }

  if (departureInput) {
    departureInput.addEventListener('change', () => {
      if (departureInput.value) state.departure = departureInput.value;
      renderQuote();
    });
  }

  if (guestsSelect) {
    guestsSelect.addEventListener('change', () => {
      state.guests = Number(guestsSelect.value) || 2;
      renderQuote();
    });
  }

  if (reservationInput) {
    reservationInput.addEventListener('input', () => {
      state.lodgifyReservationId = reservationInput.value.trim();
      renderQuote();
    });
  }

  if (channelSelect) {
    channelSelect.addEventListener('change', () => {
      state.channelSource = channelSelect.value;
      renderQuote();
    });
  }

  previewBtn.addEventListener('click', () => {
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    if (isDepositOnly) {
      const previewRef = `TEST-DEP-${state.propertyId}-${state.lodgifyReservationId}`;
      const channelName = CHANNEL_LABELS[state.channelSource] || state.channelSource;
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name} refundable security deposit (${quote.formatted.securityDeposit}) for reservation ${state.lodgifyReservationId} (${channelName}) by ${state.guestName}. No charge was made.`;
    } else {
      const previewRef = `TEST-${state.propertyId}-${state.arrival.replace(/-/g, '')}`;
      const depositPart = quote.depositAmountCents > 0
        ? `, includes ${quote.formatted.securityDeposit} refundable security deposit`
        : '';
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name}, ${quote.nights} nights (${quote.formatted.total}, $0 cleaning fee${depositPart}) for ${state.guestName}. No charge was made.`;
    }
    msgEl.className = 'up-form-msg is-success';
    msgEl.textContent = 'Test checkout flow validated cleanly. Use partner checkout when ready to place a live reservation.';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;
    if (!state.stripeReady || !state.stripeInstance || !state.elements) {
      previewBtn.click();
      return;
    }

    state.submitting = true;
    payBtn.disabled = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Confirming payment\u2026';

    savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
    try {
      const { error } = await state.stripeInstance.confirmPayment({
        elements: state.elements,
        confirmParams: {
          return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
          payment_method_data: {
            billing_details: {
              name: state.guestName,
              email: state.guestEmail,
              phone: state.guestPhone
            }
          }
        }
      });
      if (error) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = error.message || 'Check your payment details and try again.';
      }
    } catch (err) {
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Unable to process payment right now.');
    } finally {
      state.submitting = false;
      payBtn.disabled = false;
    }
  });

  renderQuote();
  selectPaymentMethod(state.selectedMethod || 'card');
  const previewConfirmed = String(urlParams.get('preview_confirmed') || '').trim().toLowerCase();
  const isDiditReturn = urlParams.get('didit_return') === '1';
  if (previewConfirmed === 'pending' || previewConfirmed === 'verified') {
    const q = computeQuote();
    renderDiditCard({
      bookingRef: urlParams.get('booking_ref') || 'OVR-PREVIEW-2026', guestPhone: '(330) 555-0199',
      propertyId: state.propertyId, arrival: state.arrival, departure: state.departure, guests: state.guests,
      totalDisplay: q?.formatted?.total || '$424.00', depositCents: q?.depositAmountCents ?? 10000,
      depositStatus: (q?.depositAmountCents ?? 10000) > 0 ? 'held' : 'none',
      status: previewConfirmed === 'verified' ? 'approved' : 'pending',
      verificationUrl: previewConfirmed === 'pending' ? '#verify-photo-id-preview' : '', configured: true, showStaySummary: true
    });
  } else if (isDiditReturn) {
    const returnRef = urlParams.get('booking_ref') || urlParams.get('bookingRef') || loadPendingBookingContext()?.bookingRef || '';
    const returnSessionId = urlParams.get('verificationSessionId') || urlParams.get('sessionId') || '';
    const returnStatus = urlParams.get('status') || '';
    pollDiditStatus(returnRef, { autoPoll: true, sessionId: returnSessionId, urlStatus: returnStatus });
  }
  if (validation.readyForStripe && !isDiditReturn && previewConfirmed !== 'pending' && previewConfirmed !== 'verified') {
    await initializeStripeElements();
  }

  return { state, validation, computeQuote };
}

// Auto-mount if page includes [data-universal-checkout]
const autoRoot = document.querySelector('[data-universal-checkout]');
if (autoRoot) {
  mountUniversalCheckout({ root: autoRoot });
}
 + (depositCents / 100) : formatUsd(depositCents))
    : '$100';
  const tier = depositRule?.tier;
  const ruleTag = tier === 'percent_25'
    ? ' (25% of stay total)'
    : tier === 'minimum_100'
      ? ' (25% of stay total, $100 minimum)'
      : '';
  return `Refundable ${amt} security deposit${ruleTag} is released after checkout inspection (bank posting times vary, typically up to 7 days).`;
}

function formatDepositRowLabel(depositRule) {
  if (depositRule?.tier === 'percent_25') return 'Refundable security deposit (25% of stay)';
  if (depositRule?.tier === 'minimum_100') return 'Refundable security deposit ($100 min)';
  return 'Refundable security deposit';
}

const CHANNEL_LABELS = Object.freeze({
  lodgify: 'Lodgify',
  airbnb: 'Airbnb',
  vrbo: 'Vrbo',
  booking_com: 'Booking.com'
});

const METHOD_DISPLAY_NAMES = Object.freeze({
  card: 'Card',
  'apple-pay': 'Apple Pay',
  'google-pay': 'Google Pay',
  'amazon-pay': 'Amazon Pay',
  cashapp: 'Cash App',
  bank: 'Bank / ACH',
  paypal: 'PayPal',
  venmo: 'Venmo'
});

function loadExternalScript(src, cacheRef) {
  if (cacheRef === 'stripe' && stripeScriptPromise) return stripeScriptPromise;
  if (cacheRef === 'paypal' && paypalScriptPromise) return paypalScriptPromise;

  const promise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (cacheRef === 'stripe' && window.Stripe) return resolve(window.Stripe);
      if (cacheRef === 'paypal' && window.paypal) return resolve(window.paypal);
      existing.addEventListener('load', () => resolve(cacheRef === 'stripe' ? window.Stripe : window.paypal), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Unable to load ${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve(cacheRef === 'stripe' ? window.Stripe : window.paypal);
    script.onerror = () => reject(new Error(`Unable to load ${src}`));
    document.head.appendChild(script);
  });

  if (cacheRef === 'stripe') stripeScriptPromise = promise;
  if (cacheRef === 'paypal') paypalScriptPromise = promise;
  return promise;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function addDaysIso(isoDate, days) {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function defaultDates() {
  const now = new Date();
  const inDt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 14));
  const outDt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 17));
  return {
    arrival: inDt.toISOString().slice(0, 10),
    departure: outDt.toISOString().slice(0, 10)
  };
}

function isApplePayBrowserSupported() {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.ApplePaySession === 'function' &&
      typeof window.ApplePaySession.canMakePayments === 'function' &&
      Boolean(window.ApplePaySession.canMakePayments())
    );
  } catch {
    return false;
  }
}

function renderMethodButtons(wallets) {
  const items = [];
  if (wallets.cards) {
    items.push({
      id: 'card',
      ariaLabel: 'Pay with Card (Visa, Mastercard, American Express)',
      svg:
        '<span class="up-method-card-label">Card</span>' +
        '<span class="up-method-card-marks" aria-hidden="true">' +
        '<svg class="up-brand-visa" viewBox="0 0 42 18" width="34" height="15" aria-hidden="true"><text x="21" y="14" text-anchor="middle" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="800" font-style="italic" font-size="14" letter-spacing="-0.5" fill="#1A1F71">VISA</text></svg>' +
        '<svg class="up-brand-mc" viewBox="0 0 30 18" width="24" height="15" aria-hidden="true"><circle cx="11" cy="9" r="6.5" fill="#EB001B"/><circle cx="19" cy="9" r="6.5" fill="#F79E1B"/><path d="M15 3.9a6.5 6.5 0 0 0 0 10.2 6.5 6.5 0 0 0 0-10.2z" fill="#FF5F00"/></svg>' +
        '<svg class="up-brand-amex" viewBox="0 0 36 18" width="28" height="15" aria-hidden="true"><rect width="36" height="18" rx="3" fill="#2E77BC"/><text x="18" y="12" text-anchor="middle" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="800" font-size="8" letter-spacing="0.25" fill="#FFFFFF">AMEX</text></svg>' +
        '</span>'
    });
  }
  if (wallets.applePay && isApplePayBrowserSupported()) {
    items.push({
      id: 'apple-pay',
      ariaLabel: 'Pay with Apple Pay',
      svg:
        '<svg class="up-brand-applepay" viewBox="0 0 56 24" width="56" height="24" aria-hidden="true">' +
        '<path fill="#000000" d="M13.3 12.6c0-1.9 1.6-2.9 1.7-2.9-.9-1.3-2.3-1.5-2.8-1.5-1.2-.1-2.3.7-2.9.7-.6 0-1.5-.7-2.5-.7-1.3 0-2.5.8-3.2 2-1.4 2.4-.4 5.9 1 7.8.6.9 1.4 2 2.4 1.9 1 0 1.4-.6 2.5-.6 1.2 0 1.5.6 2.6.6 1.1 0 1.7-.9 2.4-1.9.7-1.1 1-2.2 1.1-2.2-.1 0-2.3-.9-2.3-3.2zM11.4 6.9c.5-.7.9-1.6.8-2.5-.8 0-1.8.5-2.4 1.2-.5.6-.9 1.5-.8 2.4.9.1 1.8-.4 2.4-1.1z"/>' +
        '<text x="20.5" y="17.5" font-family="-apple-system,BlinkMacSystemFont,Inter,Helvetica,Arial,sans-serif" font-weight="600" font-size="14.5" letter-spacing="-0.3" fill="#000000">Pay</text>' +
        '</svg>'
    });
  }
  if (wallets.googlePay) {
    items.push({
      id: 'google-pay',
      ariaLabel: 'Pay with Google Pay',
      svg:
        '<svg class="up-brand-gpay" viewBox="0 0 58 24" width="58" height="24" aria-hidden="true">' +
        '<g transform="translate(2 2) scale(0.8333)">' +
        '<path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.5c-.2 1.3-1 2.4-2.1 3.1v2.6h3.4c2-1.8 3-4.5 3-7.6z"/>' +
        '<path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.6c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.7C4.5 19.8 8 22 12 22z"/>' +
        '<path fill="#FBBC05" d="M6.3 13.7c-.2-.6-.3-1.2-.3-1.7s.1-1.2.3-1.7V7.6H2.8C2.1 9 1.7 10.4 1.7 12s.4 3 1.1 4.4l3.5-2.7z"/>' +
        '<path fill="#EA4335" d="M12 6.1c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3.1 14.8 2 12 2 8 2 4.5 4.2 2.8 7.6l3.5 2.7C7.1 7.9 9.4 6.1 12 6.1z"/>' +
        '</g>' +
        '<text x="24.5" y="17.2" font-family="Inter,Roboto,Arial,sans-serif" font-weight="500" font-size="14" letter-spacing="-0.2" fill="#5F6368">Pay</text>' +
        '</svg>'
    });
  }
  if (wallets.amazonPay) {
    items.push({
      id: 'amazon-pay',
      ariaLabel: 'Pay with Amazon Pay',
      svg:
        '<svg class="up-brand-amazonpay" viewBox="0 0 88 24" width="84" height="24" aria-hidden="true">' +
        '<text x="3" y="15.5" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="700" font-size="12.5" letter-spacing="-0.3" fill="#232F3E">amazon</text>' +
        '<text x="53.5" y="15.5" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="500" font-size="12.5" letter-spacing="-0.2" fill="#232F3E">pay</text>' +
        '<path d="M5 18.8c12.5 4.2 27.5 4.2 40.5-.4" fill="none" stroke="#FF9900" stroke-width="2" stroke-linecap="round"/>' +
        '<path d="M43.2 17.2l4.2.5-1.9 3.7" fill="none" stroke="#FF9900" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
        '</svg>'
    });
  }
  if (wallets.cashAppPay) {
    items.push({
      id: 'cashapp',
      ariaLabel: 'Pay with Cash App',
      svg:
        '<svg class="up-brand-cashapp" viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">' +
        '<rect width="32" height="32" rx="7.5" fill="#00D632"/>' +
        '<path fill="#FFFFFF" d="M21.4 11.7l1.2-1.5c.2-.3.2-.7-.1-.9-.8-.6-1.8-1-2.9-1.2l.4-1.5c.1-.4-.1-.7-.5-.8l-1.5-.3c-.4-.1-.7.1-.8.5l-.4 1.5c-2.6.2-4.6 1.7-5 4-.4 2.2 1 3.7 3.6 4.6l1.3.4c1.4.4 2 .9 1.8 1.8-.2 1-1.2 1.5-2.7 1.4-1.3-.1-2.5-.6-3.4-1.4-.3-.2-.7-.2-.9.1l-1.2 1.5c-.2.3-.2.7.1.9 1 .9 2.3 1.5 3.8 1.7l-.4 1.5c-.1.4.1.7.5.8l1.5.3c.4.1.7-.1.8-.5l.4-1.5c2.9-.2 5-1.8 5.4-4.2.4-2.3-1-3.8-3.8-4.7l-1.2-.4c-1.3-.4-1.8-.9-1.7-1.6.2-.9 1.1-1.4 2.4-1.3 1.1.1 2 .5 2.7 1 .3.2.7.2.9-.1z"/>' +
        '</svg>'
    });
  }
  if (wallets.usBankAccount || wallets.bankTransfer) {
    items.push({
      id: 'bank',
      ariaLabel: 'Pay with Bank or ACH Direct Debit',
      svg:
        '<svg class="up-brand-bank" viewBox="0 0 64 24" width="60" height="24" aria-hidden="true">' +
        '<path fill="#012342" d="M12 4L3 8.5V10h18V8.5L12 4zm-7 7.5v6h2.2v-6H5zm4.1 0v6h2.2v-6H9.1zm4.1 0v6h2.2v-6h-2.2zm4.1 0v6H19.5v-6h-2.2zM3 19v1.8h18V19H3z"/>' +
        '<text x="25" y="16" font-family="Inter,Arial,sans-serif" font-weight="700" font-size="11.5" fill="#012342">Bank</text>' +
        '</svg>'
    });
  }
  if (wallets.paypal) {
    items.push({
      id: 'paypal',
      ariaLabel: 'Pay with PayPal',
      svg:
        '<svg class="up-brand-paypal" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
        '<path fill="#003087" d="M7.7 19.6H4.9c-.4 0-.7-.4-.6-.8L6.5 4.9c.1-.6.6-1.1 1.2-1.1h5.8c2.6 0 4.3 1.3 3.9 3.9-.5 3.1-2.5 4.7-5.5 4.7H9.6l-.9 6.3c-.1.5-.5.9-1 .9z"/>' +
        '<path fill="#0079C1" d="M10.4 20.5H8.1c-.4 0-.6-.3-.6-.7l1.7-10.7c.1-.5.5-.9 1-.9h4.6c2.2 0 3.7 1.1 3.3 3.4-.4 2.7-2.2 4.1-4.8 4.1h-2l-.7 4.1c-.1.4-.4.7-.8.7z"/>' +
        '<path fill="#001C64" d="M9.6 12.4h2.3c2.4 0 4.1-1.1 4.9-3.1-.4-.7-1.2-1.1-2.4-1.1H10.2c-.5 0-.9.4-1 .9l-.5 3.3h.9z"/>' +
        '</svg>'
    });
  }
  if (wallets.venmoReady) {
    items.push({
      id: 'venmo',
      ariaLabel: 'Pay with Venmo',
      svg:
        '<svg class="up-brand-venmo" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
        '<rect width="24" height="24" rx="5.5" fill="#008CFF"/>' +
        '<path fill="#FFFFFF" d="M16.9 6.2c.5.8.7 1.7.7 2.8 0 3.5-3 8-5.4 11.2H8.1L6.5 6.8l3.6-.3.9 7.6c.9-1.5 2.1-4 2.1-5.6 0-.9-.2-1.5-.4-2l4.2-.3z"/>' +
        '</svg>'
    });
  }
  return items
    .map(
      item =>
        `<button type="button" class="up-method-btn" data-method="${item.id}" aria-label="${item.ariaLabel}" aria-pressed="false">${item.svg}</button>`
    )
    .join('');
}

export async function mountUniversalCheckout({
  root,
  config = null,
  pricesData = null,
  initialSelection = null,
  brandTokens = null,
  quoteResolver = null
} = {}) {
  if (!root) throw new Error('Checkout container element is required.');

  const configUrl = root.getAttribute('data-config-url') || '../payments/payments-config.json';
  const pricesUrl = root.getAttribute('data-prices-url') || '../data/prices.json';

  const resolvedConfig =
    config ||
    (await fetch(configUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : {}))
      .catch(() => ({})));

  const resolvedPrices =
    pricesData ||
    (await fetch(pricesUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null));

  const validation = validatePaymentsConfig(resolvedConfig);
  const urlParams = new URLSearchParams(window.location.search);
  const urlMode = parseCheckoutUrlMode(window.location.search);
  const fallbackDates = defaultDates();

  const checkoutMode = initialSelection?.checkoutMode || urlMode.checkoutMode || 'stay_with_deposit';
  const isDepositOnly = checkoutMode === 'security_deposit_only';
  const includeDeposit =
    checkoutMode !== 'stay_only' && resolvedConfig?.securityDeposit?.enabled !== false;

  const configuredDepositCents = Number(resolvedConfig?.securityDeposit?.defaultAmountCents);
  const defaultDepositCents =
    Number.isInteger(configuredDepositCents) && configuredDepositCents > 0
      ? configuredDepositCents
      : DEFAULT_DEPOSIT_CENTS;

  const configuredDelayHours = Number(resolvedConfig?.securityDeposit?.autoRefundDelayHours);
  const autoRefundDelayHours =
    Number.isInteger(configuredDelayHours) && configuredDelayHours > 0
      ? configuredDelayHours
      : DEFAULT_AUTO_REFUND_DELAY_HOURS;

  const state = {
    checkoutMode,
    propertyId:
      urlMode.propertyId ||
      (PROPERTIES[initialSelection?.propertyId] ? initialSelection.propertyId : '603326'),
    arrival: urlMode.arrival || initialSelection?.arrival || fallbackDates.arrival,
    departure: urlMode.departure || initialSelection?.departure || fallbackDates.departure,
    guests: Number(urlMode.guests || initialSelection?.guests || 2),
    lodgifyReservationId: urlMode.lodgifyReservationId || initialSelection?.lodgifyReservationId || '',
    channelSource:
      urlMode.channelSource ||
      initialSelection?.channelSource ||
      (isDepositOnly ? 'lodgify' : 'direct'),
    depositAmountCents:
      urlMode.depositAmountCents ||
      initialSelection?.depositAmountCents ||
      defaultDepositCents,
    autoRefundDelayHours,
    guestName: '',
    guestEmail: '',
    guestPhone: '',
    termsAccepted: false,
    saveCard: false,
    referralCode: '',
    pointsBalance: 0,
    redeemRewards: false,
    redeemPoints: 0,
    pointsDiscountCents: 0,
    submitting: false,
    stripeReady: false,
    selectedMethod: 'card',
    expressAvailable: false,
    expressMethods: null,
    expressReady: { 'google-pay': false, 'amazon-pay': false, 'apple-pay': false },
    expressLoaded: { 'google-pay': false, 'amazon-pay': false, 'apple-pay': false },
    expressElements: {},
    paypalMounted: false,
    venmoDirectMounted: false,
    stripeInstance: null,
    elements: null,
    paymentElement: null,
    activeBookingRef: null,
    activeDepositRef: null
  };

  if (!Number.isInteger(state.guests) || state.guests < 1 || state.guests > 6) {
    state.guests = 2;
  }
  if (state.departure <= state.arrival) {
    state.departure = addDaysIso(state.arrival, 3);
  }

  const OVR_REFERRAL_KEY = 'ovr_referral_code';
  const sanitizeRef = (raw) => String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  try {
    const fromUrl = sanitizeRef(urlMode.referralCode || urlParams.get('ref') || urlParams.get('referral') || '');
    if (fromUrl) {
      state.referralCode = fromUrl;
      window.localStorage?.setItem(OVR_REFERRAL_KEY, fromUrl);
    } else {
      state.referralCode = sanitizeRef(window.localStorage?.getItem(OVR_REFERRAL_KEY) || '');
    }
  } catch (_) {
    state.referralCode = sanitizeRef(urlMode.referralCode || '');
  }

  const heroTitleEl = document.querySelector('[data-checkout-hero-title]');
  const heroLeadEl = document.querySelector('[data-checkout-hero-lead]');
  if (isDepositOnly) {
    if (heroTitleEl) heroTitleEl.textContent = 'Refundable security deposit';
    if (heroLeadEl) {
      heroLeadEl.textContent =
        'Refundable $100 security deposit released after checkout inspection \u00b7 No cleaning fees, ever';
    }
  }

  const computeQuote = () => {
    if (typeof quoteResolver === 'function') {
      return quoteResolver({ ...state, pricesData: resolvedPrices });
    }
    if (isDepositOnly) {
      return calculateDepositQuote({
        propertyId: state.propertyId,
        depositAmountCents: state.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource,
        arrival: state.arrival,
        departure: state.departure,
        autoRefundDelayHours: state.autoRefundDelayHours
      });
    }
    return calculateStayQuote({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests,
      pricesData: resolvedPrices,
      includeDeposit,
      depositAmountCents: state.depositAmountCents,
      autoRefundDelayHours: state.autoRefundDelayHours
    });
  };

  const propertyOptionsHtml = Object.values(PROPERTIES)
    .map(p => `<option value="${escapeHtml(p.id)}"${p.id === state.propertyId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`)
    .join('');

  const guestOptionsHtml = [1, 2, 3, 4, 5, 6]
    .map(n => `<option value="${n}"${n === state.guests ? ' selected' : ''}>${n} ${n === 1 ? 'guest' : 'guests'}</option>`)
    .join('');

  const channelOptionsHtml = Object.entries(CHANNEL_LABELS)
    .map(([val, label]) => `<option value="${escapeHtml(val)}"${val === state.channelSource ? ' selected' : ''}>${escapeHtml(label)}</option>`)
    .join('');

  const testBadgeHtml = validation.mode === 'test'
    ? '<span class="up-mode-pill is-test">Test Mode</span>'
    : '';

  const panelTitle = isDepositOnly
    ? 'Pay your refundable security deposit'
    : 'Complete your reservation';
  const panelLead = isDepositOnly
    ? DEPOSIT_POLICY_NOTE
    : 'Enter your details and choose how you would like to pay.';

  root.innerHTML = `
    <div class="up-shell">
      <div class="up-grid">
        <aside class="up-summary" data-up-stay-review aria-labelledby="up-summary-title">
          <div class="up-summary-card">
            <h2 id="up-summary-title" class="up-summary-heading">${isDepositOnly ? 'Deposit summary' : 'Review your stay'}</h2>
            <div class="up-stay-hero">
              <img data-up-prop-img src="../v4-preview/photos/u1/hero.webp" width="320" height="200" alt="Oakdale / Unit 1">
              <div>
                <strong data-up-prop-name>Oakdale / Unit 1</strong>
                <span data-up-prop-meta>3 Bedrooms &middot; 3 Beds &middot; 1 Bathroom &middot; Up to 6 guests</span>
              </div>
            </div>

            <div class="up-stay-controls">
              <div class="up-field">
                <label for="up-stay-select">Home</label>
                <select id="up-stay-select" name="stay">${propertyOptionsHtml}</select>
              </div>
              <div data-up-stay-dates-wrap>
                <div class="up-fields-two">
                  <div class="up-field">
                    <label for="up-arrival">Check in</label>
                    <input id="up-arrival" name="arrival" type="date" value="${escapeHtml(state.arrival)}">
                  </div>
                  <div class="up-field">
                    <label for="up-departure">Check out</label>
                    <input id="up-departure" name="departure" type="date" required value="${escapeHtml(state.departure)}">
                    <p class="up-field-error" id="up-err-departure" hidden></p>
                  </div>
                </div>
                <div class="up-field" data-up-guests-wrap ${isDepositOnly ? 'hidden' : ''}>
                  <label for="up-guests">Guests</label>
                  <select id="up-guests" name="guests">${guestOptionsHtml}</select>
                </div>
              </div>
            </div>

            <dl class="up-breakdown" data-up-breakdown>
              <div data-up-rate-row ${isDepositOnly ? 'hidden' : ''}><dt data-up-rate-label>3 nights</dt><dd data-up-subtotal>$0.00</dd></div>
              <div><dt>Cleaning fee</dt><dd class="up-free">$0.00</dd></div>
              <div data-up-tax-row ${isDepositOnly ? 'hidden' : ''}><dt>Estimated lodging &amp; local taxes</dt><dd data-up-tax>$0.00</dd></div>
              <div data-up-points-row hidden>
                <dt data-up-points-label>Oilgate ID Rewards</dt>
                <dd class="up-free" data-up-points-discount>-$0.00</dd>
              </div>
              <div data-up-deposit-row ${includeDeposit || isDepositOnly ? '' : 'hidden'}>
                <dt>Refundable security deposit</dt>
                <dd data-up-deposit>$100.00</dd>
              </div>
              <div class="up-total-row"><dt>Total due today (USD)</dt><dd data-up-total>$0.00</dd></div>
            </dl>

            <ul class="up-policy-bullets" data-up-policy-bullets>
              <li data-up-deposit-card ${includeDeposit || isDepositOnly ? '' : 'hidden'}>${DEPOSIT_POLICY_NOTE}</li>
              <li>Check-in 3:00 PM &middot; Check-out 11:00 AM &middot; Door code sent at 2:45 PM.</li>
              <li>Quick photo ID + selfie check required after booking before your door code activates (one-time for Oilgate ID guests).</li>
            </ul>
          </div>
        </aside>

        <section class="up-panel" aria-labelledby="up-checkout-title">
          <div class="up-panel-head">
            <h2 id="up-checkout-title" class="up-title">${escapeHtml(panelTitle)}</h2>
            ${testBadgeHtml}
          </div>
          <p class="up-lead">${escapeHtml(panelLead)}</p>

          <div class="up-status-banner" data-up-return-status hidden role="status" aria-live="polite"></div>
          <div class="up-didit-card" data-up-didit-card hidden role="region" aria-live="polite" aria-label="Booking confirmation and photo ID verification"></div>

          <form class="up-form" data-up-form novalidate>
            <div class="up-section" data-up-guest-section>
              <h3 class="up-section-title">1. Guest details</h3>
              <div class="up-ogid-bar" data-up-ogid-bar>
                <span data-up-ogid-status>Have an Oilgate ID? Sign in to pre-fill details &amp; save your card.</span>
                <button type="button" class="up-ogid-link" data-up-ogid-signin>Sign in with Oilgate ID</button>
              </div>
              ${
                isDepositOnly
                  ? `
              <div class="up-fields-two">
                <div class="up-field">
                  <label for="up-reservation-id">Reservation confirmation ID</label>
                  <input id="up-reservation-id" name="lodgifyReservationId" type="text" required value="${escapeHtml(state.lodgifyReservationId)}" placeholder="LDG-12345">
                  <p class="up-field-error" id="up-err-reservation" hidden></p>
                </div>
                <div class="up-field">
                  <label for="up-channel-source">Booking source</label>
                  <select id="up-channel-source" name="channelSource">${channelOptionsHtml}</select>
                </div>
              </div>
              `
                  : ''
              }
              <div class="up-fields-two">
                <div class="up-field">
                  <label for="up-guest-name">Full name</label>
                  <input id="up-guest-name" name="guestName" type="text" autocomplete="name" required placeholder="Alex Jordan">
                  <p class="up-field-error" id="up-err-name" hidden></p>
                </div>
                <div class="up-field">
                  <label for="up-guest-email">Email for receipt &amp; refund confirmation</label>
                  <input id="up-guest-email" name="guestEmail" type="email" autocomplete="email" required placeholder="alex@example.com">
                  <p class="up-field-error" id="up-err-email" hidden></p>
                </div>
              </div>
              <div class="up-field">
                <label for="up-guest-phone">Mobile phone (required for ID verification &amp; door code texts)</label>
                <input id="up-guest-phone" name="guestPhone" type="tel" autocomplete="tel" required placeholder="(330) 555-0142">
                <p class="up-field-error" id="up-err-phone" hidden></p>
              </div>
              <div class="up-field up-referral-field" data-up-referral-wrap ${isDepositOnly ? 'hidden' : ''}>
                <label for="up-referral-code">Referral code <span class="up-optional">(optional)</span></label>
                <input id="up-referral-code" name="referralCode" type="text" autocomplete="off" maxlength="32" placeholder="e.g. OG-FRIEND12" value="${escapeHtml(state.referralCode)}">
                <p class="up-field-hint" data-up-referral-hint>${state.referralCode ? 'Referral link applied automatically.' : 'Have a friend&#39;s Oilgate referral code? Enter it here.'}</p>
              </div>
              <div class="up-rewards-box" data-up-rewards-box hidden>
                <label class="up-checkbox up-rewards-toggle">
                  <input type="checkbox" id="up-redeem-rewards" name="redeemRewards">
                  <span>
                    <strong>Redeem Oilgate ID Rewards</strong>
                    <span class="up-rewards-sub" data-up-rewards-sub>2,000 pts = $1 &middot; up to 100% of stay subtotal (refundable deposit stays separate).</span>
                  </span>
                </label>
              </div>
            </div>

            <div class="up-section" id="up-payment-section" data-up-payment-section>
              <h3 class="up-section-title">2. Payment method</h3>

              <div class="up-method-grid" data-up-method-grid role="group" aria-label="Choose payment method">
                ${renderMethodButtons(validation.capabilities.wallets)}
              </div>
              <p class="up-method-hint" data-up-method-hint hidden role="status" aria-live="polite"></p>

              <div data-up-stripe-area hidden>
                <div class="up-express-wrap" data-up-express-wrap hidden>
                  <div class="up-express-slot" data-up-express-slot="google-pay" hidden><div id="up-express-google-pay"></div></div>
                  <div class="up-express-slot" data-up-express-slot="amazon-pay" hidden><div id="up-express-amazon-pay"></div></div>
                  <div class="up-express-slot" data-up-express-slot="apple-pay" hidden><div id="up-express-apple-pay"></div></div>
                </div>
                <div id="up-payment-element" class="up-payment-element"></div>
                <div id="up-paypal-venmo-slot" class="up-paypal-slot" hidden></div>
                <div class="up-save-card-row" data-up-save-card-wrap hidden>
                  <label class="up-checkbox">
                    <input type="checkbox" id="up-save-card" name="saveCard" checked>
                    <span>Save card for future stays (Oilgate ID)</span>
                  </label>
                </div>
              </div>

              <div class="up-preview-box" data-up-preview-box>
                <p class="up-preview-title">Test checkout mode</p>
                <p class="up-preview-copy">
                  ${
                    validation.errors.length
                      ? 'Online checkout paused due to configuration validation.'
                      : 'Interactive card and digital wallet test mode is active. No real charge can be made.'
                  }
                </p>
                <div class="up-preview-actions">
                  <button type="button" class="btn-reserve up-submit-btn" data-up-preview-submit>
                    Run test checkout
                  </button>
                  <a class="btn-ghost up-fallback-link" data-up-fallback-link href="${escapeHtml(buildLodgifyFallbackUrl(state))}" target="_blank" rel="noopener noreferrer">
                    Continue to partner checkout
                  </a>
                </div>
              </div>
            </div>

            <div class="up-terms-row">
              <label class="up-checkbox">
                <input type="checkbox" id="up-terms" name="termsAccepted" required>
                <span>I am at least 18 years old and agree to the Akron house rules (smoke-free, pet-free, quiet hours 10 PM &ndash; 10 AM), refundable security deposit terms, and post-booking photo ID check.</span>
              </label>
              <p class="up-field-error" id="up-err-terms" hidden></p>
            </div>

            <div class="up-form-msg" data-up-msg role="status" aria-live="polite"></div>

            <div class="up-submit-row" data-up-stripe-submit-row hidden>
              <button type="submit" class="btn-reserve up-submit-btn" data-up-pay-btn>
                Confirm &amp; Pay <span data-up-btn-total></span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  `;

  const form = root.querySelector('[data-up-form]');
  const staySelect = root.querySelector('#up-stay-select');
  const arrivalInput = root.querySelector('#up-arrival');
  const departureInput = root.querySelector('#up-departure');
  const guestsSelect = root.querySelector('#up-guests');
  const reservationInput = root.querySelector('#up-reservation-id');
  const channelSelect = root.querySelector('#up-channel-source');
  const nameInput = root.querySelector('#up-guest-name');
  const emailInput = root.querySelector('#up-guest-email');
  const phoneInput = root.querySelector('#up-guest-phone');
  const referralInput = root.querySelector('#up-referral-code');
  const referralHintEl = root.querySelector('[data-up-referral-hint]');
  const rewardsBoxEl = root.querySelector('[data-up-rewards-box]');
  const rewardsToggleInput = root.querySelector('#up-redeem-rewards');
  const rewardsSubEl = root.querySelector('[data-up-rewards-sub]');
  const termsInput = root.querySelector('#up-terms');
  const msgEl = root.querySelector('[data-up-msg]');
  const returnStatusEl = root.querySelector('[data-up-return-status]');
  const diditCardEl = root.querySelector('[data-up-didit-card]');
  const OVR_LAST_BOOKING_KEY = 'ovr_last_booking';

  function getDiditEndpoint() {
    return resolvedConfig.diditSessionEndpoint || 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/didit-create-session';
  }

  function getCurrentOilgateUserId() {
    try {
      const acc = window.OilgateAccount;
      return (acc?.getSession?.() || acc?.session)?.user?.id || acc?.user?.id || null;
    } catch { return null; }
  }

  function savePendingBookingContext(overrideRef) {
    try {
      const ctx = {
        bookingRef: overrideRef || state.activeBookingRef || state.activeDepositRef || '',
        guestName: state.guestName || '',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        oilgateUserId: getCurrentOilgateUserId() || '',
        propertyId: state.propertyId || '',
        arrival: state.arrival || '',
        departure: state.departure || '',
        isDepositOnly: Boolean(isDepositOnly),
        savedAt: new Date().toISOString()
      };
      window.sessionStorage?.setItem(OVR_LAST_BOOKING_KEY, JSON.stringify(ctx));
      return ctx;
    } catch { return null; }
  }

  function loadPendingBookingContext() {
    try {
      const raw = window.sessionStorage?.getItem(OVR_LAST_BOOKING_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  const shellEl = root.querySelector('.up-shell');
  const summaryAsideEl = root.querySelector('[data-up-stay-review]');
  const panelHeadEl = root.querySelector('.up-panel-head');
  const panelLeadEl = root.querySelector('.up-lead');

  function formatShortDateUtc(iso) {
    if (!iso) return '';
    const d = new Date(String(iso).length === 10 ? iso + 'T12:00:00Z' : iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function formatDepositStatusText(depositCents, depositStatus, depositReleasedAt) {
    const cents = Number.isFinite(Number(depositCents)) ? Number(depositCents) : 0;
    const s = String(depositStatus || (cents > 0 ? 'held' : 'none')).toLowerCase();
    if (cents <= 0 || s === 'none' || s === 'not_applicable') return '$0 (security deposit waived)';
    const amt = cents % 100 === 0 ? '$' + (cents / 100) : formatUsd(cents);
    if (s === 'released' || s === 'refunded_full') return amt + ' refundable deposit · Released' + (depositReleasedAt ? ' on ' + formatShortDateUtc(depositReleasedAt) : '');
    if (s === 'refunded_partial') return amt + ' refundable deposit · Partially released';
    if (s === 'inspection_pending') return amt + ' refundable deposit · Inspection pending';
    if (s === 'deducted' || s === 'retained') return amt + ' refundable deposit · Deducted';
    if (s === 'pending') return amt + ' refundable deposit · Pending';
    return amt + ' refundable deposit · Held (releases after checkout inspection)';
  }
  function formatStaySummaryData(model = {}) {
    const saved = loadPendingBookingContext() || {};
    const propId = model.propertyId || saved.propertyId || state.propertyId || '603326';
    const prop = PROPERTIES[propId] || PROPERTIES['603326'] || { name: 'Oakdale / Unit 1' };
    const arrival = model.arrival || saved.arrival || state.arrival || '';
    const departure = model.departure || saved.departure || state.departure || '';
    const guests = Number(model.guests || saved.guests || state.guests || 2);
    let q = null;
    try { q = computeQuote(); } catch {}
    let totalDisplay = model.totalDisplay || saved.totalDisplay || '';
    if (!totalDisplay) totalDisplay = q?.formatted?.total || '';
    const rawDep = model.depositCents ?? saved.depositCents ?? q?.depositAmountCents;
    const depositCents = Number.isFinite(Number(rawDep)) ? Number(rawDep) : 0;
    const depositStatus = model.depositStatus || saved.depositStatus || (depositCents > 0 ? 'held' : 'none');
    const depositReleasedAt = model.depositReleasedAt || saved.depositReleasedAt || null;
    return { propertyName: model.propertyName || prop.name || 'Oilgate Vacation Rentals', streetAddress: model.streetAddress || prop.streetAddress || '', arrival, departure, guests, totalDisplay, depositCents, depositStatus, depositReleasedAt, hasDates: Boolean(arrival && departure) };
  }

  function enterConfirmedView(isVerified) {
    if (shellEl) shellEl.classList.add('is-confirmed-view');
    if (summaryAsideEl) summaryAsideEl.hidden = true;
    if (panelHeadEl) panelHeadEl.hidden = true;
    if (panelLeadEl) panelLeadEl.hidden = true;
    if (form) form.hidden = true;
    if (returnStatusEl) returnStatusEl.hidden = true;
    const ht = document.querySelector('[data-checkout-hero-title]');
    const hl = document.querySelector('[data-checkout-hero-lead]');
    if (ht) ht.textContent = isVerified ? 'Booking confirmed — You’re all set!' : 'Booking confirmed';
    if (hl) hl.textContent = isVerified
      ? 'Photo ID verified · Check-in 3:00 PM · Door code activates 2:45 PM · Check-out 11:00 AM'
      : '1 quick step before check-in: Complete your 30-second photo ID check to activate your smart-lock door code.';
  }

  function renderStaySummaryBlock(stay, { showTotal = true, showStreetAddress = false } = {}) {
    if (!stay) return '';
    const datesLine = stay.hasDates ? escapeHtml(stay.arrival + ' → ' + stay.departure) : 'Confirmed stay dates';
    const guestsLine = escapeHtml(String(stay.guests) + (stay.guests === 1 ? ' guest' : ' guests'));
    const depAmt = stay.depositCents > 0 ? (stay.depositCents % 100 === 0 ? '$' + (stay.depositCents / 100) : formatUsd(stay.depositCents)) : '$0';
    const depNote = stay.depositCents > 0 ? '(includes ' + depAmt + ' refundable deposit)' : '(security deposit waived)';
    const totalLine = showTotal && stay.totalDisplay
      ? '<div><dt>Total paid</dt><dd>' + escapeHtml(stay.totalDisplay) + ' <span class="up-conf-sub">' + escapeHtml(depNote) + '</span></dd></div>' : '';
    const addrLine = showStreetAddress && stay.streetAddress
      ? '<div><dt>Property address</dt><dd data-up-verified-address><strong>' + escapeHtml(stay.streetAddress) + '</strong></dd></div>' : '';
    return '<div class="up-conf-stay" data-up-confirmed-stay><h4 class="up-conf-section-label">Stay summary</h4><dl class="up-conf-dl">' +
      '<div><dt>Home</dt><dd>' + escapeHtml(stay.propertyName) + '</dd></div>' +
      addrLine +
      '<div><dt>Dates</dt><dd>' + datesLine + '</dd></div>' +
      '<div><dt>Guests</dt><dd>' + guestsLine + '</dd></div>' + totalLine + '</dl></div>';
  }

  function renderCheckinGrid(stay = null) {
    const depLine = formatDepositStatusText(stay?.depositCents, stay?.depositStatus, stay?.depositReleasedAt);
    return '<div class="up-conf-checkin" data-up-checkin-card><h4 class="up-conf-section-label">Check-in &amp; stay details</h4><ul class="up-conf-facts">' +
      '<li><strong>Check-in:</strong> 3:00 PM</li>' +
      '<li><strong>Door code activates:</strong> 2:45 PM on check-in day</li>' +
      '<li><strong>Check-out:</strong> 11:00 AM</li>' +
      '<li><strong>Security deposit:</strong> <span data-up-deposit-status>' + escapeHtml(depLine) + '</span></li>' +
      '<li><strong>Included:</strong> Free parking &amp; Wi-Fi</li></ul></div>';
  }

  function renderDiditCard(model = {}) {
    if (!diditCardEl) return;
    const status = String(model.status || 'pending').toLowerCase();
    const alreadyVerified = Boolean(model.alreadyVerified);
    const isVerified = alreadyVerified || status === 'approved';
    const bookingRef = String(model.bookingRef || '').trim();
    const verificationUrl = String(model.verificationUrl || '').trim();
    const configured = model.configured !== false;
    const noteText = String(model.note || '').trim();
    const stay = formatStaySummaryData(model);

    enterConfirmedView(isVerified);
    diditCardEl.hidden = false;
    diditCardEl.dataset.confirmedState = isVerified ? 'verified' : (status === 'in_review' ? 'in_review' : 'pending');
    diditCardEl.className = isVerified ? 'up-didit-card up-confirmed-screen is-verified' : 'up-didit-card up-confirmed-screen is-pending';
    const refHtml = bookingRef ? '<span class="up-didit-ref">Ref: ' + escapeHtml(bookingRef) + '</span>' : '';

    if (isVerified) {
      const subCopy = alreadyVerified
        ? 'Photo ID already verified on your Oilgate ID &mdash; no extra check needed. Your smart-lock door code will activate automatically at 2:45 PM on check-in day.'
        : 'Your photo ID is verified and your stay is ready. Your smart-lock door code will activate automatically at 2:45 PM on check-in day.';
      diditCardEl.innerHTML =
        '<div class="up-didit-head"><span class="up-didit-confirmed is-verified">&#10003; Booking confirmed &middot; Photo ID Verified</span>' + refHtml + '</div>' +
        '<h2 class="up-conf-hero-title">You&#39;re all set!</h2>' +
        '<p class="up-didit-copy">' + subCopy + '</p>' + renderCheckinGrid(stay) +
        (model.showStaySummary !== false ? renderStaySummaryBlock(stay, { showTotal: Boolean(model.totalDisplay || loadPendingBookingContext()?.totalDisplay), showStreetAddress: true }) : '') +
        '<div class="up-conf-footer-links"><a class="up-didit-check-btn" href="../index.html">Back to Oilgate Vacation Rentals</a></div>';
      return;
    }

    const headHtml = '<div class="up-didit-head"><span class="up-didit-confirmed">&#10003; Booking confirmed</span>' + refHtml + '</div>';
    if (status === 'in_review') {
      diditCardEl.innerHTML = headHtml +
        '<div class="up-conf-action-box"><h3 class="up-didit-title">Photo ID submitted &mdash; quick review in progress</h3>' +
        '<p class="up-didit-copy">Thanks for completing your photo ID check! We will notify you by text and email as soon as your door code is ready for 2:45 PM activation on check-in day.</p>' +
        '<div class="up-didit-actions"><button type="button" class="up-didit-check-btn" data-up-didit-check>Refresh verification status</button></div></div>' +
        renderStaySummaryBlock(stay, { showStreetAddress: false }) + renderCheckinGrid(stay);
    } else {
      const bodyCopy = !configured
        ? 'Complete your 30-second photo ID check before check-in so your smart-lock door code activates at 2:45 PM. Check-in is at 3:00 PM; we will text and email your secure link shortly.'
        : 'Complete your 30-second photo ID check now to unlock your stay. Check-in is at 3:00 PM and your smart-lock door code activates at 2:45 PM on check-in day once your photo ID is verified. We also texted and emailed you this link so you can finish anytime before check-in.';
      const primaryBtn = verificationUrl
        ? '<a class="btn-reserve up-didit-btn" href="' + escapeHtml(verificationUrl) + '"' + (verificationUrl.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"') + '>Verify Photo ID Now &rarr;</a>' : '';
      diditCardEl.innerHTML = headHtml +
        '<div class="up-conf-action-box is-amber" data-up-didit-action-box>' +
        '<h3 class="up-didit-title">1 quick step before check-in: Verify your photo ID (30 sec)</h3>' +
        '<p class="up-didit-copy">' + bodyCopy + '</p>' +
        '<div class="up-didit-actions">' + primaryBtn + '<button type="button" class="up-didit-check-btn" data-up-didit-check>I&#39;ve completed ID verification</button></div>' +
        (noteText ? '<p class="up-didit-meta">' + escapeHtml(noteText) + '</p>' : '') +
        '</div>' + renderStaySummaryBlock(stay, { showStreetAddress: false }) + renderCheckinGrid(stay);
    }

    const checkBtn = diditCardEl.querySelector('[data-up-didit-check]');
    if (checkBtn) {
      checkBtn.addEventListener('click', () => {
        checkBtn.disabled = true; checkBtn.textContent = 'Checking status...';
        pollDiditStatus(bookingRef || state.activeBookingRef || '', { autoPoll: false, sessionId: model.sessionId || '', fallbackModel: model });
      });
    }
  }

  async function pollDiditStatus(bookingRef, { autoPoll = false, attempt = 0, sessionId = '', urlStatus = '', fallbackModel = {} } = {}) {
    const saved = loadPendingBookingContext() || {};
    const ref = String(bookingRef || saved.bookingRef || '').trim();
    const sid = String(sessionId || saved.diditSessionId || '').trim();
    const normUrlStatus = String(urlStatus || '').trim().toLowerCase();
    const guestPhone = fallbackModel.guestPhone || saved.guestPhone || state.guestPhone || '';
    if (normUrlStatus === 'approved') {
      renderDiditCard({ bookingRef: ref, sessionId: sid, guestPhone, status: 'approved', configured: true, showStaySummary: Boolean(saved.propertyId || ref) });
    }
    if (!ref && !sid) {
      if (normUrlStatus !== 'approved') {
        renderDiditCard({ bookingRef: '', guestPhone, status: normUrlStatus === 'in_review' ? 'in_review' : 'pending', configured: true, note: 'Returned from photo ID verification. If you just finished, your door code will activate at 2:45 PM on check-in day.' });
      }
      return;
    }
    try {
      const qs = new URLSearchParams();
      if (sid) qs.set('verificationSessionId', sid);
      if (ref) qs.set('bookingRef', ref);
      const res = await fetch(getDiditEndpoint() + '?' + qs.toString(), { method: 'GET', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      const rawDbStatus = String(data.status || '').toLowerCase();
      const effectiveStatus = (normUrlStatus === 'approved' || rawDbStatus === 'approved' || data.doorCodeEligible)
        ? 'approved' : (rawDbStatus || (normUrlStatus === 'in_review' ? 'in_review' : 'pending'));
      renderDiditCard({
        bookingRef: ref, sessionId: data.sessionId || sid, guestPhone, status: effectiveStatus,
        alreadyVerified: Boolean(data.alreadyVerified),
        verificationUrl: data.verificationUrl || saved.diditUrl || fallbackModel.verificationUrl || '',
        configured: effectiveStatus !== 'pending_setup', showStaySummary: Boolean(saved.propertyId || ref),
        note: (effectiveStatus === 'pending' || effectiveStatus === 'in_progress') ? 'Still awaiting verification confirmation. Tap "I’ve completed ID verification" once finished.' : ''
      });
      if (autoPoll && (effectiveStatus === 'pending' || effectiveStatus === 'in_progress') && attempt < 4) {
        window.setTimeout(() => pollDiditStatus(ref, { autoPoll: true, attempt: attempt + 1, sessionId: sid, urlStatus: normUrlStatus, fallbackModel }), 4000);
      }
    } catch {
      if (normUrlStatus !== 'approved') {
        renderDiditCard({ bookingRef: ref, sessionId: sid, guestPhone, status: fallbackModel.status || 'pending', verificationUrl: fallbackModel.verificationUrl || saved.diditUrl || '', configured: true, note: 'Could not refresh status right now. Your link is still active in your text & email.' });
      }
    }
  }

  async function triggerDiditVerification(bookingCtx = {}) {
    const saved = loadPendingBookingContext() || {};
    const bookingRef = String(bookingCtx.bookingRef || saved.bookingRef || state.activeBookingRef || '').trim();
    const guestName = String(bookingCtx.guestName || saved.guestName || state.guestName || '').trim();
    const guestEmail = String(bookingCtx.guestEmail || saved.guestEmail || state.guestEmail || '').trim();
    const guestPhone = String(bookingCtx.guestPhone || saved.guestPhone || state.guestPhone || '').trim();
    const oilgateUserId = String(bookingCtx.oilgateUserId || saved.oilgateUserId || getCurrentOilgateUserId() || '').trim();
    const baseReturn = (resolvedConfig.returnUrl || window.location.href.split('?')[0]).split('?')[0];
    const returnUrl = baseReturn + '?didit_return=1' + (bookingRef ? '&booking_ref=' + encodeURIComponent(bookingRef) : '');
    let totalDisplay = '';
    try { totalDisplay = computeQuote()?.formatted?.total || ''; } catch {}
    renderDiditCard({ bookingRef, guestPhone, totalDisplay, status: 'pending', configured: true, note: 'Preparing your secure 30-second photo ID link...' });
    try {
      const res = await fetch(getDiditEndpoint(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingRef, guestName, guestEmail, guestPhone, oilgateUserId: oilgateUserId || undefined, returnUrl })
      });
      const data = await res.json().catch(() => ({}));
      if (data.verificationUrl || data.sessionId) {
        try { window.sessionStorage?.setItem(OVR_LAST_BOOKING_KEY, JSON.stringify({ ...saved, bookingRef, guestName, guestEmail, guestPhone, oilgateUserId, totalDisplay, diditSessionId: data.sessionId || saved.diditSessionId || '', diditUrl: data.verificationUrl || saved.diditUrl || '' })); } catch {}
      }
      renderDiditCard({
        bookingRef, sessionId: data.sessionId || '', guestPhone, totalDisplay,
        status: data.status || 'pending', alreadyVerified: Boolean(data.alreadyVerified),
        verificationUrl: data.verificationUrl || '', configured: data.configured !== false,
        note: (data.smsStatus === 'sent' || data.smsStatus === 'dispatched') ? 'Verification link sent to your phone and email.' : ''
      });
    } catch {
      renderDiditCard({ bookingRef, guestPhone, totalDisplay, status: 'pending_setup', configured: false });
    }
  }
  const stripeArea = root.querySelector('[data-up-stripe-area]');
  const stripeSubmitRow = root.querySelector('[data-up-stripe-submit-row]');
  const previewBox = root.querySelector('[data-up-preview-box]');
  const previewBtn = root.querySelector('[data-up-preview-submit]');
  const payBtn = root.querySelector('[data-up-pay-btn]');
  const btnTotal = root.querySelector('[data-up-btn-total]');
  const methodGrid = root.querySelector('[data-up-method-grid]');
  const methodHintEl = root.querySelector('[data-up-method-hint]');
  const paymentSectionEl = root.querySelector('[data-up-payment-section]');
  const expressWrapEl = root.querySelector('[data-up-express-wrap]');
  const paymentMountEl = root.querySelector('#up-payment-element');
  const paypalSlotEl = root.querySelector('#up-paypal-venmo-slot');

  const todayIso = new Date().toISOString().slice(0, 10);
  if (arrivalInput) arrivalInput.min = todayIso;
  if (departureInput) departureInput.min = addDaysIso(todayIso, 1);

  const setFieldError = (inputEl, errId, text) => {
    const errEl = root.querySelector(`#${errId}`);
    if (!errEl) return;
    if (text) {
      inputEl?.setAttribute('aria-invalid', 'true');
      inputEl?.setAttribute('aria-describedby', errId);
      errEl.textContent = text;
      errEl.hidden = false;
    } else {
      inputEl?.removeAttribute('aria-invalid');
      inputEl?.removeAttribute('aria-describedby');
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  const setMethodHint = (text, isWarn = false) => {
    if (!methodHintEl) return;
    if (!text) {
      methodHintEl.textContent = '';
      methodHintEl.hidden = true;
      methodHintEl.classList.remove('is-warn');
      return;
    }
    methodHintEl.textContent = text;
    methodHintEl.hidden = false;
    methodHintEl.classList.toggle('is-warn', Boolean(isWarn));
  };

  const selectPaymentMethod = (method, { userInitiated = false } = {}) => {
    const normalized = method || 'card';
    state.selectedMethod = normalized;
    if (methodGrid) methodGrid.setAttribute('data-selected-method', normalized);
    if (paymentSectionEl) paymentSectionEl.setAttribute('data-selected-method', normalized);

    root.querySelectorAll('.up-method-btn').forEach(btn => {
      const active = btn.getAttribute('data-method') === normalized;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const isCard = normalized === 'card';
    const isExpressWallet = normalized === 'google-pay' || normalized === 'amazon-pay' || normalized === 'apple-pay';
    const isCashApp = normalized === 'cashapp';
    const isBank = normalized === 'bank';
    const isPaypalVenmo = normalized === 'paypal' || normalized === 'venmo';
    const label = METHOD_DISPLAY_NAMES[normalized] || normalized;

    if (expressWrapEl) expressWrapEl.classList.remove('is-highlighted');
    if (paypalSlotEl) paypalSlotEl.classList.remove('is-highlighted');
    if (paymentMountEl) paymentMountEl.classList.remove('is-highlighted', 'is-collapsed');
    root.querySelectorAll('[data-up-express-slot]').forEach(slot => { slot.hidden = true; });

    const canShowSaveCard = Boolean(typeof lastOgSignedIn !== 'undefined' && lastOgSignedIn);

    if (isCard) {
      if (paymentMountEl) paymentMountEl.hidden = false;
      if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = !canShowSaveCard;
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      setMethodHint('', false);
      if (userInitiated) { try { state.paymentElement?.focus?.(); } catch {} }
      return;
    }

    if (isExpressWallet) {
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = true;
      const targetSlot = root.querySelector(`[data-up-express-slot="${normalized}"]`);
      const isReady = Boolean(state.expressReady?.[normalized]);
      const isLoaded = Boolean(state.expressLoaded?.[normalized]);

      if (isReady && targetSlot && expressWrapEl) {
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        expressWrapEl.hidden = false;
        targetSlot.hidden = false;
        expressWrapEl.classList.add('is-highlighted');
        setMethodHint('', false);
      } else {
        if (paymentMountEl) paymentMountEl.hidden = false;
        if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
        if (expressWrapEl) expressWrapEl.hidden = true;
        if (!isLoaded && state.stripeReady) {
          setMethodHint('', false);
        } else {
          setMethodHint(`${label} is not available in this browser \u2014 complete checkout with Card below, or pick another wallet above.`, false);
        }
      }
      return;
    }

    if (isPaypalVenmo) {
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = true;
      const paypalBtnSlot = root.querySelector('[data-up-paypal-slot="paypal"]');
      const venmoBtnSlot = root.querySelector('[data-up-paypal-slot="venmo"]');
      if (paypalSlotEl) { paypalSlotEl.hidden = false; paypalSlotEl.classList.add('is-highlighted'); }

      if (normalized === 'venmo' && state.venmoDirectMounted) {
        if (paypalBtnSlot) paypalBtnSlot.hidden = true;
        if (venmoBtnSlot) venmoBtnSlot.hidden = false;
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        setMethodHint('', false);
      } else if (state.paypalMounted) {
        if (paypalBtnSlot) paypalBtnSlot.hidden = false;
        if (venmoBtnSlot) venmoBtnSlot.hidden = true;
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        if (normalized === 'venmo') {
          setMethodHint('Venmo checkout completes through PayPal below.', false);
        } else {
          setMethodHint('', false);
        }
      } else {
        if (paymentMountEl) paymentMountEl.hidden = false;
        if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
        setMethodHint('', false);
      }
      return;
    }

    if (isCashApp || isBank) {
      if (paymentMountEl) paymentMountEl.hidden = false;
      if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      setMethodHint('', false);
      return;
    }

    setMethodHint(`${label} selected.`, false);
  };

  if (methodGrid) {
    methodGrid.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.up-method-btn');
      if (!btn) return;
      const method = btn.getAttribute('data-method');
      if (method) selectPaymentMethod(method, { userInitiated: true });
    });
  }

  const syncFallbackLinks = () => {
    const href = buildLodgifyFallbackUrl({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests
    });
    root.querySelectorAll('[data-up-fallback-link]').forEach(a => {
      a.href = href;
    });
  };

  const renderQuote = () => {
    const quote = computeQuote();
    const prop = PROPERTIES[state.propertyId];
    if (prop) {
      const img = root.querySelector('[data-up-prop-img]');
      img.src = prop.image;
      img.alt = prop.name;
      root.querySelector('[data-up-prop-name]').textContent = prop.name;
      root.querySelector('[data-up-prop-meta]').textContent = prop.subtitle;
    }

    syncFallbackLinks();

    if (!quote.ok) {
      if (!isDepositOnly) {
        root.querySelector('[data-up-rate-label]').textContent = 'Select valid dates';
        root.querySelector('[data-up-subtotal]').textContent = '\u2014';
        root.querySelector('[data-up-tax]').textContent = '\u2014';
      }
      root.querySelector('[data-up-deposit]').textContent = '\u2014';
      root.querySelector('[data-up-total]').textContent = '\u2014';
      if (btnTotal) btnTotal.textContent = '';
      if (!isDepositOnly || state.lodgifyReservationId) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = quote.error;
      }
      return quote;
    }

    if (msgEl.classList.contains('is-error')) {
      msgEl.textContent = '';
      msgEl.className = 'up-form-msg';
    }

    if (!isDepositOnly) {
      root.querySelector('[data-up-rate-label]').textContent = `${quote.formatted.nightlyRate} \u00d7 ${quote.nights} ${quote.nights === 1 ? 'night' : 'nights'}`;
      root.querySelector('[data-up-subtotal]').textContent = quote.formatted.lodgingSubtotal;
      root.querySelector('[data-up-tax]').textContent = quote.formatted.estimatedTax;
    }

    const depositRow = root.querySelector('[data-up-deposit-row]');
    const depositCard = root.querySelector('[data-up-deposit-card]');
    const showDeposit = (quote.depositAmountCents || 0) > 0;
    if (depositRow) depositRow.hidden = !showDeposit;
    if (depositCard) depositCard.hidden = !showDeposit;
    root.querySelector('[data-up-deposit]').textContent = quote.formatted.securityDeposit || '$0.00';

    const pointsRow = root.querySelector('[data-up-points-row]');
    const pointsLabel = root.querySelector('[data-up-points-label]');
    const pointsDiscountEl = root.querySelector('[data-up-points-discount]');
    let appliedDiscountCents = 0;
    let appliedPoints = 0;
    if (!isDepositOnly && state.redeemRewards && state.pointsBalance >= 2000) {
      const maxCentsFromPts = Math.floor((state.pointsBalance * 100) / 2000);
      const staySubtotalCents = Number(quote.stayTotalCents || 0);
      appliedDiscountCents = Math.min(staySubtotalCents, maxCentsFromPts);
      appliedPoints = Math.min(state.pointsBalance, Math.ceil((appliedDiscountCents * 2000) / 100));
    }
    state.pointsDiscountCents = appliedDiscountCents;
    state.redeemPoints = appliedPoints;
    if (pointsRow) pointsRow.hidden = appliedDiscountCents <= 0;
    if (pointsLabel && appliedPoints > 0) pointsLabel.textContent = `Oilgate ID Rewards (${appliedPoints.toLocaleString('en-US')} pts)`;
    if (pointsDiscountEl) pointsDiscountEl.textContent = `-${formatUsd(appliedDiscountCents)}`;

    const effectiveTotalCents = Math.max(0, Number(quote.totalCents || 0) - appliedDiscountCents);
    const effectiveTotalStr = formatUsd(effectiveTotalCents);
    root.querySelector('[data-up-total]').textContent = effectiveTotalStr;
    if (btnTotal) btnTotal.textContent = effectiveTotalStr;
    return { ...quote, pointsRedeemed: appliedPoints, pointsDiscountCents: appliedDiscountCents, totalCents: effectiveTotalCents, formatted: { ...quote.formatted, total: effectiveTotalStr } };
  };

  const validateGuestInputs = () => {
    if (reservationInput) {
      state.lodgifyReservationId = reservationInput.value.trim();
    }
    if (channelSelect) {
      state.channelSource = channelSelect.value;
    }
    state.guestName = nameInput.value.trim();
    state.guestEmail = emailInput.value.trim();
    state.guestPhone = phoneInput.value.trim();
    state.termsAccepted = termsInput.checked;

    let firstInvalid = null;

    if (departureInput) {
      state.departure = departureInput.value.trim();
      if (!state.departure) {
        setFieldError(departureInput, 'up-err-departure', 'Select your check-out date.');
        firstInvalid ||= departureInput;
      } else {
        setFieldError(departureInput, 'up-err-departure', '');
      }
    }

    if (isDepositOnly && reservationInput) {
      if (state.lodgifyReservationId.length < 2) {
        setFieldError(reservationInput, 'up-err-reservation', 'Enter your reservation confirmation ID.');
        firstInvalid ||= reservationInput;
      } else {
        setFieldError(reservationInput, 'up-err-reservation', '');
      }
    }

    if (state.guestName.length < 2) {
      setFieldError(nameInput, 'up-err-name', 'Enter the primary guest name.');
      firstInvalid ||= nameInput;
    } else {
      setFieldError(nameInput, 'up-err-name', '');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.guestEmail)) {
      setFieldError(emailInput, 'up-err-email', 'Enter a valid email address for receipt and refund confirmation.');
      firstInvalid ||= emailInput;
    } else {
      setFieldError(emailInput, 'up-err-email', '');
    }

    const phoneDigits = state.guestPhone.replace(/\D/g, '');
    if (phoneDigits.length < 10) {
      setFieldError(phoneInput, 'up-err-phone', 'Enter a valid 10-digit mobile phone number for check-in updates.');
      firstInvalid ||= phoneInput;
    } else {
      setFieldError(phoneInput, 'up-err-phone', '');
    }

    if (!state.termsAccepted) {
      setFieldError(termsInput, 'up-err-terms', 'Please confirm you are 18+ and accept the house rules.');
      firstInvalid ||= termsInput;
    } else {
      setFieldError(termsInput, 'up-err-terms', '');
    }

    if (firstInvalid) {
      firstInvalid.focus();
      return false;
    }
    return true;
  };

  const initializeStripeElements = async () => {
    if (!validation.readyForStripe) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    stripeArea.hidden = false;
    stripeSubmitRow.hidden = false;
    previewBox.hidden = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Preparing secure payment options\u2026';

    try {
      const StripeCtor = await loadExternalScript('https://js.stripe.com/v3/', 'stripe');
      const stripe = StripeCtor(resolvedConfig.stripePublishableKey);
      state.stripeInstance = stripe;

      const returnedClientSecret = urlParams.get('payment_intent_client_secret');
      if (returnedClientSecret) {
        const { paymentIntent } = await stripe.retrievePaymentIntent(returnedClientSecret);
        if (paymentIntent) {
          returnStatusEl.hidden = false;
          if (paymentIntent.status === 'succeeded') {
            returnStatusEl.className = 'up-status-banner is-success';
            returnStatusEl.textContent = isDepositOnly
              ? `Refundable security deposit received (${paymentIntent.id}). Check your email for confirmation.`
              : `Payment and refundable security deposit received (${paymentIntent.id}). Check your email for arrival details.`;
            const savedCtx = loadPendingBookingContext() || {};
            triggerDiditVerification({
              ...savedCtx,
              bookingRef: savedCtx.bookingRef || paymentIntent.id
            });
          } else if (paymentIntent.status === 'processing') {
            returnStatusEl.className = 'up-status-banner is-info';
            returnStatusEl.textContent = 'Your payment is processing. Confirmation will arrive by email shortly.';
          } else {
            returnStatusEl.className = 'up-status-banner is-error';
            returnStatusEl.textContent = 'Payment was not completed. Please choose a payment method and try again.';
          }
        }
      }

      const payload = buildPaymentIntentPayload({
        checkoutMode: state.checkoutMode,
        propertyId: state.propertyId,
        arrival: state.arrival,
        departure: state.departure,
        checkinDate: state.arrival,
        checkoutDate: state.departure,
        autoRefundDelayHours: state.autoRefundDelayHours,
        guests: state.guests,
        guestName: state.guestName || 'Guest Checkout',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        termsAccepted: state.termsAccepted,
        saveCard: state.saveCard,
        referralCode: state.referralCode,
        redeemPoints: state.redeemRewards ? state.redeemPoints : 0,
        depositAmountCents: quote.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource
      });

      let authToken = null;
      try { authToken = await window.OilgateAccount?.getToken?.(); } catch (_) {}
      const reqHeaders = { 'Content-Type': 'application/json' };
      if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;

      const response = await fetch(resolvedConfig.paymentIntentEndpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload)
      });

      const data = await response.json();
      if (!response.ok || !data.clientSecret) {
        throw new Error(data.error || 'Unable to initialize online payment.');
      }

      state.activeBookingRef = data.bookingRef || null;
      state.activeDepositRef = data.depositRef || null;
      const appearance = buildStripeAppearance(brandTokens || {});
      const elements = stripe.elements({
        clientSecret: data.clientSecret,
        appearance
      });
      state.elements = elements;

      const mountTargetedExpress = (targetWallet, mountSelector, readyKey) => {
        const mountEl = root.querySelector(mountSelector);
        if (!mountEl || !expressWrapEl) return;
        const opts = buildExpressCheckoutOptions({
          buttonType: isDepositOnly ? 'pay' : 'book',
          wallets: resolvedConfig.wallets,
          targetWallet
        });
        let walletElements = null;
        let expressEl = null;
        try {
          walletElements = stripe.elements({
            clientSecret: data.clientSecret,
            appearance
          });
          state.expressElements[targetWallet] = walletElements;
          expressEl = walletElements.create('expressCheckout', opts);
        } catch {
          state.expressLoaded[targetWallet] = true;
          state.expressReady[targetWallet] = false;
          return;
        }
        expressEl.on('ready', ({ availablePaymentMethods }) => {
          state.expressLoaded[targetWallet] = true;
          const avail = Boolean(availablePaymentMethods && availablePaymentMethods[readyKey]);
          state.expressReady[targetWallet] = avail;
          state.expressMethods = { ...(state.expressMethods || {}), [readyKey]: avail };
          if (avail) state.expressAvailable = true;
          selectPaymentMethod(state.selectedMethod || 'card');
        });
        expressEl.on('click', (event) => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before paying.';
            event?.reject?.();
            return;
          }
          msgEl.textContent = '';
          msgEl.className = 'up-form-msg';
          event?.resolve?.({
            emailRequired: true,
            phoneNumberRequired: true
          });
        });
        expressEl.on('confirm', async () => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before confirming.';
            return;
          }
          savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
          const { error } = await stripe.confirmPayment({
            elements: walletElements,
            confirmParams: {
              return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
              payment_method_data: {
                billing_details: {
                  name: state.guestName,
                  email: state.guestEmail,
                  phone: state.guestPhone
                }
              }
            }
          });
          if (error) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = error.message || 'Payment could not be completed.';
          }
        });
        expressEl.mount(mountEl);
      };

      if (validation.capabilities.expressCheckoutElement && expressWrapEl) {
        if (validation.capabilities.wallets.googlePay) mountTargetedExpress('google-pay', '#up-express-google-pay', 'googlePay');
        if (validation.capabilities.wallets.amazonPay) mountTargetedExpress('amazon-pay', '#up-express-amazon-pay', 'amazonPay');
        if (validation.capabilities.wallets.applePay && isApplePayBrowserSupported()) mountTargetedExpress('apple-pay', '#up-express-apple-pay', 'applePay');
      }

      const paymentEl = elements.create(
        'payment',
        buildPaymentElementOptions({
          brandName: resolvedConfig.brandName || 'Oilgate Vacation Rentals',
          wallets: resolvedConfig.wallets,
          defaultValues: {
            name: state.guestName,
            email: state.guestEmail,
            phone: state.guestPhone
          }
        })
      );
      state.paymentElement = paymentEl;
      paymentEl.mount(paymentMountEl);
      state.stripeReady = true;
      msgEl.textContent = '';
      selectPaymentMethod(state.selectedMethod || 'card');

      if (validation.capabilities.paypalSdkReady) {
        await mountPaypalVenmoButtons(quote);
      }
    } catch (err) {
      state.stripeReady = false;
      stripeArea.hidden = true;
      stripeSubmitRow.hidden = true;
      previewBox.hidden = false;
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Online checkout is temporarily unavailable. Use partner checkout below.');
    }
  };

  const mountPaypalVenmoButtons = async (quote) => {
    const slot = root.querySelector('#up-paypal-venmo-slot');
    if (!slot || !resolvedConfig?.paypalVenmo?.clientId) return;
    try {
      const sdkUrl = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(resolvedConfig.paypalVenmo.clientId)}&currency=USD&enable-funding=venmo`;
      const paypal = await loadExternalScript(sdkUrl, 'paypal');
      if (!paypal?.Buttons) return;
      slot.innerHTML = '<div id="up-paypal-btn-slot" data-up-paypal-slot="paypal"></div><div id="up-venmo-btn-slot" data-up-paypal-slot="venmo" hidden></div>';
      const sharedPaypalConfig = {
        style: { shape: 'rect', height: 46 },
        onClick: (_data, actions) => {
          if (!validateGuestInputs()) return actions.reject();
          return actions.resolve();
        },
        createOrder: (_data, actions) => {
          if (!validateGuestInputs()) return Promise.reject(new Error('Complete guest details first.'));
          const latestQuote = renderQuote();
          if (!latestQuote?.ok) return Promise.reject(new Error(latestQuote?.error || 'Invalid stay selection.'));
          return actions.order.create({
            purchase_units: [{
              description: isDepositOnly
                ? `Refundable security deposit - ${latestQuote.property.name} (${latestQuote.lodgifyReservationId})`
                : `${latestQuote.property.name} (${latestQuote.arrival} to ${latestQuote.departure})`,
              amount: { currency_code: 'USD', value: (latestQuote.totalCents / 100).toFixed(2) }
            }]
          });
        },
        onApprove: async (_data, actions) => {
          const details = await actions.order.capture();
          const orderId = details?.id || 'confirmed';
          returnStatusEl.hidden = false;
          returnStatusEl.className = 'up-status-banner is-success';
          returnStatusEl.textContent = isDepositOnly
            ? `Refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for confirmation.`
            : `Payment and refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for arrival details.`;
          msgEl.className = 'up-form-msg is-success';
          msgEl.textContent = 'Payment captured cleanly.';
          savePendingBookingContext(orderId);
          triggerDiditVerification({
            bookingRef: orderId,
            guestName: state.guestName,
            guestEmail: state.guestEmail,
            guestPhone: state.guestPhone,
            oilgateUserId: getCurrentOilgateUserId()
          });
          (diditCardEl || returnStatusEl).scrollIntoView({ behavior: 'smooth', block: 'center' });
        },
        onError: (err) => {
          msgEl.className = 'up-form-msg is-error';
          msgEl.textContent = sanitizeUserError(err, 'PayPal / Venmo checkout could not be completed. Please try again.');
        }
      };

      const paypalButtons = paypal.FUNDING?.PAYPAL
        ? paypal.Buttons({ ...sharedPaypalConfig, fundingSource: paypal.FUNDING.PAYPAL })
        : paypal.Buttons(sharedPaypalConfig);
      if (!paypalButtons.isEligible || paypalButtons.isEligible()) {
        await paypalButtons.render('#up-paypal-btn-slot');
        state.paypalMounted = true;
      }

      if (paypal.FUNDING?.VENMO) {
        try {
          const venmoButtons = paypal.Buttons({
            ...sharedPaypalConfig,
            fundingSource: paypal.FUNDING.VENMO
          });
          if (venmoButtons.isEligible && venmoButtons.isEligible()) {
            await venmoButtons.render('#up-venmo-btn-slot');
            state.venmoDirectMounted = true;
          }
        } catch {
          state.venmoDirectMounted = false;
        }
      }

      selectPaymentMethod(state.selectedMethod || 'card');
    } catch {
      // Keep Stripe Payment Element active without blocking checkout
    }
  };

  // Oilgate ID sign-in & pre-fill wiring
  const ogidStatusEl = root.querySelector('[data-up-ogid-status]');
  const ogidSigninBtn = root.querySelector('[data-up-ogid-signin]');
  const saveCardWrap = root.querySelector('[data-up-save-card-wrap]');
  const saveCardInput = root.querySelector('#up-save-card');

  if (ogidSigninBtn) {
    ogidSigninBtn.addEventListener('click', () => {
      window.OilgateAccount?.openAuthModal?.('signin');
    });
  }

  const GUEST_ACCOUNT_ENDPOINT = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account';
  const syncRewardsBox = () => {
    if (!rewardsBoxEl) return;
    const canRedeem = !isDepositOnly && lastOgSignedIn && state.pointsBalance >= 2000;
    rewardsBoxEl.hidden = !canRedeem;
    if (!canRedeem) {
      state.redeemRewards = false;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      return;
    }
    const dollarVal = formatUsd(Math.floor((state.pointsBalance * 100) / 2000));
    if (rewardsSubEl) {
      rewardsSubEl.textContent = `${state.pointsBalance.toLocaleString('en-US')} pts available (${dollarVal} value · 2,000 pts = $1, up to 100% of stay subtotal; refundable deposit stays separate).`;
    }
  };
  const fetchGuestRewardsBalance = async () => {
    try {
      const token = await window.OilgateAccount?.getToken?.();
      if (!token) { state.pointsBalance = 0; syncRewardsBox(); return; }
      const res = await fetch(GUEST_ACCOUNT_ENDPOINT, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      state.pointsBalance = Math.max(0, Math.floor(Number(data?.loyalty?.points_balance || 0)));
      syncRewardsBox();
      renderQuote();
    } catch (_) {}
  };

  let lastOgSignedIn = false;
  const applyOilgateAccountState = (acct, allowReinit = false) => {
    const signedIn = Boolean(acct?.signedIn);
    const prof = acct?.profile;
    if (signedIn) {
      if (ogidStatusEl) {
        const who = prof?.fullName || prof?.email || 'Oilgate ID';
        ogidStatusEl.textContent = `Signed in with Oilgate ID (${who}) \u2014 details pre-filled.`;
      }
      if (ogidSigninBtn) ogidSigninBtn.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = (state.selectedMethod || 'card') !== 'card';
      if (saveCardInput && !lastOgSignedIn) {
        saveCardInput.checked = true;
        state.saveCard = true;
      }
      if (prof?.fullName && !nameInput.value.trim()) {
        nameInput.value = prof.fullName;
        state.guestName = prof.fullName;
      }
      if (prof?.email && !emailInput.value.trim()) {
        emailInput.value = prof.email;
        state.guestEmail = prof.email;
      }
      if (prof?.phone && !phoneInput.value.trim()) {
        phoneInput.value = prof.phone;
        state.guestPhone = prof.phone;
      }
      fetchGuestRewardsBalance();
    } else {
      if (ogidStatusEl) ogidStatusEl.textContent = 'Have an Oilgate ID? Sign in to pre-fill details & save your card.';
      if (ogidSigninBtn) ogidSigninBtn.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = true;
      state.saveCard = false;
      state.pointsBalance = 0;
      state.redeemRewards = false;
      if (rewardsBoxEl) rewardsBoxEl.hidden = true;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      renderQuote();
    }
    const changedAuth = signedIn !== lastOgSignedIn;
    lastOgSignedIn = signedIn;
    if (allowReinit && changedAuth && validation.readyForStripe) {
      initializeStripeElements();
    }
  };

  if (saveCardInput) {
    saveCardInput.addEventListener('change', () => {
      state.saveCard = Boolean(saveCardInput.checked);
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (rewardsToggleInput) {
    rewardsToggleInput.addEventListener('change', () => {
      state.redeemRewards = Boolean(rewardsToggleInput.checked);
      renderQuote();
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (referralInput) {
    const syncReferral = (reinit = false) => {
      const cleaned = sanitizeRef(referralInput.value);
      if (referralInput.value !== cleaned) referralInput.value = cleaned;
      const changed = cleaned !== state.referralCode;
      state.referralCode = cleaned;
      try {
        if (cleaned) window.localStorage?.setItem(OVR_REFERRAL_KEY, cleaned);
        else window.localStorage?.removeItem(OVR_REFERRAL_KEY);
      } catch (_) {}
      if (referralHintEl) {
        referralHintEl.textContent = cleaned
          ? `Referral code ${cleaned} will be linked to your booking.`
          : 'Have a friend\u2019s Oilgate referral code? Enter it here.';
      }
      if (reinit && changed && validation.readyForStripe) {
        initializeStripeElements();
      }
    };
    referralInput.addEventListener('input', () => syncReferral(false));
    referralInput.addEventListener('change', () => syncReferral(true));
  }

  if (window.OilgateAccount?.getState) {
    applyOilgateAccountState(window.OilgateAccount.getState(), false);
  }
  window.addEventListener('og-account:changed', (ev) => {
    applyOilgateAccountState(ev.detail, true);
  });

  // Event wiring for live stay & deposit updates
  staySelect.addEventListener('change', () => {
    state.propertyId = staySelect.value;
    renderQuote();
  });

  if (arrivalInput) {
    arrivalInput.addEventListener('change', () => {
      if (arrivalInput.value) {
        state.arrival = arrivalInput.value;
        const nextIso = addDaysIso(state.arrival, 1);
        if (departureInput) {
          departureInput.min = nextIso;
          if (!departureInput.value || departureInput.value <= state.arrival) {
            state.departure = nextIso;
            departureInput.value = nextIso;
          }
        }
      }
      renderQuote();
    });
  }

  if (departureInput) {
    departureInput.addEventListener('change', () => {
      if (departureInput.value) state.departure = departureInput.value;
      renderQuote();
    });
  }

  if (guestsSelect) {
    guestsSelect.addEventListener('change', () => {
      state.guests = Number(guestsSelect.value) || 2;
      renderQuote();
    });
  }

  if (reservationInput) {
    reservationInput.addEventListener('input', () => {
      state.lodgifyReservationId = reservationInput.value.trim();
      renderQuote();
    });
  }

  if (channelSelect) {
    channelSelect.addEventListener('change', () => {
      state.channelSource = channelSelect.value;
      renderQuote();
    });
  }

  previewBtn.addEventListener('click', () => {
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    if (isDepositOnly) {
      const previewRef = `TEST-DEP-${state.propertyId}-${state.lodgifyReservationId}`;
      const channelName = CHANNEL_LABELS[state.channelSource] || state.channelSource;
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name} refundable security deposit (${quote.formatted.securityDeposit}) for reservation ${state.lodgifyReservationId} (${channelName}) by ${state.guestName}. No charge was made.`;
    } else {
      const previewRef = `TEST-${state.propertyId}-${state.arrival.replace(/-/g, '')}`;
      const depositPart = quote.depositAmountCents > 0
        ? `, includes ${quote.formatted.securityDeposit} refundable security deposit`
        : '';
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name}, ${quote.nights} nights (${quote.formatted.total}, $0 cleaning fee${depositPart}) for ${state.guestName}. No charge was made.`;
    }
    msgEl.className = 'up-form-msg is-success';
    msgEl.textContent = 'Test checkout flow validated cleanly. Use partner checkout when ready to place a live reservation.';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;
    if (!state.stripeReady || !state.stripeInstance || !state.elements) {
      previewBtn.click();
      return;
    }

    state.submitting = true;
    payBtn.disabled = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Confirming payment\u2026';

    savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
    try {
      const { error } = await state.stripeInstance.confirmPayment({
        elements: state.elements,
        confirmParams: {
          return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
          payment_method_data: {
            billing_details: {
              name: state.guestName,
              email: state.guestEmail,
              phone: state.guestPhone
            }
          }
        }
      });
      if (error) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = error.message || 'Check your payment details and try again.';
      }
    } catch (err) {
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Unable to process payment right now.');
    } finally {
      state.submitting = false;
      payBtn.disabled = false;
    }
  });

  renderQuote();
  selectPaymentMethod(state.selectedMethod || 'card');
  const previewConfirmed = String(urlParams.get('preview_confirmed') || '').trim().toLowerCase();
  const isDiditReturn = urlParams.get('didit_return') === '1';
  if (previewConfirmed === 'pending' || previewConfirmed === 'verified') {
    const q = computeQuote();
    renderDiditCard({
      bookingRef: urlParams.get('booking_ref') || 'OVR-PREVIEW-2026', guestPhone: '(330) 555-0199',
      propertyId: state.propertyId, arrival: state.arrival, departure: state.departure, guests: state.guests,
      totalDisplay: q?.formatted?.total || '$424.00', depositCents: q?.depositAmountCents ?? 10000,
      depositStatus: (q?.depositAmountCents ?? 10000) > 0 ? 'held' : 'none',
      status: previewConfirmed === 'verified' ? 'approved' : 'pending',
      verificationUrl: previewConfirmed === 'pending' ? '#verify-photo-id-preview' : '', configured: true, showStaySummary: true
    });
  } else if (isDiditReturn) {
    const returnRef = urlParams.get('booking_ref') || urlParams.get('bookingRef') || loadPendingBookingContext()?.bookingRef || '';
    const returnSessionId = urlParams.get('verificationSessionId') || urlParams.get('sessionId') || '';
    const returnStatus = urlParams.get('status') || '';
    pollDiditStatus(returnRef, { autoPoll: true, sessionId: returnSessionId, urlStatus: returnStatus });
  }
  if (validation.readyForStripe && !isDiditReturn && previewConfirmed !== 'pending' && previewConfirmed !== 'verified') {
    await initializeStripeElements();
  }

  return { state, validation, computeQuote };
}

// Auto-mount if page includes [data-universal-checkout]
const autoRoot = document.querySelector('[data-universal-checkout]');
if (autoRoot) {
  mountUniversalCheckout({ root: autoRoot });
}
 + (quote.depositAmountCents / 100)
        : formatUsd(quote.depositAmountCents);
      heroLeadEl.textContent = `Refundable ${amtStr} security deposit released after checkout inspection \u00b7 No cleaning fees, ever`;
    }

    const pointsRow = root.querySelector('[data-up-points-row]');
    const pointsLabel = root.querySelector('[data-up-points-label]');
    const pointsDiscountEl = root.querySelector('[data-up-points-discount]');
    let appliedDiscountCents = 0;
    let appliedPoints = 0;
    if (!isDepositOnly && state.redeemRewards && state.pointsBalance >= 2000) {
      const maxCentsFromPts = Math.floor((state.pointsBalance * 100) / 2000);
      const staySubtotalCents = Number(quote.stayTotalCents || 0);
      appliedDiscountCents = Math.min(staySubtotalCents, maxCentsFromPts);
      appliedPoints = Math.min(state.pointsBalance, Math.ceil((appliedDiscountCents * 2000) / 100));
    }
    state.pointsDiscountCents = appliedDiscountCents;
    state.redeemPoints = appliedPoints;
    if (pointsRow) pointsRow.hidden = appliedDiscountCents <= 0;
    if (pointsLabel && appliedPoints > 0) pointsLabel.textContent = `Oilgate ID Rewards (${appliedPoints.toLocaleString('en-US')} pts)`;
    if (pointsDiscountEl) pointsDiscountEl.textContent = `-${formatUsd(appliedDiscountCents)}`;

    const effectiveTotalCents = Math.max(0, Number(quote.totalCents || 0) - appliedDiscountCents);
    const effectiveTotalStr = formatUsd(effectiveTotalCents);
    root.querySelector('[data-up-total]').textContent = effectiveTotalStr;
    if (btnTotal) btnTotal.textContent = effectiveTotalStr;
    return { ...quote, pointsRedeemed: appliedPoints, pointsDiscountCents: appliedDiscountCents, totalCents: effectiveTotalCents, formatted: { ...quote.formatted, total: effectiveTotalStr } };
  };

  const validateGuestInputs = () => {
    if (reservationInput) {
      state.lodgifyReservationId = reservationInput.value.trim();
    }
    if (channelSelect) {
      state.channelSource = channelSelect.value;
    }
    state.guestName = nameInput.value.trim();
    state.guestEmail = emailInput.value.trim();
    state.guestPhone = phoneInput.value.trim();
    state.termsAccepted = termsInput.checked;

    let firstInvalid = null;

    if (departureInput) {
      state.departure = departureInput.value.trim();
      if (!state.departure) {
        setFieldError(departureInput, 'up-err-departure', 'Select your check-out date.');
        firstInvalid ||= departureInput;
      } else {
        setFieldError(departureInput, 'up-err-departure', '');
      }
    }

    if (isDepositOnly && reservationInput) {
      if (state.lodgifyReservationId.length < 2) {
        setFieldError(reservationInput, 'up-err-reservation', 'Enter your reservation confirmation ID.');
        firstInvalid ||= reservationInput;
      } else {
        setFieldError(reservationInput, 'up-err-reservation', '');
      }
    }

    if (state.guestName.length < 2) {
      setFieldError(nameInput, 'up-err-name', 'Enter the primary guest name.');
      firstInvalid ||= nameInput;
    } else {
      setFieldError(nameInput, 'up-err-name', '');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.guestEmail)) {
      setFieldError(emailInput, 'up-err-email', 'Enter a valid email address for receipt and refund confirmation.');
      firstInvalid ||= emailInput;
    } else {
      setFieldError(emailInput, 'up-err-email', '');
    }

    const phoneDigits = state.guestPhone.replace(/\D/g, '');
    if (phoneDigits.length < 10) {
      setFieldError(phoneInput, 'up-err-phone', 'Enter a valid 10-digit mobile phone number for check-in updates.');
      firstInvalid ||= phoneInput;
    } else {
      setFieldError(phoneInput, 'up-err-phone', '');
    }

    if (!state.termsAccepted) {
      setFieldError(termsInput, 'up-err-terms', 'Please confirm you are 18+ and accept the house rules.');
      firstInvalid ||= termsInput;
    } else {
      setFieldError(termsInput, 'up-err-terms', '');
    }

    if (firstInvalid) {
      firstInvalid.focus();
      return false;
    }
    return true;
  };

  const initializeStripeElements = async () => {
    if (!validation.readyForStripe) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    stripeArea.hidden = false;
    stripeSubmitRow.hidden = false;
    previewBox.hidden = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Preparing secure payment options\u2026';

    try {
      const StripeCtor = await loadExternalScript('https://js.stripe.com/v3/', 'stripe');
      const stripe = StripeCtor(resolvedConfig.stripePublishableKey);
      state.stripeInstance = stripe;

      const returnedClientSecret = urlParams.get('payment_intent_client_secret');
      if (returnedClientSecret) {
        const { paymentIntent } = await stripe.retrievePaymentIntent(returnedClientSecret);
        if (paymentIntent) {
          returnStatusEl.hidden = false;
          if (paymentIntent.status === 'succeeded') {
            returnStatusEl.className = 'up-status-banner is-success';
            returnStatusEl.textContent = isDepositOnly
              ? `Refundable security deposit received (${paymentIntent.id}). Check your email for confirmation.`
              : `Payment and refundable security deposit received (${paymentIntent.id}). Check your email for arrival details.`;
            const savedCtx = loadPendingBookingContext() || {};
            triggerDiditVerification({
              ...savedCtx,
              bookingRef: savedCtx.bookingRef || paymentIntent.id
            });
          } else if (paymentIntent.status === 'processing') {
            returnStatusEl.className = 'up-status-banner is-info';
            returnStatusEl.textContent = 'Your payment is processing. Confirmation will arrive by email shortly.';
          } else {
            returnStatusEl.className = 'up-status-banner is-error';
            returnStatusEl.textContent = 'Payment was not completed. Please choose a payment method and try again.';
          }
        }
      }

      const payload = buildPaymentIntentPayload({
        checkoutMode: state.checkoutMode,
        propertyId: state.propertyId,
        arrival: state.arrival,
        departure: state.departure,
        checkinDate: state.arrival,
        checkoutDate: state.departure,
        autoRefundDelayHours: state.autoRefundDelayHours,
        guests: state.guests,
        guestName: state.guestName || 'Guest Checkout',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        termsAccepted: state.termsAccepted,
        saveCard: state.saveCard,
        referralCode: state.referralCode,
        redeemPoints: state.redeemRewards ? state.redeemPoints : 0,
        depositAmountCents: quote.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource
      });

      let authToken = null;
      try { authToken = await window.OilgateAccount?.getToken?.(); } catch (_) {}
      const reqHeaders = { 'Content-Type': 'application/json' };
      if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;

      const response = await fetch(resolvedConfig.paymentIntentEndpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload)
      });

      const data = await response.json();
      if (!response.ok || !data.clientSecret) {
        throw new Error(data.error || 'Unable to initialize online payment.');
      }

      state.activeBookingRef = data.bookingRef || null;
      state.activeDepositRef = data.depositRef || null;
      const appearance = buildStripeAppearance(brandTokens || {});
      const elements = stripe.elements({
        clientSecret: data.clientSecret,
        appearance
      });
      state.elements = elements;

      const mountTargetedExpress = (targetWallet, mountSelector, readyKey) => {
        const mountEl = root.querySelector(mountSelector);
        if (!mountEl || !expressWrapEl) return;
        const opts = buildExpressCheckoutOptions({
          buttonType: isDepositOnly ? 'pay' : 'book',
          wallets: resolvedConfig.wallets,
          targetWallet
        });
        let walletElements = null;
        let expressEl = null;
        try {
          walletElements = stripe.elements({
            clientSecret: data.clientSecret,
            appearance
          });
          state.expressElements[targetWallet] = walletElements;
          expressEl = walletElements.create('expressCheckout', opts);
        } catch {
          state.expressLoaded[targetWallet] = true;
          state.expressReady[targetWallet] = false;
          return;
        }
        expressEl.on('ready', ({ availablePaymentMethods }) => {
          state.expressLoaded[targetWallet] = true;
          const avail = Boolean(availablePaymentMethods && availablePaymentMethods[readyKey]);
          state.expressReady[targetWallet] = avail;
          state.expressMethods = { ...(state.expressMethods || {}), [readyKey]: avail };
          if (avail) state.expressAvailable = true;
          selectPaymentMethod(state.selectedMethod || 'card');
        });
        expressEl.on('click', (event) => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before paying.';
            event?.reject?.();
            return;
          }
          msgEl.textContent = '';
          msgEl.className = 'up-form-msg';
          event?.resolve?.({
            emailRequired: true,
            phoneNumberRequired: true
          });
        });
        expressEl.on('confirm', async () => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before confirming.';
            return;
          }
          savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
          const { error } = await stripe.confirmPayment({
            elements: walletElements,
            confirmParams: {
              return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
              payment_method_data: {
                billing_details: {
                  name: state.guestName,
                  email: state.guestEmail,
                  phone: state.guestPhone
                }
              }
            }
          });
          if (error) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = error.message || 'Payment could not be completed.';
          }
        });
        expressEl.mount(mountEl);
      };

      if (validation.capabilities.expressCheckoutElement && expressWrapEl) {
        if (validation.capabilities.wallets.googlePay) mountTargetedExpress('google-pay', '#up-express-google-pay', 'googlePay');
        if (validation.capabilities.wallets.amazonPay) mountTargetedExpress('amazon-pay', '#up-express-amazon-pay', 'amazonPay');
        if (validation.capabilities.wallets.applePay && isApplePayBrowserSupported()) mountTargetedExpress('apple-pay', '#up-express-apple-pay', 'applePay');
      }

      const paymentEl = elements.create(
        'payment',
        buildPaymentElementOptions({
          brandName: resolvedConfig.brandName || 'Oilgate Vacation Rentals',
          wallets: resolvedConfig.wallets,
          defaultValues: {
            name: state.guestName,
            email: state.guestEmail,
            phone: state.guestPhone
          }
        })
      );
      state.paymentElement = paymentEl;
      paymentEl.mount(paymentMountEl);
      state.stripeReady = true;
      msgEl.textContent = '';
      selectPaymentMethod(state.selectedMethod || 'card');

      if (validation.capabilities.paypalSdkReady) {
        await mountPaypalVenmoButtons(quote);
      }
    } catch (err) {
      state.stripeReady = false;
      stripeArea.hidden = true;
      stripeSubmitRow.hidden = true;
      previewBox.hidden = false;
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Online checkout is temporarily unavailable. Use partner checkout below.');
    }
  };

  const mountPaypalVenmoButtons = async (quote) => {
    const slot = root.querySelector('#up-paypal-venmo-slot');
    if (!slot || !resolvedConfig?.paypalVenmo?.clientId) return;
    try {
      const sdkUrl = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(resolvedConfig.paypalVenmo.clientId)}&currency=USD&enable-funding=venmo`;
      const paypal = await loadExternalScript(sdkUrl, 'paypal');
      if (!paypal?.Buttons) return;
      slot.innerHTML = '<div id="up-paypal-btn-slot" data-up-paypal-slot="paypal"></div><div id="up-venmo-btn-slot" data-up-paypal-slot="venmo" hidden></div>';
      const sharedPaypalConfig = {
        style: { shape: 'rect', height: 46 },
        onClick: (_data, actions) => {
          if (!validateGuestInputs()) return actions.reject();
          return actions.resolve();
        },
        createOrder: (_data, actions) => {
          if (!validateGuestInputs()) return Promise.reject(new Error('Complete guest details first.'));
          const latestQuote = renderQuote();
          if (!latestQuote?.ok) return Promise.reject(new Error(latestQuote?.error || 'Invalid stay selection.'));
          return actions.order.create({
            purchase_units: [{
              description: isDepositOnly
                ? `Refundable security deposit - ${latestQuote.property.name} (${latestQuote.lodgifyReservationId})`
                : `${latestQuote.property.name} (${latestQuote.arrival} to ${latestQuote.departure})`,
              amount: { currency_code: 'USD', value: (latestQuote.totalCents / 100).toFixed(2) }
            }]
          });
        },
        onApprove: async (_data, actions) => {
          const details = await actions.order.capture();
          const orderId = details?.id || 'confirmed';
          returnStatusEl.hidden = false;
          returnStatusEl.className = 'up-status-banner is-success';
          returnStatusEl.textContent = isDepositOnly
            ? `Refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for confirmation.`
            : `Payment and refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for arrival details.`;
          msgEl.className = 'up-form-msg is-success';
          msgEl.textContent = 'Payment captured cleanly.';
          savePendingBookingContext(orderId);
          triggerDiditVerification({
            bookingRef: orderId,
            guestName: state.guestName,
            guestEmail: state.guestEmail,
            guestPhone: state.guestPhone,
            oilgateUserId: getCurrentOilgateUserId()
          });
          (diditCardEl || returnStatusEl).scrollIntoView({ behavior: 'smooth', block: 'center' });
        },
        onError: (err) => {
          msgEl.className = 'up-form-msg is-error';
          msgEl.textContent = sanitizeUserError(err, 'PayPal / Venmo checkout could not be completed. Please try again.');
        }
      };

      const paypalButtons = paypal.FUNDING?.PAYPAL
        ? paypal.Buttons({ ...sharedPaypalConfig, fundingSource: paypal.FUNDING.PAYPAL })
        : paypal.Buttons(sharedPaypalConfig);
      if (!paypalButtons.isEligible || paypalButtons.isEligible()) {
        await paypalButtons.render('#up-paypal-btn-slot');
        state.paypalMounted = true;
      }

      if (paypal.FUNDING?.VENMO) {
        try {
          const venmoButtons = paypal.Buttons({
            ...sharedPaypalConfig,
            fundingSource: paypal.FUNDING.VENMO
          });
          if (venmoButtons.isEligible && venmoButtons.isEligible()) {
            await venmoButtons.render('#up-venmo-btn-slot');
            state.venmoDirectMounted = true;
          }
        } catch {
          state.venmoDirectMounted = false;
        }
      }

      selectPaymentMethod(state.selectedMethod || 'card');
    } catch {
      // Keep Stripe Payment Element active without blocking checkout
    }
  };

  // Oilgate ID sign-in & pre-fill wiring
  const ogidStatusEl = root.querySelector('[data-up-ogid-status]');
  const ogidSigninBtn = root.querySelector('[data-up-ogid-signin]');
  const saveCardWrap = root.querySelector('[data-up-save-card-wrap]');
  const saveCardInput = root.querySelector('#up-save-card');

  if (ogidSigninBtn) {
    ogidSigninBtn.addEventListener('click', () => {
      window.OilgateAccount?.openAuthModal?.('signin');
    });
  }

  const GUEST_ACCOUNT_ENDPOINT = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account';
  const syncRewardsBox = () => {
    if (!rewardsBoxEl) return;
    const canRedeem = !isDepositOnly && lastOgSignedIn && state.pointsBalance >= 2000;
    rewardsBoxEl.hidden = !canRedeem;
    if (!canRedeem) {
      state.redeemRewards = false;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      return;
    }
    const dollarVal = formatUsd(Math.floor((state.pointsBalance * 100) / 2000));
    if (rewardsSubEl) {
      rewardsSubEl.textContent = `${state.pointsBalance.toLocaleString('en-US')} pts available (${dollarVal} value · 2,000 pts = $1, up to 100% of stay subtotal; refundable deposit stays separate).`;
    }
  };
  const fetchGuestRewardsBalance = async () => {
    try {
      const token = await window.OilgateAccount?.getToken?.();
      if (!token) { state.pointsBalance = 0; syncRewardsBox(); return; }
      const res = await fetch(GUEST_ACCOUNT_ENDPOINT, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      state.pointsBalance = Math.max(0, Math.floor(Number(data?.loyalty?.points_balance || 0)));
      syncRewardsBox();
      renderQuote();
    } catch (_) {}
  };

  let lastOgSignedIn = false;
  const applyOilgateAccountState = (acct, allowReinit = false) => {
    const signedIn = Boolean(acct?.signedIn);
    const prof = acct?.profile;
    if (signedIn) {
      if (ogidStatusEl) {
        const who = prof?.fullName || prof?.email || 'Oilgate ID';
        ogidStatusEl.textContent = `Signed in with Oilgate ID (${who}) \u2014 details pre-filled.`;
      }
      if (ogidSigninBtn) ogidSigninBtn.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = (state.selectedMethod || 'card') !== 'card';
      if (saveCardInput && !lastOgSignedIn) {
        saveCardInput.checked = true;
        state.saveCard = true;
      }
      if (prof?.fullName && !nameInput.value.trim()) {
        nameInput.value = prof.fullName;
        state.guestName = prof.fullName;
      }
      if (prof?.email && !emailInput.value.trim()) {
        emailInput.value = prof.email;
        state.guestEmail = prof.email;
      }
      if (prof?.phone && !phoneInput.value.trim()) {
        phoneInput.value = prof.phone;
        state.guestPhone = prof.phone;
      }
      fetchGuestRewardsBalance();
    } else {
      if (ogidStatusEl) ogidStatusEl.textContent = 'Have an Oilgate ID? Sign in to pre-fill details & save your card.';
      if (ogidSigninBtn) ogidSigninBtn.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = true;
      state.saveCard = false;
      state.pointsBalance = 0;
      state.redeemRewards = false;
      if (rewardsBoxEl) rewardsBoxEl.hidden = true;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      renderQuote();
    }
    const changedAuth = signedIn !== lastOgSignedIn;
    lastOgSignedIn = signedIn;
    if (allowReinit && changedAuth && validation.readyForStripe) {
      initializeStripeElements();
    }
  };

  if (saveCardInput) {
    saveCardInput.addEventListener('change', () => {
      state.saveCard = Boolean(saveCardInput.checked);
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (rewardsToggleInput) {
    rewardsToggleInput.addEventListener('change', () => {
      state.redeemRewards = Boolean(rewardsToggleInput.checked);
      renderQuote();
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (referralInput) {
    const syncReferral = (reinit = false) => {
      const cleaned = sanitizeRef(referralInput.value);
      if (referralInput.value !== cleaned) referralInput.value = cleaned;
      const changed = cleaned !== state.referralCode;
      state.referralCode = cleaned;
      try {
        if (cleaned) window.localStorage?.setItem(OVR_REFERRAL_KEY, cleaned);
        else window.localStorage?.removeItem(OVR_REFERRAL_KEY);
      } catch (_) {}
      if (referralHintEl) {
        referralHintEl.textContent = cleaned
          ? `Referral code ${cleaned} will be linked to your booking.`
          : 'Have a friend\u2019s Oilgate referral code? Enter it here.';
      }
      if (reinit && changed && validation.readyForStripe) {
        initializeStripeElements();
      }
    };
    referralInput.addEventListener('input', () => syncReferral(false));
    referralInput.addEventListener('change', () => syncReferral(true));
  }

  if (window.OilgateAccount?.getState) {
    applyOilgateAccountState(window.OilgateAccount.getState(), false);
  }
  window.addEventListener('og-account:changed', (ev) => {
    applyOilgateAccountState(ev.detail, true);
  });

  // Event wiring for live stay & deposit updates
  staySelect.addEventListener('change', () => {
    state.propertyId = staySelect.value;
    renderQuote();
  });

  if (arrivalInput) {
    arrivalInput.addEventListener('change', () => {
      if (arrivalInput.value) {
        state.arrival = arrivalInput.value;
        const nextIso = addDaysIso(state.arrival, 1);
        if (departureInput) {
          departureInput.min = nextIso;
          if (!departureInput.value || departureInput.value <= state.arrival) {
            state.departure = nextIso;
            departureInput.value = nextIso;
          }
        }
      }
      renderQuote();
    });
  }

  if (departureInput) {
    departureInput.addEventListener('change', () => {
      if (departureInput.value) state.departure = departureInput.value;
      renderQuote();
    });
  }

  if (guestsSelect) {
    guestsSelect.addEventListener('change', () => {
      state.guests = Number(guestsSelect.value) || 2;
      renderQuote();
    });
  }

  if (reservationInput) {
    reservationInput.addEventListener('input', () => {
      state.lodgifyReservationId = reservationInput.value.trim();
      renderQuote();
    });
  }

  if (channelSelect) {
    channelSelect.addEventListener('change', () => {
      state.channelSource = channelSelect.value;
      renderQuote();
    });
  }

  previewBtn.addEventListener('click', () => {
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    if (isDepositOnly) {
      const previewRef = `TEST-DEP-${state.propertyId}-${state.lodgifyReservationId}`;
      const channelName = CHANNEL_LABELS[state.channelSource] || state.channelSource;
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name} refundable security deposit (${quote.formatted.securityDeposit}) for reservation ${state.lodgifyReservationId} (${channelName}) by ${state.guestName}. No charge was made.`;
    } else {
      const previewRef = `TEST-${state.propertyId}-${state.arrival.replace(/-/g, '')}`;
      const depositPart = quote.depositAmountCents > 0
        ? `, includes ${quote.formatted.securityDeposit} refundable security deposit`
        : '';
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name}, ${quote.nights} nights (${quote.formatted.total}, $0 cleaning fee${depositPart}) for ${state.guestName}. No charge was made.`;
    }
    msgEl.className = 'up-form-msg is-success';
    msgEl.textContent = 'Test checkout flow validated cleanly. Use partner checkout when ready to place a live reservation.';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;
    if (!state.stripeReady || !state.stripeInstance || !state.elements) {
      previewBtn.click();
      return;
    }

    state.submitting = true;
    payBtn.disabled = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Confirming payment\u2026';

    savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
    try {
      const { error } = await state.stripeInstance.confirmPayment({
        elements: state.elements,
        confirmParams: {
          return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
          payment_method_data: {
            billing_details: {
              name: state.guestName,
              email: state.guestEmail,
              phone: state.guestPhone
            }
          }
        }
      });
      if (error) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = error.message || 'Check your payment details and try again.';
      }
    } catch (err) {
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Unable to process payment right now.');
    } finally {
      state.submitting = false;
      payBtn.disabled = false;
    }
  });

  renderQuote();
  selectPaymentMethod(state.selectedMethod || 'card');
  const previewConfirmed = String(urlParams.get('preview_confirmed') || '').trim().toLowerCase();
  const isDiditReturn = urlParams.get('didit_return') === '1';
  if (previewConfirmed === 'pending' || previewConfirmed === 'verified') {
    const q = computeQuote();
    renderDiditCard({
      bookingRef: urlParams.get('booking_ref') || 'OVR-PREVIEW-2026', guestPhone: '(330) 555-0199',
      propertyId: state.propertyId, arrival: state.arrival, departure: state.departure, guests: state.guests,
      totalDisplay: q?.formatted?.total || '$424.00', depositCents: q?.depositAmountCents ?? 10000,
      depositStatus: (q?.depositAmountCents ?? 10000) > 0 ? 'held' : 'none',
      status: previewConfirmed === 'verified' ? 'approved' : 'pending',
      verificationUrl: previewConfirmed === 'pending' ? '#verify-photo-id-preview' : '', configured: true, showStaySummary: true
    });
  } else if (isDiditReturn) {
    const returnRef = urlParams.get('booking_ref') || urlParams.get('bookingRef') || loadPendingBookingContext()?.bookingRef || '';
    const returnSessionId = urlParams.get('verificationSessionId') || urlParams.get('sessionId') || '';
    const returnStatus = urlParams.get('status') || '';
    pollDiditStatus(returnRef, { autoPoll: true, sessionId: returnSessionId, urlStatus: returnStatus });
  }
  if (validation.readyForStripe && !isDiditReturn && previewConfirmed !== 'pending' && previewConfirmed !== 'verified') {
    await initializeStripeElements();
  }

  return { state, validation, computeQuote };
}

// Auto-mount if page includes [data-universal-checkout]
const autoRoot = document.querySelector('[data-universal-checkout]');
if (autoRoot) {
  mountUniversalCheckout({ root: autoRoot });
}
 + (depositCents / 100) : formatUsd(depositCents))
    : '$100';
  const tier = depositRule?.tier;
  const ruleTag = tier === 'percent_25'
    ? ' (25% of stay total)'
    : tier === 'minimum_100'
      ? ' (25% of stay total, $100 minimum)'
      : '';
  return `Refundable ${amt} security deposit${ruleTag} is released after checkout inspection (bank posting times vary, typically up to 7 days).`;
}

function formatDepositRowLabel(depositRule) {
  if (depositRule?.tier === 'percent_25') return 'Refundable security deposit (25% of stay)';
  if (depositRule?.tier === 'minimum_100') return 'Refundable security deposit ($100 min)';
  return 'Refundable security deposit';
}

const CHANNEL_LABELS = Object.freeze({
  lodgify: 'Lodgify',
  airbnb: 'Airbnb',
  vrbo: 'Vrbo',
  booking_com: 'Booking.com'
});

const METHOD_DISPLAY_NAMES = Object.freeze({
  card: 'Card',
  'apple-pay': 'Apple Pay',
  'google-pay': 'Google Pay',
  'amazon-pay': 'Amazon Pay',
  cashapp: 'Cash App',
  bank: 'Bank / ACH',
  paypal: 'PayPal',
  venmo: 'Venmo'
});

function loadExternalScript(src, cacheRef) {
  if (cacheRef === 'stripe' && stripeScriptPromise) return stripeScriptPromise;
  if (cacheRef === 'paypal' && paypalScriptPromise) return paypalScriptPromise;

  const promise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (cacheRef === 'stripe' && window.Stripe) return resolve(window.Stripe);
      if (cacheRef === 'paypal' && window.paypal) return resolve(window.paypal);
      existing.addEventListener('load', () => resolve(cacheRef === 'stripe' ? window.Stripe : window.paypal), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Unable to load ${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve(cacheRef === 'stripe' ? window.Stripe : window.paypal);
    script.onerror = () => reject(new Error(`Unable to load ${src}`));
    document.head.appendChild(script);
  });

  if (cacheRef === 'stripe') stripeScriptPromise = promise;
  if (cacheRef === 'paypal') paypalScriptPromise = promise;
  return promise;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function addDaysIso(isoDate, days) {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function defaultDates() {
  const now = new Date();
  const inDt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 14));
  const outDt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 17));
  return {
    arrival: inDt.toISOString().slice(0, 10),
    departure: outDt.toISOString().slice(0, 10)
  };
}

function isApplePayBrowserSupported() {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.ApplePaySession === 'function' &&
      typeof window.ApplePaySession.canMakePayments === 'function' &&
      Boolean(window.ApplePaySession.canMakePayments())
    );
  } catch {
    return false;
  }
}

function renderMethodButtons(wallets) {
  const items = [];
  if (wallets.cards) {
    items.push({
      id: 'card',
      ariaLabel: 'Pay with Card (Visa, Mastercard, American Express)',
      svg:
        '<span class="up-method-card-label">Card</span>' +
        '<span class="up-method-card-marks" aria-hidden="true">' +
        '<svg class="up-brand-visa" viewBox="0 0 42 18" width="34" height="15" aria-hidden="true"><text x="21" y="14" text-anchor="middle" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="800" font-style="italic" font-size="14" letter-spacing="-0.5" fill="#1A1F71">VISA</text></svg>' +
        '<svg class="up-brand-mc" viewBox="0 0 30 18" width="24" height="15" aria-hidden="true"><circle cx="11" cy="9" r="6.5" fill="#EB001B"/><circle cx="19" cy="9" r="6.5" fill="#F79E1B"/><path d="M15 3.9a6.5 6.5 0 0 0 0 10.2 6.5 6.5 0 0 0 0-10.2z" fill="#FF5F00"/></svg>' +
        '<svg class="up-brand-amex" viewBox="0 0 36 18" width="28" height="15" aria-hidden="true"><rect width="36" height="18" rx="3" fill="#2E77BC"/><text x="18" y="12" text-anchor="middle" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="800" font-size="8" letter-spacing="0.25" fill="#FFFFFF">AMEX</text></svg>' +
        '</span>'
    });
  }
  if (wallets.applePay && isApplePayBrowserSupported()) {
    items.push({
      id: 'apple-pay',
      ariaLabel: 'Pay with Apple Pay',
      svg:
        '<svg class="up-brand-applepay" viewBox="0 0 56 24" width="56" height="24" aria-hidden="true">' +
        '<path fill="#000000" d="M13.3 12.6c0-1.9 1.6-2.9 1.7-2.9-.9-1.3-2.3-1.5-2.8-1.5-1.2-.1-2.3.7-2.9.7-.6 0-1.5-.7-2.5-.7-1.3 0-2.5.8-3.2 2-1.4 2.4-.4 5.9 1 7.8.6.9 1.4 2 2.4 1.9 1 0 1.4-.6 2.5-.6 1.2 0 1.5.6 2.6.6 1.1 0 1.7-.9 2.4-1.9.7-1.1 1-2.2 1.1-2.2-.1 0-2.3-.9-2.3-3.2zM11.4 6.9c.5-.7.9-1.6.8-2.5-.8 0-1.8.5-2.4 1.2-.5.6-.9 1.5-.8 2.4.9.1 1.8-.4 2.4-1.1z"/>' +
        '<text x="20.5" y="17.5" font-family="-apple-system,BlinkMacSystemFont,Inter,Helvetica,Arial,sans-serif" font-weight="600" font-size="14.5" letter-spacing="-0.3" fill="#000000">Pay</text>' +
        '</svg>'
    });
  }
  if (wallets.googlePay) {
    items.push({
      id: 'google-pay',
      ariaLabel: 'Pay with Google Pay',
      svg:
        '<svg class="up-brand-gpay" viewBox="0 0 58 24" width="58" height="24" aria-hidden="true">' +
        '<g transform="translate(2 2) scale(0.8333)">' +
        '<path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.5c-.2 1.3-1 2.4-2.1 3.1v2.6h3.4c2-1.8 3-4.5 3-7.6z"/>' +
        '<path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.6c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.7C4.5 19.8 8 22 12 22z"/>' +
        '<path fill="#FBBC05" d="M6.3 13.7c-.2-.6-.3-1.2-.3-1.7s.1-1.2.3-1.7V7.6H2.8C2.1 9 1.7 10.4 1.7 12s.4 3 1.1 4.4l3.5-2.7z"/>' +
        '<path fill="#EA4335" d="M12 6.1c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3.1 14.8 2 12 2 8 2 4.5 4.2 2.8 7.6l3.5 2.7C7.1 7.9 9.4 6.1 12 6.1z"/>' +
        '</g>' +
        '<text x="24.5" y="17.2" font-family="Inter,Roboto,Arial,sans-serif" font-weight="500" font-size="14" letter-spacing="-0.2" fill="#5F6368">Pay</text>' +
        '</svg>'
    });
  }
  if (wallets.amazonPay) {
    items.push({
      id: 'amazon-pay',
      ariaLabel: 'Pay with Amazon Pay',
      svg:
        '<svg class="up-brand-amazonpay" viewBox="0 0 88 24" width="84" height="24" aria-hidden="true">' +
        '<text x="3" y="15.5" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="700" font-size="12.5" letter-spacing="-0.3" fill="#232F3E">amazon</text>' +
        '<text x="53.5" y="15.5" font-family="Inter,Arial,Helvetica,sans-serif" font-weight="500" font-size="12.5" letter-spacing="-0.2" fill="#232F3E">pay</text>' +
        '<path d="M5 18.8c12.5 4.2 27.5 4.2 40.5-.4" fill="none" stroke="#FF9900" stroke-width="2" stroke-linecap="round"/>' +
        '<path d="M43.2 17.2l4.2.5-1.9 3.7" fill="none" stroke="#FF9900" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
        '</svg>'
    });
  }
  if (wallets.cashAppPay) {
    items.push({
      id: 'cashapp',
      ariaLabel: 'Pay with Cash App',
      svg:
        '<svg class="up-brand-cashapp" viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">' +
        '<rect width="32" height="32" rx="7.5" fill="#00D632"/>' +
        '<path fill="#FFFFFF" d="M21.4 11.7l1.2-1.5c.2-.3.2-.7-.1-.9-.8-.6-1.8-1-2.9-1.2l.4-1.5c.1-.4-.1-.7-.5-.8l-1.5-.3c-.4-.1-.7.1-.8.5l-.4 1.5c-2.6.2-4.6 1.7-5 4-.4 2.2 1 3.7 3.6 4.6l1.3.4c1.4.4 2 .9 1.8 1.8-.2 1-1.2 1.5-2.7 1.4-1.3-.1-2.5-.6-3.4-1.4-.3-.2-.7-.2-.9.1l-1.2 1.5c-.2.3-.2.7.1.9 1 .9 2.3 1.5 3.8 1.7l-.4 1.5c-.1.4.1.7.5.8l1.5.3c.4.1.7-.1.8-.5l.4-1.5c2.9-.2 5-1.8 5.4-4.2.4-2.3-1-3.8-3.8-4.7l-1.2-.4c-1.3-.4-1.8-.9-1.7-1.6.2-.9 1.1-1.4 2.4-1.3 1.1.1 2 .5 2.7 1 .3.2.7.2.9-.1z"/>' +
        '</svg>'
    });
  }
  if (wallets.usBankAccount || wallets.bankTransfer) {
    items.push({
      id: 'bank',
      ariaLabel: 'Pay with Bank or ACH Direct Debit',
      svg:
        '<svg class="up-brand-bank" viewBox="0 0 64 24" width="60" height="24" aria-hidden="true">' +
        '<path fill="#012342" d="M12 4L3 8.5V10h18V8.5L12 4zm-7 7.5v6h2.2v-6H5zm4.1 0v6h2.2v-6H9.1zm4.1 0v6h2.2v-6h-2.2zm4.1 0v6H19.5v-6h-2.2zM3 19v1.8h18V19H3z"/>' +
        '<text x="25" y="16" font-family="Inter,Arial,sans-serif" font-weight="700" font-size="11.5" fill="#012342">Bank</text>' +
        '</svg>'
    });
  }
  if (wallets.paypal) {
    items.push({
      id: 'paypal',
      ariaLabel: 'Pay with PayPal',
      svg:
        '<svg class="up-brand-paypal" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
        '<path fill="#003087" d="M7.7 19.6H4.9c-.4 0-.7-.4-.6-.8L6.5 4.9c.1-.6.6-1.1 1.2-1.1h5.8c2.6 0 4.3 1.3 3.9 3.9-.5 3.1-2.5 4.7-5.5 4.7H9.6l-.9 6.3c-.1.5-.5.9-1 .9z"/>' +
        '<path fill="#0079C1" d="M10.4 20.5H8.1c-.4 0-.6-.3-.6-.7l1.7-10.7c.1-.5.5-.9 1-.9h4.6c2.2 0 3.7 1.1 3.3 3.4-.4 2.7-2.2 4.1-4.8 4.1h-2l-.7 4.1c-.1.4-.4.7-.8.7z"/>' +
        '<path fill="#001C64" d="M9.6 12.4h2.3c2.4 0 4.1-1.1 4.9-3.1-.4-.7-1.2-1.1-2.4-1.1H10.2c-.5 0-.9.4-1 .9l-.5 3.3h.9z"/>' +
        '</svg>'
    });
  }
  if (wallets.venmoReady) {
    items.push({
      id: 'venmo',
      ariaLabel: 'Pay with Venmo',
      svg:
        '<svg class="up-brand-venmo" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
        '<rect width="24" height="24" rx="5.5" fill="#008CFF"/>' +
        '<path fill="#FFFFFF" d="M16.9 6.2c.5.8.7 1.7.7 2.8 0 3.5-3 8-5.4 11.2H8.1L6.5 6.8l3.6-.3.9 7.6c.9-1.5 2.1-4 2.1-5.6 0-.9-.2-1.5-.4-2l4.2-.3z"/>' +
        '</svg>'
    });
  }
  return items
    .map(
      item =>
        `<button type="button" class="up-method-btn" data-method="${item.id}" aria-label="${item.ariaLabel}" aria-pressed="false">${item.svg}</button>`
    )
    .join('');
}

export async function mountUniversalCheckout({
  root,
  config = null,
  pricesData = null,
  initialSelection = null,
  brandTokens = null,
  quoteResolver = null
} = {}) {
  if (!root) throw new Error('Checkout container element is required.');

  const configUrl = root.getAttribute('data-config-url') || '../payments/payments-config.json';
  const pricesUrl = root.getAttribute('data-prices-url') || '../data/prices.json';

  const resolvedConfig =
    config ||
    (await fetch(configUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : {}))
      .catch(() => ({})));

  const resolvedPrices =
    pricesData ||
    (await fetch(pricesUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null));

  const validation = validatePaymentsConfig(resolvedConfig);
  const urlParams = new URLSearchParams(window.location.search);
  const urlMode = parseCheckoutUrlMode(window.location.search);
  const fallbackDates = defaultDates();

  const checkoutMode = initialSelection?.checkoutMode || urlMode.checkoutMode || 'stay_with_deposit';
  const isDepositOnly = checkoutMode === 'security_deposit_only';
  const includeDeposit =
    checkoutMode !== 'stay_only' && resolvedConfig?.securityDeposit?.enabled !== false;

  const configuredDepositCents = Number(resolvedConfig?.securityDeposit?.defaultAmountCents);
  const defaultDepositCents =
    Number.isInteger(configuredDepositCents) && configuredDepositCents > 0
      ? configuredDepositCents
      : DEFAULT_DEPOSIT_CENTS;

  const configuredDelayHours = Number(resolvedConfig?.securityDeposit?.autoRefundDelayHours);
  const autoRefundDelayHours =
    Number.isInteger(configuredDelayHours) && configuredDelayHours > 0
      ? configuredDelayHours
      : DEFAULT_AUTO_REFUND_DELAY_HOURS;

  const state = {
    checkoutMode,
    propertyId:
      urlMode.propertyId ||
      (PROPERTIES[initialSelection?.propertyId] ? initialSelection.propertyId : '603326'),
    arrival: urlMode.arrival || initialSelection?.arrival || fallbackDates.arrival,
    departure: urlMode.departure || initialSelection?.departure || fallbackDates.departure,
    guests: Number(urlMode.guests || initialSelection?.guests || 2),
    lodgifyReservationId: urlMode.lodgifyReservationId || initialSelection?.lodgifyReservationId || '',
    channelSource:
      urlMode.channelSource ||
      initialSelection?.channelSource ||
      (isDepositOnly ? 'lodgify' : 'direct'),
    depositAmountCents:
      urlMode.depositAmountCents ||
      initialSelection?.depositAmountCents ||
      defaultDepositCents,
    autoRefundDelayHours,
    guestName: '',
    guestEmail: '',
    guestPhone: '',
    termsAccepted: false,
    saveCard: false,
    referralCode: '',
    pointsBalance: 0,
    redeemRewards: false,
    redeemPoints: 0,
    pointsDiscountCents: 0,
    submitting: false,
    stripeReady: false,
    selectedMethod: 'card',
    expressAvailable: false,
    expressMethods: null,
    expressReady: { 'google-pay': false, 'amazon-pay': false, 'apple-pay': false },
    expressLoaded: { 'google-pay': false, 'amazon-pay': false, 'apple-pay': false },
    expressElements: {},
    paypalMounted: false,
    venmoDirectMounted: false,
    stripeInstance: null,
    elements: null,
    paymentElement: null,
    activeBookingRef: null,
    activeDepositRef: null
  };

  if (!Number.isInteger(state.guests) || state.guests < 1 || state.guests > 6) {
    state.guests = 2;
  }
  if (state.departure <= state.arrival) {
    state.departure = addDaysIso(state.arrival, 3);
  }

  const OVR_REFERRAL_KEY = 'ovr_referral_code';
  const sanitizeRef = (raw) => String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  try {
    const fromUrl = sanitizeRef(urlMode.referralCode || urlParams.get('ref') || urlParams.get('referral') || '');
    if (fromUrl) {
      state.referralCode = fromUrl;
      window.localStorage?.setItem(OVR_REFERRAL_KEY, fromUrl);
    } else {
      state.referralCode = sanitizeRef(window.localStorage?.getItem(OVR_REFERRAL_KEY) || '');
    }
  } catch (_) {
    state.referralCode = sanitizeRef(urlMode.referralCode || '');
  }

  const heroTitleEl = document.querySelector('[data-checkout-hero-title]');
  const heroLeadEl = document.querySelector('[data-checkout-hero-lead]');
  if (isDepositOnly) {
    if (heroTitleEl) heroTitleEl.textContent = 'Refundable security deposit';
    if (heroLeadEl) {
      heroLeadEl.textContent =
        'Refundable $100 security deposit released after checkout inspection \u00b7 No cleaning fees, ever';
    }
  }

  const computeQuote = () => {
    if (typeof quoteResolver === 'function') {
      return quoteResolver({ ...state, pricesData: resolvedPrices });
    }
    if (isDepositOnly) {
      return calculateDepositQuote({
        propertyId: state.propertyId,
        depositAmountCents: state.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource,
        arrival: state.arrival,
        departure: state.departure,
        autoRefundDelayHours: state.autoRefundDelayHours
      });
    }
    return calculateStayQuote({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests,
      pricesData: resolvedPrices,
      includeDeposit,
      depositAmountCents: state.depositAmountCents,
      autoRefundDelayHours: state.autoRefundDelayHours
    });
  };

  const propertyOptionsHtml = Object.values(PROPERTIES)
    .map(p => `<option value="${escapeHtml(p.id)}"${p.id === state.propertyId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`)
    .join('');

  const guestOptionsHtml = [1, 2, 3, 4, 5, 6]
    .map(n => `<option value="${n}"${n === state.guests ? ' selected' : ''}>${n} ${n === 1 ? 'guest' : 'guests'}</option>`)
    .join('');

  const channelOptionsHtml = Object.entries(CHANNEL_LABELS)
    .map(([val, label]) => `<option value="${escapeHtml(val)}"${val === state.channelSource ? ' selected' : ''}>${escapeHtml(label)}</option>`)
    .join('');

  const testBadgeHtml = validation.mode === 'test'
    ? '<span class="up-mode-pill is-test">Test Mode</span>'
    : '';

  const panelTitle = isDepositOnly
    ? 'Pay your refundable security deposit'
    : 'Complete your reservation';
  const panelLead = isDepositOnly
    ? DEPOSIT_POLICY_NOTE
    : 'Enter your details and choose how you would like to pay.';

  root.innerHTML = `
    <div class="up-shell">
      <div class="up-grid">
        <aside class="up-summary" data-up-stay-review aria-labelledby="up-summary-title">
          <div class="up-summary-card">
            <h2 id="up-summary-title" class="up-summary-heading">${isDepositOnly ? 'Deposit summary' : 'Review your stay'}</h2>
            <div class="up-stay-hero">
              <img data-up-prop-img src="../v4-preview/photos/u1/hero.webp" width="320" height="200" alt="Oakdale / Unit 1">
              <div>
                <strong data-up-prop-name>Oakdale / Unit 1</strong>
                <span data-up-prop-meta>3 Bedrooms &middot; 3 Beds &middot; 1 Bathroom &middot; Up to 6 guests</span>
              </div>
            </div>

            <div class="up-stay-controls">
              <div class="up-field">
                <label for="up-stay-select">Home</label>
                <select id="up-stay-select" name="stay">${propertyOptionsHtml}</select>
              </div>
              <div data-up-stay-dates-wrap>
                <div class="up-fields-two">
                  <div class="up-field">
                    <label for="up-arrival">Check in</label>
                    <input id="up-arrival" name="arrival" type="date" value="${escapeHtml(state.arrival)}">
                  </div>
                  <div class="up-field">
                    <label for="up-departure">Check out</label>
                    <input id="up-departure" name="departure" type="date" required value="${escapeHtml(state.departure)}">
                    <p class="up-field-error" id="up-err-departure" hidden></p>
                  </div>
                </div>
                <div class="up-field" data-up-guests-wrap ${isDepositOnly ? 'hidden' : ''}>
                  <label for="up-guests">Guests</label>
                  <select id="up-guests" name="guests">${guestOptionsHtml}</select>
                </div>
              </div>
            </div>

            <dl class="up-breakdown" data-up-breakdown>
              <div data-up-rate-row ${isDepositOnly ? 'hidden' : ''}><dt data-up-rate-label>3 nights</dt><dd data-up-subtotal>$0.00</dd></div>
              <div><dt>Cleaning fee</dt><dd class="up-free">$0.00</dd></div>
              <div data-up-tax-row ${isDepositOnly ? 'hidden' : ''}><dt>Estimated lodging &amp; local taxes</dt><dd data-up-tax>$0.00</dd></div>
              <div data-up-points-row hidden>
                <dt data-up-points-label>Oilgate ID Rewards</dt>
                <dd class="up-free" data-up-points-discount>-$0.00</dd>
              </div>
              <div data-up-deposit-row ${includeDeposit || isDepositOnly ? '' : 'hidden'}>
                <dt>Refundable security deposit</dt>
                <dd data-up-deposit>$100.00</dd>
              </div>
              <div class="up-total-row"><dt>Total due today (USD)</dt><dd data-up-total>$0.00</dd></div>
            </dl>

            <ul class="up-policy-bullets" data-up-policy-bullets>
              <li data-up-deposit-card ${includeDeposit || isDepositOnly ? '' : 'hidden'}>${DEPOSIT_POLICY_NOTE}</li>
              <li>Check-in 3:00 PM &middot; Check-out 11:00 AM &middot; Door code sent at 2:45 PM.</li>
              <li>Quick photo ID + selfie check required after booking before your door code activates (one-time for Oilgate ID guests).</li>
            </ul>
          </div>
        </aside>

        <section class="up-panel" aria-labelledby="up-checkout-title">
          <div class="up-panel-head">
            <h2 id="up-checkout-title" class="up-title">${escapeHtml(panelTitle)}</h2>
            ${testBadgeHtml}
          </div>
          <p class="up-lead">${escapeHtml(panelLead)}</p>

          <div class="up-status-banner" data-up-return-status hidden role="status" aria-live="polite"></div>
          <div class="up-didit-card" data-up-didit-card hidden role="region" aria-live="polite" aria-label="Booking confirmation and photo ID verification"></div>

          <form class="up-form" data-up-form novalidate>
            <div class="up-section" data-up-guest-section>
              <h3 class="up-section-title">1. Guest details</h3>
              <div class="up-ogid-bar" data-up-ogid-bar>
                <span data-up-ogid-status>Have an Oilgate ID? Sign in to pre-fill details &amp; save your card.</span>
                <button type="button" class="up-ogid-link" data-up-ogid-signin>Sign in with Oilgate ID</button>
              </div>
              ${
                isDepositOnly
                  ? `
              <div class="up-fields-two">
                <div class="up-field">
                  <label for="up-reservation-id">Reservation confirmation ID</label>
                  <input id="up-reservation-id" name="lodgifyReservationId" type="text" required value="${escapeHtml(state.lodgifyReservationId)}" placeholder="LDG-12345">
                  <p class="up-field-error" id="up-err-reservation" hidden></p>
                </div>
                <div class="up-field">
                  <label for="up-channel-source">Booking source</label>
                  <select id="up-channel-source" name="channelSource">${channelOptionsHtml}</select>
                </div>
              </div>
              `
                  : ''
              }
              <div class="up-fields-two">
                <div class="up-field">
                  <label for="up-guest-name">Full name</label>
                  <input id="up-guest-name" name="guestName" type="text" autocomplete="name" required placeholder="Alex Jordan">
                  <p class="up-field-error" id="up-err-name" hidden></p>
                </div>
                <div class="up-field">
                  <label for="up-guest-email">Email for receipt &amp; refund confirmation</label>
                  <input id="up-guest-email" name="guestEmail" type="email" autocomplete="email" required placeholder="alex@example.com">
                  <p class="up-field-error" id="up-err-email" hidden></p>
                </div>
              </div>
              <div class="up-field">
                <label for="up-guest-phone">Mobile phone (required for ID verification &amp; door code texts)</label>
                <input id="up-guest-phone" name="guestPhone" type="tel" autocomplete="tel" required placeholder="(330) 555-0142">
                <p class="up-field-error" id="up-err-phone" hidden></p>
              </div>
              <div class="up-field up-referral-field" data-up-referral-wrap ${isDepositOnly ? 'hidden' : ''}>
                <label for="up-referral-code">Referral code <span class="up-optional">(optional)</span></label>
                <input id="up-referral-code" name="referralCode" type="text" autocomplete="off" maxlength="32" placeholder="e.g. OG-FRIEND12" value="${escapeHtml(state.referralCode)}">
                <p class="up-field-hint" data-up-referral-hint>${state.referralCode ? 'Referral link applied automatically.' : 'Have a friend&#39;s Oilgate referral code? Enter it here.'}</p>
              </div>
              <div class="up-rewards-box" data-up-rewards-box hidden>
                <label class="up-checkbox up-rewards-toggle">
                  <input type="checkbox" id="up-redeem-rewards" name="redeemRewards">
                  <span>
                    <strong>Redeem Oilgate ID Rewards</strong>
                    <span class="up-rewards-sub" data-up-rewards-sub>2,000 pts = $1 &middot; up to 100% of stay subtotal (refundable deposit stays separate).</span>
                  </span>
                </label>
              </div>
            </div>

            <div class="up-section" id="up-payment-section" data-up-payment-section>
              <h3 class="up-section-title">2. Payment method</h3>

              <div class="up-method-grid" data-up-method-grid role="group" aria-label="Choose payment method">
                ${renderMethodButtons(validation.capabilities.wallets)}
              </div>
              <p class="up-method-hint" data-up-method-hint hidden role="status" aria-live="polite"></p>

              <div data-up-stripe-area hidden>
                <div class="up-express-wrap" data-up-express-wrap hidden>
                  <div class="up-express-slot" data-up-express-slot="google-pay" hidden><div id="up-express-google-pay"></div></div>
                  <div class="up-express-slot" data-up-express-slot="amazon-pay" hidden><div id="up-express-amazon-pay"></div></div>
                  <div class="up-express-slot" data-up-express-slot="apple-pay" hidden><div id="up-express-apple-pay"></div></div>
                </div>
                <div id="up-payment-element" class="up-payment-element"></div>
                <div id="up-paypal-venmo-slot" class="up-paypal-slot" hidden></div>
                <div class="up-save-card-row" data-up-save-card-wrap hidden>
                  <label class="up-checkbox">
                    <input type="checkbox" id="up-save-card" name="saveCard" checked>
                    <span>Save card for future stays (Oilgate ID)</span>
                  </label>
                </div>
              </div>

              <div class="up-preview-box" data-up-preview-box>
                <p class="up-preview-title">Test checkout mode</p>
                <p class="up-preview-copy">
                  ${
                    validation.errors.length
                      ? 'Online checkout paused due to configuration validation.'
                      : 'Interactive card and digital wallet test mode is active. No real charge can be made.'
                  }
                </p>
                <div class="up-preview-actions">
                  <button type="button" class="btn-reserve up-submit-btn" data-up-preview-submit>
                    Run test checkout
                  </button>
                  <a class="btn-ghost up-fallback-link" data-up-fallback-link href="${escapeHtml(buildLodgifyFallbackUrl(state))}" target="_blank" rel="noopener noreferrer">
                    Continue to partner checkout
                  </a>
                </div>
              </div>
            </div>

            <div class="up-terms-row">
              <label class="up-checkbox">
                <input type="checkbox" id="up-terms" name="termsAccepted" required>
                <span>I am at least 18 years old and agree to the Akron house rules (smoke-free, pet-free, quiet hours 10 PM &ndash; 10 AM), refundable security deposit terms, and post-booking photo ID check.</span>
              </label>
              <p class="up-field-error" id="up-err-terms" hidden></p>
            </div>

            <div class="up-form-msg" data-up-msg role="status" aria-live="polite"></div>

            <div class="up-submit-row" data-up-stripe-submit-row hidden>
              <button type="submit" class="btn-reserve up-submit-btn" data-up-pay-btn>
                Confirm &amp; Pay <span data-up-btn-total></span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  `;

  const form = root.querySelector('[data-up-form]');
  const staySelect = root.querySelector('#up-stay-select');
  const arrivalInput = root.querySelector('#up-arrival');
  const departureInput = root.querySelector('#up-departure');
  const guestsSelect = root.querySelector('#up-guests');
  const reservationInput = root.querySelector('#up-reservation-id');
  const channelSelect = root.querySelector('#up-channel-source');
  const nameInput = root.querySelector('#up-guest-name');
  const emailInput = root.querySelector('#up-guest-email');
  const phoneInput = root.querySelector('#up-guest-phone');
  const referralInput = root.querySelector('#up-referral-code');
  const referralHintEl = root.querySelector('[data-up-referral-hint]');
  const rewardsBoxEl = root.querySelector('[data-up-rewards-box]');
  const rewardsToggleInput = root.querySelector('#up-redeem-rewards');
  const rewardsSubEl = root.querySelector('[data-up-rewards-sub]');
  const termsInput = root.querySelector('#up-terms');
  const msgEl = root.querySelector('[data-up-msg]');
  const returnStatusEl = root.querySelector('[data-up-return-status]');
  const diditCardEl = root.querySelector('[data-up-didit-card]');
  const OVR_LAST_BOOKING_KEY = 'ovr_last_booking';

  function getDiditEndpoint() {
    return resolvedConfig.diditSessionEndpoint || 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/didit-create-session';
  }

  function getCurrentOilgateUserId() {
    try {
      const acc = window.OilgateAccount;
      return (acc?.getSession?.() || acc?.session)?.user?.id || acc?.user?.id || null;
    } catch { return null; }
  }

  function savePendingBookingContext(overrideRef) {
    try {
      const ctx = {
        bookingRef: overrideRef || state.activeBookingRef || state.activeDepositRef || '',
        guestName: state.guestName || '',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        oilgateUserId: getCurrentOilgateUserId() || '',
        propertyId: state.propertyId || '',
        arrival: state.arrival || '',
        departure: state.departure || '',
        isDepositOnly: Boolean(isDepositOnly),
        savedAt: new Date().toISOString()
      };
      window.sessionStorage?.setItem(OVR_LAST_BOOKING_KEY, JSON.stringify(ctx));
      return ctx;
    } catch { return null; }
  }

  function loadPendingBookingContext() {
    try {
      const raw = window.sessionStorage?.getItem(OVR_LAST_BOOKING_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  const shellEl = root.querySelector('.up-shell');
  const summaryAsideEl = root.querySelector('[data-up-stay-review]');
  const panelHeadEl = root.querySelector('.up-panel-head');
  const panelLeadEl = root.querySelector('.up-lead');

  function formatShortDateUtc(iso) {
    if (!iso) return '';
    const d = new Date(String(iso).length === 10 ? iso + 'T12:00:00Z' : iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function formatDepositStatusText(depositCents, depositStatus, depositReleasedAt) {
    const cents = Number.isFinite(Number(depositCents)) ? Number(depositCents) : 0;
    const s = String(depositStatus || (cents > 0 ? 'held' : 'none')).toLowerCase();
    if (cents <= 0 || s === 'none' || s === 'not_applicable') return '$0 (security deposit waived)';
    const amt = cents % 100 === 0 ? '$' + (cents / 100) : formatUsd(cents);
    if (s === 'released' || s === 'refunded_full') return amt + ' refundable deposit · Released' + (depositReleasedAt ? ' on ' + formatShortDateUtc(depositReleasedAt) : '');
    if (s === 'refunded_partial') return amt + ' refundable deposit · Partially released';
    if (s === 'inspection_pending') return amt + ' refundable deposit · Inspection pending';
    if (s === 'deducted' || s === 'retained') return amt + ' refundable deposit · Deducted';
    if (s === 'pending') return amt + ' refundable deposit · Pending';
    return amt + ' refundable deposit · Held (releases after checkout inspection)';
  }
  function formatStaySummaryData(model = {}) {
    const saved = loadPendingBookingContext() || {};
    const propId = model.propertyId || saved.propertyId || state.propertyId || '603326';
    const prop = PROPERTIES[propId] || PROPERTIES['603326'] || { name: 'Oakdale / Unit 1' };
    const arrival = model.arrival || saved.arrival || state.arrival || '';
    const departure = model.departure || saved.departure || state.departure || '';
    const guests = Number(model.guests || saved.guests || state.guests || 2);
    let q = null;
    try { q = computeQuote(); } catch {}
    let totalDisplay = model.totalDisplay || saved.totalDisplay || '';
    if (!totalDisplay) totalDisplay = q?.formatted?.total || '';
    const rawDep = model.depositCents ?? saved.depositCents ?? q?.depositAmountCents;
    const depositCents = Number.isFinite(Number(rawDep)) ? Number(rawDep) : 0;
    const depositStatus = model.depositStatus || saved.depositStatus || (depositCents > 0 ? 'held' : 'none');
    const depositReleasedAt = model.depositReleasedAt || saved.depositReleasedAt || null;
    return { propertyName: model.propertyName || prop.name || 'Oilgate Vacation Rentals', streetAddress: model.streetAddress || prop.streetAddress || '', arrival, departure, guests, totalDisplay, depositCents, depositStatus, depositReleasedAt, hasDates: Boolean(arrival && departure) };
  }

  function enterConfirmedView(isVerified) {
    if (shellEl) shellEl.classList.add('is-confirmed-view');
    if (summaryAsideEl) summaryAsideEl.hidden = true;
    if (panelHeadEl) panelHeadEl.hidden = true;
    if (panelLeadEl) panelLeadEl.hidden = true;
    if (form) form.hidden = true;
    if (returnStatusEl) returnStatusEl.hidden = true;
    const ht = document.querySelector('[data-checkout-hero-title]');
    const hl = document.querySelector('[data-checkout-hero-lead]');
    if (ht) ht.textContent = isVerified ? 'Booking confirmed — You’re all set!' : 'Booking confirmed';
    if (hl) hl.textContent = isVerified
      ? 'Photo ID verified · Check-in 3:00 PM · Door code activates 2:45 PM · Check-out 11:00 AM'
      : '1 quick step before check-in: Complete your 30-second photo ID check to activate your smart-lock door code.';
  }

  function renderStaySummaryBlock(stay, { showTotal = true, showStreetAddress = false } = {}) {
    if (!stay) return '';
    const datesLine = stay.hasDates ? escapeHtml(stay.arrival + ' → ' + stay.departure) : 'Confirmed stay dates';
    const guestsLine = escapeHtml(String(stay.guests) + (stay.guests === 1 ? ' guest' : ' guests'));
    const depAmt = stay.depositCents > 0 ? (stay.depositCents % 100 === 0 ? '$' + (stay.depositCents / 100) : formatUsd(stay.depositCents)) : '$0';
    const depNote = stay.depositCents > 0 ? '(includes ' + depAmt + ' refundable deposit)' : '(security deposit waived)';
    const totalLine = showTotal && stay.totalDisplay
      ? '<div><dt>Total paid</dt><dd>' + escapeHtml(stay.totalDisplay) + ' <span class="up-conf-sub">' + escapeHtml(depNote) + '</span></dd></div>' : '';
    const addrLine = showStreetAddress && stay.streetAddress
      ? '<div><dt>Property address</dt><dd data-up-verified-address><strong>' + escapeHtml(stay.streetAddress) + '</strong></dd></div>' : '';
    return '<div class="up-conf-stay" data-up-confirmed-stay><h4 class="up-conf-section-label">Stay summary</h4><dl class="up-conf-dl">' +
      '<div><dt>Home</dt><dd>' + escapeHtml(stay.propertyName) + '</dd></div>' +
      addrLine +
      '<div><dt>Dates</dt><dd>' + datesLine + '</dd></div>' +
      '<div><dt>Guests</dt><dd>' + guestsLine + '</dd></div>' + totalLine + '</dl></div>';
  }

  function renderCheckinGrid(stay = null) {
    const depLine = formatDepositStatusText(stay?.depositCents, stay?.depositStatus, stay?.depositReleasedAt);
    return '<div class="up-conf-checkin" data-up-checkin-card><h4 class="up-conf-section-label">Check-in &amp; stay details</h4><ul class="up-conf-facts">' +
      '<li><strong>Check-in:</strong> 3:00 PM</li>' +
      '<li><strong>Door code activates:</strong> 2:45 PM on check-in day</li>' +
      '<li><strong>Check-out:</strong> 11:00 AM</li>' +
      '<li><strong>Security deposit:</strong> <span data-up-deposit-status>' + escapeHtml(depLine) + '</span></li>' +
      '<li><strong>Included:</strong> Free parking &amp; Wi-Fi</li></ul></div>';
  }

  function renderDiditCard(model = {}) {
    if (!diditCardEl) return;
    const status = String(model.status || 'pending').toLowerCase();
    const alreadyVerified = Boolean(model.alreadyVerified);
    const isVerified = alreadyVerified || status === 'approved';
    const bookingRef = String(model.bookingRef || '').trim();
    const verificationUrl = String(model.verificationUrl || '').trim();
    const configured = model.configured !== false;
    const noteText = String(model.note || '').trim();
    const stay = formatStaySummaryData(model);

    enterConfirmedView(isVerified);
    diditCardEl.hidden = false;
    diditCardEl.dataset.confirmedState = isVerified ? 'verified' : (status === 'in_review' ? 'in_review' : 'pending');
    diditCardEl.className = isVerified ? 'up-didit-card up-confirmed-screen is-verified' : 'up-didit-card up-confirmed-screen is-pending';
    const refHtml = bookingRef ? '<span class="up-didit-ref">Ref: ' + escapeHtml(bookingRef) + '</span>' : '';

    if (isVerified) {
      const subCopy = alreadyVerified
        ? 'Photo ID already verified on your Oilgate ID &mdash; no extra check needed. Your smart-lock door code will activate automatically at 2:45 PM on check-in day.'
        : 'Your photo ID is verified and your stay is ready. Your smart-lock door code will activate automatically at 2:45 PM on check-in day.';
      diditCardEl.innerHTML =
        '<div class="up-didit-head"><span class="up-didit-confirmed is-verified">&#10003; Booking confirmed &middot; Photo ID Verified</span>' + refHtml + '</div>' +
        '<h2 class="up-conf-hero-title">You&#39;re all set!</h2>' +
        '<p class="up-didit-copy">' + subCopy + '</p>' + renderCheckinGrid(stay) +
        (model.showStaySummary !== false ? renderStaySummaryBlock(stay, { showTotal: Boolean(model.totalDisplay || loadPendingBookingContext()?.totalDisplay), showStreetAddress: true }) : '') +
        '<div class="up-conf-footer-links"><a class="up-didit-check-btn" href="../index.html">Back to Oilgate Vacation Rentals</a></div>';
      return;
    }

    const headHtml = '<div class="up-didit-head"><span class="up-didit-confirmed">&#10003; Booking confirmed</span>' + refHtml + '</div>';
    if (status === 'in_review') {
      diditCardEl.innerHTML = headHtml +
        '<div class="up-conf-action-box"><h3 class="up-didit-title">Photo ID submitted &mdash; quick review in progress</h3>' +
        '<p class="up-didit-copy">Thanks for completing your photo ID check! We will notify you by text and email as soon as your door code is ready for 2:45 PM activation on check-in day.</p>' +
        '<div class="up-didit-actions"><button type="button" class="up-didit-check-btn" data-up-didit-check>Refresh verification status</button></div></div>' +
        renderStaySummaryBlock(stay, { showStreetAddress: false }) + renderCheckinGrid(stay);
    } else {
      const bodyCopy = !configured
        ? 'Complete your 30-second photo ID check before check-in so your smart-lock door code activates at 2:45 PM. Check-in is at 3:00 PM; we will text and email your secure link shortly.'
        : 'Complete your 30-second photo ID check now to unlock your stay. Check-in is at 3:00 PM and your smart-lock door code activates at 2:45 PM on check-in day once your photo ID is verified. We also texted and emailed you this link so you can finish anytime before check-in.';
      const primaryBtn = verificationUrl
        ? '<a class="btn-reserve up-didit-btn" href="' + escapeHtml(verificationUrl) + '"' + (verificationUrl.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"') + '>Verify Photo ID Now &rarr;</a>' : '';
      diditCardEl.innerHTML = headHtml +
        '<div class="up-conf-action-box is-amber" data-up-didit-action-box>' +
        '<h3 class="up-didit-title">1 quick step before check-in: Verify your photo ID (30 sec)</h3>' +
        '<p class="up-didit-copy">' + bodyCopy + '</p>' +
        '<div class="up-didit-actions">' + primaryBtn + '<button type="button" class="up-didit-check-btn" data-up-didit-check>I&#39;ve completed ID verification</button></div>' +
        (noteText ? '<p class="up-didit-meta">' + escapeHtml(noteText) + '</p>' : '') +
        '</div>' + renderStaySummaryBlock(stay, { showStreetAddress: false }) + renderCheckinGrid(stay);
    }

    const checkBtn = diditCardEl.querySelector('[data-up-didit-check]');
    if (checkBtn) {
      checkBtn.addEventListener('click', () => {
        checkBtn.disabled = true; checkBtn.textContent = 'Checking status...';
        pollDiditStatus(bookingRef || state.activeBookingRef || '', { autoPoll: false, sessionId: model.sessionId || '', fallbackModel: model });
      });
    }
  }

  async function pollDiditStatus(bookingRef, { autoPoll = false, attempt = 0, sessionId = '', urlStatus = '', fallbackModel = {} } = {}) {
    const saved = loadPendingBookingContext() || {};
    const ref = String(bookingRef || saved.bookingRef || '').trim();
    const sid = String(sessionId || saved.diditSessionId || '').trim();
    const normUrlStatus = String(urlStatus || '').trim().toLowerCase();
    const guestPhone = fallbackModel.guestPhone || saved.guestPhone || state.guestPhone || '';
    if (normUrlStatus === 'approved') {
      renderDiditCard({ bookingRef: ref, sessionId: sid, guestPhone, status: 'approved', configured: true, showStaySummary: Boolean(saved.propertyId || ref) });
    }
    if (!ref && !sid) {
      if (normUrlStatus !== 'approved') {
        renderDiditCard({ bookingRef: '', guestPhone, status: normUrlStatus === 'in_review' ? 'in_review' : 'pending', configured: true, note: 'Returned from photo ID verification. If you just finished, your door code will activate at 2:45 PM on check-in day.' });
      }
      return;
    }
    try {
      const qs = new URLSearchParams();
      if (sid) qs.set('verificationSessionId', sid);
      if (ref) qs.set('bookingRef', ref);
      const res = await fetch(getDiditEndpoint() + '?' + qs.toString(), { method: 'GET', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      const rawDbStatus = String(data.status || '').toLowerCase();
      const effectiveStatus = (normUrlStatus === 'approved' || rawDbStatus === 'approved' || data.doorCodeEligible)
        ? 'approved' : (rawDbStatus || (normUrlStatus === 'in_review' ? 'in_review' : 'pending'));
      renderDiditCard({
        bookingRef: ref, sessionId: data.sessionId || sid, guestPhone, status: effectiveStatus,
        alreadyVerified: Boolean(data.alreadyVerified),
        verificationUrl: data.verificationUrl || saved.diditUrl || fallbackModel.verificationUrl || '',
        configured: effectiveStatus !== 'pending_setup', showStaySummary: Boolean(saved.propertyId || ref),
        note: (effectiveStatus === 'pending' || effectiveStatus === 'in_progress') ? 'Still awaiting verification confirmation. Tap "I’ve completed ID verification" once finished.' : ''
      });
      if (autoPoll && (effectiveStatus === 'pending' || effectiveStatus === 'in_progress') && attempt < 4) {
        window.setTimeout(() => pollDiditStatus(ref, { autoPoll: true, attempt: attempt + 1, sessionId: sid, urlStatus: normUrlStatus, fallbackModel }), 4000);
      }
    } catch {
      if (normUrlStatus !== 'approved') {
        renderDiditCard({ bookingRef: ref, sessionId: sid, guestPhone, status: fallbackModel.status || 'pending', verificationUrl: fallbackModel.verificationUrl || saved.diditUrl || '', configured: true, note: 'Could not refresh status right now. Your link is still active in your text & email.' });
      }
    }
  }

  async function triggerDiditVerification(bookingCtx = {}) {
    const saved = loadPendingBookingContext() || {};
    const bookingRef = String(bookingCtx.bookingRef || saved.bookingRef || state.activeBookingRef || '').trim();
    const guestName = String(bookingCtx.guestName || saved.guestName || state.guestName || '').trim();
    const guestEmail = String(bookingCtx.guestEmail || saved.guestEmail || state.guestEmail || '').trim();
    const guestPhone = String(bookingCtx.guestPhone || saved.guestPhone || state.guestPhone || '').trim();
    const oilgateUserId = String(bookingCtx.oilgateUserId || saved.oilgateUserId || getCurrentOilgateUserId() || '').trim();
    const baseReturn = (resolvedConfig.returnUrl || window.location.href.split('?')[0]).split('?')[0];
    const returnUrl = baseReturn + '?didit_return=1' + (bookingRef ? '&booking_ref=' + encodeURIComponent(bookingRef) : '');
    let totalDisplay = '';
    try { totalDisplay = computeQuote()?.formatted?.total || ''; } catch {}
    renderDiditCard({ bookingRef, guestPhone, totalDisplay, status: 'pending', configured: true, note: 'Preparing your secure 30-second photo ID link...' });
    try {
      const res = await fetch(getDiditEndpoint(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingRef, guestName, guestEmail, guestPhone, oilgateUserId: oilgateUserId || undefined, returnUrl })
      });
      const data = await res.json().catch(() => ({}));
      if (data.verificationUrl || data.sessionId) {
        try { window.sessionStorage?.setItem(OVR_LAST_BOOKING_KEY, JSON.stringify({ ...saved, bookingRef, guestName, guestEmail, guestPhone, oilgateUserId, totalDisplay, diditSessionId: data.sessionId || saved.diditSessionId || '', diditUrl: data.verificationUrl || saved.diditUrl || '' })); } catch {}
      }
      renderDiditCard({
        bookingRef, sessionId: data.sessionId || '', guestPhone, totalDisplay,
        status: data.status || 'pending', alreadyVerified: Boolean(data.alreadyVerified),
        verificationUrl: data.verificationUrl || '', configured: data.configured !== false,
        note: (data.smsStatus === 'sent' || data.smsStatus === 'dispatched') ? 'Verification link sent to your phone and email.' : ''
      });
    } catch {
      renderDiditCard({ bookingRef, guestPhone, totalDisplay, status: 'pending_setup', configured: false });
    }
  }
  const stripeArea = root.querySelector('[data-up-stripe-area]');
  const stripeSubmitRow = root.querySelector('[data-up-stripe-submit-row]');
  const previewBox = root.querySelector('[data-up-preview-box]');
  const previewBtn = root.querySelector('[data-up-preview-submit]');
  const payBtn = root.querySelector('[data-up-pay-btn]');
  const btnTotal = root.querySelector('[data-up-btn-total]');
  const methodGrid = root.querySelector('[data-up-method-grid]');
  const methodHintEl = root.querySelector('[data-up-method-hint]');
  const paymentSectionEl = root.querySelector('[data-up-payment-section]');
  const expressWrapEl = root.querySelector('[data-up-express-wrap]');
  const paymentMountEl = root.querySelector('#up-payment-element');
  const paypalSlotEl = root.querySelector('#up-paypal-venmo-slot');

  const todayIso = new Date().toISOString().slice(0, 10);
  if (arrivalInput) arrivalInput.min = todayIso;
  if (departureInput) departureInput.min = addDaysIso(todayIso, 1);

  const setFieldError = (inputEl, errId, text) => {
    const errEl = root.querySelector(`#${errId}`);
    if (!errEl) return;
    if (text) {
      inputEl?.setAttribute('aria-invalid', 'true');
      inputEl?.setAttribute('aria-describedby', errId);
      errEl.textContent = text;
      errEl.hidden = false;
    } else {
      inputEl?.removeAttribute('aria-invalid');
      inputEl?.removeAttribute('aria-describedby');
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  const setMethodHint = (text, isWarn = false) => {
    if (!methodHintEl) return;
    if (!text) {
      methodHintEl.textContent = '';
      methodHintEl.hidden = true;
      methodHintEl.classList.remove('is-warn');
      return;
    }
    methodHintEl.textContent = text;
    methodHintEl.hidden = false;
    methodHintEl.classList.toggle('is-warn', Boolean(isWarn));
  };

  const selectPaymentMethod = (method, { userInitiated = false } = {}) => {
    const normalized = method || 'card';
    state.selectedMethod = normalized;
    if (methodGrid) methodGrid.setAttribute('data-selected-method', normalized);
    if (paymentSectionEl) paymentSectionEl.setAttribute('data-selected-method', normalized);

    root.querySelectorAll('.up-method-btn').forEach(btn => {
      const active = btn.getAttribute('data-method') === normalized;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const isCard = normalized === 'card';
    const isExpressWallet = normalized === 'google-pay' || normalized === 'amazon-pay' || normalized === 'apple-pay';
    const isCashApp = normalized === 'cashapp';
    const isBank = normalized === 'bank';
    const isPaypalVenmo = normalized === 'paypal' || normalized === 'venmo';
    const label = METHOD_DISPLAY_NAMES[normalized] || normalized;

    if (expressWrapEl) expressWrapEl.classList.remove('is-highlighted');
    if (paypalSlotEl) paypalSlotEl.classList.remove('is-highlighted');
    if (paymentMountEl) paymentMountEl.classList.remove('is-highlighted', 'is-collapsed');
    root.querySelectorAll('[data-up-express-slot]').forEach(slot => { slot.hidden = true; });

    const canShowSaveCard = Boolean(typeof lastOgSignedIn !== 'undefined' && lastOgSignedIn);

    if (isCard) {
      if (paymentMountEl) paymentMountEl.hidden = false;
      if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = !canShowSaveCard;
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      setMethodHint('', false);
      if (userInitiated) { try { state.paymentElement?.focus?.(); } catch {} }
      return;
    }

    if (isExpressWallet) {
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = true;
      const targetSlot = root.querySelector(`[data-up-express-slot="${normalized}"]`);
      const isReady = Boolean(state.expressReady?.[normalized]);
      const isLoaded = Boolean(state.expressLoaded?.[normalized]);

      if (isReady && targetSlot && expressWrapEl) {
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        expressWrapEl.hidden = false;
        targetSlot.hidden = false;
        expressWrapEl.classList.add('is-highlighted');
        setMethodHint('', false);
      } else {
        if (paymentMountEl) paymentMountEl.hidden = false;
        if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
        if (expressWrapEl) expressWrapEl.hidden = true;
        if (!isLoaded && state.stripeReady) {
          setMethodHint('', false);
        } else {
          setMethodHint(`${label} is not available in this browser \u2014 complete checkout with Card below, or pick another wallet above.`, false);
        }
      }
      return;
    }

    if (isPaypalVenmo) {
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = true;
      const paypalBtnSlot = root.querySelector('[data-up-paypal-slot="paypal"]');
      const venmoBtnSlot = root.querySelector('[data-up-paypal-slot="venmo"]');
      if (paypalSlotEl) { paypalSlotEl.hidden = false; paypalSlotEl.classList.add('is-highlighted'); }

      if (normalized === 'venmo' && state.venmoDirectMounted) {
        if (paypalBtnSlot) paypalBtnSlot.hidden = true;
        if (venmoBtnSlot) venmoBtnSlot.hidden = false;
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        setMethodHint('', false);
      } else if (state.paypalMounted) {
        if (paypalBtnSlot) paypalBtnSlot.hidden = false;
        if (venmoBtnSlot) venmoBtnSlot.hidden = true;
        if (paymentMountEl) paymentMountEl.hidden = true;
        if (stripeSubmitRow) stripeSubmitRow.hidden = true;
        if (normalized === 'venmo') {
          setMethodHint('Venmo checkout completes through PayPal below.', false);
        } else {
          setMethodHint('', false);
        }
      } else {
        if (paymentMountEl) paymentMountEl.hidden = false;
        if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
        setMethodHint('', false);
      }
      return;
    }

    if (isCashApp || isBank) {
      if (paymentMountEl) paymentMountEl.hidden = false;
      if (stripeSubmitRow && !stripeArea.hidden) stripeSubmitRow.hidden = false;
      if (expressWrapEl) expressWrapEl.hidden = true;
      if (paypalSlotEl) paypalSlotEl.hidden = true;
      setMethodHint('', false);
      return;
    }

    setMethodHint(`${label} selected.`, false);
  };

  if (methodGrid) {
    methodGrid.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.up-method-btn');
      if (!btn) return;
      const method = btn.getAttribute('data-method');
      if (method) selectPaymentMethod(method, { userInitiated: true });
    });
  }

  const syncFallbackLinks = () => {
    const href = buildLodgifyFallbackUrl({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests
    });
    root.querySelectorAll('[data-up-fallback-link]').forEach(a => {
      a.href = href;
    });
  };

  const renderQuote = () => {
    const quote = computeQuote();
    const prop = PROPERTIES[state.propertyId];
    if (prop) {
      const img = root.querySelector('[data-up-prop-img]');
      img.src = prop.image;
      img.alt = prop.name;
      root.querySelector('[data-up-prop-name]').textContent = prop.name;
      root.querySelector('[data-up-prop-meta]').textContent = prop.subtitle;
    }

    syncFallbackLinks();

    if (!quote.ok) {
      if (!isDepositOnly) {
        root.querySelector('[data-up-rate-label]').textContent = 'Select valid dates';
        root.querySelector('[data-up-subtotal]').textContent = '\u2014';
        root.querySelector('[data-up-tax]').textContent = '\u2014';
      }
      root.querySelector('[data-up-deposit]').textContent = '\u2014';
      root.querySelector('[data-up-total]').textContent = '\u2014';
      if (btnTotal) btnTotal.textContent = '';
      if (!isDepositOnly || state.lodgifyReservationId) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = quote.error;
      }
      return quote;
    }

    if (msgEl.classList.contains('is-error')) {
      msgEl.textContent = '';
      msgEl.className = 'up-form-msg';
    }

    if (!isDepositOnly) {
      root.querySelector('[data-up-rate-label]').textContent = `${quote.formatted.nightlyRate} \u00d7 ${quote.nights} ${quote.nights === 1 ? 'night' : 'nights'}`;
      root.querySelector('[data-up-subtotal]').textContent = quote.formatted.lodgingSubtotal;
      root.querySelector('[data-up-tax]').textContent = quote.formatted.estimatedTax;
    }

    const depositRow = root.querySelector('[data-up-deposit-row]');
    const depositCard = root.querySelector('[data-up-deposit-card]');
    const showDeposit = (quote.depositAmountCents || 0) > 0;
    if (depositRow) depositRow.hidden = !showDeposit;
    if (depositCard) depositCard.hidden = !showDeposit;
    root.querySelector('[data-up-deposit]').textContent = quote.formatted.securityDeposit || '$0.00';

    const pointsRow = root.querySelector('[data-up-points-row]');
    const pointsLabel = root.querySelector('[data-up-points-label]');
    const pointsDiscountEl = root.querySelector('[data-up-points-discount]');
    let appliedDiscountCents = 0;
    let appliedPoints = 0;
    if (!isDepositOnly && state.redeemRewards && state.pointsBalance >= 2000) {
      const maxCentsFromPts = Math.floor((state.pointsBalance * 100) / 2000);
      const staySubtotalCents = Number(quote.stayTotalCents || 0);
      appliedDiscountCents = Math.min(staySubtotalCents, maxCentsFromPts);
      appliedPoints = Math.min(state.pointsBalance, Math.ceil((appliedDiscountCents * 2000) / 100));
    }
    state.pointsDiscountCents = appliedDiscountCents;
    state.redeemPoints = appliedPoints;
    if (pointsRow) pointsRow.hidden = appliedDiscountCents <= 0;
    if (pointsLabel && appliedPoints > 0) pointsLabel.textContent = `Oilgate ID Rewards (${appliedPoints.toLocaleString('en-US')} pts)`;
    if (pointsDiscountEl) pointsDiscountEl.textContent = `-${formatUsd(appliedDiscountCents)}`;

    const effectiveTotalCents = Math.max(0, Number(quote.totalCents || 0) - appliedDiscountCents);
    const effectiveTotalStr = formatUsd(effectiveTotalCents);
    root.querySelector('[data-up-total]').textContent = effectiveTotalStr;
    if (btnTotal) btnTotal.textContent = effectiveTotalStr;
    return { ...quote, pointsRedeemed: appliedPoints, pointsDiscountCents: appliedDiscountCents, totalCents: effectiveTotalCents, formatted: { ...quote.formatted, total: effectiveTotalStr } };
  };

  const validateGuestInputs = () => {
    if (reservationInput) {
      state.lodgifyReservationId = reservationInput.value.trim();
    }
    if (channelSelect) {
      state.channelSource = channelSelect.value;
    }
    state.guestName = nameInput.value.trim();
    state.guestEmail = emailInput.value.trim();
    state.guestPhone = phoneInput.value.trim();
    state.termsAccepted = termsInput.checked;

    let firstInvalid = null;

    if (departureInput) {
      state.departure = departureInput.value.trim();
      if (!state.departure) {
        setFieldError(departureInput, 'up-err-departure', 'Select your check-out date.');
        firstInvalid ||= departureInput;
      } else {
        setFieldError(departureInput, 'up-err-departure', '');
      }
    }

    if (isDepositOnly && reservationInput) {
      if (state.lodgifyReservationId.length < 2) {
        setFieldError(reservationInput, 'up-err-reservation', 'Enter your reservation confirmation ID.');
        firstInvalid ||= reservationInput;
      } else {
        setFieldError(reservationInput, 'up-err-reservation', '');
      }
    }

    if (state.guestName.length < 2) {
      setFieldError(nameInput, 'up-err-name', 'Enter the primary guest name.');
      firstInvalid ||= nameInput;
    } else {
      setFieldError(nameInput, 'up-err-name', '');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.guestEmail)) {
      setFieldError(emailInput, 'up-err-email', 'Enter a valid email address for receipt and refund confirmation.');
      firstInvalid ||= emailInput;
    } else {
      setFieldError(emailInput, 'up-err-email', '');
    }

    const phoneDigits = state.guestPhone.replace(/\D/g, '');
    if (phoneDigits.length < 10) {
      setFieldError(phoneInput, 'up-err-phone', 'Enter a valid 10-digit mobile phone number for check-in updates.');
      firstInvalid ||= phoneInput;
    } else {
      setFieldError(phoneInput, 'up-err-phone', '');
    }

    if (!state.termsAccepted) {
      setFieldError(termsInput, 'up-err-terms', 'Please confirm you are 18+ and accept the house rules.');
      firstInvalid ||= termsInput;
    } else {
      setFieldError(termsInput, 'up-err-terms', '');
    }

    if (firstInvalid) {
      firstInvalid.focus();
      return false;
    }
    return true;
  };

  const initializeStripeElements = async () => {
    if (!validation.readyForStripe) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    stripeArea.hidden = false;
    stripeSubmitRow.hidden = false;
    previewBox.hidden = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Preparing secure payment options\u2026';

    try {
      const StripeCtor = await loadExternalScript('https://js.stripe.com/v3/', 'stripe');
      const stripe = StripeCtor(resolvedConfig.stripePublishableKey);
      state.stripeInstance = stripe;

      const returnedClientSecret = urlParams.get('payment_intent_client_secret');
      if (returnedClientSecret) {
        const { paymentIntent } = await stripe.retrievePaymentIntent(returnedClientSecret);
        if (paymentIntent) {
          returnStatusEl.hidden = false;
          if (paymentIntent.status === 'succeeded') {
            returnStatusEl.className = 'up-status-banner is-success';
            returnStatusEl.textContent = isDepositOnly
              ? `Refundable security deposit received (${paymentIntent.id}). Check your email for confirmation.`
              : `Payment and refundable security deposit received (${paymentIntent.id}). Check your email for arrival details.`;
            const savedCtx = loadPendingBookingContext() || {};
            triggerDiditVerification({
              ...savedCtx,
              bookingRef: savedCtx.bookingRef || paymentIntent.id
            });
          } else if (paymentIntent.status === 'processing') {
            returnStatusEl.className = 'up-status-banner is-info';
            returnStatusEl.textContent = 'Your payment is processing. Confirmation will arrive by email shortly.';
          } else {
            returnStatusEl.className = 'up-status-banner is-error';
            returnStatusEl.textContent = 'Payment was not completed. Please choose a payment method and try again.';
          }
        }
      }

      const payload = buildPaymentIntentPayload({
        checkoutMode: state.checkoutMode,
        propertyId: state.propertyId,
        arrival: state.arrival,
        departure: state.departure,
        checkinDate: state.arrival,
        checkoutDate: state.departure,
        autoRefundDelayHours: state.autoRefundDelayHours,
        guests: state.guests,
        guestName: state.guestName || 'Guest Checkout',
        guestEmail: state.guestEmail || '',
        guestPhone: state.guestPhone || '',
        termsAccepted: state.termsAccepted,
        saveCard: state.saveCard,
        referralCode: state.referralCode,
        redeemPoints: state.redeemRewards ? state.redeemPoints : 0,
        depositAmountCents: quote.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource
      });

      let authToken = null;
      try { authToken = await window.OilgateAccount?.getToken?.(); } catch (_) {}
      const reqHeaders = { 'Content-Type': 'application/json' };
      if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;

      const response = await fetch(resolvedConfig.paymentIntentEndpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload)
      });

      const data = await response.json();
      if (!response.ok || !data.clientSecret) {
        throw new Error(data.error || 'Unable to initialize online payment.');
      }

      state.activeBookingRef = data.bookingRef || null;
      state.activeDepositRef = data.depositRef || null;
      const appearance = buildStripeAppearance(brandTokens || {});
      const elements = stripe.elements({
        clientSecret: data.clientSecret,
        appearance
      });
      state.elements = elements;

      const mountTargetedExpress = (targetWallet, mountSelector, readyKey) => {
        const mountEl = root.querySelector(mountSelector);
        if (!mountEl || !expressWrapEl) return;
        const opts = buildExpressCheckoutOptions({
          buttonType: isDepositOnly ? 'pay' : 'book',
          wallets: resolvedConfig.wallets,
          targetWallet
        });
        let walletElements = null;
        let expressEl = null;
        try {
          walletElements = stripe.elements({
            clientSecret: data.clientSecret,
            appearance
          });
          state.expressElements[targetWallet] = walletElements;
          expressEl = walletElements.create('expressCheckout', opts);
        } catch {
          state.expressLoaded[targetWallet] = true;
          state.expressReady[targetWallet] = false;
          return;
        }
        expressEl.on('ready', ({ availablePaymentMethods }) => {
          state.expressLoaded[targetWallet] = true;
          const avail = Boolean(availablePaymentMethods && availablePaymentMethods[readyKey]);
          state.expressReady[targetWallet] = avail;
          state.expressMethods = { ...(state.expressMethods || {}), [readyKey]: avail };
          if (avail) state.expressAvailable = true;
          selectPaymentMethod(state.selectedMethod || 'card');
        });
        expressEl.on('click', (event) => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before paying.';
            event?.reject?.();
            return;
          }
          msgEl.textContent = '';
          msgEl.className = 'up-form-msg';
          event?.resolve?.({
            emailRequired: true,
            phoneNumberRequired: true
          });
        });
        expressEl.on('confirm', async () => {
          if (!validateGuestInputs()) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = 'Enter your full name, email, mobile phone, and accept the 18+ terms before confirming.';
            return;
          }
          savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
          const { error } = await stripe.confirmPayment({
            elements: walletElements,
            confirmParams: {
              return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
              payment_method_data: {
                billing_details: {
                  name: state.guestName,
                  email: state.guestEmail,
                  phone: state.guestPhone
                }
              }
            }
          });
          if (error) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = error.message || 'Payment could not be completed.';
          }
        });
        expressEl.mount(mountEl);
      };

      if (validation.capabilities.expressCheckoutElement && expressWrapEl) {
        if (validation.capabilities.wallets.googlePay) mountTargetedExpress('google-pay', '#up-express-google-pay', 'googlePay');
        if (validation.capabilities.wallets.amazonPay) mountTargetedExpress('amazon-pay', '#up-express-amazon-pay', 'amazonPay');
        if (validation.capabilities.wallets.applePay && isApplePayBrowserSupported()) mountTargetedExpress('apple-pay', '#up-express-apple-pay', 'applePay');
      }

      const paymentEl = elements.create(
        'payment',
        buildPaymentElementOptions({
          brandName: resolvedConfig.brandName || 'Oilgate Vacation Rentals',
          wallets: resolvedConfig.wallets,
          defaultValues: {
            name: state.guestName,
            email: state.guestEmail,
            phone: state.guestPhone
          }
        })
      );
      state.paymentElement = paymentEl;
      paymentEl.mount(paymentMountEl);
      state.stripeReady = true;
      msgEl.textContent = '';
      selectPaymentMethod(state.selectedMethod || 'card');

      if (validation.capabilities.paypalSdkReady) {
        await mountPaypalVenmoButtons(quote);
      }
    } catch (err) {
      state.stripeReady = false;
      stripeArea.hidden = true;
      stripeSubmitRow.hidden = true;
      previewBox.hidden = false;
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Online checkout is temporarily unavailable. Use partner checkout below.');
    }
  };

  const mountPaypalVenmoButtons = async (quote) => {
    const slot = root.querySelector('#up-paypal-venmo-slot');
    if (!slot || !resolvedConfig?.paypalVenmo?.clientId) return;
    try {
      const sdkUrl = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(resolvedConfig.paypalVenmo.clientId)}&currency=USD&enable-funding=venmo`;
      const paypal = await loadExternalScript(sdkUrl, 'paypal');
      if (!paypal?.Buttons) return;
      slot.innerHTML = '<div id="up-paypal-btn-slot" data-up-paypal-slot="paypal"></div><div id="up-venmo-btn-slot" data-up-paypal-slot="venmo" hidden></div>';
      const sharedPaypalConfig = {
        style: { shape: 'rect', height: 46 },
        onClick: (_data, actions) => {
          if (!validateGuestInputs()) return actions.reject();
          return actions.resolve();
        },
        createOrder: (_data, actions) => {
          if (!validateGuestInputs()) return Promise.reject(new Error('Complete guest details first.'));
          const latestQuote = renderQuote();
          if (!latestQuote?.ok) return Promise.reject(new Error(latestQuote?.error || 'Invalid stay selection.'));
          return actions.order.create({
            purchase_units: [{
              description: isDepositOnly
                ? `Refundable security deposit - ${latestQuote.property.name} (${latestQuote.lodgifyReservationId})`
                : `${latestQuote.property.name} (${latestQuote.arrival} to ${latestQuote.departure})`,
              amount: { currency_code: 'USD', value: (latestQuote.totalCents / 100).toFixed(2) }
            }]
          });
        },
        onApprove: async (_data, actions) => {
          const details = await actions.order.capture();
          const orderId = details?.id || 'confirmed';
          returnStatusEl.hidden = false;
          returnStatusEl.className = 'up-status-banner is-success';
          returnStatusEl.textContent = isDepositOnly
            ? `Refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for confirmation.`
            : `Payment and refundable security deposit received via PayPal/Venmo (${orderId}). Check your email for arrival details.`;
          msgEl.className = 'up-form-msg is-success';
          msgEl.textContent = 'Payment captured cleanly.';
          savePendingBookingContext(orderId);
          triggerDiditVerification({
            bookingRef: orderId,
            guestName: state.guestName,
            guestEmail: state.guestEmail,
            guestPhone: state.guestPhone,
            oilgateUserId: getCurrentOilgateUserId()
          });
          (diditCardEl || returnStatusEl).scrollIntoView({ behavior: 'smooth', block: 'center' });
        },
        onError: (err) => {
          msgEl.className = 'up-form-msg is-error';
          msgEl.textContent = sanitizeUserError(err, 'PayPal / Venmo checkout could not be completed. Please try again.');
        }
      };

      const paypalButtons = paypal.FUNDING?.PAYPAL
        ? paypal.Buttons({ ...sharedPaypalConfig, fundingSource: paypal.FUNDING.PAYPAL })
        : paypal.Buttons(sharedPaypalConfig);
      if (!paypalButtons.isEligible || paypalButtons.isEligible()) {
        await paypalButtons.render('#up-paypal-btn-slot');
        state.paypalMounted = true;
      }

      if (paypal.FUNDING?.VENMO) {
        try {
          const venmoButtons = paypal.Buttons({
            ...sharedPaypalConfig,
            fundingSource: paypal.FUNDING.VENMO
          });
          if (venmoButtons.isEligible && venmoButtons.isEligible()) {
            await venmoButtons.render('#up-venmo-btn-slot');
            state.venmoDirectMounted = true;
          }
        } catch {
          state.venmoDirectMounted = false;
        }
      }

      selectPaymentMethod(state.selectedMethod || 'card');
    } catch {
      // Keep Stripe Payment Element active without blocking checkout
    }
  };

  // Oilgate ID sign-in & pre-fill wiring
  const ogidStatusEl = root.querySelector('[data-up-ogid-status]');
  const ogidSigninBtn = root.querySelector('[data-up-ogid-signin]');
  const saveCardWrap = root.querySelector('[data-up-save-card-wrap]');
  const saveCardInput = root.querySelector('#up-save-card');

  if (ogidSigninBtn) {
    ogidSigninBtn.addEventListener('click', () => {
      window.OilgateAccount?.openAuthModal?.('signin');
    });
  }

  const GUEST_ACCOUNT_ENDPOINT = 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account';
  const syncRewardsBox = () => {
    if (!rewardsBoxEl) return;
    const canRedeem = !isDepositOnly && lastOgSignedIn && state.pointsBalance >= 2000;
    rewardsBoxEl.hidden = !canRedeem;
    if (!canRedeem) {
      state.redeemRewards = false;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      return;
    }
    const dollarVal = formatUsd(Math.floor((state.pointsBalance * 100) / 2000));
    if (rewardsSubEl) {
      rewardsSubEl.textContent = `${state.pointsBalance.toLocaleString('en-US')} pts available (${dollarVal} value · 2,000 pts = $1, up to 100% of stay subtotal; refundable deposit stays separate).`;
    }
  };
  const fetchGuestRewardsBalance = async () => {
    try {
      const token = await window.OilgateAccount?.getToken?.();
      if (!token) { state.pointsBalance = 0; syncRewardsBox(); return; }
      const res = await fetch(GUEST_ACCOUNT_ENDPOINT, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      state.pointsBalance = Math.max(0, Math.floor(Number(data?.loyalty?.points_balance || 0)));
      syncRewardsBox();
      renderQuote();
    } catch (_) {}
  };

  let lastOgSignedIn = false;
  const applyOilgateAccountState = (acct, allowReinit = false) => {
    const signedIn = Boolean(acct?.signedIn);
    const prof = acct?.profile;
    if (signedIn) {
      if (ogidStatusEl) {
        const who = prof?.fullName || prof?.email || 'Oilgate ID';
        ogidStatusEl.textContent = `Signed in with Oilgate ID (${who}) \u2014 details pre-filled.`;
      }
      if (ogidSigninBtn) ogidSigninBtn.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = (state.selectedMethod || 'card') !== 'card';
      if (saveCardInput && !lastOgSignedIn) {
        saveCardInput.checked = true;
        state.saveCard = true;
      }
      if (prof?.fullName && !nameInput.value.trim()) {
        nameInput.value = prof.fullName;
        state.guestName = prof.fullName;
      }
      if (prof?.email && !emailInput.value.trim()) {
        emailInput.value = prof.email;
        state.guestEmail = prof.email;
      }
      if (prof?.phone && !phoneInput.value.trim()) {
        phoneInput.value = prof.phone;
        state.guestPhone = prof.phone;
      }
      fetchGuestRewardsBalance();
    } else {
      if (ogidStatusEl) ogidStatusEl.textContent = 'Have an Oilgate ID? Sign in to pre-fill details & save your card.';
      if (ogidSigninBtn) ogidSigninBtn.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = true;
      state.saveCard = false;
      state.pointsBalance = 0;
      state.redeemRewards = false;
      if (rewardsBoxEl) rewardsBoxEl.hidden = true;
      if (rewardsToggleInput) rewardsToggleInput.checked = false;
      renderQuote();
    }
    const changedAuth = signedIn !== lastOgSignedIn;
    lastOgSignedIn = signedIn;
    if (allowReinit && changedAuth && validation.readyForStripe) {
      initializeStripeElements();
    }
  };

  if (saveCardInput) {
    saveCardInput.addEventListener('change', () => {
      state.saveCard = Boolean(saveCardInput.checked);
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (rewardsToggleInput) {
    rewardsToggleInput.addEventListener('change', () => {
      state.redeemRewards = Boolean(rewardsToggleInput.checked);
      renderQuote();
      if (validation.readyForStripe && lastOgSignedIn) {
        initializeStripeElements();
      }
    });
  }
  if (referralInput) {
    const syncReferral = (reinit = false) => {
      const cleaned = sanitizeRef(referralInput.value);
      if (referralInput.value !== cleaned) referralInput.value = cleaned;
      const changed = cleaned !== state.referralCode;
      state.referralCode = cleaned;
      try {
        if (cleaned) window.localStorage?.setItem(OVR_REFERRAL_KEY, cleaned);
        else window.localStorage?.removeItem(OVR_REFERRAL_KEY);
      } catch (_) {}
      if (referralHintEl) {
        referralHintEl.textContent = cleaned
          ? `Referral code ${cleaned} will be linked to your booking.`
          : 'Have a friend\u2019s Oilgate referral code? Enter it here.';
      }
      if (reinit && changed && validation.readyForStripe) {
        initializeStripeElements();
      }
    };
    referralInput.addEventListener('input', () => syncReferral(false));
    referralInput.addEventListener('change', () => syncReferral(true));
  }

  if (window.OilgateAccount?.getState) {
    applyOilgateAccountState(window.OilgateAccount.getState(), false);
  }
  window.addEventListener('og-account:changed', (ev) => {
    applyOilgateAccountState(ev.detail, true);
  });

  // Event wiring for live stay & deposit updates
  staySelect.addEventListener('change', () => {
    state.propertyId = staySelect.value;
    renderQuote();
  });

  if (arrivalInput) {
    arrivalInput.addEventListener('change', () => {
      if (arrivalInput.value) {
        state.arrival = arrivalInput.value;
        const nextIso = addDaysIso(state.arrival, 1);
        if (departureInput) {
          departureInput.min = nextIso;
          if (!departureInput.value || departureInput.value <= state.arrival) {
            state.departure = nextIso;
            departureInput.value = nextIso;
          }
        }
      }
      renderQuote();
    });
  }

  if (departureInput) {
    departureInput.addEventListener('change', () => {
      if (departureInput.value) state.departure = departureInput.value;
      renderQuote();
    });
  }

  if (guestsSelect) {
    guestsSelect.addEventListener('change', () => {
      state.guests = Number(guestsSelect.value) || 2;
      renderQuote();
    });
  }

  if (reservationInput) {
    reservationInput.addEventListener('input', () => {
      state.lodgifyReservationId = reservationInput.value.trim();
      renderQuote();
    });
  }

  if (channelSelect) {
    channelSelect.addEventListener('change', () => {
      state.channelSource = channelSelect.value;
      renderQuote();
    });
  }

  previewBtn.addEventListener('click', () => {
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;

    if (isDepositOnly) {
      const previewRef = `TEST-DEP-${state.propertyId}-${state.lodgifyReservationId}`;
      const channelName = CHANNEL_LABELS[state.channelSource] || state.channelSource;
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name} refundable security deposit (${quote.formatted.securityDeposit}) for reservation ${state.lodgifyReservationId} (${channelName}) by ${state.guestName}. No charge was made.`;
    } else {
      const previewRef = `TEST-${state.propertyId}-${state.arrival.replace(/-/g, '')}`;
      const depositPart = quote.depositAmountCents > 0
        ? `, includes ${quote.formatted.securityDeposit} refundable security deposit`
        : '';
      returnStatusEl.hidden = false;
      returnStatusEl.className = 'up-status-banner is-info';
      returnStatusEl.textContent = `Test preview verified (${previewRef}): ${quote.property.name}, ${quote.nights} nights (${quote.formatted.total}, $0 cleaning fee${depositPart}) for ${state.guestName}. No charge was made.`;
    }
    msgEl.className = 'up-form-msg is-success';
    msgEl.textContent = 'Test checkout flow validated cleanly. Use partner checkout when ready to place a live reservation.';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateGuestInputs()) return;
    const quote = renderQuote();
    if (!quote.ok) return;
    if (!state.stripeReady || !state.stripeInstance || !state.elements) {
      previewBtn.click();
      return;
    }

    state.submitting = true;
    payBtn.disabled = true;
    msgEl.className = 'up-form-msg';
    msgEl.textContent = 'Confirming payment\u2026';

    savePendingBookingContext(state.activeBookingRef || state.activeDepositRef);
    try {
      const { error } = await state.stripeInstance.confirmPayment({
        elements: state.elements,
        confirmParams: {
          return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
          payment_method_data: {
            billing_details: {
              name: state.guestName,
              email: state.guestEmail,
              phone: state.guestPhone
            }
          }
        }
      });
      if (error) {
        msgEl.className = 'up-form-msg is-error';
        msgEl.textContent = error.message || 'Check your payment details and try again.';
      }
    } catch (err) {
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = sanitizeUserError(err, 'Unable to process payment right now.');
    } finally {
      state.submitting = false;
      payBtn.disabled = false;
    }
  });

  renderQuote();
  selectPaymentMethod(state.selectedMethod || 'card');
  const previewConfirmed = String(urlParams.get('preview_confirmed') || '').trim().toLowerCase();
  const isDiditReturn = urlParams.get('didit_return') === '1';
  if (previewConfirmed === 'pending' || previewConfirmed === 'verified') {
    const q = computeQuote();
    renderDiditCard({
      bookingRef: urlParams.get('booking_ref') || 'OVR-PREVIEW-2026', guestPhone: '(330) 555-0199',
      propertyId: state.propertyId, arrival: state.arrival, departure: state.departure, guests: state.guests,
      totalDisplay: q?.formatted?.total || '$424.00', depositCents: q?.depositAmountCents ?? 10000,
      depositStatus: (q?.depositAmountCents ?? 10000) > 0 ? 'held' : 'none',
      status: previewConfirmed === 'verified' ? 'approved' : 'pending',
      verificationUrl: previewConfirmed === 'pending' ? '#verify-photo-id-preview' : '', configured: true, showStaySummary: true
    });
  } else if (isDiditReturn) {
    const returnRef = urlParams.get('booking_ref') || urlParams.get('bookingRef') || loadPendingBookingContext()?.bookingRef || '';
    const returnSessionId = urlParams.get('verificationSessionId') || urlParams.get('sessionId') || '';
    const returnStatus = urlParams.get('status') || '';
    pollDiditStatus(returnRef, { autoPoll: true, sessionId: returnSessionId, urlStatus: returnStatus });
  }
  if (validation.readyForStripe && !isDiditReturn && previewConfirmed !== 'pending' && previewConfirmed !== 'verified') {
    await initializeStripeElements();
  }

  return { state, validation, computeQuote };
}

// Auto-mount if page includes [data-universal-checkout]
const autoRoot = document.querySelector('[data-universal-checkout]');
if (autoRoot) {
  mountUniversalCheckout({ root: autoRoot });
}
