import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROPERTIES,
  DEFAULT_DEPOSIT_POLICY_TIERS,
  DEPOSIT_MIN_CENTS,
  DEFAULT_DEPOSIT_CENTS,
  calculateSecurityDepositCents,
  DEFAULT_AUTO_REFUND_DELAY_HOURS,
  computeAutoRefundAt,
  buildAutoRefundIdempotencyKey,
  evaluateAutoRefundEligibility,
  validateClaimHoldAction,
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

const checkoutSrc = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
function initialCheckout(search, initialSelection = null) {
  const init = checkoutSrc.slice(checkoutSrc.indexOf('const urlParams = new URLSearchParams(window.location.search)'),
    checkoutSrc.indexOf('const OVR_REFERRAL_KEY'));
  return Function('window', 'parseCheckoutUrlMode', 'initialSelection', 'resolvedConfig', 'PROPERTIES',
    'DEFAULT_DEPOSIT_CENTS', 'DEFAULT_AUTO_REFUND_DELAY_HOURS', 'defaultDates', 'addDaysIso',
    init + '\nreturn state;')({ location: { search } }, parseCheckoutUrlMode, initialSelection, {}, PROPERTIES,
    DEFAULT_DEPOSIT_CENTS, DEFAULT_AUTO_REFUND_DELAY_HOURS, () => ({ arrival: '2027-01-15', departure: '2027-01-18' }),
    () => '2027-01-18');
}

test('R7-A2 documented checkout-only deposit links preserve departure and use the base tier', () => {
  for (const days of [4, 24, 50, 114]) {
    const checkout = new Date(Date.UTC(2027, 0, 1 + days)).toISOString().slice(0, 10);
    const state = initialCheckout('?mode=deposit&reservation=R7&stay=603326&channel=airbnb&checkout=' + checkout);
    assert.equal(state.arrival, '');
    assert.equal(state.departure, checkout);
    assert.equal(calculateDepositQuote({ ...state, prices: {} }).totalCents, 10000);
  }
  assert.equal(initialCheckout('?mode=deposit').departure, '');
});

