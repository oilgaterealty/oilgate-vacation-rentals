// Supabase Edge Function: paypal-capture-order
import { enforceEdgeRateLimit } from './rate-limit.ts';
// Hardened PayPal/Venmo capture:
// 1. Idempotency check FIRST (checks ovr_security_deposits for deposit-only, ovr_bookings for stays).
// 2. Reads PayPal order BEFORE past-date/Lodgify checks so already-COMPLETED orders
//    finish cleanly from HMAC-signed custom_id values even if price/dates changed after capture.
// 3. Before capture (non-COMPLETED), verifies USD currency, HMAC-signed custom_id binding,
//    live Lodgify availability, and live Lodgify /v2/quote total, then sends a fixed
//    PayPal-Request-Id per order on POST /capture.
// 4. Deposit-only orders save ONLY ovr_security_deposits (never ovr_bookings).
// 5. Stay orders save points_redeemed/points_discount_cents, deduct points once per booking,
//    record referrals with live columns, and save valid ovr_security_deposits with `paypal:<captureId>`.

import {
  LODGIFY_ROOM_TYPES,
  checkLodgifyAvailability,
  syncPaidBookingToLodgify,
  normalizeGuestName,
  normalizeGuestEmail,
  isValidGuestEmail,
  cleanGuestPhone,
  type OvrBookingRow
} from '../_shared/lodgify.ts';
import { checkLocalBookingOverlap, fetchLodgifyStayPrice, validateStayParams, validateDepositOnlyDates, resolveServerAutoRefundDelayHours, parseIsoUtc, PRICE_UNAVAILABLE_MESSAGE } from '../_shared/stay-price.ts';
import { computeCustomStayPrice, needsLodgifyQuoteForCustom, resolveSealedQuoteOverride } from '../_shared/guest-link.ts';
import { extendDepositTimerIfExtension } from '../_shared/extend-deposit-timer.ts';
import { derivePaypalRefs, verifyOrderBinding } from '../_shared/paypal-binding.ts';
import { boundedDepositFetch, depositAvailable, depositBusy, depositRetry, lockDeposit } from './deposit-checkout.ts';
import { isStaleOp, listOpsByChargeId, readOp, sha256Hex, transitionOp } from './op-journal.ts';
import { finalizePointsRedemption, moveAttemptPointsReservations, releasePointsReservation, reservePoints } from '../_shared/loyalty-redemption.ts';
import { isTemporaryProviderStatus, pickBestPayPalCapture } from '../_shared/deposit-refund.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
const POINTS_PER_DOLLAR_REDEEM = 2000;
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

type DepositPolicyTier = {
  tier_code: string;
  min_nights: number;
  max_nights: number | null;
  deposit_cents: number;
  active?: boolean;
};

const DEFAULT_DEPOSIT_POLICY_TIERS: DepositPolicyTier[] = [
  { tier_code: 'short_stay', min_nights: 1, max_nights: 6, deposit_cents: 10000, active: true },
  { tier_code: 'weekly_stay', min_nights: 7, max_nights: 27, deposit_cents: 50000, active: true },
  { tier_code: 'monthly_stay', min_nights: 28, max_nights: null, deposit_cents: 100000, active: true }
];

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin'
  };
}

import { assertDbOkSafe, safeErrorPayload, safeLog, SafeOperationError } from '../_shared/safe-error.ts';

function normalizeReferralCode(raw: unknown): string | null {
  const clean = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
  return clean.length >= 3 ? clean : null;
}

async function assertDbOk(res: Response, label: string): Promise<Response> {
  assertDbOkSafe(res, label);
  return res;
}

async function verifyOilgateUser(authHeader: string | null, fetchImpl: typeof fetch): Promise<{ id: string; email: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetchImpl(`${OGID_SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: OGID_ANON_KEY }
    });
    if (!res.ok) return null;
    const u = await res.json().catch(() => null);
    if (!u?.id || !u?.email) return null;
    return { id: String(u.id), email: String(u.email).trim().toLowerCase() };
  } catch {
    return null;
  }
}

async function loadActiveDepositTiers(
  supabaseUrl: string,
  serviceRoleKey: string,
  fetchImpl: typeof fetch
): Promise<DepositPolicyTier[]> {
  if (!supabaseUrl || !serviceRoleKey) return DEFAULT_DEPOSIT_POLICY_TIERS;
  try {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_deposit_policy_tiers?active=eq.true&order=min_nights.asc&select=tier_code,min_nights,max_nights,deposit_cents,active`,
      { headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, Accept: 'application/json' } }
    );
    if (!res.ok) return DEFAULT_DEPOSIT_POLICY_TIERS;
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return DEFAULT_DEPOSIT_POLICY_TIERS;
    const valid = rows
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
        active: true
      }))
      .sort((a, b) => a.min_nights - b.min_nights);
    return valid.length > 0 ? valid : DEFAULT_DEPOSIT_POLICY_TIERS;
  } catch {
    return DEFAULT_DEPOSIT_POLICY_TIERS;
  }
}

function getTierDepositCents(nights: number, tiers: DepositPolicyTier[] = DEFAULT_DEPOSIT_POLICY_TIERS): number {
  const safeNights = Number.isInteger(nights) && nights >= 1 ? nights : 1;
  const matched =
    tiers.find((t) => safeNights >= t.min_nights && (t.max_nights == null || safeNights <= t.max_nights)) ||
    tiers[tiers.length - 1] ||
    DEFAULT_DEPOSIT_POLICY_TIERS[0];
  return matched.deposit_cents;
}

function computeAutoRefundAt(checkoutDate: string, delayHours = 48): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(checkoutDate);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 16, 0, 0);
  return new Date(ms + delayHours * 3600000).toISOString();
}

async function getPayPalAccessToken(
  clientId: string,
  clientSecret: string,
  apiBase: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetchImpl(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

async function commitLoyaltyAndReferral(opts: {
  supabaseUrl: string;
  dbHeaders: Record<string, string>;
  bookingRef: string;
  pointsRedeemed: number;
  oilgateUserId: string | null;
  guestEmail: string | null;
  referralCode: string | null;
  fetchImpl: typeof fetch;
  nowIso: string;
}): Promise<void> {
  const { supabaseUrl, dbHeaders, bookingRef, pointsRedeemed, oilgateUserId, guestEmail, referralCode, fetchImpl, nowIso } = opts;

  if (pointsRedeemed > 0 && bookingRef) {
    // Strictly use stored bound oilgateUserId; never fall back to payer email (Finding 10 & 11).
    if (!oilgateUserId) {
      throw new SafeOperationError('paypal_points_owner', 'points_owner_missing', 500);
    }
    const ptsRes = await finalizePointsRedemption(
      { supabaseUrl, dbHeaders, fetchImpl },
      {
        bookingRef,
        oilgateUserId,
        points: pointsRedeemed,
        discountCents: Math.round((pointsRedeemed / POINTS_PER_DOLLAR_REDEEM) * 100),
        provider: 'paypal',
        nowIso
      }
    );
    if (!ptsRes.ok) {
      throw new SafeOperationError('paypal_points_finalize', ptsRes.code, ptsRes.retryable ? 503 : ptsRes.status);
    }
  }

  if (referralCode && bookingRef) {
    const refCheckRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_referrals?booking_ref=eq.${encodeURIComponent(bookingRef)}&limit=1`,
      { headers: dbHeaders }
    );
    await assertDbOk(refCheckRes, 'check_existing_referral');
    const refRows = (await refCheckRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (refRows.length > 0) {
      const patchRefRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_referrals?id=eq.${encodeURIComponent(String(refRows[0].id))}`,
        {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=minimal' },
          body: JSON.stringify({ status: 'booked' })
        }
      );
      await assertDbOk(patchRefRes, 'confirm_referral_booked');
    } else {
      const ownerAcctRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?referral_code=eq.${encodeURIComponent(referralCode)}&limit=1`,
        { headers: dbHeaders }
      );
      if (ownerAcctRes.ok) {
        const owners = (await ownerAcctRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const owner = owners[0];
        if (owner && owner.oilgate_user_id) {
          const insRefRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_referrals`, {
            method: 'POST',
            headers: { ...dbHeaders, Prefer: 'return=minimal' },
            body: JSON.stringify({
              referrer_user_id: String(owner.oilgate_user_id),
              referral_code: referralCode,
              referred_email: guestEmail || null,
              booking_ref: bookingRef,
              status: 'booked',
              reward_points: 50000
            })
          });
          await assertDbOk(insRefRes, 'insert_referral_booked');
        }
      }
    }
  }
}

