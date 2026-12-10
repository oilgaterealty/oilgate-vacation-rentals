import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROPERTIES,
  DEFAULT_DEPOSIT_CENTS,
  calculateStayQuote,
  calculateDepositQuote,
  parseCheckoutUrlMode,
  buildPaymentIntentPayload,
  validateSecurityDepositRefund,
  resolveRefundWebhookUpdate,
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

test('calculateStayQuote with includeDeposit adds collected refundable deposit and keeps $0 cleaning fee', () => {
  const pricesData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/prices.json'), 'utf8'));
  const q = calculateStayQuote({
    propertyId: '603326',
    arrival: '2026-12-15',
    departure: '2026-12-18',
    guests: 2,
    pricesData,
    includeDeposit: true
  });

  assert.equal(q.ok, true);
  assert.equal(q.checkoutMode, 'stay_with_deposit');
  assert.equal(q.captureMethod, 'automatic');
  assert.equal(q.cleaningFeeCents, 0);
  assert.equal(q.depositAmountCents, DEFAULT_DEPOSIT_CENTS);
  assert.equal(q.stayTotalCents, q.lodgingSubtotalCents + q.estimatedTaxCents);
  assert.equal(q.totalCents, q.stayTotalCents + DEFAULT_DEPOSIT_CENTS);
  assert.equal(q.formatted.securityDeposit, '$100.00');
  assert.equal(q.formatted.cleaningFee, '$0.00');
});

