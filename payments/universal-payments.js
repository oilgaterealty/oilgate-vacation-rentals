/**
 * Oilgate Universal Online Payments — Browser Adapter
 *
 * Mounts Stripe Express Checkout Element + Stripe Payment Element (Cards, Apple Pay,
 * Google Pay, Cash App Pay, PayPal) plus PayPal/Venmo SDK readiness and a safe
 * Test-Mode Preview when live/test Stripe keys are not yet connected.
 *
 * Supports:
 * - Direct stay + collected refundable security deposit (stay_with_deposit)
 * - Standalone refundable security deposit links for partner/channel reservations (?mode=deposit&reservation=...)
 */

import {
  PROPERTIES,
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
} from './payments-core.js?v=20261215ogid1';

let stripeScriptPromise = null;
let paypalScriptPromise = null;

const CHANNEL_LABELS = Object.freeze({
  direct: 'Direct booking',
  lodgify: 'Lodgify',
  airbnb: 'Airbnb',
  vrbo: 'Vrbo',
  booking_com: 'Booking.com'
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

function renderMethodBadges(wallets) {
  const items = [];
  if (wallets.cards) {
    items.push({
      id: 'card',
      labelHtml: '<span>Cards</span>',
      svg:
        '<span class="up-card-brands" aria-hidden="true">' +
        '<svg class="up-brand-visa" viewBox="0 0 38 24" width="32" height="20"><rect x="0.5" y="0.5" width="37" height="23" rx="3.5" fill="#FFFFFF" stroke="#D1D5DB"/><text x="19" y="16" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-weight="800" font-style="italic" font-size="11.5" letter-spacing="-0.4" fill="#1A1F71">VISA</text></svg>' +
        '<svg class="up-brand-mc" viewBox="0 0 38 24" width="32" height="20"><rect x="0.5" y="0.5" width="37" height="23" rx="3.5" fill="#FFFFFF" stroke="#D1D5DB"/><circle cx="15" cy="12" r="6.5" fill="#EB001B"/><circle cx="23" cy="12" r="6.5" fill="#F79E1B"/><path d="M19 6.9a6.5 6.5 0 0 0 0 10.2 6.5 6.5 0 0 0 0-10.2z" fill="#FF5F00"/></svg>' +
        '<svg class="up-brand-amex" viewBox="0 0 38 24" width="32" height="20"><rect width="38" height="24" rx="4" fill="#2E77BC"/><text x="19" y="15.2" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-weight="800" font-size="8.6" letter-spacing="0.2" fill="#FFFFFF">AMEX</text></svg>' +
        '</span>'
    });
  }
  if (wallets.applePay) {
    items.push({
      id: 'apple-pay',
      labelHtml: '<span class="up-brand-wordmark up-brand-apple">Pay</span>',
      svg:
        '<svg class="up-brand-icon" viewBox="0 0 20 24" width="17" height="20" aria-hidden="true">' +
        '<path fill="#000000" d="M15.1 12.7c0-2.1 1.7-3.1 1.8-3.2-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.2.8-.7 0-1.7-.7-2.8-.7-1.4 0-2.8.8-3.5 2.1-1.5 2.6-.4 6.4 1.1 8.5.7 1 1.6 2.2 2.7 2.1 1.1 0 1.5-.7 2.8-.7 1.3 0 1.7.7 2.8.7 1.2 0 1.9-1 2.6-2.1.8-1.2 1.2-2.4 1.2-2.4-.1 0-2.5-1-2.5-3.4zM13 6.3c.6-.7 1-1.7.9-2.8-.9 0-2 .6-2.6 1.3-.5.6-1 1.7-.9 2.7 1 .1 2-.5 2.6-1.2z"/>' +
        '</svg>'
    });
  }
  if (wallets.googlePay) {
    items.push({
      id: 'google-pay',
      labelHtml: '<span class="up-brand-wordmark up-brand-gpay">Pay</span>',
      svg:
        '<svg class="up-brand-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
        '<path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.5c-.2 1.3-1 2.4-2.1 3.1v2.6h3.4c2-1.8 3-4.5 3-7.6z"/>' +
        '<path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.6c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.7C4.5 19.8 8 22 12 22z"/>' +
        '<path fill="#FBBC05" d="M6.3 13.7c-.2-.6-.3-1.2-.3-1.7s.1-1.2.3-1.7V7.6H2.8C2.1 9 1.7 10.4 1.7 12s.4 3 1.1 4.4l3.5-2.7z"/>' +
        '<path fill="#EA4335" d="M12 6.1c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3.1 14.8 2 12 2 8 2 4.5 4.2 2.8 7.6l3.5 2.7C7.1 7.9 9.4 6.1 12 6.1z"/>' +
        '</svg>'
    });
  }
  if (wallets.cashAppPay) {
    items.push({
      id: 'cashapp',
      labelHtml: '<span>Cash App Pay</span>',
      svg:
        '<svg class="up-brand-icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">' +
        '<rect width="24" height="24" rx="5.5" fill="#00D632"/>' +
        '<path fill="#FFFFFF" d="M15.8 9.2c-.4-.9-1.3-1.6-2.6-1.8V6.1h-1.6v1.3c-1.8.2-3 1.2-3 2.7 0 1.4.9 2.2 2.8 2.6l.8.2c1.2.3 1.6.6 1.6 1.2 0 .7-.7 1.1-1.7 1.1-1.1 0-1.9-.5-2.3-1.3l-1.7.9c.5 1.2 1.6 2 3.2 2.2v1.3h1.6V17c2-.2 3.3-1.3 3.3-2.9 0-1.5-.9-2.3-2.9-2.8l-.8-.2c-1.1-.3-1.5-.6-1.5-1.1 0-.6.6-1 1.5-1 .9 0 1.5.4 1.9 1l1.4-.8z"/>' +
        '</svg>'
    });
  }
  if (wallets.paypal) {
    items.push({
      id: 'paypal',
      labelHtml: '<span class="up-brand-wordmark"><span style="color:#003087">Pay</span><span style="color:#0079C1">Pal</span></span>',
      svg:
        '<svg class="up-brand-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
        '<path fill="#003087" d="M7.7 19.6H4.9c-.4 0-.7-.4-.6-.8L6.5 4.9c.1-.6.6-1.1 1.2-1.1h5.8c2.6 0 4.3 1.3 3.9 3.9-.5 3.1-2.5 4.7-5.5 4.7H9.6l-.9 6.3c-.1.5-.5.9-1 .9z"/>' +
        '<path fill="#0079C1" d="M10.4 20.5H8.1c-.4 0-.6-.3-.6-.7l1.7-10.7c.1-.5.5-.9 1-.9h4.6c2.2 0 3.7 1.1 3.3 3.4-.4 2.7-2.2 4.1-4.8 4.1h-2l-.7 4.1c-.1.4-.4.7-.8.7z"/>' +
        '<path fill="#001C64" d="M9.6 12.4h2.3c2.4 0 4.1-1.1 4.9-3.1-.4-.7-1.2-1.1-2.4-1.1H10.2c-.5 0-.9.4-1 .9l-.5 3.3h.9z"/>' +
        '</svg>'
    });
  }
  if (wallets.venmoReady) {
    items.push({
      id: 'venmo',
      labelHtml: '<span class="up-brand-wordmark" style="color:#008CFF">Venmo</span>',
      svg:
        '<svg class="up-brand-icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">' +
        '<rect width="24" height="24" rx="5.5" fill="#008CFF"/>' +
        '<path fill="#FFFFFF" d="M16.9 6.2c.5.8.7 1.7.7 2.8 0 3.5-3 8-5.4 11.2H8.1L6.5 6.8l3.6-.3.9 7.6c.9-1.5 2.1-4 2.1-5.6 0-.9-.2-1.5-.4-2l4.2-.3z"/>' +
        '</svg>'
    });
  }
  return items
    .map(
      item =>
        `<span class="up-badge" data-method="${item.id}">${item.svg}${item.labelHtml}</span>`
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
    submitting: false,
    stripeReady: false,
    stripeInstance: null,
    elements: null,
    activeBookingRef: null,
    activeDepositRef: null
  };

  if (!Number.isInteger(state.guests) || state.guests < 1 || state.guests > 6) {
    state.guests = 2;
  }
  if (state.departure <= state.arrival) {
    state.departure = addDaysIso(state.arrival, 3);
  }

  // Update page hero copy cleanly when opening standalone deposit link
  const heroTitleEl = document.querySelector('[data-checkout-hero-title]');
  const heroLeadEl = document.querySelector('[data-checkout-hero-lead]');
  if (isDepositOnly) {
    if (heroTitleEl) heroTitleEl.textContent = 'Refundable security deposit';
    if (heroLeadEl) {
      heroLeadEl.textContent =
        `Collected once for your full stay · Automatically refunded ${autoRefundDelayHours} hours after checkout · No cleaning fees, ever`;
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
    : '<span class="up-mode-pill is-live">Encrypted Checkout</span>';

  const panelTitle = isDepositOnly
    ? 'Pay your refundable security deposit'
    : 'Complete your reservation';
  const panelLead = isDepositOnly
    ? `Your deposit is tied to your stay dates (never an expiring temporary hold) and automatically refunded in full to your original payment method ${autoRefundDelayHours} hours after checkout with no action needed on clean stays.`
    : 'Select your payment method below. Every Akron home includes free parking, smart lock entry, and no cleaning fees.';

  root.innerHTML = `
    <div class="up-shell">
      <div class="up-grid">
        <section class="up-panel" aria-labelledby="up-checkout-title">
          <div class="up-panel-head">
            <h2 id="up-checkout-title" class="up-title">${escapeHtml(panelTitle)}</h2>
            ${testBadgeHtml}
          </div>
          <p class="up-lead">${escapeHtml(panelLead)}</p>

          <div class="up-badges" aria-label="Supported payment methods">
            ${renderMethodBadges(validation.capabilities.wallets)}
          </div>

          <div class="up-status-banner" data-up-return-status hidden role="status" aria-live="polite"></div>

          <form class="up-form" data-up-form novalidate>
            <div class="up-section">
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
                  <label for="up-channel-source">Booking channel</label>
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
                <label for="up-guest-phone">Mobile phone (optional for check-in updates)</label>
                <input id="up-guest-phone" name="guestPhone" type="tel" autocomplete="tel" placeholder="(330) 555-0142">
              </div>
            </div>

            <div class="up-section">
              <h3 class="up-section-title">2. Payment method</h3>
              <div data-up-stripe-area hidden>
                <div class="up-express-wrap" data-up-express-wrap hidden>
                  <div id="up-express-checkout"></div>
                  <div class="up-divider"><span>Or pay with card or digital wallet</span></div>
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
                <p class="up-preview-title">Online checkout preview</p>
                <p class="up-preview-copy">
                  ${
                    validation.errors.length
                      ? 'Online checkout paused due to configuration validation.'
                      : 'Interactive card and digital wallet preview is active in safe test mode. No real charge can be made.'
                  }
                </p>
                <div class="up-preview-actions">
                  <button type="button" class="btn-reserve up-submit-btn" data-up-preview-submit>
                    Run test checkout preview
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
                <span>I am at least 18 years old and agree to the Akron house rules (smoke-free, pet-free, quiet hours 10 PM – 10 AM) and refundable security deposit terms.</span>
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

        <aside class="up-summary" aria-labelledby="up-summary-title">
          <div class="up-summary-card">
            <h2 id="up-summary-title" class="up-summary-heading">${isDepositOnly ? 'Deposit summary' : 'Your stay summary'}</h2>
            <div class="up-stay-hero">
              <img data-up-prop-img src="../v4-preview/photos/u1/hero.webp" width="320" height="200" alt="Oakdale / Unit 1">
              <div>
                <strong data-up-prop-name>Oakdale / Unit 1</strong>
                <span data-up-prop-meta>3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests</span>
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
              <div class="up-reservation-meta" data-up-reservation-meta ${isDepositOnly ? '' : 'hidden'}>
                <div class="up-res-row">
                  <span>Reservation</span>
                  <strong data-up-res-label>${escapeHtml(state.lodgifyReservationId || 'Enter ID')}</strong>
                </div>
                <div class="up-res-row">
                  <span>Channel</span>
                  <strong data-up-channel-label>${escapeHtml(CHANNEL_LABELS[state.channelSource] || state.channelSource)}</strong>
                </div>
              </div>
            </div>

            <dl class="up-breakdown" data-up-breakdown>
              <div data-up-rate-row ${isDepositOnly ? 'hidden' : ''}><dt data-up-rate-label>3 nights</dt><dd data-up-subtotal>$0.00</dd></div>
              <div><dt>Cleaning fee</dt><dd class="up-free">$0.00</dd></div>
              <div data-up-tax-row ${isDepositOnly ? 'hidden' : ''}><dt>Estimated lodging &amp; local taxes</dt><dd data-up-tax>$0.00</dd></div>
              <div data-up-deposit-row ${includeDeposit || isDepositOnly ? '' : 'hidden'}>
                <dt>Refundable security deposit</dt>
                <dd data-up-deposit>$100.00</dd>
              </div>
              <div class="up-total-row"><dt>Total due today (USD)</dt><dd data-up-total>$0.00</dd></div>
            </dl>

            <div class="up-deposit-card" data-up-deposit-card ${includeDeposit || isDepositOnly ? '' : 'hidden'}>
              <p class="up-deposit-card-title">Automatic refund ${autoRefundDelayHours} hours after checkout</p>
              <p class="up-deposit-card-copy">
                Collected once with checkout — never a 5-day card hold that expires mid-stay — and automatically refunded in full to your original payment method ${autoRefundDelayHours} hours after checkout with zero steps needed on clean stays.
              </p>
              <p class="up-deposit-card-copy" data-up-auto-refund-date style="margin-top:6px;font-weight:600;"></p>
            </div>

            <p class="up-summary-note">Door code arrives at 2:45 PM on check-in day. Check-in 3:00 PM · Check-out 11:00 AM.</p>
            <p class="up-summary-alt">
              Prefer our partner booking portal?
              <a data-up-fallback-link-alt href="${escapeHtml(buildLodgifyFallbackUrl(state))}" target="_blank" rel="noopener noreferrer">Open partner checkout</a>
            </p>
          </div>
        </aside>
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
  const termsInput = root.querySelector('#up-terms');
  const msgEl = root.querySelector('[data-up-msg]');
  const returnStatusEl = root.querySelector('[data-up-return-status]');
  const stripeArea = root.querySelector('[data-up-stripe-area]');
  const stripeSubmitRow = root.querySelector('[data-up-stripe-submit-row]');
  const previewBox = root.querySelector('[data-up-preview-box]');
  const previewBtn = root.querySelector('[data-up-preview-submit]');
  const payBtn = root.querySelector('[data-up-pay-btn]');
  const btnTotal = root.querySelector('[data-up-btn-total]');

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

  const syncFallbackLinks = () => {
    const href = buildLodgifyFallbackUrl({
      propertyId: state.propertyId,
      arrival: state.arrival,
      departure: state.departure,
      guests: state.guests
    });
    root.querySelectorAll('[data-up-fallback-link], [data-up-fallback-link-alt]').forEach(a => {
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

    const resLabel = root.querySelector('[data-up-res-label]');
    const channelLabel = root.querySelector('[data-up-channel-label]');
    if (resLabel) resLabel.textContent = state.lodgifyReservationId || 'Enter ID';
    if (channelLabel) channelLabel.textContent = CHANNEL_LABELS[state.channelSource] || state.channelSource;

    syncFallbackLinks();

    if (!quote.ok) {
      if (!isDepositOnly) {
        root.querySelector('[data-up-rate-label]').textContent = 'Select valid dates';
        root.querySelector('[data-up-subtotal]').textContent = '—';
        root.querySelector('[data-up-tax]').textContent = '—';
      }
      root.querySelector('[data-up-deposit]').textContent = '—';
      root.querySelector('[data-up-total]').textContent = '—';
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
      root.querySelector('[data-up-rate-label]').textContent = `${quote.formatted.nightlyRate} × ${quote.nights} ${quote.nights === 1 ? 'night' : 'nights'}`;
      root.querySelector('[data-up-subtotal]').textContent = quote.formatted.lodgingSubtotal;
      root.querySelector('[data-up-tax]').textContent = quote.formatted.estimatedTax;
    }

    const depositRow = root.querySelector('[data-up-deposit-row]');
    const depositCard = root.querySelector('[data-up-deposit-card]');
    const autoRefundDateEl = root.querySelector('[data-up-auto-refund-date]');
    const showDeposit = (quote.depositAmountCents || 0) > 0;
    if (depositRow) depositRow.hidden = !showDeposit;
    if (depositCard) depositCard.hidden = !showDeposit;
    if (autoRefundDateEl) {
      if (showDeposit && quote.autoRefundAt) {
        const formattedRefundDate = new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC'
        }).format(new Date(quote.autoRefundAt));
        autoRefundDateEl.textContent = `Scheduled automatic refund: ${formattedRefundDate}`;
      } else {
        autoRefundDateEl.textContent = '';
      }
    }
    root.querySelector('[data-up-deposit]').textContent = quote.formatted.securityDeposit || '$0.00';
    root.querySelector('[data-up-total]').textContent = quote.formatted.total;
    if (btnTotal) btnTotal.textContent = quote.formatted.total;
    return quote;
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
    msgEl.textContent = 'Preparing secure payment options…';

    try {
      const StripeCtor = await loadExternalScript('https://js.stripe.com/v3/', 'stripe');
      const stripe = StripeCtor(resolvedConfig.stripePublishableKey);
      state.stripeInstance = stripe;

      // Check redirect return status first if returning from Cash App Pay / PayPal / 3DS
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
        depositAmountCents: quote.depositAmountCents,
        lodgifyReservationId: state.lodgifyReservationId,
        channelSource: state.channelSource
      });

      const response = await fetch(resolvedConfig.paymentIntentEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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

      const expressMount = root.querySelector('#up-express-checkout');
      const expressWrap = root.querySelector('[data-up-express-wrap]');
      if (validation.capabilities.expressCheckoutElement && expressMount) {
        const expressEl = elements.create(
          'expressCheckout',
          buildExpressCheckoutOptions({ buttonType: isDepositOnly ? 'pay' : 'book', wallets: resolvedConfig.wallets })
        );
        expressEl.on('ready', ({ availablePaymentMethods }) => {
          if (availablePaymentMethods) expressWrap.hidden = false;
        });
        expressEl.on('confirm', async () => {
          if (!validateGuestInputs()) return;
          const { error } = await stripe.confirmPayment({
            elements,
            confirmParams: {
              return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
              payment_method_data: {
                billing_details: {
                  name: state.guestName,
                  email: state.guestEmail,
                  phone: state.guestPhone || undefined
                }
              }
            }
          });
          if (error) {
            msgEl.className = 'up-form-msg is-error';
            msgEl.textContent = error.message || 'Payment could not be completed.';
          }
        });
        expressEl.mount(expressMount);
      }

      const paymentMount = root.querySelector('#up-payment-element');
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
      paymentEl.mount(paymentMount);
      state.stripeReady = true;
      msgEl.textContent = '';

      if (validation.capabilities.paypalSdkReady) {
        await mountPaypalVenmoButtons(quote);
      }
    } catch (err) {
      state.stripeReady = false;
      stripeArea.hidden = true;
      stripeSubmitRow.hidden = true;
      previewBox.hidden = false;
      msgEl.className = 'up-form-msg is-error';
      msgEl.textContent = err?.message || 'Online checkout is temporarily unavailable. Use partner checkout below.';
    }
  };

  const mountPaypalVenmoButtons = async (quote) => {
    const slot = root.querySelector('#up-paypal-venmo-slot');
    if (!slot || !resolvedConfig?.paypalVenmo?.clientId) return;
    try {
      const sdkUrl = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(resolvedConfig.paypalVenmo.clientId)}&currency=USD&enable-funding=venmo`;
      const paypal = await loadExternalScript(sdkUrl, 'paypal');
      if (!paypal?.Buttons) return;
      slot.hidden = false;
      slot.innerHTML = '<div class="up-divider"><span>Or check out with PayPal or Venmo</span></div><div id="up-paypal-buttons"></div>';
      paypal.Buttons({
        style: { layout: 'horizontal', shape: 'rect', height: 46 },
        createOrder: (_data, actions) => {
          if (!validateGuestInputs()) return Promise.reject(new Error('Complete guest details first.'));
          return actions.order.create({
            purchase_units: [{
              description: isDepositOnly
                ? `Refundable security deposit - ${quote.property.name} (${quote.lodgifyReservationId})`
                : `${quote.property.name} (${quote.arrival} to ${quote.departure})`,
              amount: { currency_code: 'USD', value: (quote.totalCents / 100).toFixed(2) }
            }]
          });
        }
      }).render('#up-paypal-buttons');
    } catch {
      // Keep Stripe Payment Element active without blocking checkout
    }
  };

  // Event wiring for live stay & deposit updates
  staySelect.addEventListener('change', () => {
    state.propertyId = staySelect.value;
  
  const ogidStatusEl = root.querySelector('[data-up-ogid-status]');
  const ogidSigninBtn = root.querySelector('[data-up-ogid-signin]');
  const saveCardWrap = root.querySelector('[data-up-save-card-wrap]');
  const saveCardInput = root.querySelector('#up-save-card');

  if (ogidSigninBtn) {
    ogidSigninBtn.addEventListener('click', () => {
      window.OilgateAccount?.openAuthModal?.('signin');
    });
  }

  let lastOgSignedIn = false;
  const applyOilgateAccountState = (acct, allowReinit = false) => {
    const signedIn = Boolean(acct?.signedIn);
    const prof = acct?.profile;
    if (signedIn) {
      if (ogidStatusEl) {
        const who = prof?.fullName || prof?.email || 'Oilgate ID';
        ogidStatusEl.textContent = `Signed in with Oilgate ID (${who}) — details pre-filled.`;
      }
      if (ogidSigninBtn) ogidSigninBtn.hidden = true;
      if (saveCardWrap) saveCardWrap.hidden = false;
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
    } else {
      if (ogidStatusEl) ogidStatusEl.textContent = 'Have an Oilgate ID? Sign in to pre-fill details & save your card.';
      if (ogidSigninBtn) ogidSigninBtn.hidden = false;
      if (saveCardWrap) saveCardWrap.hidden = true;
      state.saveCard = false;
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

  if (window.OilgateAccount?.getState) {
    applyOilgateAccountState(window.OilgateAccount.getState(), false);
  }
  window.addEventListener('og-account:changed', (ev) => {
    applyOilgateAccountState(ev.detail, true);
  });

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
    msgEl.textContent = 'Confirming payment…';

    try {
      const { error } = await state.stripeInstance.confirmPayment({
        elements: state.elements,
        confirmParams: {
          return_url: resolvedConfig.returnUrl || window.location.href.split('?')[0],
          payment_method_data: {
            billing_details: {
              name: state.guestName,
              email: state.guestEmail,
              phone: state.guestPhone || undefined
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
      msgEl.textContent = err?.message || 'Unable to process payment right now.';
    } finally {
      state.submitting = false;
      payBtn.disabled = false;
    }
  });

  renderQuote();
  if (validation.readyForStripe) {
    await initializeStripeElements();
  }

  return { state, validation, computeQuote };
}

// Auto-mount if page includes [data-universal-checkout]
const autoRoot = document.querySelector('[data-universal-checkout]');
if (autoRoot) {
  mountUniversalCheckout({ root: autoRoot });
}