async function upsertDepositRow(opts: {
  supabaseUrl: string;
  dbHeaders: Record<string, string>;
  depositRef: string;
  bookingId: string | null;
  bookingRef: string | null;
  propertyId: string;
  channelSource: string;
  lodgifyReservationId: string | null;
  arrival: string;
  departure: string;
  guestName: string;
  guestEmail: string;
  guestPhone: string | null;
  depositAmountCents: number;
  dbStripeMode: 'test' | 'live';
  orderId: string;
  captureId: string | null;
  autoRefundDelayHours?: number;
  nowIso: string;
  fetchImpl: typeof fetch;
}): Promise<boolean> {
  const {
    supabaseUrl, dbHeaders, depositRef, bookingId, bookingRef, propertyId, channelSource,
    lodgifyReservationId, arrival, departure, guestName, guestEmail, guestPhone,
    depositAmountCents, dbStripeMode, orderId, captureId, autoRefundDelayHours = 48, nowIso, fetchImpl
  } = opts;
  const orderKey = `paypal-order:${orderId}`;
  const checkRes = await fetchImpl(
    `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(orderKey)}&select=id,deposit_ref,deposit_amount_cents,deposit_charge_id,deposit_status&limit=1`,
    { headers: dbHeaders }
  );
  if (!checkRes.ok) {
    throw new SafeOperationError('paypal_deposit_check', 'db_unavailable', 503);
  }
  {
    const existingRows = (await checkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (Array.isArray(existingRows) && existingRows[0]) {
      const ex = existingRows[0];
      const exStatus = String(ex.deposit_status || 'pending');
      if (['pending', 'failed'].includes(exStatus)) {
        const patchRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(ex.id))}&deposit_status=in.(pending,failed)`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, Prefer: 'return=representation' },
            body: JSON.stringify({
              booking_id: bookingId ?? null,
              booking_ref: bookingRef ?? null,
              guest_name: guestName,
              guest_email: guestEmail || 'pending@example.invalid',
              guest_phone: guestPhone,
              deposit_status: 'collected',
              deposit_charge_id: captureId ? `paypal:${captureId}` : null,
              updated_at: nowIso
            })
          }
        );
        await assertDbOk(patchRes, 'patch_ovr_security_deposits_collected');
        const patched = (await patchRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (Array.isArray(patched) && patched.length > 0) return true;
        // Re-read on 0 rows to verify row exists in a collected/terminal state (For 5A #1).
        const verifyRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(ex.id))}&select=id,deposit_status&limit=1`,
          { headers: dbHeaders }
        );
        await assertDbOk(verifyRes, 'verify_ovr_security_deposits_collected');
        const vRows = (await verifyRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const vStatus = String(vRows[0]?.deposit_status || '');
        if (!vRows[0] || vStatus === 'pending' || vStatus === 'failed') {
          throw new SafeOperationError('paypal_deposit_verify', 'deposit_update_failed', 503);
        }
        return false;
      }
      return false;
    }
  }
  const res = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?on_conflict=deposit_payment_intent_id`, {
    method: 'POST',
    headers: { ...dbHeaders, Prefer: 'return=representation,resolution=ignore-duplicates' },
    body: JSON.stringify({
      deposit_ref: depositRef,
      booking_id: bookingId,
      booking_ref: bookingRef,
      property_id: propertyId,
      channel_source: channelSource,
      lodgify_reservation_id: lodgifyReservationId,
      arrival: arrival || null,
      departure,
      checkin_date: arrival || null,
      checkout_date: departure,
      auto_refund_at: computeAutoRefundAt(departure, autoRefundDelayHours),
      claim_hold: false,
      guest_name: guestName,
      guest_email: guestEmail || 'pending@example.invalid',
      guest_phone: guestPhone,
      deposit_amount_cents: depositAmountCents,
      refunded_amount_cents: 0,
      currency: 'usd',
      capture_method: 'automatic',
      stripe_mode: dbStripeMode,
      deposit_status: 'collected',
      deposit_payment_intent_id: orderKey,
      deposit_charge_id: captureId ? `paypal:${captureId}` : null,
      updated_at: nowIso
    })
  });
  await assertDbOk(res, 'insert_ovr_security_deposits');
  const inserted = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
  if (Array.isArray(inserted) && inserted.length > 0) return true;
  // Re-read on ignore-duplicates 0 rows to verify row exists in a collected/terminal state (For 5A #1).
  const verifyRes = await fetchImpl(
    `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(orderKey)}&select=id,deposit_status&limit=1`,
    { headers: dbHeaders }
  );
  await assertDbOk(verifyRes, 'verify_insert_ovr_security_deposits');
  const vRows = (await verifyRes.json().catch(() => [])) as Array<Record<string, unknown>>;
  const vStatus = String(vRows[0]?.deposit_status || '');
  if (!vRows[0] || vStatus === 'pending' || vStatus === 'failed') {
    throw new SafeOperationError('paypal_deposit_verify', 'deposit_update_failed', 503);
  }
  return false;
}

export interface PaypalCaptureOrderDeps {
  recoveryOnly?: boolean;
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handlePaypalCaptureOrder(
  req: Request,
  deps: PaypalCaptureOrderDeps = {}
): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now ? deps.now() : new Date();
  const origin = req.headers.get('origin');
  let captureStarted = false;
  function jsonResponse(payload: object, status: number, origin: string | null): Response {
    return new Response(JSON.stringify(status >= 400 ? { ...payload, captureStarted } : payload), {
      status,
      headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' }
    });
  }

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405, origin);

  const limited = await enforceEdgeRateLimit(
    req,
    { scope: 'ovr:paypal-capture-order', tier: 'strict', windowSeconds: 60, maxRequests: 15 },
    corsHeaders(origin),
    {
      supabaseUrl: getEnv('SUPABASE_URL') || '',
      serviceRoleKey: getEnv('SUPABASE_SERVICE_ROLE_KEY') || '',
      fetchImpl,
      nowMs: now.getTime(),
    },
  );
  if (limited) return limited;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const orderId = String(body.orderId || body.paypalOrderId || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  if (!orderId) return jsonResponse({ error: 'PayPal orderId is required.' }, 400, origin);

  const propertyId = String(body.propertyId || '').trim();
  const propMap = LODGIFY_ROOM_TYPES[propertyId];
  if (!propMap) return jsonResponse({ error: 'Unsupported propertyId.' }, 400, origin);

  const checkoutMode = String(body.mode || body.checkoutMode || 'stay_with_deposit').trim();
  if (!VALID_MODES.has(checkoutMode)) return jsonResponse({ error: 'Unsupported checkout mode.' }, 400, origin);

  const arrival = String(body.checkinDate || body.arrival || '').trim().slice(0, 10);
  const departure = String(body.checkoutDate || body.departure || '').trim().slice(0, 10);
  const fundingSource = String(body.fundingSource || 'paypal').toLowerCase() === 'venmo' ? 'venmo' : 'paypal';
  const lodgifyReservationId = String(body.lodgifyReservationId || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || null;
  const channelSourceRaw = String(body.channelSource || (checkoutMode === 'security_deposit_only' ? 'lodgify' : 'direct')).trim().toLowerCase();
  const channelSource = checkoutMode === 'security_deposit_only'
    ? (['airbnb', 'vrbo', 'booking_com', 'lodgify'].includes(channelSourceRaw) ? channelSourceRaw : 'lodgify')
    : 'direct';
  const referralCode = normalizeReferralCode(body.referralCode ?? body.referral_code);

  // Verify Oilgate ID JWT if client passes oilgateUserId (never trust unverified client ID)
  let verifiedUserId: string | null = null;
  if (body.oilgateUserId || req.headers.get('authorization')) {
    const ogUser = await verifyOilgateUser(req.headers.get('authorization'), fetchImpl);
    if (ogUser) verifiedUserId = ogUser.id;
    else if (body.oilgateUserId) {
      return jsonResponse({ error: 'Unverified Oilgate ID session. Please sign in again.' }, 401, origin);
    }
  }

  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';
  const paypalClientId = getEnv('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = getEnv('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = getEnv('PAYPAL_API_BASE') || 'https://api-m.paypal.com';
  const signingSecret = getEnv('OVR_ORDER_SIGNING_SECRET') || paypalClientSecret;
  const autoRefundDelayHours = resolveServerAutoRefundDelayHours(getEnv('OVR_AUTO_REFUND_DELAY_HOURS'));
  const paypalMode = paypalApiBase.toLowerCase().includes('sandbox') ? 'sandbox' : 'live';
  const dbStripeMode: 'test' | 'live' = paypalMode === 'live' ? 'live' : 'test';

  if (!paypalClientId || !paypalClientSecret) return jsonResponse({ error: 'PayPal server credentials are not configured.' }, 500, origin);
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Supabase configuration missing.' }, 500, origin);

  const dbHeaders = { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' };
  const nowIso = now.toISOString();

  // 1. Idempotency check FIRST: never capture or book twice for the same PayPal order ID
  let pendingBookingRow: (OvrBookingRow & Record<string, unknown>) | null = null;
  let pendingDepositRow: Record<string, unknown> | null = null;
  const derivedRefs = await derivePaypalRefs(orderId);
  const returnProcessing202 = (code = 'capture_processing', bookingRefOverride: string | null = null): Response =>
    jsonResponse(
      {
        ok: false,
        pending: true,
        orderId,
        bookingRef: checkoutMode === 'security_deposit_only' ? null : (bookingRefOverride || derivedRefs.bookingRef),
        status: 'processing',
        code,
        message: 'We are confirming your payment with PayPal. Please do not pay again.'
      },
      202,
      origin
    );
  const opRead = await readOp({ supabaseUrl, dbHeaders, fetchImpl }, `op:paypal:${orderId}`);
  if (!opRead.ok) {
    safeLog('error', { op: 'paypal_capture_read_op', status: opRead.status || 503, code: 'db_unavailable', id: orderId });
    return jsonResponse(safeErrorPayload('db_unavailable', 'Unable to verify order state right now. No payment was taken.'), 503, origin);
  }
  const opSummary = opRead.row?.payload_summary ? opRead.row.payload_summary : null;
  const state = opRead.row?.event_type;
  const recovering = state === 'op_paypal:processing' || state === 'op_paypal:finalizing';
  const closed = () => jsonResponse({ code: 'paypal_order_closed',
    error: 'This PayPal order is closed. Please choose a payment method again.' }, 409, origin);
  if (state === 'op_paypal:watch' || state === 'op_paypal:returned') return closed();
  if (deps.recoveryOnly && !recovering) return returnProcessing202();
  if (recovering && opSummary?.reason_code === 'capture_inflight' && !isStaleOp(opRead.row, now.getTime())) {
    return returnProcessing202();
  }
  const sb = { supabaseUrl, dbHeaders, fetchImpl };
  const captureTry = Number(opSummary?.seq || 0);
  const reopenAfterRefusal = async () => {
    if (!opRead.row) return;
    await transitionOp({ supabaseUrl, dbHeaders, fetchImpl }, {
      key: opRead.row.stripe_event_id, fromStates: ['op_paypal:processing'],
      toState: 'op_paypal:pending', summary: { ...opSummary, seq: captureTry + 1, reason_code: 'capture_declined' }, nowIso
    });
  };

  if (checkoutMode === 'security_deposit_only') {
    let existingDepRes: Response;
    try {
      existingDepRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(`paypal-order:${orderId}`)}&select=id,deposit_ref,deposit_amount_cents,deposit_charge_id,deposit_status&limit=1`,
        { headers: dbHeaders }
      );
    } catch {
      safeLog('error', { op: 'paypal_capture_read_deposit', status: 503, code: 'db_unavailable', id: orderId });
      return jsonResponse(safeErrorPayload('db_unavailable', 'Unable to verify order state right now. No payment was taken.'), 503, origin);
    }
    if (!existingDepRes.ok) {
      safeLog('error', { op: 'paypal_capture_read_deposit', status: existingDepRes.status, code: 'db_unavailable', id: orderId });
      return jsonResponse(safeErrorPayload('db_unavailable', 'Unable to verify order state right now. No payment was taken.'), 503, origin);
    }
    {
      const rows = (await existingDepRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(rows) && rows[0]) {
        const dep = rows[0];
        const depStatus = String(dep.deposit_status || 'pending');
        // Never treat a pending deposit reservation as already paid (Finding 2).
        if (['collected', 'held', 'inspection_pending', 'refunded_full', 'refunded_partial', 'released', 'retained', 'deducted'].includes(depStatus)) {
          return jsonResponse({
            ok: true,
            alreadyCaptured: true,
            orderId,
            status: 'COMPLETED',
            mode: paypalMode,
            bookingRef: null,
            depositRef: String(dep.deposit_ref || ''),
            totalCents: Number(dep.deposit_amount_cents || 0),
            depositAmountCents: Number(dep.deposit_amount_cents || 0),
            lodgifySync: { action: 'skipped_deposit_only' }
          }, 200, origin);
        }
        pendingDepositRow = dep;
      }
    }
  } else {
    let existingRes: Response;
    try {
      existingRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,oilgate_user_id,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,nightly_rate_cents,lodging_subtotal_cents,estimated_tax_cents,total_cents,deposit_cents,deposit_amount_cents,deposit_status,deposit_charge_id,points_redeemed,points_discount_cents,referral_code,payment_status,paypal_order_id,lodgify_reservation_id,lodgify_booking_id,lodgify_sync_status&limit=1`,
        { headers: dbHeaders }
      );
    } catch {
      safeLog('error', { op: 'paypal_capture_read_booking', status: 503, code: 'db_unavailable', id: orderId });
      return jsonResponse(safeErrorPayload('db_unavailable', 'Unable to verify order state right now. No payment was taken.'), 503, origin);
    }
    if (!existingRes.ok) {
      safeLog('error', { op: 'paypal_capture_read_booking', status: existingRes.status, code: 'db_unavailable', id: orderId });
      return jsonResponse(safeErrorPayload('db_unavailable', 'Unable to verify order state right now. No payment was taken.'), 503, origin);
    }
    {
      const rows = (await existingRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
      if (Array.isArray(rows) && rows[0]) {
        const existingRow = rows[0];
        const payStatus = String(existingRow.payment_status || 'pending_payment');
        // Never treat a pending_payment or processing row as paid (Findings 2 & 8).
        if (payStatus === 'paid' || payStatus === 'refunded') {
          const existingDepCents = Number(existingRow.deposit_amount_cents ?? existingRow.deposit_cents ?? 0);
          const existingPts = Math.max(0, Math.floor(Number(existingRow.points_redeemed || 0)));
          if (existingDepCents > 0) {
            const existingCap = typeof existingRow.deposit_charge_id === 'string' && existingRow.deposit_charge_id.startsWith('paypal:')
              ? existingRow.deposit_charge_id.slice('paypal:'.length)
              : null;
            await upsertDepositRow({
              supabaseUrl,
              dbHeaders,
              depositRef: derivedRefs.depositRef,
              bookingId: existingRow.id,
              bookingRef: existingRow.booking_ref || null,
              propertyId: existingRow.property_id,
              channelSource: 'direct',
              lodgifyReservationId: existingRow.lodgify_reservation_id || null,
              arrival: String(existingRow.arrival || '').slice(0, 10),
              departure: String(existingRow.departure || '').slice(0, 10),
              guestName: existingRow.guest_name,
              guestEmail: existingRow.guest_email,
              guestPhone: existingRow.guest_phone || null,
              depositAmountCents: existingDepCents,
              dbStripeMode,
              orderId,
              captureId: existingCap,
              autoRefundDelayHours,
              nowIso,
              fetchImpl
            });
          }
          // Completed retry uses the stored account owner ONLY (Finding 11).
          try {
            await commitLoyaltyAndReferral({
              supabaseUrl,
              dbHeaders,
              bookingRef: String(existingRow.booking_ref || ''),
              pointsRedeemed: existingPts,
              oilgateUserId: existingRow.oilgate_user_id ? String(existingRow.oilgate_user_id) : null,
              guestEmail: existingRow.guest_email || null,
              referralCode: normalizeReferralCode(existingRow.referral_code) || referralCode,
              fetchImpl,
              nowIso
            });
            const lodgifySync = await syncPaidBookingToLodgify(
              supabaseUrl,
              dbHeaders,
              existingRow,
              fundingSource === 'venmo' ? 'Venmo (PayPal)' : 'PayPal',
              lodgifyApiKey,
              fetchImpl,
              { nowMs: now.getTime(), getEnv }
            );
            if (checkoutMode === 'stay_only') {
              await extendDepositTimerIfExtension({ supabaseUrl, dbHeaders, checkoutMode, booking: existingRow, fetchImpl, nowIso });
            }
            return jsonResponse({
              ok: true,
              alreadyCaptured: true,
              orderId,
              status: 'COMPLETED',
              mode: paypalMode,
              bookingRef: existingRow.booking_ref || null,
              totalCents: Number(existingRow.total_cents || 0),
              depositAmountCents: existingDepCents,
              lodgifySync
            }, 200, origin);
          } catch (err) {
            const code = err instanceof SafeOperationError ? err.code : 'capture_save_pending';
            const status = err instanceof SafeOperationError ? err.status : 503;
            safeLog('error', { op: 'paypal_capture_already_paid_finalize', status, code, id: orderId });
            return returnProcessing202('capture_save_pending', existingRow.booking_ref || null);
          }
        }
        pendingBookingRow = existingRow;
      }
    }
  }

  // 2. Fetch PayPal order FIRST (before past-date or Lodgify checks so already-COMPLETED
  //    orders finish cleanly from signed custom_id values).
  const token = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl).catch(() => null);
  if (!token && recovering) return returnProcessing202();
  if (!token) return jsonResponse({ error: 'Failed to authenticate with PayPal API.' }, 502, origin);

  const orderRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  }).catch(() => null);
  if (recovering && !orderRes?.ok) return returnProcessing202();
  if (!orderRes || isTemporaryProviderStatus(orderRes.status)) {
    return jsonResponse({ error: 'PayPal is temporarily unavailable. Please try again shortly.', code: 'paypal_unavailable', retryable: true }, 503, origin);
  }
  if (!orderRes.ok) return jsonResponse({ error: 'Unable to verify PayPal order.' }, 400, origin);
  let orderData = await orderRes.json().catch(() => null);
  let orderStatus = String(orderData?.status || '').toUpperCase();
  captureStarted = orderStatus === 'COMPLETED';

  const pu = orderData?.purchase_units?.[0];
  const orderCurrency = String(pu?.amount?.currency_code || '').toUpperCase();
  const orderValNum = Number(pu?.amount?.value);
  const orderAmountCents = Number.isFinite(orderValNum) ? Math.round(orderValNum * 100) : NaN;
  const orderCustomId = String(pu?.custom_id || '');
  if (recovering && (orderData?.id !== orderId || orderData?.purchase_units?.length !== 1 ||
      orderCurrency !== 'USD' || orderAmountCents !== Number(opSummary?.total_cents))) return returnProcessing202();

  if (orderCurrency !== 'USD') {
    return jsonResponse({ error: `Unsupported PayPal currency: ${orderCurrency || 'missing'}. Expected USD.`, code: 'amount_mismatch' }, 400, origin);
  }
  if (!Number.isInteger(orderAmountCents) || orderAmountCents <= 0) {
    return jsonResponse({ error: 'Invalid PayPal order amount.', code: 'amount_mismatch' }, 400, origin);
  }

  // Parse signed depositAmountCents & pointsDiscountCents from custom_id
  // Format: v2|m|prop|arr|dep|guests|tot|depC|ptsC|resTag|userTag|USD~mac (12 parts)
  const customParts = orderCustomId.includes('~') ? orderCustomId.slice(0, orderCustomId.lastIndexOf('~')).split('|') : [];
  let signedDepositCents = 0;
  let pointsDiscountCents = 0;
  if (customParts.length === 12 || customParts.length === 11) {
    const parsedDep = Number(customParts[7]);
    if (Number.isInteger(parsedDep) && parsedDep >= 0) signedDepositCents = parsedDep;
    const parsedPts = Number(customParts[8]);
    if (Number.isInteger(parsedPts) && parsedPts >= 0) pointsDiscountCents = parsedPts;
  }

  let nights = 0;
  let guests = Number(body.guests ?? 2);
  let expectedDepositCents = 0;
  let expectedRoomRateCents = 0;
  let expectedNightlyCents = 0;
  let expectedSubtotalCents = 0;
  let expectedTaxCents = 0;
  let expectedTotalCents = orderAmountCents;

  const computePositiveNights = (arr: string, dep: string): number => {
    const s = parseIsoUtc(arr);
    const e = parseIsoUtc(dep);
    if (!s || !e || e <= s) return 0;
    return Math.round((e - s) / 86400000);
  };

  if (checkoutMode === 'security_deposit_only') {
    if (!lodgifyReservationId) {
      return jsonResponse({ error: 'Lodgify reservation ID is required for standalone security deposits.' }, 400, origin);
    }
    const endMs = parseIsoUtc(departure);
    if (!endMs) return jsonResponse({ error: 'Valid departure date is required.' }, 400, origin);
    if (arrival) {
      const startMs = parseIsoUtc(arrival);
      if (!startMs || endMs <= startMs) {
        return jsonResponse({ error: 'Valid arrival and departure dates are required.' }, 400, origin);
      }
      nights = Math.round((endMs - startMs) / 86400000);
    }
    guests = 0;
  }

  const boundOwnerId = (pendingBookingRow?.oilgate_user_id ? String(pendingBookingRow.oilgate_user_id) : null)
    || (opSummary?.oilgate_user_id ? String(opSummary.oilgate_user_id) : null);

  const verifyBindingWith = (depositCents: number) => verifyOrderBinding(
    orderCustomId,
    {
      mode: checkoutMode,
      propertyId,
      arrival,
      departure,
      guests,
      totalCents: orderAmountCents,
      depositAmountCents: depositCents,
      pointsDiscountCents,
      lodgifyReservationId,
      oilgateUserId: boundOwnerId,
      currency: 'USD'
    },
    signingSecret
  );

  // Recovery never POSTs capture. Close locally only on positive, bound evidence.
  if (recovering && orderStatus !== 'COMPLETED') {
    const payments = pu?.payments;
    const empty = payments === undefined || (payments && typeof payments === 'object' &&
      !Array.isArray(payments) && Object.values(payments).every(v => Array.isArray(v) && !v.length));
    if (state !== 'op_paypal:processing' || !['APPROVED', 'CREATED'].includes(orderStatus) ||
        !empty || opSummary?.capture_id || opRead.row?.refund_id ||
        ['capture_pending', 'capture_mismatch'].includes(String(opSummary?.reason_code)) ||
        !(await verifyBindingWith(signedDepositCents)).ok) return returnProcessing202();
    const close = await transitionOp(sb, {
      key: `op:paypal:${orderId}`, fromStates: ['op_paypal:processing'], toState: 'op_paypal:watch',
      extraFilters: { received_at: `eq.${encodeURIComponent(String(opRead.row?.received_at))}` },
      receivedAt: nowIso, summary: { ...opSummary, reason_code: 'uncaptured' }, nowIso
    });
    if (!close.ok) return returnProcessing202('capture_state_changed');
    if (boundOwnerId && opSummary?.booking_ref) {
      await releasePointsReservation(sb, { bookingRef: String(opSummary.booking_ref), oilgateUserId: boundOwnerId,
        reason: 'paypal_uncaptured', nowIso });
    }
    return closed();
  }
  // 3. Branch: already COMPLETED (recovery after capture) vs NOT YET captured (full pre-capture checks)
  if (orderStatus === 'COMPLETED') {
    if (checkoutMode !== 'security_deposit_only') {
      nights = computePositiveNights(arrival, departure);
      if (nights < 1 || nights > 90) {
        return jsonResponse({ error: 'Valid arrival and departure dates are required.' }, 400, origin);
      }
      guests = Number.isInteger(guests) && guests >= 1 && guests <= 6 ? guests : 1;
    }
    const bindingCheck = await verifyBindingWith(signedDepositCents);
    if (!bindingCheck.ok) {
      return jsonResponse(
        { error: 'PayPal order details do not match this reservation.', code: 'amount_mismatch', reason: bindingCheck.reason },
        400,
        origin
      );
    }
    expectedDepositCents = signedDepositCents;
    expectedTotalCents = orderAmountCents;
    if (checkoutMode !== 'security_deposit_only') {
      // Lossless recovery (Finding 13): restore authoritative cents from stored pending row / op:paypal summary.
      // Never reprice or collapse lodging + tax into lodging alone.
      const srcNightly = Number(pendingBookingRow?.nightly_rate_cents ?? opSummary?.nightly_rate_cents ?? 0);
      const srcSubtotal = Number(pendingBookingRow?.lodging_subtotal_cents ?? opSummary?.lodging_subtotal_cents ?? 0);
      const srcTax = Number(pendingBookingRow?.estimated_tax_cents ?? opSummary?.estimated_tax_cents ?? -1);
      if (srcSubtotal > 0 && srcNightly > 0 && srcTax >= 0) {
        expectedNightlyCents = srcNightly;
        expectedSubtotalCents = srcSubtotal;
        expectedTaxCents = srcTax;
        expectedRoomRateCents = srcSubtotal;
      } else {
        const signedStayTotalCents = Math.max(1, orderAmountCents - signedDepositCents + pointsDiscountCents);
        expectedSubtotalCents = signedStayTotalCents;
        expectedRoomRateCents = signedStayTotalCents;
        expectedNightlyCents = Math.max(1, Math.round(signedStayTotalCents / nights));
        expectedTaxCents = 0;
      }
    }
  } else {
    // Full pre-capture validation (past date, guests, deposit tiers, HMAC, availability, live Lodgify price)
    if (checkoutMode === 'security_deposit_only') {
      const depDates = validateDepositOnlyDates({ arrival, departure, now });
      if (!depDates.ok) {
        return jsonResponse({ error: depDates.error, code: depDates.code }, depDates.status, origin);
      }
      if (depDates.nights !== null) nights = depDates.nights;
    } else {
      const valid = validateStayParams({ propertyId, arrival, departure, guests, now });
      if (!valid.ok) {
        return jsonResponse({ error: valid.error, code: valid.code }, valid.status, origin);
      }
      nights = valid.nights;
      guests = valid.guests;
    }

    const tiers = await loadActiveDepositTiers(supabaseUrl, serviceRoleKey, fetchImpl);
    if (checkoutMode === 'security_deposit_only' || checkoutMode === 'stay_with_deposit') {
      const tierNights = checkoutMode === 'security_deposit_only'
        ? (arrival ? nights : 1)
        : (nights >= 1 && nights <= 90 ? nights : 1);
      expectedDepositCents = getTierDepositCents(tierNights, tiers);
    }

    const bindingCheck = await verifyBindingWith(expectedDepositCents);
    if (!bindingCheck.ok) {
      return jsonResponse(
        {
          error: 'PayPal order details do not match this reservation. No payment was taken.',
          code: 'amount_mismatch',
          reason: bindingCheck.reason
        },
        400,
        origin
      );
    }

    let expectedStayTotalCents = 0;
    const guestLinkToken = String(body.guestLinkToken || body.guestLink || '').trim();
    if (checkoutMode !== 'security_deposit_only') {
      let sealedOverride: Awaited<ReturnType<typeof resolveSealedQuoteOverride>> | null = null;
      if (guestLinkToken) {
        sealedOverride = await resolveSealedQuoteOverride({
          token: guestLinkToken,
          linkSecret: getEnv('OVR_LINK_SECRET') || '',
          propertyId, arrival, departure, guests, now,
          supabaseUrl, serviceRoleKey, fetchImpl
        });
        if (!sealedOverride.ok) {
          return jsonResponse({ error: sealedOverride.error, code: sealedOverride.code }, sealedOverride.status, origin);
        }
        if (sealedOverride.waiveDeposit && expectedDepositCents > 0) {
          return jsonResponse({ error: 'Deposit is waived for this custom quote link.', code: 'amount_mismatch' }, 400, origin);
        }
      }
      const avail = await checkLodgifyAvailability(propertyId, arrival, departure, lodgifyApiKey, fetchImpl);
      if (!avail.available) {
        if (avail.degraded) {
          return jsonResponse({ error: PRICE_UNAVAILABLE_MESSAGE, code: 'availability_unavailable' }, 503, origin);
        }
        return jsonResponse({ error: avail.reason || 'Selected dates are no longer available.', code: 'dates_unavailable' }, 409, origin);
      }

      // Item 3a: refuse overlapping paid/processing local bookings (half-open dates, excluding this PayPal order).
      const localOverlap = await checkLocalBookingOverlap({
        supabaseUrl,
        dbHeaders,
        propertyId,
        arrival,
        departure,
        excludePaypalOrderId: orderId,
        fetchImpl
      });
      if (!localOverlap.ok) {
        return jsonResponse(safeErrorPayload('availability_unavailable', PRICE_UNAVAILABLE_MESSAGE), 503, origin);
      }
      if (!localOverlap.available) {
        return jsonResponse(safeErrorPayload('dates_unavailable', 'Selected dates are no longer available.'), 409, origin);
      }

      const validStay = validateStayParams({ propertyId, arrival, departure, guests, now });
      if (!validStay.ok) {
        return jsonResponse({ error: validStay.error, code: validStay.code }, validStay.status, origin);
      }
      const needLodgifyPrice = !sealedOverride?.ok || !sealedOverride.hasCustomPricing || needsLodgifyQuoteForCustom(sealedOverride.claims);
      let lodgifyPrice: Awaited<ReturnType<typeof fetchLodgifyStayPrice>> | null = null;
      if (needLodgifyPrice) {
        lodgifyPrice = await fetchLodgifyStayPrice({
          propertyId, arrival, departure, guests, apiKey: lodgifyApiKey, fetchImpl, now
        });
        if (!lodgifyPrice.ok) {
          return jsonResponse({ error: lodgifyPrice.error || PRICE_UNAVAILABLE_MESSAGE, code: lodgifyPrice.code || 'price_unavailable' }, lodgifyPrice.status || 503, origin);
        }
      }
      const stayPrice = sealedOverride?.ok && sealedOverride.hasCustomPricing
        ? computeCustomStayPrice(sealedOverride.claims, validStay, lodgifyPrice && lodgifyPrice.ok ? lodgifyPrice : null)
        : lodgifyPrice!;

      expectedRoomRateCents = stayPrice.roomRateCents;
      expectedNightlyCents = stayPrice.effectiveNightlyCents;
      expectedSubtotalCents = stayPrice.lodgingSubtotalCents;
      expectedTaxCents = stayPrice.taxCents;
      expectedStayTotalCents = stayPrice.stayTotalCents;
      if (pointsDiscountCents > expectedStayTotalCents) {
        return jsonResponse({ error: 'PayPal order discount exceeds stay total. No payment was taken.', code: 'amount_mismatch' }, 400, origin);
      }
    }

    expectedTotalCents = checkoutMode === 'security_deposit_only'
      ? expectedDepositCents
      : Math.max(50, expectedStayTotalCents - pointsDiscountCents + expectedDepositCents);

    if (orderAmountCents !== expectedTotalCents) {
      return jsonResponse(
        {
          error: `PayPal order amount ($${(orderAmountCents / 100).toFixed(2)}) does not match server total ($${(expectedTotalCents / 100).toFixed(2)}). No payment was taken.`,
          code: 'price_changed'
        },
        409,
        origin
      );
    }

    // 4. All pre-capture checks passed — require pre-persisted pending record/op (Finding 2 & 23),
    //    verify bound account & reserve points BEFORE capture (Finding 10 & 11).
    if ((!opRead.row && !pendingBookingRow && !pendingDepositRow) ||
        (checkoutMode === 'security_deposit_only' && (!opRead.row || !pendingDepositRow))) {
      return jsonResponse(
        {
          error: 'Please refresh this page to see the current price.',
          code: 'page_outdated'
        },
        409,
        origin
      );
    }
    // Item 3b: before capturing PayPal, ensure no card PI for the same attempt is paid/processing,
    // and cancel any open card PI first (if cancel fails, do NOT capture PayPal).
    const rawAttemptKeyForPeer = typeof body.attemptKey === 'string'
      ? body.attemptKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
      : '';
    const cartAttemptIdForPeer = (opSummary?.claim_key ? String(opSummary.claim_key) : '')
      || (rawAttemptKeyForPeer ? (await sha256Hex(`attempt:${rawAttemptKeyForPeer}`)).slice(0, 32) : '');
    if (cartAttemptIdForPeer) {
      const peerOps = await listOpsByChargeId({ supabaseUrl, dbHeaders, fetchImpl }, `att:${cartAttemptIdForPeer}`);
      if (!peerOps.ok) {
        return jsonResponse(safeErrorPayload('checkout_journal_unavailable', 'Unable to verify checkout state. No payment was taken.'), 503, origin);
      }
      const stripeSecret = getEnv('STRIPE_SECRET_KEY') || '';
      for (const op of peerOps.rows) {
        if (!String(op.stripe_event_id || '').startsWith('op:checkout:stripe:') || !op.payment_intent_id) continue;
        const peerPi = String(op.payment_intent_id);
        const bkRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(peerPi)}&select=booking_ref,oilgate_user_id,payment_status&limit=1`,
          { headers: dbHeaders }
        ).catch(() => null);
        if (!bkRes || !bkRes.ok) {
          return jsonResponse(safeErrorPayload('db_unavailable', 'Unable to verify checkout state. No payment was taken.'), 503, origin);
        }
        const bkRows = (await bkRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const bkRow = bkRows[0] || null;
        if (bkRow && ['paid', 'processing', 'refunded'].includes(String(bkRow.payment_status || ''))) {
          return jsonResponse(safeErrorPayload('payment_already_submitted', 'A card payment for this checkout has already been submitted. Please do not pay again.'), 409, origin);
        }
        if (stripeSecret) {
          const piGet = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(peerPi)}`, {
            headers: { Authorization: `Bearer ${stripeSecret}` }
          }).catch(() => null);
          if (!piGet || !piGet.ok) {
            return jsonResponse(safeErrorPayload('stripe_unavailable', 'Unable to cancel open card checkout before PayPal capture. No payment was taken.'), 503, origin);
          }
          const piObj = await piGet.json().catch(() => null);
          const piSt = String(piObj?.status || '');
          if (piSt === 'succeeded' || piSt === 'processing') {
            if (checkoutMode === 'security_deposit_only') return jsonResponse(depositBusy, 409, origin);
            return jsonResponse(safeErrorPayload('payment_already_submitted', 'A card payment for this checkout has already been submitted. Please do not pay again.'), 409, origin);
          }
          if (['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(piSt)) {
            const cancelRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(peerPi)}/cancel`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${stripeSecret}` }
            }).catch(() => null);
            if (!cancelRes || isTemporaryProviderStatus(cancelRes.status)) {
              return jsonResponse({ ...safeErrorPayload('stripe_unavailable', 'Unable to switch from card to PayPal safely right now. No payment was taken.'), retryable: true }, 503, origin);
            }
            const cancelJson = cancelRes.ok ? await cancelRes.json().catch(() => null) : null;
            if (!cancelRes.ok || String(cancelJson?.status || '') !== 'canceled') {
              if (checkoutMode === 'security_deposit_only') return jsonResponse(depositBusy, 409, origin);
              return jsonResponse(safeErrorPayload('stripe_cancel_failed', 'Unable to switch from card to PayPal safely right now. No payment was taken.'), 409, origin);
            }
          }
          await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(peerPi)}&payment_status=in.(pending_payment,failed)`,
            {
              method: 'PATCH',
              headers: { ...dbHeaders, Prefer: 'return=minimal' },
              body: JSON.stringify({ payment_status: 'canceled', updated_at: nowIso })
            }
          ).catch(() => null);
          await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(peerPi)}&deposit_status=eq.pending`,
            {
              method: 'PATCH',
              headers: { ...dbHeaders, Prefer: 'return=minimal' },
              body: JSON.stringify({ deposit_status: 'failed', updated_at: nowIso })
            }
          ).catch(() => null);
          if (bkRow?.booking_ref && bkRow?.oilgate_user_id) {
            await releasePointsReservation(
              { supabaseUrl, dbHeaders, fetchImpl },
              { bookingRef: String(bkRow.booking_ref), oilgateUserId: String(bkRow.oilgate_user_id), reason: 'switched_to_paypal', nowIso }
            );
          }
        }
      }
    }

    let reservedPaypalPoints = false;
    const preCapPts = Math.round((pointsDiscountCents / 100) * POINTS_PER_DOLLAR_REDEEM);
    if (preCapPts > 0) {
      if (!boundOwnerId) {
        return jsonResponse(safeErrorPayload('points_owner_missing', 'Order rewards owner is missing. No payment was taken.'), 403, origin);
      }
      if (!verifiedUserId) {
        return jsonResponse(safeErrorPayload('auth_required', 'Please sign in with the account that applied these points. No payment was taken.'), 401, origin);
      }
      if (verifiedUserId !== boundOwnerId) {
        return jsonResponse(safeErrorPayload('account_mismatch', 'This order belongs to a different Oilgate account. No payment was taken.'), 403, origin);
      }
      const targetBookingRef = String(pendingBookingRow?.booking_ref || derivedRefs.bookingRef);
      const rawAttemptKey = typeof body.attemptKey === 'string'
        ? body.attemptKey.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 120)
        : '';
      const cartAttemptId = (opSummary?.claim_key ? String(opSummary.claim_key) : '')
        || (rawAttemptKey ? (await sha256Hex(`attempt:${rawAttemptKey}`)).slice(0, 32) : '');
      if (cartAttemptId) {
        const moved = await moveAttemptPointsReservations(
          { supabaseUrl, dbHeaders, fetchImpl },
          { oilgateUserId: boundOwnerId, attemptId: cartAttemptId, targetBookingRef, nowIso }
        );
        if (!moved.ok) {
          return jsonResponse(safeErrorPayload('points_move_failed', 'Unable to move your reward points reservation. No payment was taken.'), 503, origin);
        }
      }
      const rsv = await reservePoints(
        { supabaseUrl, dbHeaders, fetchImpl },
        {
          bookingRef: targetBookingRef,
          oilgateUserId: boundOwnerId,
          points: preCapPts,
          discountCents: pointsDiscountCents,
          paymentId: `paypal-order:${orderId}`,
          provider: 'paypal',
          attemptId: cartAttemptId || null,
          nowIso
        }
      );
      if (!rsv.ok) {
        return jsonResponse(
          safeErrorPayload(rsv.code, rsv.status === 409 ? 'Your reward points balance is no longer available. No payment was taken.' : 'Unable to reserve reward points. No payment was taken.'),
          rsv.status,
          origin
        );
      }
      reservedPaypalPoints = true;
    }
    if (orderStatus === 'APPROVED') {
      const deposit = checkoutMode === 'security_deposit_only';
      const lockSb = deposit ? { ...sb, fetchImpl: boundedDepositFetch(fetchImpl) } : sb;
      const release = deposit ? await lockDeposit(lockSb, propertyId, lodgifyReservationId!, deps.now?.() ?? new Date()) : null;
      if (release && typeof release !== 'function') return jsonResponse(release.body, release.status, origin);
      try {
        if (deposit) {
          const available = await depositAvailable(lockSb, propertyId, lodgifyReservationId!, getEnv('STRIPE_SECRET_KEY') || '', 'capture');
          if (available !== true) return jsonResponse(available.body, available.status, origin);
        }
        if (opRead.row) {
          const started = await transitionOp(lockSb, {
            key: opRead.row.stripe_event_id, fromStates: ['op_paypal:pending'],
            toState: 'op_paypal:processing', receivedAt: nowIso,
            summary: { ...opSummary, reason_code: 'capture_inflight' }, nowIso
          });
          if (deposit && !started.ok && started.status !== 200) return jsonResponse(depositRetry, 503, origin);
          if (!started.ok) return returnProcessing202('capture_state_changed');
        }
      } finally {
        // The durable processing row now blocks all other devices until reconciliation.
        if (release) await release();
      }
      let capRes: Response;
      const uncertain = async () => {
        if (!opRead.row) return;
        await transitionOp(sb, {
          key: opRead.row.stripe_event_id, fromStates: ['op_paypal:processing'], toState: 'op_paypal:processing',
          extraFilters: { received_at: `eq.${encodeURIComponent(nowIso)}` },
          summary: { ...opSummary, reason_code: 'capture_uncertain' }, nowIso
        });
      };
      captureStarted = true;
      try {
        capRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'PayPal-Request-Id': `ovr-pp-capture-${orderId}${captureTry ? '-try' + captureTry : ''}`
          }
        });
      } catch {
        // After a capture attempt begins, network errors MUST return 202 so the guest never pays twice (Item 1).
        safeLog('error', { op: 'paypal_capture', status: 503, code: 'capture_network_error', id: orderId });
        await uncertain();
        return returnProcessing202('capture_network_error');
      }
      if (!capRes.ok) {
        const capErrText = await capRes.text().catch(() => '');
        if (capRes.status >= 400 && capRes.status < 500 && ![401, 408, 409, 429].includes(capRes.status)
          && !capErrText.includes('ORDER_ALREADY_CAPTURED')) {
          const restart = capErrText.includes('INSTRUMENT_DECLINED');
          const code = restart ? 'instrument_declined' : 'capture_refused';
          if (reservedPaypalPoints && boundOwnerId) {
            await releasePointsReservation(
              { supabaseUrl, dbHeaders, fetchImpl },
              { bookingRef: String(pendingBookingRow?.booking_ref || derivedRefs.bookingRef), oilgateUserId: boundOwnerId, reason: code, nowIso }
            );
          }
          await reopenAfterRefusal();
          safeLog('error', { op: 'paypal_capture', status: 422, code, id: orderId });
          return jsonResponse(
            {
              ok: false,
              code,
              restart,
              error: restart
                ? 'Your payment method was declined. Nothing was charged. Please choose another funding source.'
                : 'PayPal refused the payment. Nothing was charged. Please try again or choose another payment method.'
            },
            422,
            origin
          );
        }
        if (capErrText.includes('ORDER_ALREADY_CAPTURED')) {
          try {
            const refetch = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
              headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
            });
            if (refetch.ok) {
              orderData = await refetch.json().catch(() => orderData);
              orderStatus = String(orderData?.status || '').toUpperCase();
            }
          } catch {
            safeLog('error', { op: 'paypal_capture_refetch', status: 503, code: 'capture_refetch_failed', id: orderId });
            return returnProcessing202('capture_processing');
          }
        }
        if (orderStatus !== 'COMPLETED') {
          safeLog('error', { op: 'paypal_capture', status: capRes.status, code: 'paypal_capture_pending', id: orderId });
          await uncertain();
          return returnProcessing202('capture_processing');
        }
      } else {
        orderData = await capRes.json().catch(() => orderData);
        orderStatus = String(orderData?.status || '').toUpperCase();
      }
    }
  }

  if (orderStatus !== 'COMPLETED') {
    if (captureStarted) return returnProcessing202();
    return jsonResponse({ error: `PayPal order is not completed (status: ${orderStatus || 'unknown'}).` }, 409, origin);
  }

  const captures = Array.isArray(orderData?.purchase_units?.[0]?.payments?.captures)
    ? orderData.purchase_units[0].payments.captures
    : [];
  const captureObj = pickBestPayPalCapture(captures);
  const captureAmtObj = (captureObj?.amount || {}) as Record<string, unknown>;
  const captureId = captureObj?.id ? String(captureObj.id).trim() : null;
  const captureStatus = String(captureObj?.status || '').toUpperCase();
  const capturedCurrency = String(captureAmtObj.currency_code || '').toUpperCase();
  const rawCapturedVal = captureAmtObj.value;
  const capturedVal = rawCapturedVal !== undefined && rawCapturedVal !== null && rawCapturedVal !== '' ? Number(rawCapturedVal) : NaN;
  const capturedCents = Number.isFinite(capturedVal) ? Math.round(capturedVal * 100) : NaN;

  // Strict capture check (Finding 8 & Item 8b):
  //   - DECLINED / FAILED -> 422 instrument_declined with restart:true and release points (nothing charged).
  //   - Paid ONLY with COMPLETED capture, non-empty ID, USD, and exact cents.
  //   - PENDING or contradictory -> 202 processing ("do not pay again").
  if (captureStatus === 'DECLINED' || captureStatus === 'FAILED') {
    const declPts = Math.round((pointsDiscountCents / 100) * POINTS_PER_DOLLAR_REDEEM);
    if (declPts > 0 && boundOwnerId) {
      await releasePointsReservation(
        { supabaseUrl, dbHeaders, fetchImpl },
        { bookingRef: String(pendingBookingRow?.booking_ref || derivedRefs.bookingRef), oilgateUserId: boundOwnerId, reason: 'capture_declined', nowIso }
      );
    }
    await reopenAfterRefusal();
    safeLog('error', { op: 'paypal_capture', status: 422, code: 'instrument_declined', id: orderId });
    return jsonResponse(
      {
        ok: false,
        code: 'instrument_declined',
        restart: true,
        error: 'Your payment method was declined. Nothing was charged. Please choose another funding source.'
      },
      422,
      origin
    );
  }

  const isCaptureVerifiedCompleted =
    Boolean(captureObj) &&
    Boolean(captureId) &&
    captureStatus === 'COMPLETED' &&
    capturedCurrency === 'USD' &&
    Number.isFinite(capturedCents) &&
    capturedCents === expectedTotalCents;

  if (!isCaptureVerifiedCompleted) {
    const isContradictoryCurrencyOrAmount =
      captureObj &&
      captureId &&
      captureStatus === 'COMPLETED' &&
      (capturedCurrency !== 'USD' || capturedCents !== expectedTotalCents);

    if (pendingBookingRow?.id) {
      await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(String(pendingBookingRow.id))}&payment_status=in.(pending_payment,processing)`,
        {
          method: 'PATCH',
          headers: { ...dbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({
            payment_status: 'processing',
            ...(captureId ? { deposit_charge_id: `paypal:${captureId}` } : {}),
            updated_at: nowIso
          })
        }
      ).catch(() => null);
    }
    if (opRead.ok && opRead.row) {
      await transitionOp(
        { supabaseUrl, dbHeaders, fetchImpl },
        {
          key: `op:paypal:${orderId}`,
          fromStates: ['op_paypal:pending', 'op_paypal:processing'],
          toState: 'op_paypal:processing',
          refundId: captureId || null,
          summary: { ...(opSummary || {}), capture_id: captureId || null, reason_code: isContradictoryCurrencyOrAmount ? 'capture_mismatch' : 'capture_pending' },
          nowIso
        }
      );
    }
    return jsonResponse(
      {
        ok: false,
        pending: true,
        orderId,
        bookingRef: checkoutMode === 'security_deposit_only' ? null : derivedRefs.bookingRef,
        status: 'processing',
        code: isContradictoryCurrencyOrAmount ? 'capture_needs_review' : 'capture_processing',
        message: 'We are confirming your payment with PayPal. Please do not pay again.'
      },
      202,
      origin
    );
  }

  // Compete with closure before any paid side effect, including a lost capture response.
  if (opRead.row && state !== 'op_paypal:paid' && state !== 'op_paypal:closed') {
    const fence = await transitionOp(sb, {
      key: opRead.row.stripe_event_id, fromStates: ['op_paypal:pending', 'op_paypal:processing', 'op_paypal:finalizing'],
      toState: 'op_paypal:finalizing', summary: { ...opSummary, capture_id: captureId, reason_code: 'verified' }, nowIso
    });
    if (!fence.ok) return returnProcessing202('capture_state_changed');
  }
  // Hydrate real payer name/email from PayPal response (normalized)
  const payer = orderData?.payer || {};
  const ppName = [payer?.name?.given_name, payer?.name?.surname].filter(Boolean).join(' ');
  const ppEmail = normalizeGuestEmail(payer?.email_address || '');
  const guestName = normalizeGuestName(ppName || body.guestName || 'PayPal Guest') || 'PayPal Guest';
  const rawBodyEmail = normalizeGuestEmail(body.guestEmail || '');
  const guestEmail = isValidGuestEmail(ppEmail) ? ppEmail : (isValidGuestEmail(rawBodyEmail) ? rawBodyEmail : '');
  const guestPhone = cleanGuestPhone(body.guestPhone);

  // 5a. Deposit-only orders save/finalize ONLY ovr_security_deposits (never ovr_bookings, never Lodgify sync)
  if (checkoutMode === 'security_deposit_only') {
    const depRef = String(pendingDepositRow?.deposit_ref || derivedRefs.depositRef);
    try {
      let inserted = false;
      if (pendingDepositRow?.id) {
        const patchDep = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(pendingDepositRow.id))}&deposit_status=in.(pending,failed)`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, Prefer: 'return=representation' },
            body: JSON.stringify({
              guest_name: guestName,
              guest_email: guestEmail || 'pending@example.invalid',
              guest_phone: guestPhone,
              deposit_status: 'collected',
              deposit_charge_id: `paypal:${captureId}`,
              updated_at: nowIso
            })
          }
        );
        await assertDbOk(patchDep, 'patch_paypal_deposit_collected');
        const patchedRows = (await patchDep.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (Array.isArray(patchedRows) && patchedRows.length > 0) {
          inserted = true;
        } else {
          const verifyDep = await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(pendingDepositRow.id))}&select=id,deposit_status&limit=1`,
            { headers: dbHeaders }
          );
          await assertDbOk(verifyDep, 'verify_paypal_deposit_collected');
          const vRows = (await verifyDep.json().catch(() => [])) as Array<Record<string, unknown>>;
          const vStatus = String(vRows[0]?.deposit_status || '');
          if (!vRows[0] || vStatus === 'pending' || vStatus === 'failed') {
            throw new SafeOperationError('paypal_deposit_verify', 'deposit_update_failed', 503);
          }
          inserted = false;
        }
      } else {
        inserted = await upsertDepositRow({
          supabaseUrl,
          dbHeaders,
          depositRef: depRef,
          bookingId: null,
          bookingRef: null,
          propertyId,
          channelSource,
          lodgifyReservationId,
          arrival,
          departure,
          guestName,
          guestEmail: guestEmail || 'pending@example.invalid',
          guestPhone,
          depositAmountCents: expectedDepositCents,
          dbStripeMode,
          orderId,
          captureId,
          autoRefundDelayHours,
          nowIso,
          fetchImpl
        });
      }
      if (opRead.ok && opRead.row) {
        await transitionOp(
          { supabaseUrl, dbHeaders, fetchImpl },
          {
            key: `op:paypal:${orderId}`,
            fromStates: ['op_paypal:finalizing', 'op_paypal:closed'],
            toState: 'op_paypal:paid',
            summary: { ...(opSummary || {}), capture_id: captureId },
            nowIso
          }
        );
      }
      return jsonResponse({
        ok: true,
        ...(inserted ? {} : { alreadyCaptured: true }),
        orderId,
        status: orderStatus,
        mode: paypalMode,
        bookingRef: null,
        depositRef: depRef,
        totalCents: capturedCents,
        depositAmountCents: expectedDepositCents,
        lodgifySync: { action: 'skipped_deposit_only' }
      }, 200, origin);
    } catch (err) {
      const code = err instanceof SafeOperationError ? err.code : 'deposit_save_failed';
      const status = err instanceof SafeOperationError ? err.status : 500;
      const cid = err instanceof SafeOperationError ? err.correlationId : undefined;
      safeLog('error', { op: 'paypal_capture_save_deposit', status, code, id: cid || orderId });
      // Post-capture failure MUST return 202 so the guest is never told to pay again (Item 1).
      return returnProcessing202('capture_save_pending');
    }
  }

  // 5b. Stay order: always derive bookingRef from FULL PayPal orderId (ignore client bookingRef, Finding 2).
  const bookingRef = String(pendingBookingRow?.booking_ref || derivedRefs.bookingRef);
  const pointsRedeemed = Math.round((pointsDiscountCents / 100) * POINTS_PER_DOLLAR_REDEEM);
  let bookingRow: (OvrBookingRow & Record<string, unknown>) | null = null;
  let alreadyCaptured = false;

  const patchPendingBookingToPaid = async (
    targetRow: OvrBookingRow & Record<string, unknown>
  ): Promise<{ ok: boolean; row: (OvrBookingRow & Record<string, unknown>) | null; alreadyPaid: boolean; status: number }> => {
    const rowId = String(targetRow.id || '');
    if (!rowId) return { ok: false, row: null, alreadyPaid: false, status: 500 };
    const patchRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(rowId)}&payment_status=in.(pending_payment,processing,failed)`,
      {
        method: 'PATCH',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({
          guest_name: guestName,
          guest_email: guestEmail || 'pending@example.invalid',
          guest_phone: guestPhone,
          ...(expectedDepositCents > 0 ? { deposit_status: 'collected', deposit_charge_id: `paypal:${captureId}` } : {}),
          payment_status: 'paid',
          status: 'confirmed',
          payment_method_type: fundingSource,
          referral_code: referralCode || targetRow.referral_code || null,
          updated_at: nowIso
        })
      }
    );
    if (!patchRes.ok) {
      return { ok: false, row: null, alreadyPaid: false, status: patchRes.status >= 500 ? patchRes.status : 500 };
    }
    const patched = (await patchRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
    if (Array.isArray(patched) && patched.length === 1 && patched[0]) {
      return { ok: true, row: patched[0], alreadyPaid: false, status: 200 };
    }
    // 0 rows matched: verify current row state; only treat as alreadyCaptured if paid/refunded.
    const verifyRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(rowId)}&select=id,booking_ref,oilgate_user_id,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,nightly_rate_cents,lodging_subtotal_cents,estimated_tax_cents,total_cents,deposit_cents,deposit_amount_cents,deposit_status,deposit_charge_id,points_redeemed,points_discount_cents,referral_code,payment_status,paypal_order_id,lodgify_reservation_id,lodgify_booking_id,lodgify_sync_status&limit=1`,
      { headers: dbHeaders }
    ).catch(() => null);
    if (verifyRes?.ok) {
      const vRows = (await verifyRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
      const vRow = Array.isArray(vRows) ? vRows[0] : null;
      const vStatus = String(vRow?.payment_status || '');
      if (vRow && (vStatus === 'paid' || vStatus === 'refunded')) {
        return { ok: true, row: vRow, alreadyPaid: true, status: 200 };
      }
    }
    return { ok: false, row: null, alreadyPaid: false, status: 503 };
  };

  try {
    if (pendingBookingRow?.id) {
      // Transition pre-persisted pending row -> paid without overwriting authoritative breakdown (Finding 13).
      const patchOutcome = await patchPendingBookingToPaid(pendingBookingRow);
      if (!patchOutcome.ok || !patchOutcome.row) {
        safeLog('error', { op: 'paypal_capture_patch_booking', status: patchOutcome.status, code: 'db_unavailable', id: orderId });
        return returnProcessing202('capture_save_pending', bookingRef);
      }
      bookingRow = patchOutcome.row;
      alreadyCaptured = patchOutcome.alreadyPaid;
    } else {
      const insertRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings`, {
        method: 'POST',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({
          booking_ref: bookingRef,
          oilgate_user_id: verifiedUserId || (opSummary?.oilgate_user_id ? String(opSummary.oilgate_user_id) : null),
          property_id: propertyId,
          unit_name: propMap.name,
          channel_source: 'direct',
          lodgify_reservation_id: lodgifyReservationId,
          checkout_mode: checkoutMode,
          arrival,
          departure,
          check_in: arrival,
          check_out: departure,
          nights,
          guests,
          guest_name: guestName,
          guest_email: guestEmail || 'pending@example.invalid',
          guest_phone: guestPhone,
          nightly_rate_cents: expectedNightlyCents,
          lodging_subtotal_cents: expectedSubtotalCents,
          cleaning_fee_cents: 0,
          estimated_tax_cents: expectedTaxCents,
          points_redeemed: pointsRedeemed,
          points_discount_cents: pointsDiscountCents,
          referral_code: referralCode,
          deposit_amount_cents: expectedDepositCents,
          deposit_cents: expectedDepositCents,
          deposit_status: expectedDepositCents > 0 ? 'collected' : 'none',
          deposit_charge_id: `paypal:${captureId}`,
          auto_refund_at: expectedDepositCents > 0 ? computeAutoRefundAt(departure, autoRefundDelayHours) : null,
          total_cents: capturedCents,
          currency: 'usd',
          stripe_mode: dbStripeMode,
          payment_status: 'paid',
          payment_method_type: fundingSource,
          paypal_order_id: orderId,
          agreed_terms_at: nowIso,
          updated_at: nowIso
        })
      });
      if (!insertRes.ok) {
        // Handle concurrent duplicate capture or pre-existing pending row cleanly (Item 4).
        const retryRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,oilgate_user_id,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,nightly_rate_cents,lodging_subtotal_cents,estimated_tax_cents,total_cents,deposit_cents,deposit_amount_cents,deposit_status,deposit_charge_id,points_redeemed,points_discount_cents,referral_code,payment_status,paypal_order_id,lodgify_reservation_id,lodgify_booking_id,lodgify_sync_status&limit=1`,
          { headers: dbHeaders }
        );
        if (retryRes.ok) {
          const existingRows = (await retryRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
          if (Array.isArray(existingRows) && existingRows[0]) {
            const exRow = existingRows[0];
            const exStatus = String(exRow.payment_status || '');
            if (exStatus === 'paid' || exStatus === 'refunded') {
              bookingRow = exRow;
              alreadyCaptured = true;
            } else {
              const patchOutcome = await patchPendingBookingToPaid(exRow);
              if (!patchOutcome.ok || !patchOutcome.row) {
                safeLog('error', { op: 'paypal_capture_patch_conflict_booking', status: patchOutcome.status, code: 'db_unavailable', id: orderId });
                return returnProcessing202('capture_save_pending', bookingRef);
              }
              bookingRow = patchOutcome.row;
              alreadyCaptured = patchOutcome.alreadyPaid;
            }
          }
        }
        if (!bookingRow) {
          safeLog('error', { op: 'paypal_capture_insert_booking', status: insertRes.status, code: 'db_unavailable', id: orderId });
          return returnProcessing202('capture_save_pending', bookingRef);
        }
      } else {
        const inserted = (await insertRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (Array.isArray(inserted) && inserted[0]) bookingRow = inserted[0];
      }
    }
  } catch {
    safeLog('error', { op: 'paypal_capture_save_booking', status: 503, code: 'capture_save_pending', id: orderId });
    return returnProcessing202('capture_save_pending', bookingRef);
  }

  try {
    if (bookingRow && expectedDepositCents > 0) {
      const depRef = `OVR-DEP-${String(bookingRow.booking_ref || bookingRef).replace(/^OVR-/, '')}`;
      await upsertDepositRow({
        supabaseUrl,
        dbHeaders,
        depositRef: depRef,
        bookingId: bookingRow.id,
        bookingRef: bookingRow.booking_ref || bookingRef,
        propertyId,
        channelSource: 'direct',
        lodgifyReservationId,
        arrival,
        departure,
        guestName,
        guestEmail: guestEmail || 'pending@example.invalid',
        guestPhone,
        depositAmountCents: expectedDepositCents,
        dbStripeMode,
        orderId,
        captureId,
        autoRefundDelayHours,
        nowIso,
        fetchImpl
      });
    }

    if (bookingRow) {
      await commitLoyaltyAndReferral({
        supabaseUrl,
        dbHeaders,
        bookingRef: String(bookingRow.booking_ref || bookingRef),
        pointsRedeemed: Math.max(0, Math.floor(Number(bookingRow.points_redeemed ?? pointsRedeemed))),
        oilgateUserId: (bookingRow.oilgate_user_id ? String(bookingRow.oilgate_user_id) : null) || boundOwnerId,
        guestEmail: guestEmail || bookingRow.guest_email || null,
        referralCode: normalizeReferralCode(bookingRow.referral_code) || referralCode,
        fetchImpl,
        nowIso
      });
    }

    // Only transition op:paypal -> paid AFTER deposit and loyalty writes are verified (For 5A #1).
    if (opRead.ok && opRead.row) {
      await transitionOp(
        { supabaseUrl, dbHeaders, fetchImpl },
        {
          key: `op:paypal:${orderId}`,
          fromStates: ['op_paypal:finalizing', 'op_paypal:closed'],
          toState: 'op_paypal:paid',
          summary: { ...(opSummary || {}), capture_id: captureId },
          nowIso
        }
      );
    }
  } catch (err) {
    const code = err instanceof SafeOperationError ? err.code : 'booking_finalize_failed';
    const status = err instanceof SafeOperationError ? err.status : 500;
    const cid = err instanceof SafeOperationError ? err.correlationId : undefined;
    safeLog('error', { op: 'paypal_capture_finalize', status, code, id: cid || orderId });
    // Post-capture side-effect failure MUST return 202 so the guest is never told to pay again (Item 1).
    return returnProcessing202('capture_save_pending', bookingRow?.booking_ref || bookingRef);
  }

  let lodgifySync: unknown = { action: 'skipped_no_booking_row' };
  if (bookingRow) {
    try {
      lodgifySync = await syncPaidBookingToLodgify(
        supabaseUrl,
        dbHeaders,
        bookingRow,
        fundingSource === 'venmo' ? 'Venmo (PayPal)' : 'PayPal',
        lodgifyApiKey,
        fetchImpl,
        { nowMs: now.getTime(), getEnv }
      );
      if (checkoutMode === 'stay_only') {
        await extendDepositTimerIfExtension({ supabaseUrl, dbHeaders, checkoutMode, booking: bookingRow, fetchImpl, nowIso });
      }
    } catch {
      safeLog('error', { op: 'paypal_capture_lodgify_sync', status: 503, code: 'lodgify_sync_exception', id: orderId });
      lodgifySync = { action: 'retry_pending' };
    }
  }

  return jsonResponse({
    ok: true,
    ...(alreadyCaptured ? { alreadyCaptured: true } : {}),
    orderId,
    status: orderStatus,
    mode: paypalMode,
    bookingRef: bookingRow?.booking_ref || null,
    roomRateCents: expectedRoomRateCents,
    taxCents: expectedTaxCents,
    totalCents: capturedCents,
    depositAmountCents: expectedDepositCents,
    lodgifySync
  }, 200, origin);
}
