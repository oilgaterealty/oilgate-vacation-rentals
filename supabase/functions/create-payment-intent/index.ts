// Supabase Edge Function: create-payment-intent
// Server-authoritative Stripe PaymentIntent creation with automatic_payment_methods
// supporting Cards, Apple Pay, Google Pay, Cash App Pay, and PayPal.

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const PROPERTIES: Record<string, { name: string; nightlyCents: number; maxGuests: number }> = {
  '603326': { name: 'Oakdale / Unit 1', nightlyCents: 11302, maxGuests: 6 },
  '603323': { name: 'Oakdale / Unit 2', nightlyCents: 11674, maxGuests: 6 },
  '728474': { name: 'Oilgate at Parkgate', nightlyCents: 11738, maxGuests: 6 }
};

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function parseIsoUtc(val: unknown): number | null {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return null;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime();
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

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  const stripeMode = Deno.env.get('STRIPE_MODE') === 'live' ? 'live' : 'test';
  if (!stripeSecret) {
    return jsonResponse({ error: 'Stripe secret key is not configured.' }, 503, origin);
  }
  if (stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
    return jsonResponse({ error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' }, 500, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const propertyId = String(body.propertyId || '');
  const prop = PROPERTIES[propertyId];
  if (!prop) {
    return jsonResponse({ error: 'Unsupported property selection.' }, 400, origin);
  }

  const arrival = String(body.arrival || '');
  const departure = String(body.departure || '');
  const startMs = parseIsoUtc(arrival);
  const endMs = parseIsoUtc(departure);
  if (!startMs || !endMs || endMs <= startMs) {
    return jsonResponse({ error: 'Valid check-in and check-out dates are required.' }, 400, origin);
  }

  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights < 1 || nights > 90) {
    return jsonResponse({ error: 'Stay length must be between 1 and 90 nights.' }, 400, origin);
  }

  const guests = Number(body.guests || 2);
  if (!Number.isInteger(guests) || guests < 1 || guests > prop.maxGuests) {
    return jsonResponse({ error: `Guest count must be between 1 and ${prop.maxGuests}.` }, 400, origin);
  }

  const guestName = String(body.guestName || '').trim().slice(0, 120);
  const guestEmail = String(body.guestEmail || '').trim().slice(0, 160);
  const guestPhone = String(body.guestPhone || '').trim().slice(0, 40);
  const taxRateRaw = Number(Deno.env.get('OVR_TAX_RATE') || '0.1225');
  const taxRate = Number.isFinite(taxRateRaw) && taxRateRaw >= 0 && taxRateRaw <= 0.35 ? taxRateRaw : 0.1225;

  const lodgingSubtotalCents = prop.nightlyCents * nights;
  const cleaningFeeCents = 0;
  const estimatedTaxCents = Math.round(lodgingSubtotalCents * taxRate);
  const totalCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;

  const bookingRef = `OVR-${propertyId}-${arrival.replace(/-/g, '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;

  const formParams = new URLSearchParams();
  formParams.set('amount', String(totalCents));
  formParams.set('currency', 'usd');
  formParams.set('automatic_payment_methods[enabled]', 'true');
  formParams.set('automatic_payment_methods[allow_redirects]', 'always');
  formParams.set('description', `${prop.name} (${arrival} to ${departure}, ${guests} guests)`);
  if (guestEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
    formParams.set('receipt_email', guestEmail);
  }
  formParams.set('metadata[booking_ref]', bookingRef);
  formParams.set('metadata[property_id]', propertyId);
  formParams.set('metadata[property_name]', prop.name);
  formParams.set('metadata[arrival]', arrival);
  formParams.set('metadata[departure]', departure);
  formParams.set('metadata[nights]', String(nights));
  formParams.set('metadata[guests]', String(guests));

  const idempotencyKey = `ovr-${propertyId}-${arrival}-${departure}-${guests}-${guestEmail || 'anon'}`.slice(0, 120);

  const stripeRes = await fetch('https://api.stripe.com/v1/payment_intents', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${stripeSecret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': idempotencyKey
    },
    body: formParams.toString()
  });

  const stripeJson = await stripeRes.json();
  if (!stripeRes.ok || !stripeJson.client_secret) {
    return jsonResponse(
      { error: stripeJson?.error?.message || 'Unable to initialize Stripe PaymentIntent.' },
      stripeRes.status >= 400 ? stripeRes.status : 502,
      origin
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (supabaseUrl && serviceRoleKey) {
    await fetch(`${supabaseUrl}/rest/v1/ovr_bookings`, {
      method: 'POST',
      headers: {
        'apikey': serviceRoleKey,
        'Authorization': `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=ignore-duplicates'
      },
      body: JSON.stringify({
        booking_ref: bookingRef,
        property_id: propertyId,
        arrival,
        departure,
        nights,
        guests,
        guest_name: guestName || 'Pending Guest Details',
        guest_email: guestEmail || 'pending@example.invalid',
        guest_phone: guestPhone || null,
        nightly_rate_cents: prop.nightlyCents,
        lodging_subtotal_cents: lodgingSubtotalCents,
        cleaning_fee_cents: 0,
        estimated_tax_cents: estimatedTaxCents,
        total_cents: totalCents,
        currency: 'usd',
        stripe_payment_intent_id: stripeJson.id,
        stripe_mode: stripeMode,
        payment_status: 'pending_payment'
      })
    });
  }

  return jsonResponse({
    clientSecret: stripeJson.client_secret,
    paymentIntentId: stripeJson.id,
    bookingRef,
    mode: stripeMode,
    quote: {
      nights,
      nightlyRateCents: prop.nightlyCents,
      lodgingSubtotalCents,
      cleaningFeeCents: 0,
      estimatedTaxCents,
      totalCents
    }
  }, 200, origin);
});
