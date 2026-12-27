// Supabase Edge Function: paypal-capture-order
// Hardened PayPal/Venmo capture: fail-closed Lodgify availability check BEFORE capture,
// server-side Oilgate ID JWT verification, authoritative total/deposit tier check,
// payer hydration, dynamic sandbox/live mode, idempotent ovr_bookings insert,
// ovr_security_deposits row with auto_refund_at, and Lodgify booking push-back.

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
import { getPayPalAccessToken } from '../_shared/paypal.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://www.oilgaterealty.com',
  'https://oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
]);

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
const VALID_CHANNELS = new Set(['direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify']);
const NIGHTLY_RATES_CENTS: Record<string, number> = {
  '603326': 11302,
  '603323': 11674,
  '728474': 11738
};
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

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

async function verifyOilgateUser(authHeader: string | null): Promise<{ id: string; email: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetch(`${OGID_SUPABASE_URL}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': OGID_ANON_KEY }
    });
    if (!res.ok) return null;
    const u = await res.json().catch(() => null);
    if (!u?.id || !u?.email) return null;
    return { id: String(u.id), email: String(u.email).trim().toLowerCase() };
  } catch {
    return null;
  }
}

function getTierDepositCents(nights: number): number {
  if (nights >= 28) return 100000;
  if (nights >= 7) return 50000;
  return 10000;
}

function computeAutoRefundAt(checkoutDate: string, delayHours = 48): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(checkoutDate);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 16, 0, 0);
  return new Date(ms + delayHours * 3600000).toISOString();
}

Deno.serve(async (req: Request) => {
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
  const startMs = Date.parse(`${arrival}T00:00:00Z`);
  const endMs = Date.parse(`${departure}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return jsonResponse({ error: 'Valid arrival and departure dates are required.' }, 400, origin);
  }
  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights < 1 || nights > 90) return jsonResponse({ error: 'Stay length must be between 1 and 90 nights.' }, 400, origin);

  const guests = Math.max(1, Math.min(20, Math.round(Number(body.guests) || 2)));
  const fundingSource = String(body.fundingSource || 'paypal').toLowerCase() === 'venmo' ? 'venmo' : 'paypal';
  const lodgifyReservationId = String(body.lodgifyReservationId || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || null;
  const defaultChannel = checkoutMode === 'security_deposit_only' ? 'lodgify' : 'direct';
  const rawChannel = String(body.channelSource || defaultChannel).trim().toLowerCase();
  const channelSource = VALID_CHANNELS.has(rawChannel) ? rawChannel : defaultChannel;

  // Verify Oilgate ID JWT if client passes oilgateUserId (never trust unverified client ID)
  let verifiedUserId: string | null = null;
  if (body.oilgateUserId || req.headers.get('authorization')) {
    const ogUser = await verifyOilgateUser(req.headers.get('authorization'));
    if (ogUser) verifiedUserId = ogUser.id;
    else if (body.oilgateUserId) {
      return jsonResponse({ error: 'Unverified Oilgate ID session. Please sign in again.' }, 401, origin);
    }
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const lodgifyApiKey = Deno.env.get('LODGIFY_API_KEY') || '';
  const paypalClientId = Deno.env.get('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = Deno.env.get('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = Deno.env.get('PAYPAL_API_BASE') || 'https://api-m.paypal.com';
  const paypalMode = paypalApiBase.toLowerCase().includes('sandbox') ? 'test' : 'live';

  if (!paypalClientId || !paypalClientSecret) return jsonResponse({ error: 'PayPal server credentials are not configured.' }, 500, origin);
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Supabase configuration missing.' }, 500, origin);

  // Authoritative server-side expected pricing + 3-tier deposit
  const taxRateRaw = Number(Deno.env.get('OVR_TAX_RATE') || '0.1225');
  const taxRate = Number.isFinite(taxRateRaw) && taxRateRaw >= 0 && taxRateRaw <= 0.35 ? taxRateRaw : 0.1225;
  const nightlyCents = NIGHTLY_RATES_CENTS[propertyId] || 0;
  const expectedDepositCents = checkoutMode === 'stay_only' ? 0 : getTierDepositCents(nights);
  const expectedSubtotalCents = checkoutMode === 'security_deposit_only' ? 0 : nightlyCents * nights;
  const expectedTaxCents = checkoutMode === 'security_deposit_only' ? 0 : Math.round(expectedSubtotalCents * taxRate);
  const expectedTotalCents = expectedSubtotalCents + expectedTaxCents + expectedDepositCents;

  // Fail-closed live Lodgify availability check BEFORE capturing payment
  if (checkoutMode === 'stay_with_deposit' || checkoutMode === 'stay_only') {
    const avail = await checkLodgifyAvailability(propertyId, arrival, departure, lodgifyApiKey);
    if (!avail.available) {
      if (avail.degraded) {
        return jsonResponse({ error: avail.reason || 'Live calendar verification unavailable.', code: 'availability_unavailable' }, 503, origin);
      }
      return jsonResponse({ error: avail.reason || 'Selected dates are no longer available.', code: 'dates_unavailable' }, 409, origin);
    }
  }

  const token = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase);
  if (!token) return jsonResponse({ error: 'Failed to authenticate with PayPal API.' }, 502, origin);

  const orderRes = await fetch(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
  });
  if (!orderRes.ok) return jsonResponse({ error: 'Unable to verify PayPal order.' }, 400, origin);
  let orderData = await orderRes.json().catch(() => null);
  let orderStatus = String(orderData?.status || '').toUpperCase();

  // Verify currency === 'USD' and exact cent total BEFORE calling /capture
  const preAmountObj = orderData?.purchase_units?.[0]?.amount;
  const preCurrency = String(preAmountObj?.currency_code || '').toUpperCase();
  const preVal = Number(preAmountObj?.value ?? NaN);
  const preOrderCents = Number.isFinite(preVal) ? Math.round(preVal * 100) : NaN;

  if (preCurrency !== 'USD') {
    return jsonResponse({
      error: `Unsupported PayPal currency: ${preCurrency || 'missing'}. Expected USD.`,
      code: 'invalid_currency'
    }, 400, origin);
  }
  if (!Number.isFinite(preOrderCents) || preOrderCents <= 0 || preOrderCents !== expectedTotalCents) {
    return jsonResponse({
      error: `PayPal order amount ($${Number.isFinite(preOrderCents) ? (preOrderCents / 100).toFixed(2) : '0.00'}) does not match server total ($${(expectedTotalCents / 100).toFixed(2)}).`,
      code: 'amount_mismatch'
    }, 400, origin);
  }

  if (orderStatus === 'APPROVED') {
    const capRes = await fetch(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' }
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
  const paypalCaptureId = String(captureObj?.id || '').trim() || null;
  const capturedVal = Number(captureObj?.amount?.value ?? NaN);
  const capturedCurrency = String(captureObj?.amount?.currency_code || orderData?.purchase_units?.[0]?.amount?.currency_code || '').toUpperCase();
  const capturedCents = Number.isFinite(capturedVal) ? Math.round(capturedVal * 100) : NaN;

  if (capturedCurrency !== 'USD') {
    return jsonResponse({
      error: `Unsupported PayPal currency: ${capturedCurrency || 'missing'}. Expected USD.`,
      code: 'invalid_currency'
    }, 400, origin);
  }
  if (!Number.isFinite(capturedCents) || capturedCents <= 0 || capturedCents !== expectedTotalCents) {
    return jsonResponse({
      error: `PayPal captured amount ($${Number.isFinite(capturedCents) ? (capturedCents / 100).toFixed(2) : '0.00'}) does not match server total ($${(expectedTotalCents / 100).toFixed(2)}).`,
      code: 'amount_mismatch'
    }, 400, origin);
  }

  // Hydrate real payer name/email from PayPal response (normalized)
  const payer = orderData?.payer || {};
  const ppName = [payer?.name?.given_name, payer?.name?.surname].filter(Boolean).join(' ');
  const ppEmail = normalizeGuestEmail(payer?.email_address || '');
  const guestName = normalizeGuestName(ppName || body.guestName || 'PayPal Guest') || 'PayPal Guest';
  const rawBodyEmail = normalizeGuestEmail(body.guestEmail || '');
  const guestEmail = isValidGuestEmail(ppEmail) ? ppEmail : (isValidGuestEmail(rawBodyEmail) ? rawBodyEmail : '');
  const guestPhone = cleanGuestPhone(body.guestPhone);

  const dbHeaders = { 'apikey': serviceRoleKey, 'Authorization': `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' };
  const nowIso = new Date().toISOString();
  const autoRefundAt = computeAutoRefundAt(departure);

  if (checkoutMode === 'security_deposit_only') {
    let depositRef = String(body.depositRef || `OVR-DEP-PP-${orderId.slice(-10).toUpperCase()}`);
    const existingDepRes = await fetch(
      `${supabaseUrl}/rest/v1/ovr_security_deposits?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,deposit_ref&limit=1`,
      { headers: dbHeaders }
    );
    let existingDep: { id?: string; deposit_ref?: string } | null = null;
    if (existingDepRes.ok) {
      const rows = (await existingDepRes.json().catch(() => [])) as Array<{ id?: string; deposit_ref?: string }>;
      if (Array.isArray(rows) && rows[0]) existingDep = rows[0];
    }

    if (existingDep?.deposit_ref) {
      depositRef = existingDep.deposit_ref;
    } else {
      const depIns = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({
          deposit_ref: depositRef,
          booking_id: null,
          booking_ref: null,
          property_id: propertyId,
          channel_source: channelSource,
          lodgify_reservation_id: lodgifyReservationId,
          arrival,
          departure,
          checkin_date: arrival,
          checkout_date: departure,
          guest_name: guestName,
          guest_email: guestEmail || 'pending@example.invalid',
          guest_phone: guestPhone,
          deposit_amount_cents: expectedDepositCents,
          refunded_amount_cents: 0,
          currency: 'usd',
          stripe_mode: paypalMode,
          deposit_status: 'collected',
          payment_method_type: fundingSource,
          paypal_order_id: orderId,
          paypal_capture_id: paypalCaptureId,
          auto_refund_at: autoRefundAt,
          claim_hold: false,
          updated_at: nowIso
        })
      });
      if (!depIns.ok) {
        const errTxt = await depIns.text().catch(() => '');
        return jsonResponse({ error: `Failed to persist security deposit record: ${errTxt.slice(0, 200)}` }, 500, origin);
      }
    }

    return jsonResponse({
      ok: true,
      orderId,
      paypalCaptureId,
      status: orderStatus,
      mode: paypalMode,
      bookingRef: null,
      depositRef,
      totalCents: capturedCents,
      depositAmountCents: expectedDepositCents,
      lodgifySync: { action: 'skipped_security_deposit_only' }
    }, 200, origin);
  }

  let bookingRow: OvrBookingRow | null = null;
  let depositRef: string | null = null;
  const existingRes = await fetch(
    `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,total_cents,deposit_cents,deposit_amount_cents,paypal_order_id,lodgify_booking_id,lodgify_reservation_id,lodgify_sync_status&limit=1`,
    { headers: dbHeaders }
  );
  if (existingRes.ok) {
    const rows = (await existingRes.json().catch(() => [])) as OvrBookingRow[];
    if (Array.isArray(rows) && rows[0]) bookingRow = rows[0];
  }

  if (!bookingRow) {
    const bookingRef = String(body.bookingRef || `OVR-PP-${orderId.slice(-10).toUpperCase()}`);
    const insertRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'return=representation' },
      body: JSON.stringify({
        booking_ref: bookingRef,
        oilgate_user_id: verifiedUserId,
        property_id: propertyId,
        unit_name: propMap.name,
        channel_source: channelSource,
        lodgify_reservation_id: lodgifyReservationId,
        checkout_mode: checkoutMode,
        arrival, departure, check_in: arrival, check_out: departure,
        nights, guests,
        guest_name: guestName,
        guest_email: guestEmail || 'pending@example.invalid',
        guest_phone: guestPhone,
        nightly_rate_cents: nightlyCents,
        lodging_subtotal_cents: expectedSubtotalCents,
        cleaning_fee_cents: 0,
        estimated_tax_cents: expectedTaxCents,
        deposit_amount_cents: expectedDepositCents,
        deposit_cents: expectedDepositCents,
        deposit_status: expectedDepositCents > 0 ? 'collected' : 'none',
        auto_refund_at: expectedDepositCents > 0 ? autoRefundAt : null,
        total_cents: capturedCents,
        currency: 'usd',
        stripe_mode: paypalMode,
        payment_status: 'paid',
        payment_method_type: fundingSource,
        paypal_order_id: orderId,
        paypal_capture_id: paypalCaptureId,
        agreed_terms_at: nowIso,
        updated_at: nowIso
      })
    });
    if (!insertRes.ok) {
      const errTxt = await insertRes.text().catch(() => '');
      return jsonResponse({ error: `Failed to persist booking record: ${errTxt.slice(0, 200)}` }, 500, origin);
    }
    const inserted = (await insertRes.json().catch(() => [])) as OvrBookingRow[];
    if (Array.isArray(inserted) && inserted[0]) bookingRow = inserted[0];

    // Insert ovr_security_deposits row with auto_refund_at so PayPal/Venmo deposits auto-refund
    if (bookingRow && expectedDepositCents > 0) {
      depositRef = `OVR-DEP-${bookingRef.replace(/^OVR-/, '')}`;
      const depIns = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({
          deposit_ref: depositRef,
          booking_id: bookingRow.id || null,
          booking_ref: bookingRef,
          property_id: propertyId,
          channel_source: channelSource,
          lodgify_reservation_id: lodgifyReservationId,
          arrival,
          departure,
          checkin_date: arrival,
          checkout_date: departure,
          guest_name: guestName,
          guest_email: guestEmail || 'pending@example.invalid',
          guest_phone: guestPhone,
          deposit_amount_cents: expectedDepositCents,
          refunded_amount_cents: 0,
          currency: 'usd',
          stripe_mode: paypalMode,
          deposit_status: 'collected',
          payment_method_type: fundingSource,
          paypal_order_id: orderId,
          paypal_capture_id: paypalCaptureId,
          auto_refund_at: autoRefundAt,
          claim_hold: false,
          updated_at: nowIso
        })
      });
      if (!depIns.ok) {
        console.error(`[paypal-capture-order] failed to insert ovr_security_deposits HTTP ${depIns.status}`);
      }
    }
  }

  let lodgifySync: unknown = { action: 'skipped_no_booking_row' };
  if (bookingRow) {
    lodgifySync = await syncPaidBookingToLodgify(
      supabaseUrl,
      dbHeaders,
      bookingRow,
      fundingSource === 'venmo' ? 'Venmo (PayPal)' : 'PayPal',
      lodgifyApiKey
    );
  }

  return jsonResponse({
    ok: true,
    orderId,
    paypalCaptureId,
    status: orderStatus,
    mode: paypalMode,
    bookingRef: bookingRow?.booking_ref || null,
    depositRef,
    totalCents: capturedCents,
    depositAmountCents: expectedDepositCents,
    lodgifySync
  }, 200, origin);
});
