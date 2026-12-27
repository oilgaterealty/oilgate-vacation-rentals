// Supabase Edge Function: settle-loyalty-rewards
// Scheduled idempotent post-checkout loyalty & referral settlement runner.
// Credits stay_earn (100 pts/$1), unlocks welcome_bonus (50,000 pts / $25) once per account,
// and transitions eligible ovr_referrals from booked -> awarded (50,000 pts / $25)
// strictly AFTER checkout passes with zero claim_hold, deposit deduction, or forfeiture.

import {
  WELCOME_BONUS_POINTS,
  REFERRAL_BONUS_POINTS,
  calculateStayEarnPoints,
  evaluateStaySettlementEligibility,
  type SettlementBookingInput,
  type SettlementDepositInput
} from '../_shared/loyalty.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-ovr-cron-secret',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin)
    }
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface BookingCandidateRow extends SettlementBookingInput {
  id: string;
  booking_ref: string;
  loyalty_settled_at?: string | null;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const expectedCronSecret = Deno.env.get('OVR_CRON_SECRET') || serviceRoleKey;

  if (!expectedCronSecret) {
    return jsonResponse({ error: 'Cron authorization secret is not configured on the server.' }, 503, origin);
  }

  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearerToken = bearerMatch ? bearerMatch[1].trim() : '';
  const headerCronSecret = (req.headers.get('x-ovr-cron-secret') || '').trim();
  const presentedToken = bearerToken || headerCronSecret;

  const authorized =
    Boolean(presentedToken) &&
    (timingSafeEqual(presentedToken, expectedCronSecret) ||
      (Boolean(serviceRoleKey) && timingSafeEqual(presentedToken, serviceRoleKey)));

  if (!authorized) {
    return jsonResponse({ error: 'Unauthorized: valid cron bearer token is required.' }, 401, origin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Supabase service configuration is missing.' }, 503, origin);
  }

  let body: Record<string, unknown> = {};
  try {
    const rawText = await req.text();
    if (rawText.trim()) {
      body = JSON.parse(rawText);
    }
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const dryRun = body.dryRun === true || body.dryRun === 'true';
  const requestedLimit = Number(body.limit ?? 50);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(100, Math.max(1, requestedLimit))
    : 50;
  const targetBookingRef = typeof body.bookingRef === 'string'
    ? body.bookingRef.trim().slice(0, 80)
    : '';

  const nowIso = new Date().toISOString();
  const todayUtc = nowIso.slice(0, 10);

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  const selectCols = [
    'id',
    'booking_ref',
    'oilgate_user_id',
    'guest_email',
    'channel_source',
    'checkout_mode',
    'payment_status',
    'status',
    'check_out',
    'departure',
    'claim_hold',
    'deposit_status',
    'deposit_amount_cents',
    'deposit_cents',
    'total_cents',
    'lodging_subtotal_cents',
    'cleaning_fee_cents',
    'estimated_tax_cents',
    'points_discount_cents',
    'loyalty_settled_at'
  ].join(',');

  const queryUrl = targetBookingRef
    ? `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(targetBookingRef)}&select=${selectCols}&limit=1`
    : `${supabaseUrl}/rest/v1/ovr_bookings` +
      `?payment_status=eq.paid` +
      `&channel_source=eq.direct` +
      `&checkout_mode=in.(stay_with_deposit,stay_only)` +
      `&loyalty_settled_at=is.null` +
      `&departure=lt.${encodeURIComponent(todayUtc)}` +
      `&order=departure.asc` +
      `&limit=${limit}` +
      `&select=${selectCols}`;

  const lookupRes = await fetch(queryUrl, { headers: dbHeaders });
  if (!lookupRes.ok) {
    return jsonResponse({ error: 'Unable to query completed bookings for loyalty settlement.' }, 502, origin);
  }

  const rows = (await lookupRes.json().catch(() => [])) as BookingCandidateRow[];
  const candidates = Array.isArray(rows) ? rows : [];

  let checked = 0;
  let settled = 0;
  let skippedClaimHold = 0;
  let skippedDepositDeducted = 0;
  let skippedForfeited = 0;
  let skippedIneligible = 0;
  const errors: Array<{ bookingRef: string; error: string }> = [];
  const settledBookings: Array<Record<string, unknown>> = [];

  for (const booking of candidates) {
    checked += 1;
    const bookingRef = String(booking.booking_ref || '').trim();
    if (!bookingRef) {
      skippedIneligible += 1;
      continue;
    }

    try {
      const [depRes, forfeitRes] = await Promise.all([
        fetch(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?booking_ref=eq.${encodeURIComponent(bookingRef)}&select=claim_hold,deposit_status`,
          { headers: dbHeaders }
        ),
        fetch(
          `${supabaseUrl}/rest/v1/ovr_loyalty_ledger?booking_ref=eq.${encodeURIComponent(bookingRef)}&or=(entry_type.eq.forfeit_violation,status.eq.forfeited)&select=id&limit=1`,
          { headers: dbHeaders }
        )
      ]);

      if (!depRes.ok || !forfeitRes.ok) {
        throw new Error(`Guard lookup failed (deposits HTTP ${depRes.status}, ledger HTTP ${forfeitRes.status}).`);
      }

      const deposits = (await depRes.json().catch(() => [])) as SettlementDepositInput[];
      const forfeitRows = (await forfeitRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      const hasForfeiture = Array.isArray(forfeitRows) && forfeitRows.length > 0;

      const eligibility = evaluateStaySettlementEligibility(
        booking,
        Array.isArray(deposits) ? deposits : [],
        hasForfeiture,
        nowIso
      );

      if (!eligibility.eligible) {
        if (eligibility.reason === 'claim_hold') skippedClaimHold += 1;
        else if (eligibility.reason === 'deposit_deducted') skippedDepositDeducted += 1;
        else if (eligibility.reason === 'forfeited') skippedForfeited += 1;
        else skippedIneligible += 1;
        continue;
      }

      if (dryRun) {
        const calc = calculateStayEarnPoints(booking);
        const refRes = await fetch(
          `${supabaseUrl}/rest/v1/ovr_referrals?booking_ref=eq.${encodeURIComponent(bookingRef)}&status=in.(booked,completed)&select=id,referrer_user_id,reward_points&limit=1`,
          { headers: dbHeaders }
        );
        const refRows = refRes.ok ? ((await refRes.json().catch(() => [])) as Array<Record<string, unknown>>) : [];
        const pendingReferral = Array.isArray(refRows) && refRows[0] ? refRows[0] : null;
        settledBookings.push({
          bookingRef,
          dryRun: true,
          plannedStayEarnPoints: booking.oilgate_user_id ? calc.points : 0,
          plannedWelcomeBonusPoints: booking.oilgate_user_id ? WELCOME_BONUS_POINTS : 0,
          plannedReferralBonusPoints: pendingReferral
            ? Number(pendingReferral.reward_points || REFERRAL_BONUS_POINTS)
            : 0
        });
        continue;
      }

      const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/ovr_settle_stay_loyalty`, {
        method: 'POST',
        headers: dbHeaders,
        body: JSON.stringify({
          p_booking_ref: bookingRef,
          p_now: nowIso
        })
      });

      const rpcJson = (await rpcRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!rpcRes.ok || !rpcJson || rpcJson.ok === false) {
        const rpcErr = String(rpcJson?.message || rpcJson?.error || `RPC ovr_settle_stay_loyalty failed (HTTP ${rpcRes.status}).`).slice(0, 500);
        errors.push({ bookingRef, error: rpcErr });
        continue;
      }

      if (rpcJson.skipped === true) {
        const reason = String(rpcJson.reason || '');
        if (reason === 'claim_hold') skippedClaimHold += 1;
        else if (reason === 'deposit_deducted') skippedDepositDeducted += 1;
        else if (reason === 'forfeited') skippedForfeited += 1;
        else skippedIneligible += 1;
        continue;
      }

      settled += 1;
      settledBookings.push(rpcJson);
    } catch (err) {
      const errMsg = String(err instanceof Error ? err.message : err || 'Unexpected loyalty settlement error.').slice(0, 500);
      errors.push({ bookingRef, error: errMsg });
    }
  }

  return jsonResponse(
    {
      ok: errors.length === 0,
      dryRun,
      runAt: nowIso,
      checked,
      settled,
      skipped_claim_hold: skippedClaimHold,
      skipped_deposit_deducted: skippedDepositDeducted,
      skipped_forfeited: skippedForfeited,
      skipped_ineligible: skippedIneligible,
      errors,
      settledBookings
    },
    errors.length > 0 ? 500 : 200,
    origin
  );
});
