// Shared Oilgate ID Loyalty & Referral Guard helpers
// Used by create-payment-intent, paypal-capture-order, stripe-webhook, and settle-loyalty-rewards.

import { normalizeGuestEmail, isValidGuestEmail } from './lodgify.ts';

export const STAY_EARN_POINTS_PER_DOLLAR = 100;
export const REDEEM_POINTS_PER_DOLLAR = 2000;
export const WELCOME_BONUS_POINTS = 50000;
export const WELCOME_BONUS_USD_CENTS = 2500;
export const REFERRAL_BONUS_POINTS = 50000;
export const REFERRAL_BONUS_USD_CENTS = 2500;

export const DEDUCTED_DEPOSIT_STATUSES = new Set([
  'deducted',
  'retained',
  'refunded_partial',
  'partially_refunded'
]);

export const INELIGIBLE_BOOKING_STATUSES = new Set([
  'cancelled',
  'canceled',
  'refunded',
  'forfeited',
  'failed'
]);

export function normalizeReferralCode(raw: unknown): string | null {
  const clean = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
  return clean.length >= 3 ? clean : null;
}

export interface ReferralOwner {
  oilgate_user_id: string;
  guest_email: string | null;
  referral_code: string;
}

export interface GuestIdentity {
  oilgateUserId?: string | null;
  guestEmails?: Array<string | null | undefined>;
}

/**
 * Returns true if the referral owner's oilgate_user_id or normalized guest_email
 * matches the booking guest (blocking self-referrals).
 */
export function isSelfReferral(
  owner: { oilgate_user_id?: string | null; guest_email?: string | null } | null | undefined,
  guest: GuestIdentity
): boolean {
  if (!owner) return false;
  const ownerUid = String(owner.oilgate_user_id ?? '').trim();
  const guestUid = String(guest.oilgateUserId ?? '').trim();
  if (ownerUid && guestUid && ownerUid === guestUid) {
    return true;
  }

  const ownerEmail = normalizeGuestEmail(owner.guest_email ?? '');
  if (isValidGuestEmail(ownerEmail) && Array.isArray(guest.guestEmails)) {
    for (const candidate of guest.guestEmails) {
      const normalized = normalizeGuestEmail(candidate ?? '');
      if (isValidGuestEmail(normalized) && normalized === ownerEmail) {
        return true;
      }
    }
  }
  return false;
}

export interface ResolveReferralResult {
  referralCode: string | null;
  owner: ReferralOwner | null;
  blockedSelfReferral: boolean;
}

/**
 * Looks up a referral code owner in ovr_loyalty_accounts and drops attribution
 * if the code belongs to the booking guest (by oilgate_user_id or normalized email).
 */
export async function resolveValidReferralOwner(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  rawCode: unknown,
  guest: GuestIdentity,
  fetchFn: typeof fetch = fetch
): Promise<ResolveReferralResult> {
  const referralCode = normalizeReferralCode(rawCode);
  if (!referralCode) {
    return { referralCode: null, owner: null, blockedSelfReferral: false };
  }
  if (!supabaseUrl) {
    return { referralCode, owner: null, blockedSelfReferral: false };
  }

  const res = await fetchFn(
    `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?referral_code=eq.${encodeURIComponent(referralCode)}&select=oilgate_user_id,guest_email,referral_code&limit=1`,
    { headers: dbHeaders }
  ).catch(() => null);

  if (!res || !res.ok) {
    return { referralCode: null, owner: null, blockedSelfReferral: false };
  }

  const rows = (await res.json().catch(() => [])) as ReferralOwner[];
  const owner = Array.isArray(rows) && rows[0] ? rows[0] : null;
  if (!owner || !owner.oilgate_user_id) {
    return { referralCode: null, owner: null, blockedSelfReferral: false };
  }

  if (isSelfReferral(owner, guest)) {
    return { referralCode: null, owner: null, blockedSelfReferral: true };
  }

  return { referralCode, owner, blockedSelfReferral: false };
}

/**
 * Builds an ovr_referrals insert payload strictly matching the live schema columns
 * in 20261218_ovr_loyalty_and_account.sql:L76-L88.
 */
