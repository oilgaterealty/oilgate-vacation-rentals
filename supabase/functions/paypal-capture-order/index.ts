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

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://www.oilgaterealty.com',
  'https://oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
]);

const VALID_MODES = new Set(['stay_with_deposit', 'security_deposit_only', 'stay_only']);
const POINTS_PER_DOLLAR_REDEEM = 2000;
const MIN_CHARGE_CENTS = 50;
const NIGHTLY_RATES_CENTS: Record<string, number> = {
  '603326': 11302,
  '603323': 11674,
  '728474': 11738
};

function normalizeReferralCode(raw: unknown): string | null {
  const clean = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
  return clean.length >= 3 ? clean : null;
}

export function computeVerifiedPayPalLoyalty({
  verifiedPointsBalance = 0,
  requestedPointsRaw = NaN,
  wantsRedeemPoints = false,
  checkoutMode = 'stay_with_deposit',
  expectedSubtotalCents = 0,
  expectedTaxCents = 0,
  expectedDepositCents = 0
}: {
  verifiedPointsBalance?: number;
  requestedPointsRaw?: number;
  wantsRedeemPoints?: boolean;
  checkoutMode?: string;
  expectedSubtotalCents?: number;
  expectedTaxCents?: number;
  expectedDepositCents?: number;
}) {
  let pointsRedeemed = 0;
  let pointsDiscountCents = 0;
  const safeBalance = Number.isFinite(verifiedPointsBalance) && verifiedPointsBalance > 0
    ? Math.floor(verifiedPointsBalance)
    : 0;
  if (wantsRedeemPoints && checkoutMode !== 'security_deposit_only' && safeBalance >= POINTS_PER_DOLLAR_REDEEM) {
    const staySubtotalWithTaxCents = expectedSubtotalCents + expectedTaxCents;
    const availableDollars = Math.floor(safeBalance / POINTS_PER_DOLLAR_REDEEM);
    const requestedDollars = Number.isFinite(requestedPointsRaw) && requestedPointsRaw >= POINTS_PER_DOLLAR_REDEEM
      ? Math.floor(requestedPointsRaw / POINTS_PER_DOLLAR_REDEEM)
      : availableDollars;
    const maxAllowableDiscountCents = expectedDepositCents >= MIN_CHARGE_CENTS
      ? staySubtotalWithTaxCents
      : Math.max(0, staySubtotalWithTaxCents - MIN_CHARGE_CENTS);
    const effectiveDollars = Math.min(availableDollars, requestedDollars, Math.floor(maxAllowableDiscountCents / 100));
    if (effectiveDollars > 0) {
      pointsDiscountCents = effectiveDollars * 100;
      pointsRedeemed = effectiveDollars * POINTS_PER_DOLLAR_REDEEM;
    }
  }
  const expectedTotalCents = pointsDiscountCents > 0
    ? Math.max(MIN_CHARGE_CENTS, expectedSubtotalCents + expectedTaxCents - pointsDiscountCents + expectedDepositCents)
    : expectedSubtotalCents + expectedTaxCents + expectedDepositCents;
  return { pointsRedeemed, pointsDiscountCents, expectedTotalCents };
}

export function validatePreCapturePayPalOrder(
  orderData: Record<string, unknown> | null,
  expectedTotalCents: number
): { ok: true; orderCents: number; currency: string } | { ok: false; code: 'currency_mismatch' | 'amount_mismatch'; error: string } {
  const units = Array.isArray(orderData?.purchase_units) ? (orderData?.purchase_units as Array<Record<string, unknown>>) : [];
  const amtObj = (units[0]?.amount || {}) as Record<string, unknown>;
  const currency = String(amtObj.currency_code || '').toUpperCase();
  const val = Number(amtObj.value ?? NaN);
  const orderCents = Math.round(val * 100);
  if (currency !== 'USD') {
    return {
      ok: false,
      code: 'currency_mismatch',
      error: `Unsupported PayPal currency: ${currency || 'missing'}. Expected USD.`
    };
  }
  if (!Number.isFinite(orderCents) || orderCents <= 0 || orderCents !== expectedTotalCents) {
    return {
      ok: false,
      code: 'amount_mismatch',
      error: `PayPal order amount ($${Number.isFinite(orderCents) ? (orderCents / 100).toFixed(2) : '0.00'}) does not match server total ($${(expectedTotalCents / 100).toFixed(2)}).`
    };
  }
  return { ok: true, orderCents, currency };
}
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

