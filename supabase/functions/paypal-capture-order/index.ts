// Supabase Edge Function: paypal-capture-order
// Hardened PayPal/Venmo capture:
// 1. Idempotency check FIRST (already-captured orders never capture or book twice).
// 2. Reads PayPal order BEFORE capture and verifies USD currency, HMAC-signed custom_id
//    binding (mode, property, dates, guests, total, deposit, points, reservation ID),
//    live Lodgify availability, and live Lodgify /v2/quote total BEFORE calling /capture.
// 3. No hardcoded nightly rates anywhere.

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
import { fetchLodgifyStayPrice, validateStayParams, parseIsoUtc, PRICE_UNAVAILABLE_MESSAGE } from '../_shared/stay-price.ts';
import { verifyOrderBinding } from '../_shared/paypal-binding.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://www.oilgaterealty.com',
  'https://oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
]);

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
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

function jsonResponse(payload: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json' }
  });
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

export interface PaypalCaptureOrderDeps {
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

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405, origin);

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

  let nights = 0;
  let guests = Number(body.guests ?? 2);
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
  } else {
    const valid = validateStayParams({ propertyId, arrival, departure, guests, now });
    if (!valid.ok) {
      return jsonResponse({ error: valid.error, code: valid.code }, valid.status, origin);
    }
    nights = valid.nights;
    guests = valid.guests;
  }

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
  const paypalMode = paypalApiBase.toLowerCase().includes('sandbox') ? 'sandbox' : 'live';

  if (!paypalClientId || !paypalClientSecret) return jsonResponse({ error: 'PayPal server credentials are not configured.' }, 500, origin);
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Supabase configuration missing.' }, 500, origin);

  const dbHeaders = { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' };

  // 1. Idempotency check FIRST: never capture or book twice for the same PayPal order ID
  const existingRes = await fetchImpl(
    `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,total_cents,deposit_cents,deposit_amount_cents,paypal_order_id,lodgify_booking_id,lodgify_reservation_id,lodgify_sync_status&limit=1`,
    { headers: dbHeaders }
  );
  if (existingRes.ok) {
    const rows = (await existingRes.json().catch(() => [])) as OvrBookingRow[];
    if (Array.isArray(rows) && rows[0]) {
      const existingRow = rows[0];
      const lodgifySync = await syncPaidBookingToLodgify(
        supabaseUrl,
        dbHeaders,
        existingRow,
        fundingSource === 'venmo' ? 'Venmo (PayPal)' : 'PayPal',
        lodgifyApiKey,
        fetchImpl
      );
      return jsonResponse({
        ok: true,
        alreadyCaptured: true,
        orderId,
        status: 'COMPLETED',
        mode: paypalMode,
        bookingRef: existingRow.booking_ref || null,
        totalCents: Number(existingRow.total_cents || 0),
        depositAmountCents: Number(existingRow.deposit_cents ?? existingRow.deposit_amount_cents ?? 0),
        lodgifySync
      }, 200, origin);
    }
  }

  // 2. Fetch PayPal order BEFORE calling /capture
  const token = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
  if (!token) return jsonResponse({ error: 'Failed to authenticate with PayPal API.' }, 502, origin);

  const orderRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  });
  if (!orderRes.ok) return jsonResponse({ error: 'Unable to verify PayPal order.' }, 400, origin);
  let orderData = await orderRes.json().catch(() => null);
  let orderStatus = String(orderData?.status || '').toUpperCase();

  const pu = orderData?.purchase_units?.[0];
  const orderCurrency = String(pu?.amount?.currency_code || '').toUpperCase();
  const orderValNum = Number(pu?.amount?.value);
  const orderAmountCents = Number.isFinite(orderValNum) ? Math.round(orderValNum * 100) : NaN;
  const orderCustomId = String(pu?.custom_id || '');

  if (orderCurrency !== 'USD') {
    return jsonResponse({ error: `Unsupported PayPal currency: ${orderCurrency || 'missing'}. Expected USD.`, code: 'amount_mismatch' }, 400, origin);
  }
  if (!Number.isInteger(orderAmountCents) || orderAmountCents <= 0) {
    return jsonResponse({ error: 'Invalid PayPal order amount.', code: 'amount_mismatch' }, 400, origin);
  }

  // 3. Recompute server deposit tier and verify HMAC custom_id binding FIRST
  //    (before spending Lodgify calls or ever calling /capture).
  const tiers = await loadActiveDepositTiers(supabaseUrl, serviceRoleKey, fetchImpl);
  let expectedDepositCents = 0;
  if (checkoutMode === 'security_deposit_only' || checkoutMode === 'stay_with_deposit') {
    expectedDepositCents = getTierDepositCents(nights >= 1 && nights <= 90 ? nights : 1, tiers);
  }

  // Extract signed pointsDiscountCents from custom_id format (v1|...|tot|depC|ptsC|res|USD~mac)
  // and verify full HMAC signature against all order fields BEFORE capture.
  let pointsDiscountCents = 0;
  const customParts = orderCustomId.includes('~') ? orderCustomId.slice(0, orderCustomId.lastIndexOf('~')).split('|') : [];
  if (customParts.length === 11) {
    const parsedPts = Number(customParts[8]);
    if (Number.isInteger(parsedPts) && parsedPts >= 0) {
      pointsDiscountCents = parsedPts;
    }
  }

  const bindingCheck = await verifyOrderBinding(
    orderCustomId,
    {
      mode: checkoutMode,
      propertyId,
      arrival,
      departure,
      guests,
      totalCents: orderAmountCents,
      depositAmountCents: expectedDepositCents,
      pointsDiscountCents,
      lodgifyReservationId,
      currency: 'USD'
    },
    signingSecret
  );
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

  // 4. Re-verify live Lodgify availability and live Lodgify quote total BEFORE capturing
  let expectedRoomRateCents = 0;
  let expectedNightlyCents = 0;
  let expectedSubtotalCents = 0;
  let expectedTaxCents = 0;
  let expectedStayTotalCents = 0;

  if (checkoutMode !== 'security_deposit_only') {
    const avail = await checkLodgifyAvailability(propertyId, arrival, departure, lodgifyApiKey, fetchImpl);
    if (!avail.available) {
      if (avail.degraded) {
        return jsonResponse({ error: PRICE_UNAVAILABLE_MESSAGE, code: 'availability_unavailable' }, 503, origin);
      }
      return jsonResponse({ error: avail.reason || 'Selected dates are no longer available.', code: 'dates_unavailable' }, 409, origin);
    }

    const stayPrice = await fetchLodgifyStayPrice({
      propertyId,
      arrival,
      departure,
      guests,
      apiKey: lodgifyApiKey,
      fetchImpl,
      now
    });
    if (!stayPrice.ok) {
      return jsonResponse({ error: stayPrice.error || PRICE_UNAVAILABLE_MESSAGE, code: stayPrice.code || 'price_unavailable' }, stayPrice.status || 503, origin);
    }

    expectedRoomRateCents = stayPrice.roomRateCents;
    expectedNightlyCents = stayPrice.effectiveNightlyCents;
    expectedSubtotalCents = stayPrice.lodgingSubtotalCents;
    expectedTaxCents = stayPrice.taxCents;
    expectedStayTotalCents = stayPrice.stayTotalCents;
    if (pointsDiscountCents > expectedStayTotalCents) {
      return jsonResponse({ error: 'PayPal order discount exceeds stay total. No payment was taken.', code: 'amount_mismatch' }, 400, origin);
    }
  }

  const expectedTotalCents = checkoutMode === 'security_deposit_only'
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

  // 5. All pre-capture checks passed — NOW capture (only if APPROVED)
  if (orderStatus === 'APPROVED') {
    const capRes = await fetchImpl(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }
    });
    if (!capRes.ok) {
      const capErr = await capRes.text().catch(() => '');
      return jsonResponse({ error: `PayPal capture failed: ${capErr.slice(0, 200)}` }, 400, origin);
    }
    orderData = await capRes.json().catch(() => orderData);
    orderStatus = String(orderData?.status || '').toUpperCase();
  }

  if (orderStatus !== 'COMPLETED') {
    return jsonResponse({ error: `PayPal order is not completed (status: ${orderStatus || 'unknown'}).` }, 409, origin);
  }

  const captureObj = orderData?.purchase_units?.[0]?.payments?.captures?.[0];
  const capturedVal = Number(captureObj?.amount?.value ?? pu?.amount?.value ?? 0);
  const capturedCurrency = String(captureObj?.amount?.currency_code || orderCurrency || '').toUpperCase();
  const capturedCents = Math.round(capturedVal * 100);

  if (capturedCurrency !== 'USD') {
    return jsonResponse({ error: `Unsupported PayPal currency: ${capturedCurrency || 'missing'}. Expected USD.`, code: 'amount_mismatch' }, 400, origin);
  }
  if (!Number.isFinite(capturedCents) || capturedCents !== expectedTotalCents) {
    return jsonResponse(
      {
        error: `PayPal captured amount ($${(capturedCents / 100).toFixed(2)}) does not match server total ($${(expectedTotalCents / 100).toFixed(2)}).`,
        code: 'amount_mismatch'
      },
      400,
      origin
    );
  }

  // Hydrate real payer name/email from PayPal response (normalized)
  const payer = orderData?.payer || {};
  const ppName = [payer?.name?.given_name, payer?.name?.surname].filter(Boolean).join(' ');
  const ppEmail = normalizeGuestEmail(payer?.email_address || '');
  const guestName = normalizeGuestName(ppName || body.guestName || 'PayPal Guest') || 'PayPal Guest';
  const rawBodyEmail = normalizeGuestEmail(body.guestEmail || '');
  const guestEmail = isValidGuestEmail(ppEmail) ? ppEmail : (isValidGuestEmail(rawBodyEmail) ? rawBodyEmail : '');
  const guestPhone = cleanGuestPhone(body.guestPhone);

  const nowIso = now.toISOString();
  const bookingRef = String(body.bookingRef || `OVR-PP-${orderId.slice(-10).toUpperCase()}`);
  let bookingRow: OvrBookingRow | null = null;

  const insertRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings`, {
    method: 'POST',
    headers: { ...dbHeaders, Prefer: 'return=representation' },
    body: JSON.stringify({
      booking_ref: bookingRef,
      oilgate_user_id: verifiedUserId,
      property_id: propertyId,
      unit_name: propMap.name,
      channel_source: checkoutMode === 'security_deposit_only' ? (['airbnb', 'vrbo', 'booking_com', 'lodgify'].includes(channelSourceRaw) ? channelSourceRaw : 'lodgify') : 'direct',
      lodgify_reservation_id: lodgifyReservationId,
      checkout_mode: checkoutMode,
      arrival: arrival || null,
      departure,
      check_in: arrival || null,
      check_out: departure,
      nights: nights > 0 ? nights : 1,
      guests: checkoutMode === 'security_deposit_only' ? 1 : guests,
      guest_name: guestName,
      guest_email: guestEmail || 'pending@example.invalid',
      guest_phone: guestPhone,
      nightly_rate_cents: checkoutMode === 'security_deposit_only' ? 0 : expectedNightlyCents,
      lodging_subtotal_cents: expectedSubtotalCents,
      cleaning_fee_cents: 0,
      estimated_tax_cents: expectedTaxCents,
      points_discount_cents: pointsDiscountCents,
      deposit_amount_cents: expectedDepositCents,
      deposit_cents: expectedDepositCents,
      deposit_status: expectedDepositCents > 0 ? 'collected' : 'none',
      total_cents: capturedCents,
      currency: 'usd',
      stripe_mode: paypalMode,
      payment_status: 'paid',
      payment_method_type: fundingSource,
      paypal_order_id: orderId,
      agreed_terms_at: nowIso,
      updated_at: nowIso
    })
  });
  if (!insertRes.ok) {
    // Handle concurrent duplicate capture cleanly via unique index on paypal_order_id
    const retryRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,total_cents,deposit_cents,deposit_amount_cents,paypal_order_id,lodgify_booking_id,lodgify_reservation_id,lodgify_sync_status&limit=1`,
      { headers: dbHeaders }
    );
    if (retryRes.ok) {
      const existingRows = (await retryRes.json().catch(() => [])) as OvrBookingRow[];
      if (Array.isArray(existingRows) && existingRows[0]) {
        const lodgifySync = await syncPaidBookingToLodgify(
          supabaseUrl,
          dbHeaders,
          existingRows[0],
          fundingSource === 'venmo' ? 'Venmo (PayPal)' : 'PayPal',
          lodgifyApiKey,
          fetchImpl
        );
        return jsonResponse({
          ok: true,
          alreadyCaptured: true,
          orderId,
          status: orderStatus,
          mode: paypalMode,
          bookingRef: existingRows[0].booking_ref || null,
          totalCents: Number(existingRows[0].total_cents || capturedCents),
          depositAmountCents: Number(existingRows[0].deposit_cents ?? expectedDepositCents),
          lodgifySync
        }, 200, origin);
      }
    }
    const errTxt = await insertRes.text().catch(() => '');
    return jsonResponse({ error: `Failed to persist booking record: ${errTxt.slice(0, 200)}` }, 500, origin);
  }
  const inserted = (await insertRes.json().catch(() => [])) as OvrBookingRow[];
  if (Array.isArray(inserted) && inserted[0]) bookingRow = inserted[0];

  // Insert ovr_security_deposits row with auto_refund_at so PayPal/Venmo deposits auto-refund
  if (bookingRow && expectedDepositCents > 0) {
    const depRef = `OVR-DEP-${bookingRef.replace(/^OVR-/, '')}`;
    const depIns = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits`, {
      method: 'POST',
      headers: { ...dbHeaders, Prefer: 'return=minimal' },
      body: JSON.stringify({
        deposit_ref: depRef,
        booking_ref: bookingRef,
        property_id: propertyId,
        guest_name: guestName,
        guest_email: guestEmail || 'pending@example.invalid',
        guest_phone: guestPhone,
        deposit_amount_cents: expectedDepositCents,
        refunded_amount_cents: 0,
        currency: 'usd',
        deposit_status: 'collected',
        payment_method_type: fundingSource,
        auto_refund_at: computeAutoRefundAt(departure),
        updated_at: nowIso
      })
    });
    if (!depIns.ok) {
      console.error(`[paypal-capture-order] failed to insert ovr_security_deposits HTTP ${depIns.status}`);
    }
  }

  let lodgifySync: unknown = { action: 'skipped_no_booking_row' };
  if (bookingRow) {
    lodgifySync = await syncPaidBookingToLodgify(
      supabaseUrl,
      dbHeaders,
      bookingRow,
      fundingSource === 'venmo' ? 'Venmo (PayPal)' : 'PayPal',
      lodgifyApiKey,
      fetchImpl
    );
  }

  return jsonResponse({
    ok: true,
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

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handlePaypalCaptureOrder(req));
}