export function buildReferralInsertPayload(params: {
  referrerUserId: string;
  referralCode: string;
  referredEmail?: string | null;
  bookingRef: string;
  status?: 'booked';
  rewardPoints?: number;
}): {
  referrer_user_id: string;
  referral_code: string;
  referred_email: string | null;
  booking_ref: string;
  status: 'booked';
  reward_points: number;
} {
  const normalizedEmail = normalizeGuestEmail(params.referredEmail ?? '');
  return {
    referrer_user_id: params.referrerUserId,
    referral_code: params.referralCode,
    referred_email: isValidGuestEmail(normalizedEmail) ? normalizedEmail : null,
    booking_ref: params.bookingRef,
    status: params.status ?? 'booked',
    reward_points: params.rewardPoints ?? REFERRAL_BONUS_POINTS
  };
}

export interface SettlementBookingInput {
  id?: string;
  booking_ref: string;
  oilgate_user_id?: string | null;
  guest_email?: string | null;
  channel_source?: string | null;
  checkout_mode?: string | null;
  payment_status?: string | null;
  status?: string | null;
  check_out?: string | null;
  departure?: string | null;
  claim_hold?: boolean | null;
  deposit_status?: string | null;
  deposit_amount_cents?: number | null;
  deposit_cents?: number | null;
  total_cents?: number | null;
  lodging_subtotal_cents?: number | null;
  cleaning_fee_cents?: number | null;
  estimated_tax_cents?: number | null;
  points_discount_cents?: number | null;
}

export interface SettlementDepositInput {
  claim_hold?: boolean | null;
  deposit_status?: string | null;
}

export function calculateStayEarnPoints(booking: SettlementBookingInput): {
  staySpendCents: number;
  points: number;
  usdValueCents: number;
} {
  const depositCents = Math.max(0, Math.round(Number(booking.deposit_amount_cents ?? booking.deposit_cents ?? 0) || 0));
  const totalCents = Math.round(Number(booking.total_cents ?? 0) || 0);
  let staySpendCents: number;
  if (totalCents > 0) {
    staySpendCents = Math.max(0, totalCents - depositCents);
  } else {
    const subtotal = Math.round(Number(booking.lodging_subtotal_cents ?? 0) || 0);
    const cleaning = Math.round(Number(booking.cleaning_fee_cents ?? 0) || 0);
    const tax = Math.round(Number(booking.estimated_tax_cents ?? 0) || 0);
    const discount = Math.round(Number(booking.points_discount_cents ?? 0) || 0);
    staySpendCents = Math.max(0, subtotal + cleaning + tax - discount);
  }

  // 100 pts per $1 spent = 1 pt per cent
  const points = Math.max(0, Math.round((staySpendCents / 100) * STAY_EARN_POINTS_PER_DOLLAR));
  const usdValueCents = Math.floor((points / REDEEM_POINTS_PER_DOLLAR) * 100);
  return { staySpendCents, points, usdValueCents };
}

export function evaluateStaySettlementEligibility(
  booking: SettlementBookingInput,
  deposits: SettlementDepositInput[],
  hasForfeiture: boolean,
  nowIso: string
): { eligible: boolean; reason: string } {
  if (booking.payment_status !== 'paid') {
    return { eligible: false, reason: 'not_paid' };
  }
  if (booking.channel_source !== 'direct' || booking.checkout_mode === 'security_deposit_only') {
    return { eligible: false, reason: 'not_direct_stay' };
  }
  const stayStatus = String(booking.status ?? '').trim().toLowerCase();
  if (stayStatus && INELIGIBLE_BOOKING_STATUSES.has(stayStatus)) {
    return { eligible: false, reason: 'booking_not_completed' };
  }

  const checkoutDate = String(booking.check_out || booking.departure || '').trim().slice(0, 10);
  const todayUtc = String(nowIso || new Date().toISOString()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkoutDate) || checkoutDate >= todayUtc) {
    return { eligible: false, reason: 'checkout_not_passed' };
  }

  const hasClaimHold =
    booking.claim_hold === true ||
    deposits.some((d) => d.claim_hold === true);
  if (hasClaimHold) {
    return { eligible: false, reason: 'claim_hold' };
  }

  const bookingDepStatus = String(booking.deposit_status ?? '').trim().toLowerCase();
  const hasDepositDeduction =
    DEDUCTED_DEPOSIT_STATUSES.has(bookingDepStatus) ||
    deposits.some((d) => DEDUCTED_DEPOSIT_STATUSES.has(String(d.deposit_status ?? '').trim().toLowerCase()));
  if (hasDepositDeduction) {
    return { eligible: false, reason: 'deposit_deducted' };
  }

  if (hasForfeiture) {
    return { eligible: false, reason: 'forfeited' };
  }

  return { eligible: true, reason: 'eligible' };
}