async function getPayPalAccessToken(clientId: string, clientSecret: string, apiBase: string): Promise<string | null> {
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

export async function handlePayPalCaptureRequest(req: Request): Promise<Response> {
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
  const referralCode = normalizeReferralCode(body.referralCode ?? body.referral_code);
  const wantsRedeemPoints = Boolean(body.redeemPoints || body.redeem_points);
  const requestedPointsRaw = Number(body.redeemPointsAmount ?? body.pointsToRedeem ?? body.redeemPoints);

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
  const paypalMode = paypalApiBase.toLowerCase().includes('sandbox') ? 'sandbox' : 'live';

  if (!paypalClientId || !paypalClientSecret) return jsonResponse({ error: 'PayPal server credentials are not configured.' }, 500, origin);
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Supabase configuration missing.' }, 500, origin);

  const dbHeaders = { 'apikey': serviceRoleKey, 'Authorization': `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' };

  // Authoritative server-side expected pricing + 3-tier deposit + verified loyalty redemption
  const taxRateRaw = Number(Deno.env.get('OVR_TAX_RATE') || '0.1225');
  const taxRate = Number.isFinite(taxRateRaw) && taxRateRaw >= 0 && taxRateRaw <= 0.35 ? taxRateRaw : 0.1225;
  const nightlyCents = NIGHTLY_RATES_CENTS[propertyId] || 0;
  const expectedDepositCents = checkoutMode === 'stay_only' ? 0 : getTierDepositCents(nights);
  const expectedSubtotalCents = checkoutMode === 'security_deposit_only' ? 0 : nightlyCents * nights;
  const expectedTaxCents = checkoutMode === 'security_deposit_only' ? 0 : Math.round(expectedSubtotalCents * taxRate);

  let verifiedPointsBalance = 0;
  if (wantsRedeemPoints && verifiedUserId && checkoutMode !== 'security_deposit_only') {
    const loyRes = await fetch(
      `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(verifiedUserId)}&select=points_balance&limit=1`,
      { headers: dbHeaders }
    ).catch(() => null);
    if (loyRes?.ok) {
      const rows = await loyRes.json().catch(() => []);
      const bal = Array.isArray(rows) && rows[0] ? Number(rows[0].points_balance || 0) : 0;
      verifiedPointsBalance = Number.isFinite(bal) && bal > 0 ? Math.floor(bal) : 0;
    }
  }
  const { pointsRedeemed, pointsDiscountCents, expectedTotalCents } = computeVerifiedPayPalLoyalty({
    verifiedPointsBalance,
    requestedPointsRaw,
    wantsRedeemPoints: Boolean(wantsRedeemPoints && verifiedUserId),
    checkoutMode,
    expectedSubtotalCents,
    expectedTaxCents,
    expectedDepositCents
  });

  // Check for existing idempotent booking row before availability/capture
  let bookingRow: OvrBookingRow | null = null;
  const existingPreRes = await fetch(
    `${supabaseUrl}/rest/v1/ovr_bookings?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=id,booking_ref,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,total_cents,deposit_cents,deposit_amount_cents,points_redeemed,points_discount_cents,paypal_order_id,lodgify_booking_id,lodgify_reservation_id,lodgify_sync_status&limit=1`,
    { headers: dbHeaders }
  );
  if (existingPreRes.ok) {
    const rows = (await existingPreRes.json().catch(() => [])) as OvrBookingRow[];
    if (Array.isArray(rows) && rows[0]) bookingRow = rows[0];
  }

  // Fail-closed live Lodgify availability check BEFORE capturing payment (skipped if already persisted)
  if (!bookingRow && (checkoutMode === 'stay_with_deposit' || checkoutMode === 'stay_only')) {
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

  if (orderStatus === 'APPROVED') {
    const preCheck = validatePreCapturePayPalOrder(orderData, expectedTotalCents);
    if (!preCheck.ok) {
      return jsonResponse({ error: preCheck.error, code: preCheck.code }, 400, origin);
    }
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
  const capturedVal = Number(captureObj?.amount?.value || 0);
  const capturedCurrency = String(captureObj?.amount?.currency_code || orderData?.purchase_units?.[0]?.amount?.currency_code || '').toUpperCase();
  const capturedCents = Math.round(capturedVal * 100);

  if (capturedCurrency !== 'USD') {
    return jsonResponse({ error: `Unsupported PayPal currency: ${capturedCurrency || 'missing'}. Expected USD.` }, 400, origin);
  }
  if (!bookingRow && (!Number.isFinite(capturedCents) || capturedCents <= 0 || capturedCents < expectedTotalCents)) {
    return jsonResponse({
      error: `PayPal captured amount ($${(capturedCents / 100).toFixed(2)}) does not match server total ($${(expectedTotalCents / 100).toFixed(2)}).`,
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

  const nowIso = new Date().toISOString();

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
        channel_source: checkoutMode === 'security_deposit_only' ? 'lodgify' : 'direct',
        lodgify_reservation_id: lodgifyReservationId,
        checkout_mode: checkoutMode,
        arrival, departure, check_in: arrival, check_out: departure,
        nights, guests,
        guest_name: guestName,
        guest_email: guestEmail || 'pending@example.invalid',
        guest_phone: guestPhone,
        nightly_rate_cents: checkoutMode === 'security_deposit_only' ? 0 : nightlyCents,
        lodging_subtotal_cents: expectedSubtotalCents,
        cleaning_fee_cents: 0,
        estimated_tax_cents: expectedTaxCents,
        points_redeemed: pointsRedeemed,
        points_discount_cents: pointsDiscountCents,
        referral_code: referralCode,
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
      const errTxt = await insertRes.text().catch(() => '');
      return jsonResponse({ error: `Failed to persist booking record: ${errTxt.slice(0, 200)}` }, 500, origin);
    }
    const inserted = (await insertRes.json().catch(() => [])) as OvrBookingRow[];
    if (Array.isArray(inserted) && inserted[0]) bookingRow = inserted[0];

    // Deduct redeemed loyalty points idempotently after booking creation
    if (bookingRow && pointsRedeemed > 0 && verifiedUserId) {
      try {
        const existingLedgerRes = await fetch(
          `${supabaseUrl}/rest/v1/ovr_loyalty_ledger?booking_ref=eq.${encodeURIComponent(bookingRef)}&reason=eq.redemption&limit=1`,
          { headers: dbHeaders }
        );
        const existingLedger = existingLedgerRes.ok ? await existingLedgerRes.json().catch(() => []) : [];
        if (!Array.isArray(existingLedger) || existingLedger.length === 0) {
          const acctRes = await fetch(
            `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=eq.${encodeURIComponent(verifiedUserId)}&limit=1`,
            { headers: dbHeaders }
          );
          if (acctRes.ok) {
            const accts = (await acctRes.json().catch(() => [])) as Array<Record<string, unknown>>;
            const acct = accts[0];
            if (acct && acct.id) {
              const curBal = Number(acct.points_balance || 0);
              const actualDeduct = Math.min(curBal, pointsRedeemed);
              if (actualDeduct > 0) {
                const dollarVal = (actualDeduct / POINTS_PER_DOLLAR_REDEEM).toFixed(2);
                const ledgerIns = await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_ledger`, {
                  method: 'POST',
                  headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
                  body: JSON.stringify({
                    account_id: acct.id,
                    oilgate_user_id: verifiedUserId,
                    guest_email: guestEmail || acct.guest_email || null,
                    booking_ref: bookingRef,
                    points_delta: -actualDeduct,
                    reason: 'redemption',
                    note: `Redeemed ${actualDeduct} pts (-$${dollarVal}) on booking ${bookingRef}`
                  })
                });
                if (!ledgerIns.ok) {
                  console.error(`[paypal-capture-order] failed to insert ovr_loyalty_ledger HTTP ${ledgerIns.status}`);
                } else {
                  const newBal = Math.max(0, curBal - actualDeduct);
                  const patchAcct = await fetch(
                    `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?id=eq.${encodeURIComponent(String(acct.id))}`,
                    {
                      method: 'PATCH',
                      headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
                      body: JSON.stringify({ points_balance: newBal, updated_at: nowIso })
                    }
                  );
                  if (!patchAcct.ok) {
                    console.error(`[paypal-capture-order] failed to deduct ovr_loyalty_accounts HTTP ${patchAcct.status}`);
                  }
                }
              }
            }
          }
        }
      } catch (loyErr) {
        console.error('[paypal-capture-order] loyalty deduction error:', loyErr instanceof Error ? loyErr.message : String(loyErr));
      }
    }

    // Insert ovr_security_deposits row with auto_refund_at so PayPal/Venmo deposits auto-refund
    if (bookingRow && expectedDepositCents > 0) {
      const depRef = `OVR-DEP-${bookingRef.replace(/^OVR-/, '')}`;
      const depIns = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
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

  const bookingRowAny = bookingRow as (OvrBookingRow & Record<string, unknown>) | null;
  const finalPointsRedeemed = Number(bookingRowAny?.points_redeemed ?? pointsRedeemed);
  const finalPointsDiscountCents = Number(bookingRowAny?.points_discount_cents ?? pointsDiscountCents);

  return jsonResponse({
    ok: true,
    orderId,
    status: orderStatus,
    mode: paypalMode,
    bookingRef: bookingRow?.booking_ref || null,
    totalCents: capturedCents,
    depositAmountCents: expectedDepositCents,
    pointsRedeemed: finalPointsRedeemed,
    pointsDiscountCents: finalPointsDiscountCents,
    lodgifySync
  }, 200, origin);
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve(handlePayPalCaptureRequest);
}
