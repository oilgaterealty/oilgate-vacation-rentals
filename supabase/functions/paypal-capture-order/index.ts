// Supabase Edge Function: paypal-capture-order
// Verifies/captures a PayPal or Venmo checkout order server-side, records it
// idempotently in public.ovr_bookings, and immediately pushes stay bookings
// (stay_with_deposit / stay_only) to Lodgify to block OTA calendars.

import {
  LODGIFY_ROOM_TYPES,
  syncPaidBookingToLodgify,
  type OvrBookingRow
} from '../_shared/lodgify.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://www.oilgaterealty.com',
  'https://oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
]);

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);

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

async function getPayPalAccessToken(clientId: string, clientSecret: string, apiBase: string): Promise<string | null> {
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const orderId = String(body.orderId || body.paypalOrderId || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  if (!orderId) {
    return jsonResponse({ error: 'PayPal orderId is required.' }, 400, origin);
  }

  const propertyId = String(body.propertyId || '').trim();
  const propMap = LODGIFY_ROOM_TYPES[propertyId];
  if (!propMap) {
    return jsonResponse({ error: 'Unsupported propertyId.' }, 400, origin);
  }

  const checkoutMode = String(body.mode || body.checkoutMode || 'stay_with_deposit').trim();
  if (!VALID_MODES.has(checkoutMode)) {
    return jsonResponse({ error: 'Unsupported checkout mode.' }, 400, origin);
  }

  const arrival = String(body.checkinDate || body.arrival || '').trim().slice(0, 10);
  const departure = String(body.checkoutDate || body.departure || '').trim().slice(0, 10);
  const guests = Math.max(1, Math.min(20, Math.round(Number(body.guests) || 2)));
  const guestName = String(body.guestName || 'PayPal Guest').trim().slice(0, 120);
  const guestEmail = String(body.guestEmail || 'pending@example.invalid').trim().slice(0, 160);
  const guestPhone = String(body.guestPhone || '').trim().slice(0, 40) || null;
  const fundingSource = String(body.fundingSource || 'paypal').toLowerCase() === 'venmo' ? 'venmo' : 'paypal';
  const oilgateUserId = body.oilgateUserId ? String(body.oilgateUserId).trim().slice(0, 80) : null;
  const lodgifyReservationId = String(body.lodgifyReservationId || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || null;
  const totalCents = Math.max(0, Math.round(Number(body.totalCents) || 0));
  const depositAmountCents = Math.max(0, Math.round(Number(body.depositAmountCents) || 0));

  const paypalClientId = Deno.env.get('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = Deno.env.get('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = Deno.env.get('PAYPAL_API_BASE') || 'https://api-m.paypal.com';

  if (!paypalClientId || !paypalClientSecret) {
    return jsonResponse({ error: 'PayPal server credentials are not configured.' }, 500, origin);
  }

  const token = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase);
  if (!token) {
    return jsonResponse({ error: 'Failed to authenticate with PayPal API.' }, 502, origin);
  }

  // Verify order status; capture if APPROVED, accept if already COMPLETED
  const orderRes = await fetch(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
  });
  if (!orderRes.ok) {
    return jsonResponse({ error: 'Unable to verify PayPal order.' }, 400, origin);
  }
  let orderData = await orderRes.json().catch(() => null);
  let orderStatus = String(orderData?.status || '').toUpperCase();

  if (orderStatus === 'APPROVED') {
    const capRes = await fetch(`${paypalApiBase}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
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

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const lodgifyApiKey = Deno.env.get('LODGIFY_API_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Supabase configuration missing.' }, 500, origin);
  }

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };
  const nowIso = new Date().toISOString();

  // Check idempotency by paypal_order_id first
  let bookingRow: OvrBookingRow | null = null;
  const existingRes = await fetch(
    `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,lodgify_booking_id,lodgify_reservation_id,lodgify_sync_status&limit=1`,
    { headers: dbHeaders }
  );
  if (existingRes.ok) {
    const rows = (await existingRes.json().catch(() => [])) as OvrBookingRow[];
    if (Array.isArray(rows) && rows[0]) bookingRow = rows[0];
  }

  if (!bookingRow) {
    const startMs = Date.parse(`${arrival}T00:00:00Z`);
    const endMs = Date.parse(`${departure}T00:00:00Z`);
    const nights = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 86400000)
      : 1;
    const bookingRef = String(body.bookingRef || `OVR-PP-${orderId.slice(-10).toUpperCase()}`);
    const paidAmountVal = Number(orderData?.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value || 0);
    const verifiedTotalCents = paidAmountVal > 0 ? Math.round(paidAmountVal * 100) : totalCents;

    const insertRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'return=representation' },
      body: JSON.stringify({
        booking_ref: bookingRef,
        oilgate_user_id: oilgateUserId,
        property_id: propertyId,
        unit_name: propMap.name,
        channel_source: checkoutMode === 'security_deposit_only' ? 'lodgify' : 'direct',
        lodgify_reservation_id: lodgifyReservationId,
        checkout_mode: checkoutMode,
        arrival,
        departure,
        check_in: arrival,
        check_out: departure,
        nights,
        guests,
        guest_name: guestName,
        guest_email: guestEmail,
        guest_phone: guestPhone,
        nightly_rate_cents: 0,
        lodging_subtotal_cents: Math.max(0, verifiedTotalCents - depositAmountCents),
        cleaning_fee_cents: 0,
        estimated_tax_cents: 0,
        deposit_amount_cents: depositAmountCents,
        deposit_cents: depositAmountCents,
        deposit_status: depositAmountCents > 0 ? 'collected' : 'none',
        total_cents: verifiedTotalCents,
        currency: 'usd',
        stripe_mode: 'live',
        payment_status: 'paid',
        payment_method_type: fundingSource,
        paypal_order_id: orderId,
        agreed_terms_at: nowIso,
        updated_at: nowIso
      })
    });
    if (insertRes.ok) {
      const inserted = (await insertRes.json().catch(() => [])) as OvrBookingRow[];
      if (Array.isArray(inserted) && inserted[0]) bookingRow = inserted[0];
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

  return jsonResponse(
    {
      ok: true,
      orderId,
      status: orderStatus,
      bookingRef: bookingRow?.booking_ref || null,
      lodgifySync
    },
    200,
    origin
  );
});