test('R7-A3 card and express returns round-trip the checkout without contact data', () => {
  const build = Function(checkoutSrc.slice(checkoutSrc.indexOf('function checkoutReturnUrl('),
    checkoutSrc.indexOf('export async function mountUniversalCheckout')) + ';return checkoutReturnUrl')();
  for (const checkoutMode of ['stay_with_deposit', 'security_deposit_only']) {
    const propertyId = Object.keys(PROPERTIES).find(id => id !== '603326');
    const state = { ...initialCheckout(''), propertyId, checkoutMode, arrival: '2030-03-03', departure: '2030-03-08',
      guests: 4, activeBookingRef: 'BR-7', channelSource: 'airbnb', lodgifyReservationId: 'RES-7',
      guestEmail: 'private@example.invalid', guestName: 'Private', guestPhone: '5550100' };
    const url = new URL(build('https://example.test/direct/checkout.html?secret=private', state));
    assert.equal(url.pathname, '/direct/checkout.html');
    assert.deepEqual([...url.searchParams.keys()].sort(),
      ['booking_ref', 'channel', 'checkin', 'checkout', 'guests', 'mode', 'reservation', 'stay']);
    assert.equal(url.searchParams.get('booking_ref'), 'BR-7');
    assert.doesNotMatch(url.href, /private|5550100/i);
    const returned = initialCheckout(url.search + '&payment_intent_client_secret=fake');
    for (const key of ['propertyId', 'arrival', 'departure', 'guests', 'checkoutMode', 'channelSource', 'lodgifyReservationId']) {
      assert.equal(returned[key], state[key], key);
    }
  }
  assert.equal(checkoutSrc.match(/return_url: checkoutReturnUrl\(/g)?.length, 2);
  const missing = initialCheckout('?payment_intent_client_secret=fake');
  assert.ok(!missing.propertyId && !missing.arrival && !missing.departure);
  assert.match(checkoutSrc, /if \(isDepositOnly\) return;\s+const .*?loadPendingBookingContext/);
});

test('R7-B13 confirmation stores the reduced amount and honors the captured total', () => {
  const save = Function('window', 'state', 'computeQuote', 'getCurrentOilgateUserId', 'calcNightsIso',
    'isDepositOnly', 'OVR_LAST_BOOKING_KEY', 'formatUsd',
    checkoutSrc.slice(checkoutSrc.indexOf('function savePendingBookingContext('), checkoutSrc.indexOf('function loadPendingBookingContext('))
    + ';return savePendingBookingContext')({}, { pointsDiscountCents: 200, effectiveTotalCents: 43475 },
      () => ({ totalCents: 43675, formatted: { total: '$436.75' } }), () => null, () => 3, false, 'test', n => '$' + (n / 100).toFixed(2));
  assert.equal(save('BR').totalCents, 43475);
  assert.equal(save('BR').totalDisplay, '$434.75');
  assert.equal(save('BR', 43000).totalDisplay, '$430.00');
});

function makeFakeServerQuote({ propertyId, arrival, departure, guests = 2, roomRateCents = 37500, discountCents = 0, taxCents = 4594 }) {
  return {
    propertyId,
    arrival,
    departure,
    guests,
    currency: 'USD',
    roomRateCents,
    discountCents,
    feesCents: 0,
    taxCents,
    stayTotalCents: roomRateCents + discountCents + taxCents
  };
}

test('calculateStayQuote computes exact totals with $0 cleaning fee across all 3 Akron homes', () => {
  const fixedNow = new Date('2026-12-10T12:00:00Z');
  for (const id of ['603326', '603323', '728474']) {
    const serverQuote = makeFakeServerQuote({ propertyId: id, arrival: '2026-12-15', departure: '2026-12-18', guests: 4, roomRateCents: 37500, taxCents: 4594 });
    const q = calculateStayQuote({
      propertyId: id,
      arrival: '2026-12-15',
      departure: '2026-12-18',
      guests: 4,
      serverQuote,
      now: fixedNow
    });
    assert.equal(q.ok, true);
    assert.equal(q.nights, 3);
    assert.equal(q.cleaningFeeCents, 0);
    assert.equal(q.lodgingSubtotalCents, 37500);
    assert.equal(q.totalCents, q.lodgingSubtotalCents + q.estimatedTaxCents);
    assert.equal(q.formatted.cleaningFee, '$0.00');
  }
});

test('calculateStayQuote with includeDeposit adds collected refundable deposit and keeps $0 cleaning fee', () => {
  const fixedNow = new Date('2026-12-10T12:00:00Z');
  const serverQuote = makeFakeServerQuote({ propertyId: '603326', arrival: '2026-12-15', departure: '2026-12-18', guests: 2, roomRateCents: 37500, taxCents: 4594 });
  const q = calculateStayQuote({
    propertyId: '603326',
    arrival: '2026-12-15',
    departure: '2026-12-18',
    guests: 2,
    serverQuote,
    includeDeposit: true,
    now: fixedNow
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
  assert.equal(q.checkinDate, '2026-12-15');
  assert.equal(q.checkoutDate, '2026-12-18');
  assert.equal(q.autoRefundDelayHours, DEFAULT_AUTO_REFUND_DELAY_HOURS);
  assert.equal(q.autoRefundAt, '2026-12-20T16:00:00.000Z');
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
  assert.equal(ok.checkinDate, '2026-12-20');
  assert.equal(ok.checkoutDate, '2027-01-25');
  assert.equal(ok.autoRefundAt, '2027-01-27T16:00:00.000Z');

  const missingCheckout = calculateDepositQuote({
    propertyId: '603326',
    lodgifyReservationId: 'LDG-111',
    channelSource: 'lodgify',
    arrival: '2026-12-20',
    departure: ''
  });
  assert.equal(missingCheckout.ok, false);
  assert.match(missingCheckout.error, /check-out date/i);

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

test('parseCheckoutUrlMode parses standalone deposit query params and checkin/checkout aliases cleanly', () => {
  const parsed = parseCheckoutUrlMode('?mode=deposit&reservation=LDG-90210&stay=728474&channel=vrbo&amount=125&checkin=2026-12-20&checkout=2026-12-24');
  assert.equal(parsed.checkoutMode, 'security_deposit_only');
  assert.equal(parsed.lodgifyReservationId, 'LDG-90210');
  assert.equal(parsed.propertyId, '728474');
  assert.equal(parsed.channelSource, 'vrbo');
  // Item 12b: URL ?amount= / ?amountCents= is ignored; deposit comes from the server.
  assert.equal(parsed.depositAmountCents, null);
  assert.equal(parsed.checkinDate, '2026-12-20');
  assert.equal(parsed.checkoutDate, '2026-12-24');

  const defaultMode = parseCheckoutUrlMode('?stay=603323&arrival=2026-12-20&departure=2026-12-23&guests=4', { now: new Date('2026-12-10T12:00:00Z') });
  assert.equal(defaultMode.checkoutMode, 'stay_with_deposit');
  assert.equal(defaultMode.channelSource, 'direct');
  assert.equal(defaultMode.propertyId, '603323');
  assert.equal(defaultMode.guests, 4);
  assert.equal(defaultMode.checkinDate, '2026-12-20');
  assert.equal(defaultMode.checkoutDate, '2026-12-23');
});

test('buildPaymentIntentPayload enforces automatic capture and stay-tied auto_refund_at metadata contract', () => {
  const payload = buildPaymentIntentPayload({
    checkoutMode: 'security_deposit_only',
    propertyId: '603326',
    checkinDate: '2026-12-18',
    checkoutDate: '2026-12-21',
    autoRefundDelayHours: 48,
    guestName: 'Alex Jordan',
    guestEmail: 'alex@example.com',
    termsAccepted: true,
    depositAmountCents: 10000,
    lodgifyReservationId: 'LDG-44821',
    channelSource: 'booking_com'
  });

  assert.equal(payload.captureMethod, 'automatic');
  assert.equal(payload.mode, 'security_deposit_only');
  assert.equal(payload.checkinDate, '2026-12-18');
  assert.equal(payload.checkoutDate, '2026-12-21');
  assert.equal(payload.autoRefundDelayHours, 48);
  assert.equal(payload.autoRefundAt, '2026-12-23T16:00:00.000Z');
  assert.equal(payload.metadata.purpose, 'refundable_security_deposit');
  assert.equal(payload.metadata.property_id, '603326');
  assert.equal(payload.metadata.lodgify_reservation_id, 'LDG-44821');
  assert.equal(payload.metadata.channel_source, 'booking_com');
  assert.equal(payload.metadata.deposit_amount_cents, '10000');
  assert.equal(payload.metadata.checkin_date, '2026-12-18');
  assert.equal(payload.metadata.checkout_date, '2026-12-21');
  assert.equal(payload.metadata.auto_refund_at, '2026-12-23T16:00:00.000Z');
  assert.equal(payload.metadata.auto_refund_delay_hours, '48');

  const edgeSrc = fs.readFileSync(path.join(ROOT, 'supabase/functions/create-payment-intent/index.ts'), 'utf8');
  assert.match(edgeSrc, /formParams\.set\('capture_method',\s*'automatic'\)/);
  assert.equal(/capture_method['",\s:]+manual/.test(edgeSrc), false);
  assert.match(edgeSrc, /metadata\[purpose\]/);
  assert.match(edgeSrc, /refundable_security_deposit/);
  assert.match(edgeSrc, /metadata\[lodgify_reservation_id\]/);
  assert.match(edgeSrc, /metadata\[property_id\]/);
  assert.match(edgeSrc, /metadata\[checkout_date\]/);
  assert.match(edgeSrc, /metadata\[auto_refund_at\]/);
  assert.match(edgeSrc, /auto_refund_at/);
  assert.match(edgeSrc, /claim_hold:\s*false/);
});

test('computeAutoRefundAt calculates checkout_date + configurable delay hours accurately', () => {
  assert.equal(computeAutoRefundAt({ checkoutDate: '2026-12-20' }), '2026-12-22T16:00:00.000Z');
  assert.equal(
    computeAutoRefundAt({ checkoutDate: '2026-12-20', delayHours: 24 }),
    '2026-12-21T16:00:00.000Z'
  );
  assert.equal(
    computeAutoRefundAt({ checkoutDate: '2026-12-20', delayHours: 72 }),
    '2026-12-23T16:00:00.000Z'
  );
  assert.equal(
    computeAutoRefundAt({ checkoutDate: '2026-12-20T16:00:00.000Z', delayHours: 48 }),
    '2026-12-22T16:00:00.000Z'
  );
  assert.equal(computeAutoRefundAt({ checkoutDate: 'not-a-date', delayHours: 48 }), null);
  assert.equal(computeAutoRefundAt({ checkoutDate: '2026-12-20', delayHours: 0 }), null);
  assert.equal(computeAutoRefundAt({ checkoutDate: '2026-12-20', delayHours: -12 }), null);
});

test('evaluateAutoRefundEligibility & buildAutoRefundIdempotencyKey enforce zero-touch clean-stay sweeps', () => {
  const keyA = buildAutoRefundIdempotencyKey('7f6e5d4c-1111-2222-3333-abcdef123456');
  const keyB = buildAutoRefundIdempotencyKey('7f6e5d4c-1111-2222-3333-abcdef123456');
  assert.equal(keyA, 'ovr-auto-refund-7f6e5d4c-1111-2222-3333-abcdef123456');
  assert.equal(keyA, keyB);
  assert.equal(buildAutoRefundIdempotencyKey(''), null);

  const dueAt = '2026-12-22T16:00:00.000Z';
  const baseDeposit = {
    id: '7f6e5d4c-1111-2222-3333-abcdef123456',
    deposit_ref: 'OVR-DEP-603326-20261217-ABC123',
    deposit_status: 'collected',
    claim_hold: false,
    auto_refund_at: dueAt,
    stripe_refund_id: null,
    deposit_amount_cents: 10000,
    refunded_amount_cents: 0
  };

  // Eligible once now >= auto_refund_at and claim_hold === false
  const eligibleAtExact = evaluateAutoRefundEligibility(baseDeposit, {
    now: new Date('2026-12-22T16:00:00.000Z'),
    stripeMode: 'test',
    stripeSecretKey: 'sk_test_example'
  });
  assert.equal(eligibleAtExact.eligible, true);
  assert.equal(eligibleAtExact.refundAmountCents, 10000);
  assert.equal(eligibleAtExact.idempotencyKey, keyA);

  // Skipped before auto_refund_at
  const tooEarly = evaluateAutoRefundEligibility(baseDeposit, {
    now: new Date('2026-12-22T15:59:59.000Z')
  });
  assert.equal(tooEarly.eligible, false);
  assert.equal(tooEarly.reason, 'before_auto_refund_at');

  // Skipped when 1-click Pause Auto-Refund (Damage Claim) is active
  const pausedForClaim = evaluateAutoRefundEligibility({ ...baseDeposit, claim_hold: true }, {
    now: new Date('2026-12-23T12:00:00.000Z')
  });
  assert.equal(pausedForClaim.eligible, false);
  assert.equal(pausedForClaim.reason, 'claim_hold_active');

  // Skipped when already refunded
  const alreadyRefunded = evaluateAutoRefundEligibility({ ...baseDeposit, stripe_refund_id: 're_123' }, {
    now: new Date('2026-12-23T12:00:00.000Z')
  });
  assert.equal(alreadyRefunded.eligible, false);
  assert.equal(alreadyRefunded.reason, 'already_refunded');

  // Skipped for non-collected status
  const pending = evaluateAutoRefundEligibility({ ...baseDeposit, deposit_status: 'pending' }, {
    now: new Date('2026-12-23T12:00:00.000Z')
  });
  assert.equal(pending.eligible, false);
  assert.equal(pending.reason, 'invalid_status');

  // Refuses sk_live_ while STRIPE_MODE !== 'live'
  const liveBlocked = evaluateAutoRefundEligibility(baseDeposit, {
    now: new Date('2026-12-23T12:00:00.000Z'),
    stripeMode: 'test',
    stripeSecretKey: 'sk_live_shouldBeBlocked'
  });
  assert.equal(liveBlocked.eligible, false);
  assert.equal(liveBlocked.reason, 'live_key_blocked');
});

test('1-click Pause Auto-Refund (Damage Claim) toggle & claim resolution block manual refunds on clean stays', () => {
  // Plain manual refund on clean stay is refused
  const cleanManualRefused = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    depositStatus: 'collected',
    claimHold: false,
    action: 'refund'
  });
  assert.equal(cleanManualRefused.ok, false);
  assert.match(cleanManualRefused.error, /clean stays/i);

  // Partial refund without claimHold is refused
  const unheldPartialRefused = validateClaimHoldAction({
    action: 'resolve_partial_refund',
    depositStatus: 'collected',
    claimHold: false,
    depositAmountCents: 10000,
    refundAmountCents: 6000
  });
  assert.equal(unheldPartialRefused.ok, false);

  // Release without active claimHold is refused
  const unheldReleaseRefused = validateClaimHoldAction({
    action: 'release_claim_hold',
    depositStatus: 'collected',
    claimHold: false
  });
  assert.equal(unheldReleaseRefused.ok, false);

  // 1-click Pause Auto-Refund (Damage Claim) sets claim_hold = true
  const paused = validateClaimHoldAction({
    action: 'pause_claim_hold',
    depositStatus: 'collected',
    claimHold: false,
    claimHoldReason: 'Damaged dining chair leg'
  });
  assert.equal(paused.ok, true);
  assert.equal(paused.nextClaimHold, true);
  assert.equal(paused.claimHoldReason, 'Damaged dining chair leg');

  // Release / resume auto-refund when claim_hold === true
  const released = validateClaimHoldAction({
    action: 'release_claim_hold',
    depositStatus: 'collected',
    claimHold: true
  });
  assert.equal(released.ok, true);
  assert.equal(released.nextClaimHold, false);

  // Partial claim resolution refund while claim_hold === true keeps claim_hold = true on remaining balance
  const partial1 = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 0,
    refundAmountCents: 4000,
    depositStatus: 'collected',
    claimHold: true,
    action: 'resolve_partial_refund',
    stripeMode: 'test',
    stripeSecretKey: 'sk_test_example'
  });
  assert.equal(partial1.ok, true);
  assert.equal(partial1.nextDepositStatus, 'refunded_partial');
  assert.equal(partial1.nextClaimHold, true);
  assert.equal(partial1.remainingRefundableCents, 6000);

  const partial2 = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 4000,
    refundAmountCents: 6000,
    depositStatus: 'refunded_partial',
    claimHold: true,
    action: 'resolve_partial_refund'
  });
  assert.equal(partial2.ok, true);
  assert.equal(partial2.nextDepositStatus, 'refunded_full');
  assert.equal(partial2.nextClaimHold, false);
  assert.equal(partial2.remainingRefundableCents, 0);

  // Over-refund strictly refused
  const overRefund = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    previouslyRefundedCents: 4000,
    refundAmountCents: 7000,
    depositStatus: 'refunded_partial',
    claimHold: true
  });
  assert.equal(overRefund.ok, false);
  assert.match(overRefund.error, /cannot exceed remaining/i);

  // Zero / negative / already refunded refused
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, claimHold: true, refundAmountCents: 0 }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, claimHold: true, refundAmountCents: -100 }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, claimHold: true, depositStatus: 'refunded_full' }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, claimHold: true, depositStatus: 'pending' }).ok, false);

  // Live key blocked in test mode
  const liveBlocked = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    claimHold: true,
    stripeMode: 'test',
    stripeSecretKey: 'sk_live_shouldBeBlocked'
  });
  assert.equal(liveBlocked.ok, false);

  // Retain requires claimHold === true and non-empty notes
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, claimHold: false, action: 'retain', inspectionNotes: 'Broken lamp' }).ok, false);
  assert.equal(validateSecurityDepositRefund({ depositAmountCents: 10000, claimHold: true, action: 'retain', inspectionNotes: '' }).ok, false);
  const retained = validateSecurityDepositRefund({
    depositAmountCents: 10000,
    claimHold: true,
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
  assert.equal(defaultResult.readyForStripe, true);
  assert.equal(defaultResult.mode, 'live');
  assert.equal(defaultCfg.enabled, true);
  assert.equal(defaultCfg.lodgifyFallback, true);
  assert.equal(defaultCfg.securityDeposit?.captureMethod, 'automatic');
  assert.equal(defaultCfg.securityDeposit?.autoRefundDelayHours, 48);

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

test('Option A schema, stay-tied auto-refund migration, Edge Functions, and cron workflow enforce RLS, auth, and test-mode guard', () => {
  const mig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261210_universal_payments_deposits.sql'), 'utf8');
  assert.match(mig, /create table if not exists public\.ovr_security_deposits/i);
  assert.match(mig, /alter table public\.ovr_security_deposits enable row level security/i);
  assert.match(mig, /revoke all on table public\.ovr_security_deposits from anon, authenticated/i);
  assert.match(mig, /capture_method text not null default 'automatic' check \(capture_method = 'automatic'\)/i);

  const autoMig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261210_universal_payments_auto_refund.sql'), 'utf8');
  assert.match(autoMig, /add column if not exists checkin_date date/i);
  assert.match(autoMig, /add column if not exists checkout_date date/i);
  assert.match(autoMig, /add column if not exists auto_refund_at timestamptz/i);
  assert.match(autoMig, /add column if not exists claim_hold boolean not null default false/i);
  assert.match(autoMig, /add column if not exists stripe_refund_id text/i);
  assert.match(autoMig, /idx_ovr_security_deposits_auto_refund_sweep/i);
  assert.match(autoMig, /pg_cron/i);
  assert.match(autoMig, /pg_net/i);

  const autoFn = fs.readFileSync(path.join(ROOT, 'supabase/functions/auto-refund-deposits/index.ts'), 'utf8');
  assert.match(autoFn, /OVR_CRON_SECRET/);
  assert.match(autoFn, /startsWith\('sk_live_'\)/);
  assert.match(autoFn, /ovr-auto-refund-/);
  assert.match(autoFn, /api\.stripe\.com\/v1\/refunds/);
  assert.match(autoFn, /skipped_claim_hold/);

  const cronWf = fs.readFileSync(path.join(ROOT, '.github/workflows/ovr-auto-refund-deposits.yml'), 'utf8');
  assert.match(cronWf, /workflow_dispatch:/);
  assert.match(cronWf, /auto-refund-deposits/);
  assert.match(cronWf, /OVR_CRON_SECRET/);
  assert.match(cronWf, /exit 1/);

  const refundFn = fs.readFileSync(path.join(ROOT, 'supabase/functions/refund-security-deposit/index.ts'), 'utf8');
  assert.match(refundFn, /OVR_ADMIN_REFUND_TOKEN/);
  assert.match(refundFn, /pause_claim_hold/);
  assert.match(refundFn, /release_claim_hold/);
  assert.match(refundFn, /resolve_partial_refund/);
  assert.match(refundFn, /startsWith\('sk_live_'\)/);
  assert.match(refundFn, /Idempotency-Key/);
  assert.match(refundFn, /api\.stripe\.com\/v1\/refunds/);

  const webhookFn = fs.readFileSync(path.join(ROOT, 'supabase/functions/stripe-webhook/index.ts'), 'utf8');
  assert.match(webhookFn, /'charge\.refunded'/);
  assert.match(webhookFn, /'charge\.refund\.updated'/);
  assert.match(webhookFn, /ovr_security_deposits/);
  assert.match(webhookFn, /stripe_refund_id/);

  const uiJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.match(uiJs, /released after checkout inspection/i);
  assert.equal(/48\s*hours/i.test(uiJs), false);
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

test('canonical 3-tier refundable security deposit matrix (1-6n $100, 7-27n $500, 28+n $1,000) across all nights & properties', () => {
  assert.equal(DEFAULT_DEPOSIT_POLICY_TIERS.length, 3);
  assert.equal(DEPOSIT_MIN_CENTS, 10000);

  const cases = [
    [1, 10000, 'short_stay', '1\u20136 nights'],
    [2, 10000, 'short_stay', '1\u20136 nights'],
    [6, 10000, 'short_stay', '1\u20136 nights'],
    [7, 50000, 'weekly_stay', '7\u201327 nights'],
    [14, 50000, 'weekly_stay', '7\u201327 nights'],
    [27, 50000, 'weekly_stay', '7\u201327 nights'],
    [28, 100000, 'monthly_stay', '28+ nights'],
    [30, 100000, 'monthly_stay', '28+ nights'],
    [45, 100000, 'monthly_stay', '28+ nights']
  ];
  for (const [nights, expectedCents, expectedTier, expectedLabel] of cases) {
    const res = calculateSecurityDepositCents({ nights });
    assert.equal(res.depositCents, expectedCents, `${nights} nights should equal ${expectedCents} cents`);
    assert.equal(res.tier, expectedTier);
    assert.equal(res.label, expectedLabel);
  }

  const stayCases = [
    ['2027-02-02', 1, 10000, 'short_stay', '$100.00'],
    ['2027-02-03', 2, 10000, 'short_stay', '$100.00'],
    ['2027-02-07', 6, 10000, 'short_stay', '$100.00'],
    ['2027-02-08', 7, 50000, 'weekly_stay', '$500.00'],
    ['2027-02-15', 14, 50000, 'weekly_stay', '$500.00'],
    ['2027-02-28', 27, 50000, 'weekly_stay', '$500.00'],
    ['2027-03-01', 28, 100000, 'monthly_stay', '$1,000.00'],
    ['2027-03-03', 30, 100000, 'monthly_stay', '$1,000.00']
  ];
  for (const propId of ['603326', '603323', '728474']) {
    for (const [depDate, expectedNights, expectedCents, expectedTier, expectedFormatted] of stayCases) {
      const serverQuote = makeFakeServerQuote({ propertyId: propId, arrival: '2027-02-01', departure: depDate, guests: 2, roomRateCents: 12500 * expectedNights, taxCents: Math.round(12500 * expectedNights * 0.1225) });
      const q = calculateStayQuote({ propertyId: propId, arrival: '2027-02-01', departure: depDate, guests: 2, includeDeposit: true, serverQuote });
      assert.equal(q.ok, true);
      assert.equal(q.nights, expectedNights);
      assert.equal(q.depositAmountCents, expectedCents, `${propId} ${expectedNights}n deposit must be ${expectedCents}`);
      assert.equal(q.depositRule.tier, expectedTier);
      assert.equal(q.formatted.securityDeposit, expectedFormatted);
      assert.equal(q.totalCents, q.stayTotalCents + expectedCents);
    }
  }

  const dep7 = calculateDepositQuote({ propertyId: '728474', lodgifyReservationId: 'LDG-999', arrival: '2027-02-01', departure: '2027-02-08' });
  assert.equal(dep7.ok, true);
  assert.equal(dep7.depositAmountCents, 50000);
  assert.equal(dep7.depositRule.tier, 'weekly_stay');

  const dep28 = calculateDepositQuote({ propertyId: '728474', lodgifyReservationId: 'LDG-999', arrival: '2027-02-01', departure: '2027-03-01' });
  assert.equal(dep28.ok, true);
  assert.equal(dep28.depositAmountCents, 100000);
  assert.equal(dep28.depositRule.tier, 'monthly_stay');

  const depOverride = calculateDepositQuote({ propertyId: '728474', lodgifyReservationId: 'LDG-999', departure: '2027-02-15', depositAmountCents: 25000 });
  assert.equal(depOverride.ok, true);
  assert.equal(depOverride.depositAmountCents, 25000);
  assert.equal(depOverride.depositRule.tier, 'override');
});

function createFakeElement(selector = '') {
  const listeners = new Map();
  const attrs = new Map();
  let cls = '';
  const el = {
    selector,
    innerHTML: '',
    textContent: '',
    value: '',
    src: '',
    alt: '',
    href: '',
    min: '',
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    style: {},
    get className() {
      return cls;
    },
    set className(val) {
      cls = String(val || '');
    },
    classList: {
      add(...names) {
        const set = new Set(cls.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        cls = [...set].join(' ');
      },
      remove(...names) {
        const set = new Set(cls.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        cls = [...set].join(' ');
      },
      toggle(name, force) {
        const set = new Set(cls.split(/\s+/).filter(Boolean));
        const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
        if (shouldAdd) set.add(name);
        else set.delete(name);
        cls = [...set].join(' ');
        return shouldAdd;
      },
      contains(name) {
        return cls.split(/\s+/).filter(Boolean).includes(name);
      }
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    scrollIntoView() {},
    focus() {},
    closest() {
      return null;
    }
  };
  return el;
}

function createFakeCheckoutRoot() {
  const elements = new Map();
  const getEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, createFakeElement(sel));
    return elements.get(sel);
  };
  const root = createFakeElement('[data-universal-checkout]');
  root.querySelector = (sel) => getEl(sel);
  root.querySelectorAll = (sel) => [getEl(sel)];
  return { root, getEl };
}

async function mountCheckoutOffline({ search, quoteFetcher, initialSelection = null }) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const storage = new Map();
  const winListeners = new Map();
  globalThis.window = {
    location: {
      href: `https://oilgatevacationrentals.com/direct/checkout.html${search}`,
      search,
      pathname: '/direct/checkout.html',
      origin: 'https://oilgatevacationrentals.com'
    },
    history: { replaceState() {} },
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    setTimeout,
    clearTimeout
  };
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild() {} },
    createElement: () => createFakeElement('script')
  };

  try {
    const { mountUniversalCheckout } = await import('../payments/universal-payments.js');
    const { root, getEl } = createFakeCheckoutRoot();
    const config = {
      mode: 'test',
      stripePublishableKey: '',
      paypalClientId: '',
      stayQuoteEndpoint: 'https://offline.test/stay-quote',
      paymentIntentEndpoint: 'https://offline.test/create-payment-intent',
      securityDeposit: {
        enabled: true,
        defaultCents: DEFAULT_DEPOSIT_CENTS,
        tiers: DEFAULT_DEPOSIT_POLICY_TIERS
      }
    };
    const instance = await mountUniversalCheckout({
      root,
      config,
      pricesData: {},
      initialSelection,
      quoteFetcher
    });
    return { ...instance, root, getEl };
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
}

test('fetchStayQuote surfaces HTTP 400 validation errors instead of generic outage banner', async () => {
  const genericMsg = "We can't load your price right now. Please try again.";
  const cases = [
    {
      code: 'invalid_nights',
      error: 'Stay length must be between 1 and 90 nights.',
      search: '?stay=603326&arrival=2027-02-01&departure=2027-06-01&guests=2'
    },
    {
      code: 'max_nights_exceeded',
      error: 'Direct bookings support up to 90 nights per stay.',
      search: '?stay=603326&arrival=2027-02-01&departure=2027-06-15&guests=2'
    },
    {
      code: 'past_checkin_date',
      error: 'Check-in date cannot be in the past.',
      search: '?stay=603326&arrival=2027-02-01&departure=2027-02-05&guests=2'
    },
    {
      code: 'max_guests_exceeded',
      error: 'Guest count must be between 1 and 6.',
      search: '?stay=603326&arrival=2027-02-01&departure=2027-02-05&guests=6'
    }
  ];

  for (const tc of cases) {
    const { state, getEl } = await mountCheckoutOffline({
      search: tc.search,
      quoteFetcher: async () => ({
        ok: false,
        status: 400,
        json: async () => ({ ok: false, code: tc.code, error: `  ${tc.error}  ` })
      })
    });
    const msgEl = getEl('[data-up-msg]');
    assert.equal(state.quoteStatus, tc.code, `quoteStatus should preserve ${tc.code}`);
    assert.equal(state.quoteError, tc.error, `quoteError should preserve ${tc.code} message`);
    assert.equal(msgEl.className, 'up-form-msg is-error');
    assert.equal(msgEl.textContent, tc.error);
    assert.notEqual(msgEl.textContent, genericMsg);
  }

  // HTTP 400 with blank or missing error falls back to PRICE_UNAVAILABLE_MESSAGE
  for (const payload of [{ ok: false, code: 'bad_request', error: '   ' }, { ok: false }]) {
    const { state, getEl } = await mountCheckoutOffline({
      search: '?stay=603326&arrival=2027-02-01&departure=2027-02-05&guests=2',
      quoteFetcher: async () => ({
        ok: false,
        status: 400,
        json: async () => payload
      })
    });
    assert.equal(state.quoteStatus, 'error');
    assert.equal(state.quoteError, genericMsg);
    assert.equal(getEl('[data-up-msg]').textContent, genericMsg);
  }

  // HTTP 500, malformed JSON, and network failure still use PRICE_UNAVAILABLE_MESSAGE
  for (const fetcher of [
    async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'Internal DB detail' }) }),
    async () => ({ ok: false, status: 400, json: async () => { throw new SyntaxError('Unexpected token'); } }),
    async () => { throw new Error('network down'); }
  ]) {
    const { state, getEl } = await mountCheckoutOffline({
      search: '?stay=603326&arrival=2027-02-01&departure=2027-02-05&guests=2',
      quoteFetcher: fetcher
    });
    assert.equal(state.quoteStatus, 'error');
    assert.equal(state.quoteError, genericMsg);
    assert.equal(getEl('[data-up-msg]').textContent, genericMsg);
  }

  // HTTP 409 dates_unavailable remains unchanged
  const conflict = await mountCheckoutOffline({
    search: '?stay=603326&arrival=2027-02-01&departure=2027-02-05&guests=2',
    quoteFetcher: async () => ({
      ok: false,
      status: 409,
      json: async () => ({ ok: false, code: 'dates_unavailable', error: 'Selected dates are no longer available.' })
    })
  });
  assert.equal(conflict.state.quoteStatus, 'unavailable');
  assert.equal(conflict.getEl('[data-up-msg]').textContent, 'Selected dates are no longer available.');
});