test('calculateDepositQuote validates standalone Lodgify/OTA deposit stays and bounds', () => {
  const ok = calculateDepositQuote({
    propertyId: '728474',
    depositAmountCents: 15000,
    lodgifyReservationId: 'LDG-90210',
    channelSource: 'airbnb',
    arrival: '2026-12-20',
    departure: '2027-01-25'
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.checkoutMode, 'security_deposit_only');
  assert.equal(ok.captureMethod, 'automatic');
  assert.equal(ok.nights, 36);
  assert.equal(ok.cleaningFeeCents, 0);
  assert.equal(ok.depositAmountCents, 15000);
  assert.equal(ok.totalCents, 15000);
  assert.equal(ok.formatted.securityDeposit, '$150.00');
  assert.equal(ok.formatted.total, '$150.00');

  const missingRes = calculateDepositQuote({
    propertyId: '603326',
    lodgifyReservationId: '',
    channelSource: 'vrbo'
  });
  assert.equal(missingRes.ok, false);

  const badChannel = calculateDepositQuote({
    propertyId: '603326',
    lodgifyReservationId: 'LDG-111',
    channelSource: 'unknown_ota'
  });
  assert.equal(badChannel.ok, false);

  const tooLow = calculateDepositQuote({
    propertyId: '603326',
    lodgifyReservationId: 'LDG-111',
    depositAmountCents: 500
  });
  assert.equal(tooLow.ok, false);
});

test('parseCheckoutUrlMode parses standalone deposit query params cleanly', () => {
  const parsed = parseCheckoutUrlMode('?mode=deposit&reservation=LDG-90210&stay=728474&channel=vrbo&amount=125');
  assert.equal(parsed.checkoutMode, 'security_deposit_only');
  assert.equal(parsed.lodgifyReservationId, 'LDG-90210');
  assert.equal(parsed.propertyId, '728474');
  assert.equal(parsed.channelSource, 'vrbo');
  assert.equal(parsed.depositAmountCents, 12500);

  const defaultMode = parseCheckoutUrlMode('?stay=603323&arrival=2026-12-20&departure=2026-12-23&guests=4');
  assert.equal(defaultMode.checkoutMode, 'stay_with_deposit');
  assert.equal(defaultMode.channelSource, 'direct');
  assert.equal(defaultMode.propertyId, '603323');
  assert.equal(defaultMode.guests, 4);
});

test('buildPaymentIntentPayload enforces automatic capture (no expiring preauth) and metadata contract', () => {
  const payload = buildPaymentIntentPayload({
    checkoutMode: 'security_deposit_only',
    propertyId: '603326',
    guestName: 'Alex Jordan',
    guestEmail: 'alex@example.com',
    termsAccepted: true,
    depositAmountCents: 10000,
    lodgifyReservationId: 'LDG-44821',
    channelSource: 'booking_com'
  });

  assert.equal(payload.captureMethod, 'automatic');
  assert.equal(payload.mode, 'security_deposit_only');
  assert.equal(payload.metadata.purpose, 'refundable_security_deposit');
  assert.equal(payload.metadata.property_id, '603326');
  assert.equal(payload.metadata.lodgify_reservation_id, 'LDG-44821');
  assert.equal(payload.metadata.channel_source, 'booking_com');
  assert.equal(payload.metadata.deposit_amount_cents, '10000');

  const edgeSrc = fs.readFileSync(path.join(ROOT, 'supabase/functions/create-payment-intent/index.ts'), 'utf8');
  assert.match(edgeSrc, /formParams\.set\('capture_method',\s*'automatic'\)/);
  assert.equal(/capture_method['",\s:]+manual/.test(edgeSrc), false);
  assert.match(edgeSrc, /metadata\[purpose\]/);
  assert.match(edgeSrc, /refundable_security_deposit/);
  assert.match(edgeSrc, /metadata\[lodgify_reservation_id\]/);
  assert.match(edgeSrc, /metadata\[property_id\]/);
});

test('validateSecurityDepositRefund handles full/partial refunds and blocks over-refund or sk_live_ in test mode', () => {
  // Full refund
  const full = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 0,
    depositStatus: 'collected',
    stripeMode: 'test',
    stripeSecretKey: 'sk_test_example'
  });
  assert.equal(full.ok, true);
  assert.equal(full.refundAmountCents, 10000);
  assert.equal(full.totalRefundedCents, 10000);
  assert.equal(full.nextDepositStatus, 'refunded_full');

  // Partial refund then remaining partial refund
  const partial1 = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 0,
    refundAmountCents: 4000,
    depositStatus: 'collected'
  });
  assert.equal(partial1.ok, true);
  assert.equal(partial1.nextDepositStatus, 'refunded_partial');
  assert.equal(partial1.remainingRefundableCents, 6000);

  const partial2 = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 4000,
    refundAmountCents: 6000,
    depositStatus: 'refunded_partial'
  });
  assert.equal(partial2.ok, true);
  assert.equal(partial2.nextDepositStatus, 'refunded_full');
  assert.equal(partial2.remainingRefundableCents, 0);

  // Over-refund strictly refused
  const overRefund = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 4000,
    refundAmountCents: 7000,
    depositStatus: 'refunded_partial'
  });
  assert.equal(overRefund.ok, false);
  assert.match(overRefund.error, /cannot exceed remaining/i);

  // Zero / negative / already refunded refused
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, refundAmountCents: 0 }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, refundAmountCents: -100 }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, depositStatus: 'refunded_full' }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, depositStatus: 'pending' }).ok, false);

  // Live key blocked in test mode
  const liveBlocked = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    stripeMode: 'test',
    stripeSecretKey: 'sk_live_shouldBeBlocked'
  });
  assert.equal(liveBlocked.ok, false);

  // Retain requires inspection notes
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, action: 'retain', inspectionNotes: '' }).ok, false);
  const retained = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    action: 'retain',
    inspectionNotes: 'Broken patio glass door verified at checkout'
  });
  assert.equal(retained.ok, true);
  assert.equal(retained.nextDepositStatus, 'retained');
});

