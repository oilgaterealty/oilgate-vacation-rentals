import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROPERTIES,
  calculateStayQuote,
  validatePaymentsConfig,
  buildStripeAppearance,
  buildPaymentElementOptions,
  buildExpressCheckoutOptions,
  buildLodgifyFallbackUrl,
  verifyStripeWebhookSignature
} from '../payments/payments-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('calculateStayQuote computes exact totals with $0 cleaning fee across all 3 Akron homes', () => {
  const pricesData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/prices.json'), 'utf8'));

  for (const id of ['603326', '603323', '728474']) {
    const q = calculateStayQuote({
      propertyId: id,
      arrival: '2026-12-15',
      departure: '2026-12-18',
      guests: 4,
      pricesData
    });
    assert.equal(q.ok, true);
    assert.equal(q.nights, 3);
    assert.equal(q.cleaningFeeCents, 0);
    assert.equal(q.lodgingSubtotalCents, q.nightlyRateCents * 3);
    assert.equal(q.totalCents, q.lodgingSubtotalCents + q.estimatedTaxCents);
    assert.equal(q.formatted.cleaningFee, '$0.00');
  }
});

test('calculateStayQuote rejects invalid dates, >90 nights, or >6 guests', () => {
  const badDates = calculateStayQuote({
    propertyId: '603326',
    arrival: '2026-12-20',
    departure: '2026-12-18',
    guests: 2
  });
  assert.equal(badDates.ok, false);

  const tooLong = calculateStayQuote({
    propertyId: '603326',
    arrival: '2026-01-01',
    departure: '2026-06-01',
    guests: 2
  });
  assert.equal(tooLong.ok, false);

  const tooManyGuests = calculateStayQuote({
    propertyId: '728474',
    arrival: '2026-12-20',
    departure: '2026-12-22',
    guests: 7
  });
  assert.equal(tooManyGuests.ok, false);
});

test('validatePaymentsConfig blocks secret keys and pk_live_ in test mode', () => {
  const defaultCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'payments/payments-config.json'), 'utf8'));
  const defaultResult = validatePaymentsConfig(defaultCfg);
  assert.equal(defaultResult.valid, true);
  assert.equal(defaultResult.readyForStripe, false);
  assert.equal(defaultResult.mode, 'test');

  const secretLeak = validatePaymentsConfig({
    mode: 'test',
    stripePublishableKey: 'sk_test_51ExampleSecretShouldFail',
    paymentIntentEndpoint: 'https://example.supabase.co/functions/v1/create-payment-intent'
  });
  assert.equal(secretLeak.valid, false);
  assert.equal(secretLeak.readyForStripe, false);

  const liveInTest = validatePaymentsConfig({
    mode: 'test',
    stripePublishableKey: 'pk_live_51ExampleLiveKeyBlocked',
    paymentIntentEndpoint: 'https://example.supabase.co/functions/v1/create-payment-intent'
  });
  assert.equal(liveInTest.valid, false);
  assert.equal(liveInTest.readyForStripe, false);

  const validTest = validatePaymentsConfig({
    mode: 'test',
    stripePublishableKey: 'pk_test_51ExampleTestKeyValid',
    paymentIntentEndpoint: 'https://example.supabase.co/functions/v1/create-payment-intent'
  });
  assert.equal(validTest.valid, true);
  assert.equal(validTest.readyForStripe, true);
});

test('Payment Element, Express Checkout, Appearance, and Lodgify fallback options build cleanly', () => {
  const appearance = buildStripeAppearance();
  assert.equal(appearance.variables.colorPrimary, '#012342');
  assert.equal(appearance.variables.borderRadius, '8px');

  const peOpts = buildPaymentElementOptions({ brandName: 'Oilgate Vacation Rentals' });
  assert.deepEqual(peOpts.paymentMethodOrder, ['apple_pay', 'google_pay', 'card', 'cashapp', 'paypal', 'link']);
  assert.equal(peOpts.wallets.applePay, 'auto');
  assert.equal(peOpts.wallets.googlePay, 'auto');

  const ecOpts = buildExpressCheckoutOptions({ buttonType: 'book' });
  assert.equal(ecOpts.buttonHeight, 48);
  assert.equal(ecOpts.buttonType.applePay, 'book');

  const fallback = buildLodgifyFallbackUrl({
    propertyId: '728474',
    arrival: '2026-12-22',
    departure: '2026-12-25',
    guests: 3
  });
  assert.equal(
    fallback,
    'https://checkout.lodgify.com/en/ogr/728474/reservation?currency=USD&arrival=2026-12-22&departure=2026-12-25&adults=3'
  );
});

test('verifyStripeWebhookSignature validates real HMAC-SHA256 and rejects tampering or stale timestamps', async () => {
  const secret = 'whsec_test_unit_verification_secret';
  const payload = JSON.stringify({ id: 'evt_123', type: 'payment_intent.succeeded' });
  const nowSec = 1796980000;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${nowSec}.${payload}`));
  const hex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');

  const ok = await verifyStripeWebhookSignature({
    payload,
    sigHeader: `t=${nowSec},v1=${hex}`,
    secret,
    nowSec
  });
  assert.equal(ok.valid, true);

  const tampered = await verifyStripeWebhookSignature({
    payload: payload.replace('succeeded', 'failed'),
    sigHeader: `t=${nowSec},v1=${hex}`,
    secret,
    nowSec
  });
  assert.equal(tampered.valid, false);

  const expired = await verifyStripeWebhookSignature({
    payload,
    sigHeader: `t=${nowSec - 600},v1=${hex}`,
    secret,
    nowSec
  });
  assert.equal(expired.valid, false);
});

test('repo hygiene: .nojekyll exists, zero Netlify/Vercel configs, zero secrets, zero internal jargon in UI', () => {
  assert.equal(fs.existsSync(path.join(ROOT, '.nojekyll')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'netlify.toml')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'vercel.json')), false);
  assert.equal(fs.existsSync(path.join(ROOT, '.vercel')), false);

  const guestFiles = [
    'direct/checkout.html',
    'payments/universal-payments.js',
    'payments/universal-payments.css',
    'payments/payments-config.json'
  ];
  for (const rel of guestFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\b(sk|rk|whsec)_(test|live)_[A-Za-z0-9]{10,}/.test(content), false, `Secret pattern found in ${rel}`);
    assert.equal(/\b(Level 2|Jev|Edge Function|Supabase|PaymentIntent|BHP)\b/.test(content), false, `Internal jargon found in ${rel}`);
  }
  assert.equal(Object.keys(PROPERTIES).length, 3);
});
