import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  STAY_EARN_POINTS_PER_DOLLAR,
  REDEEM_POINTS_PER_DOLLAR,
  WELCOME_BONUS_POINTS,
  REFERRAL_BONUS_POINTS,
  normalizeReferralCode,
  isSelfReferral,
  resolveValidReferralOwner,
  buildReferralInsertPayload,
  calculateStayEarnPoints,
  evaluateStaySettlementEligibility
} from '../supabase/functions/_shared/loyalty.ts';

const read = (p) => fs.readFileSync(p, 'utf8');

test('calculateStayEarnPoints awards 100 pts/$1 on stay spend excluding refundable deposit', () => {
  assert.equal(STAY_EARN_POINTS_PER_DOLLAR, 100);
  assert.equal(REDEEM_POINTS_PER_DOLLAR, 2000);

  // Unit 1 3-night stay: $420.94 with tax + $100 refundable deposit = $520.94 total
  const shortStay = calculateStayEarnPoints({
    booking_ref: 'OVR-603326-20261220-AAA111',
    total_cents: 52094,
    deposit_amount_cents: 10000
  });
  assert.equal(shortStay.staySpendCents, 42094);
  assert.equal(shortStay.points, 42094);
  assert.equal(shortStay.usdValueCents, 2104);

  // Unit 1 30-night stay: $2,193.54 with tax + $1,000 refundable deposit = $3,193.54 total
  const monthlyStay = calculateStayEarnPoints({
    booking_ref: 'OVR-603326-20261120-BBB222',
    total_cents: 319354,
    deposit_amount_cents: 100000
  });
  assert.equal(monthlyStay.staySpendCents, 219354);
  assert.equal(monthlyStay.points, 219354);
  assert.equal(monthlyStay.usdValueCents, 10967);

  // Fallback calculation when total_cents is absent/zero (excludes points discount)
  const fallback = calculateStayEarnPoints({
    booking_ref: 'OVR-728474-20261215-CCC333',
    total_cents: 0,
    lodging_subtotal_cents: 35000,
    cleaning_fee_cents: 0,
    estimated_tax_cents: 4288,
    points_discount_cents: 2500
  });
  assert.equal(fallback.staySpendCents, 36788);
  assert.equal(fallback.points, 36788);
});

test('evaluateStaySettlementEligibility blocks pre-checkout, claim_hold, deducted deposit, and forfeitures', () => {
  const baseBooking = {
    booking_ref: 'OVR-603326-20261220-ELIG01',
    payment_status: 'paid',
    channel_source: 'direct',
    checkout_mode: 'stay_with_deposit',
    status: 'confirmed',
    departure: '2026-12-26',
    check_out: '2026-12-26',
    claim_hold: false,
    deposit_status: 'collected'
  };

  // Clean completed stay on 2026-12-27 -> eligible
  assert.deepEqual(
    evaluateStaySettlementEligibility(baseBooking, [{ claim_hold: false, deposit_status: 'collected' }], false, '2026-12-27T12:00:00Z'),
    { eligible: true, reason: 'eligible' }
  );

  // Same day as checkout -> NOT eligible (no pre-checkout awards)
  assert.deepEqual(
    evaluateStaySettlementEligibility(baseBooking, [], false, '2026-12-26T23:59:59Z'),
    { eligible: false, reason: 'checkout_not_passed' }
  );

  // Future checkout -> NOT eligible
  assert.deepEqual(
    evaluateStaySettlementEligibility(baseBooking, [], false, '2026-12-24T12:00:00Z'),
    { eligible: false, reason: 'checkout_not_passed' }
  );

  // claim_hold = true on booking -> NOT eligible
  assert.deepEqual(
    evaluateStaySettlementEligibility({ ...baseBooking, claim_hold: true }, [], false, '2026-12-27T12:00:00Z'),
    { eligible: false, reason: 'claim_hold' }
  );

  // claim_hold = true on ovr_security_deposits -> NOT eligible
  assert.deepEqual(
    evaluateStaySettlementEligibility(baseBooking, [{ claim_hold: true, deposit_status: 'held' }], false, '2026-12-27T12:00:00Z'),
    { eligible: false, reason: 'claim_hold' }
  );

  // Deducted security deposit on booking or deposit row -> NOT eligible
  for (const depStatus of ['deducted', 'retained', 'refunded_partial', 'partially_refunded']) {
    assert.deepEqual(
      evaluateStaySettlementEligibility({ ...baseBooking, deposit_status: depStatus }, [], false, '2026-12-27T12:00:00Z'),
      { eligible: false, reason: 'deposit_deducted' }
    );
    assert.deepEqual(
      evaluateStaySettlementEligibility(baseBooking, [{ claim_hold: false, deposit_status: depStatus }], false, '2026-12-27T12:00:00Z'),
      { eligible: false, reason: 'deposit_deducted' }
    );
  }

  // Violation forfeiture in ledger -> NOT eligible
  assert.deepEqual(
    evaluateStaySettlementEligibility(baseBooking, [], true, '2026-12-27T12:00:00Z'),
    { eligible: false, reason: 'forfeited' }
  );

  // Standalone OTA deposit-only checkout -> NOT eligible
  assert.deepEqual(
    evaluateStaySettlementEligibility({ ...baseBooking, checkout_mode: 'security_deposit_only' }, [], false, '2026-12-27T12:00:00Z'),
    { eligible: false, reason: 'not_direct_stay' }
  );
  assert.deepEqual(
    evaluateStaySettlementEligibility({ ...baseBooking, channel_source: 'airbnb' }, [], false, '2026-12-27T12:00:00Z'),
    { eligible: false, reason: 'not_direct_stay' }
  );
});