test('resolveRefundWebhookUpdate handles charge.refunded and charge.refund.updated idempotently', () => {
  // Standalone deposit full refund
  const standaloneFull = resolveRefundWebhookUpdate({
    eventType: 'charge.refunded',
    eventObject: {
      id: 'ch_123',
      amount: 10000,
      amount_refunded: 10000,
      refunded: true,
      refunds: { data: [{ id: 're_full_1' }] }
    },
    existingDeposit: { deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected' }
  });
  assert.equal(standaloneFull.shouldUpdateDeposit, true);
  assert.equal(standaloneFull.nextDepositStatus, 'refunded_full');
  assert.equal(standaloneFull.refundedAmountCents, 10000);
  assert.equal(standaloneFull.refundId, 're_full_1');
  assert.equal(standaloneFull.bookingPaymentStatus, 'refunded');

  // Stay + deposit where ONLY the $100 deposit is refunded (booking stays 'paid')
  const depositOnlyFromStay = resolveRefundWebhookUpdate({
    eventType: 'charge.refunded',
    eventObject: {
      id: 'ch_456',
      amount: 48066,
      amount_refunded: 10000,
      refunded: false,
      refunds: { data: [{ id: 're_dep_only' }] }
    },
    existingDeposit: { deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected' }
  });
  assert.equal(depositOnlyFromStay.shouldUpdateDeposit, true);
  assert.equal(depositOnlyFromStay.nextDepositStatus, 'refunded_full');
  assert.equal(depositOnlyFromStay.refundedAmountCents, 10000);
  assert.equal(depositOnlyFromStay.bookingPaymentStatus, null);

  // Partial deposit refund via charge.refund.updated
  const partialUpdate = resolveRefundWebhookUpdate({
    eventType: 'charge.refund.updated',
    eventObject: {
      id: 're_part_1',
      status: 'succeeded',
      amount: 4500
    },
    existingDeposit: { deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected' }
  });
  assert.equal(partialUpdate.shouldUpdateDeposit, true);
  assert.equal(partialUpdate.nextDepositStatus, 'refunded_partial');
  assert.equal(partialUpdate.refundedAmountCents, 4500);

  // Failed refund update must NOT mark deposit refunded
  const failedUpdate = resolveRefundWebhookUpdate({
    eventType: 'charge.refund.updated',
    eventObject: { id: 're_fail', status: 'failed', amount: 10000 },
    existingDeposit: { deposit_amount_cents: 10000, refunded_amount_cents: 0, deposit_status: 'collected' }
  });
  assert.equal(failedUpdate.shouldUpdateDeposit, false);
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
  assert.equal(defaultCfg.enabled, false);
  assert.equal(defaultCfg.lodgifyFallback, true);
  assert.equal(defaultCfg.securityDeposit?.captureMethod, 'automatic');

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

test('Option A schema and Edge Functions enforce RLS, admin auth, test-mode guard, and refund webhook sync', () => {
  const mig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261210_universal_payments_deposits.sql'), 'utf8');
  assert.match(mig, /create table if not exists public\.ovr_security_deposits/i);
  assert.match(mig, /alter table public\.ovr_security_deposits enable row level security/i);
  assert.match(mig, /revoke all on table public\.ovr_security_deposits from anon, authenticated/i);
  assert.match(mig, /capture_method text not null default 'automatic' check \(capture_method = 'automatic'\)/i);

  const refundFn = fs.readFileSync(path.join(ROOT, 'supabase/functions/refund-security-deposit/index.ts'), 'utf8');
  assert.match(refundFn, /OVR_ADMIN_REFUND_TOKEN/);
  assert.match(refundFn, /startsWith\('sk_live_'\)/);
  assert.match(refundFn, /Idempotency-Key/);
  assert.match(refundFn, /api\.stripe\.com\/v1\/refunds/);

  const webhookFn = fs.readFileSync(path.join(ROOT, 'supabase/functions/stripe-webhook/index.ts'), 'utf8');
  assert.match(webhookFn, /'charge\.refunded'/);
  assert.match(webhookFn, /'charge\.refund\.updated'/);
  assert.match(webhookFn, /ovr_security_deposits/);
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