test('standalone deposit checkout without ?reservation= replaces loading banner with reservation ID prompt', async () => {
  let seenDuringLoading = null;
  let capturedMsgEl = null;
  const { state, getEl, renderQuote } = await mountCheckoutOffline({
    search: '?mode=deposit&stay=603326&checkout=2027-02-15',
    quoteFetcher: async () => {
      // Loading message is rendered before fetchStayQuote awaits the response
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          propertyId: '603326',
          departure: '2027-02-15',
          depositAmountCents: 10000
        })
      };
    }
  });

  capturedMsgEl = getEl('[data-up-msg]');
  assert.equal(state.checkoutMode, 'security_deposit_only');
  assert.equal(state.lodgifyReservationId, '');
  assert.equal(capturedMsgEl.className, 'up-form-msg');
  assert.equal(capturedMsgEl.textContent, 'Enter your reservation confirmation ID.');
  assert.notEqual(capturedMsgEl.textContent, 'Checking deposit amount...');
  assert.equal(getEl('[data-up-pay-btn]').disabled, true);

  // Returning to loading state still shows 'Checking deposit amount...'
  state.quoteStatus = 'loading';
  renderQuote();
  seenDuringLoading = capturedMsgEl.textContent;
  assert.equal(seenDuringLoading, 'Checking deposit amount...');
  assert.equal(capturedMsgEl.className, 'up-form-msg');

  // Resolving back to ready without reservation ID shows the prompt again
  state.quoteStatus = 'ready';
  renderQuote();
  assert.equal(capturedMsgEl.textContent, 'Enter your reservation confirmation ID.');
  assert.equal(capturedMsgEl.className, 'up-form-msg');

  // Entering a fake reservation ID clears the prompt and produces a valid deposit quote
  const resInput = getEl('#up-reservation-id');
  resInput.value = 'LDG-FAKE-42';
  resInput.dispatchEvent('input');
  assert.equal(state.lodgifyReservationId, 'LDG-FAKE-42');
  assert.equal(capturedMsgEl.textContent, '');
});