test('isSelfReferral and resolveValidReferralOwner block self-referrals by user ID or normalized email', async () => {
  assert.equal(normalizeReferralCode('  og-abc123  '), 'OG-ABC123');
  assert.equal(normalizeReferralCode(''), null);

  const owner = {
    oilgate_user_id: 'user-owner-1',
    guest_email: 'Alice.Smith@Example.COM',
    referral_code: 'OG-ALICE1'
  };

  // Match by oilgate_user_id
  assert.equal(isSelfReferral(owner, { oilgateUserId: 'user-owner-1', guestEmails: ['other@example.com'] }), true);

  // Match by normalized guest_email (different casing / whitespace)
  assert.equal(isSelfReferral(owner, { oilgateUserId: 'user-other-2', guestEmails: ['  alice.smith@example.com '] }), true);

  // Match by one of multiple candidate emails (e.g., PayPal payer email vs form email)
  assert.equal(isSelfReferral(owner, { oilgateUserId: null, guestEmails: ['friend@example.com', 'ALICE.SMITH@EXAMPLE.COM'] }), true);

  // Different user & different email -> allowed friend referral
  assert.equal(isSelfReferral(owner, { oilgateUserId: 'user-friend-2', guestEmails: ['bob@example.com'] }), false);

  // Placeholder emails never trigger false positive self-referral
  assert.equal(
    isSelfReferral(
      { oilgate_user_id: 'user-owner-1', guest_email: 'pending@example.invalid' },
      { oilgateUserId: 'user-friend-2', guestEmails: ['pending@example.invalid'] }
    ),
    false
  );

  const mockFetch = async () =>
    new Response(JSON.stringify([owner]), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const blockedByUid = await resolveValidReferralOwner(
    'https://example.supabase.co',
    {},
    'og-alice1',
    { oilgateUserId: 'user-owner-1', guestEmails: ['different@example.com'] },
    mockFetch
  );
  assert.equal(blockedByUid.blockedSelfReferral, true);
  assert.equal(blockedByUid.referralCode, null);
  assert.equal(blockedByUid.owner, null);

  const blockedByEmail = await resolveValidReferralOwner(
    'https://example.supabase.co',
    {},
    'OG-ALICE1',
    { oilgateUserId: null, guestEmails: ['alice.smith@example.com'] },
    mockFetch
  );
  assert.equal(blockedByEmail.blockedSelfReferral, true);
  assert.equal(blockedByEmail.referralCode, null);
  assert.equal(blockedByEmail.owner, null);

  const validFriend = await resolveValidReferralOwner(
    'https://example.supabase.co',
    {},
    'og-alice1',
    { oilgateUserId: 'user-friend-2', guestEmails: ['bob@example.com'] },
    mockFetch
  );
  assert.equal(validFriend.blockedSelfReferral, false);
  assert.equal(validFriend.referralCode, 'OG-ALICE1');
  assert.equal(validFriend.owner?.oilgate_user_id, 'user-owner-1');
});

test('buildReferralInsertPayload strictly matches ovr_referrals schema with reward_points: 50000', () => {
  const payload = buildReferralInsertPayload({
    referrerUserId: 'user-referrer-1',
    referralCode: 'OG-REF123',
    referredEmail: '  Friend@Example.com ',
    bookingRef: 'OVR-PP-ORDER12345'
  });

  assert.deepEqual(Object.keys(payload).sort(), [
    'booking_ref',
    'referral_code',
    'referred_email',
    'referrer_user_id',
    'reward_points',
    'status'
  ]);
  assert.equal(payload.reward_points, REFERRAL_BONUS_POINTS);
  assert.equal(payload.reward_points, 50000);
  assert.equal(payload.status, 'booked');
  assert.equal(payload.referred_email, 'friend@example.com');
  assert.equal('points_awarded' in payload, false);
  assert.equal('referrer_email' in payload, false);
  assert.equal('updated_at' in payload, false);
});

test('idempotent double settlement credits stay_earn, welcome_bonus, and referral_bonus strictly once', () => {
  // In-memory simulation of the PostgreSQL unique(oilgate_user_id, booking_ref, entry_type)
  // and single-use welcome_bonus constraints.
  const accounts = new Map([
    ['guest-1', { points_balance: 0, lifetime_points_earned: 0, welcome_bonus_unlocked: false, pending_welcome_bonus_cents: 2500 }],
    ['referrer-1', { points_balance: 0, lifetime_points_earned: 0, welcome_bonus_unlocked: false, pending_welcome_bonus_cents: 2500 }]
  ]);
  const ledgerKeys = new Set();
  const welcomeUsers = new Set();
  const referrals = [{ booking_ref: 'OVR-603326-20261220-IDEM01', referrer_user_id: 'referrer-1', status: 'booked', reward_points: 50000, completed_at: null }];

  function creditLedger(uid, bookingRef, entryType, points) {
    const key = `${uid}::${bookingRef}::${entryType}`;
    if (ledgerKeys.has(key)) return false;
    if (entryType === 'welcome_bonus' && welcomeUsers.has(uid)) return false;
    ledgerKeys.add(key);
    if (entryType === 'welcome_bonus') welcomeUsers.add(uid);
    const acct = accounts.get(uid);
    acct.points_balance += points;
    acct.lifetime_points_earned += points;
    if (entryType === 'welcome_bonus') {
      acct.welcome_bonus_unlocked = true;
      acct.pending_welcome_bonus_cents = 0;
    }
    return true;
  }

  function settleStay(booking) {
    const { points } = calculateStayEarnPoints(booking);
    creditLedger(booking.oilgate_user_id, booking.booking_ref, 'stay_earn', points);
    const guestAcct = accounts.get(booking.oilgate_user_id);
    if (!guestAcct.welcome_bonus_unlocked) {
      creditLedger(booking.oilgate_user_id, booking.booking_ref, 'welcome_bonus', WELCOME_BONUS_POINTS);
    }
    const ref = referrals.find((r) => r.booking_ref === booking.booking_ref && r.status === 'booked');
    if (ref) {
      creditLedger(ref.referrer_user_id, booking.booking_ref, 'referral_bonus', ref.reward_points);
      ref.status = 'awarded';
      ref.completed_at = '2026-12-27T12:00:00Z';
      const refAcct = accounts.get(ref.referrer_user_id);
      if (!refAcct.welcome_bonus_unlocked) {
        creditLedger(ref.referrer_user_id, booking.booking_ref, 'welcome_bonus', WELCOME_BONUS_POINTS);
      }
    }
  }

  const stay1 = { booking_ref: 'OVR-603326-20261220-IDEM01', oilgate_user_id: 'guest-1', total_cents: 52094, deposit_amount_cents: 10000 };

  // Run twice on the exact same completed stay
  settleStay(stay1);
  settleStay(stay1);

  assert.equal(accounts.get('guest-1').points_balance, 42094 + 50000);
  assert.equal(accounts.get('guest-1').lifetime_points_earned, 42094 + 50000);
  assert.equal(accounts.get('guest-1').welcome_bonus_unlocked, true);
  assert.equal(accounts.get('guest-1').pending_welcome_bonus_cents, 0);

  assert.equal(accounts.get('referrer-1').points_balance, 50000 + 50000);
  assert.equal(accounts.get('referrer-1').lifetime_points_earned, 50000 + 50000);
  assert.equal(accounts.get('referrer-1').welcome_bonus_unlocked, true);
  assert.equal(referrals[0].status, 'awarded');
  assert.ok(referrals[0].completed_at);

  // Second stay for same guest credits stay_earn ONLY (no second welcome_bonus)
  const stay2 = { booking_ref: 'OVR-603326-20261225-IDEM02', oilgate_user_id: 'guest-1', total_cents: 30000, deposit_amount_cents: 10000 };
  settleStay(stay2);
  settleStay(stay2);
  assert.equal(accounts.get('guest-1').points_balance, 42094 + 50000 + 20000);
  assert.equal(accounts.get('guest-1').lifetime_points_earned, 42094 + 50000 + 20000);
});

test('SQL migration enforces unique ledger constraint, single welcome bonus, and transactional RPC', () => {
  const sql = read('supabase/migrations/20261227_ovr_loyalty_settlement.sql');
  assert.match(sql, /unique\s*\(\s*oilgate_user_id\s*,\s*booking_ref\s*,\s*entry_type\s*\)/i);
  assert.match(sql, /idx_ovr_loyalty_ledger_welcome_bonus_once/i);
  assert.match(sql, /create or replace function public\.ovr_settle_stay_loyalty/i);
  assert.match(sql, /for update/i);
  assert.match(sql, /on conflict do nothing/i);
  assert.match(sql, /welcome_bonus_unlocked\s*=\s*true/i);
  assert.match(sql, /pending_welcome_bonus_cents\s*=\s*0/i);
  assert.match(sql, /status\s*=\s*'awarded'/i);
  assert.match(sql, /completed_at\s*=\s*coalesce\(completed_at,\s*p_now\)/i);
  assert.match(sql, /grant execute on function public\.ovr_settle_stay_loyalty\(text, timestamptz\) to service_role/i);
});

test('Edge Functions and workflow enforce cron auth, PayPal referral capture, schema alignment, and self-referral guards', () => {
  const settle = read('supabase/functions/settle-loyalty-rewards/index.ts');
  assert.match(settle, /OVR_CRON_SECRET/);
  assert.match(settle, /timingSafeEqual/);
  assert.match(settle, /dryRun/);
  assert.match(settle, /rpc\/ovr_settle_stay_loyalty/);
  assert.match(settle, /evaluateStaySettlementEligibility/);

  const wf = read('.github/workflows/ovr-settle-loyalty-rewards.yml');
  assert.match(wf, /settle-loyalty-rewards/);
  assert.match(wf, /OVR_CRON_SECRET/);
  assert.match(wf, /exit 1/);

  const cpi = read('supabase/functions/create-payment-intent/index.ts');
  assert.match(cpi, /resolveValidReferralOwner/);
  assert.match(cpi, /blockedSelfReferral/);

  const pp = read('supabase/functions/paypal-capture-order/index.ts');
  assert.match(pp, /body\.referralCode/);
  assert.match(pp, /resolveValidReferralOwner/);
  assert.match(pp, /referral_code:\s*effectiveReferralCode/);
  assert.match(pp, /ovr_referrals\?on_conflict=booking_ref/);
  assert.match(pp, /buildReferralInsertPayload/);

  const sw = read('supabase/functions/stripe-webhook/index.ts');
  assert.match(sw, /isSelfReferral/);
  assert.match(sw, /buildReferralInsertPayload/);
  assert.match(sw, /ovr_referrals\?on_conflict=booking_ref/);
  assert.doesNotMatch(sw, /points_awarded/);
  assert.doesNotMatch(sw, /referrer_email/);
});
