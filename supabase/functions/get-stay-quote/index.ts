// Supabase Edge Function: get-stay-quote
// Read-only, fail-closed exact-date Lodgify stay quote endpoint.
// Verifies Akron local check-in date, live Lodgify availability, exact per-date
// Lodgify nightly rates, stay-length discounts (20% for 7-27n, 48% for 28+n),
// single 12.25% tax, $0 cleaning fee, and tiered refundable security deposit.

import {
  LODGIFY_ROOM_TYPES,
  DEFAULT_TAX_RATE,
  DEFAULT_DEPOSIT_POLICY_TIERS,
  parseIsoDateUtc,
  isPastAkronDate,
  checkLodgifyAvailability,
  fetchLodgifyStayQuote,
  type DepositPolicyTier
} from '../_shared/lodgify.ts';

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

const VALID_MODES = new Set(['stay_with_deposit', 'stay_only']);
const MAX_GUESTS = 6;

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders(origin)
    }
  });
}

function readEnv(key: string, envOverride?: Record<string, string | undefined>): string {
  if (envOverride && key in envOverride) return String(envOverride[key] ?? '');
  const denoObj = (globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } }).Deno;
  if (denoObj?.env?.get) return denoObj.env.get(key) || '';
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[key] || '';
}

async function loadActiveDepositTiers(
  supabaseUrl: string,
  serviceRoleKey: string,
  fetchImpl: typeof fetch
): Promise<{ tiers: DepositPolicyTier[]; source: 'db' | 'fallback' }> {
  if (!supabaseUrl || !serviceRoleKey) {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
  try {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_deposit_policy_tiers?active=eq.true&order=min_nights.asc&select=tier_code,min_nights,max_nights,deposit_cents,label,description,policy_summary,release_window_days,active`,
      {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          Accept: 'application/json'
        }
      }
    );
    if (!res.ok) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    }
    const valid: DepositPolicyTier[] = rows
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
        label: String(r.label || ''),
        description: String(r.description || ''),
        policy_summary: typeof r.policy_summary === 'string' ? r.policy_summary : undefined,
        release_window_days: r.release_window_days == null ? 5 : Number(r.release_window_days),
        active: true
      }))
      .sort((a, b) => a.min_nights - b.min_nights);
    if (valid.length === 0) return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
    return { tiers: valid, source: 'db' };
  } catch {
    return { tiers: DEFAULT_DEPOSIT_POLICY_TIERS, source: 'fallback' };
  }
}

export interface StayQuoteHandlerDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: Date;
}

export async function handleGetStayQuote(req: Request, deps: StayQuoteHandlerDeps = {}): Promise<Response> {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, origin);
  }

  let input: Record<string, unknown> = {};
  if (req.method === 'GET') {
    const url = new URL(req.url);
    input = {
      propertyId: url.searchParams.get('propertyId') || url.searchParams.get('stay') || '',
      arrival: url.searchParams.get('arrival') || url.searchParams.get('checkinDate') || url.searchParams.get('checkin') || '',
      departure: url.searchParams.get('departure') || url.searchParams.get('checkoutDate') || url.searchParams.get('checkout') || '',
      guests: url.searchParams.get('guests') ?? '2',
      checkoutMode: url.searchParams.get('checkoutMode') || url.searchParams.get('mode') || 'stay_with_deposit'
    };
  } else {
    try {
      input = (await req.json()) as Record<string, unknown>;
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400, origin);
    }
  }

  const propertyId = String(input.propertyId || input.stay || '').trim();
  const mapping = LODGIFY_ROOM_TYPES[propertyId];
  if (!mapping) {
    return jsonResponse({ ok: false, error: 'Unsupported property selection.', code: 'invalid_property' }, 400, origin);
  }

  const requestedMode = String(input.mode || input.checkoutMode || 'stay_with_deposit').trim();
  if (!VALID_MODES.has(requestedMode)) {
    return jsonResponse({ ok: false, error: 'Unsupported checkout mode.', code: 'invalid_mode' }, 400, origin);
  }
  const checkoutMode = requestedMode as 'stay_with_deposit' | 'stay_only';

  const arrival = String(input.checkinDate || input.checkin_date || input.arrival || '').trim();
  const departure = String(input.checkoutDate || input.checkout_date || input.departure || '').trim();
  const startMs = parseIsoDateUtc(arrival);
  const endMs = parseIsoDateUtc(departure);
  if (startMs === null || endMs === null || endMs <= startMs) {
    return jsonResponse({ ok: false, error: 'Valid check-in and check-out dates are required.', code: 'invalid_dates' }, 400, origin);
  }

  const now = deps.now ?? new Date();
  if (isPastAkronDate(arrival, now)) {
    return jsonResponse(
      { ok: false, error: 'Check-in date cannot be in the past. Please choose today or a future date.', code: 'past_checkin_date' },
      400,
      origin
    );
  }

  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights < 1 || nights > 90) {
    return jsonResponse({ ok: false, error: 'Stay length must be between 1 and 90 nights.', code: 'invalid_nights' }, 400, origin);
  }

  const guests = Number(input.guests ?? 2);
  if (!Number.isInteger(guests) || guests < 1 || guests > MAX_GUESTS) {
    return jsonResponse({ ok: false, error: `Guest count must be between 1 and ${MAX_GUESTS}.`, code: 'invalid_guests' }, 400, origin);
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const lodgifyApiKey = readEnv('LODGIFY_API_KEY', deps.env);
  const supabaseUrl = readEnv('SUPABASE_URL', deps.env);
  const serviceRoleKey = readEnv('SUPABASE_SERVICE_ROLE_KEY', deps.env);
  const taxRateRaw = Number(readEnv('OVR_TAX_RATE', deps.env) || String(DEFAULT_TAX_RATE));
  const taxRate = Number.isFinite(taxRateRaw) && taxRateRaw >= 0 && taxRateRaw <= 0.35 ? taxRateRaw : DEFAULT_TAX_RATE;

  const liveAvail = await checkLodgifyAvailability(propertyId, arrival, departure, lodgifyApiKey, fetchImpl);
  if (!liveAvail.available) {
    if (liveAvail.degraded) {
      return jsonResponse(
        {
          ok: false,
          error: liveAvail.reason || 'Live calendar verification is temporarily unavailable. Please try again shortly.',
          code: 'availability_unavailable'
        },
        503,
        origin
      );
    }
    return jsonResponse(
      {
        ok: false,
        error: liveAvail.reason || 'Selected dates are no longer available. Please choose different dates.',
        code: 'dates_unavailable'
      },
      409,
      origin
    );
  }

  const loadedTiers = await loadActiveDepositTiers(supabaseUrl, serviceRoleKey, fetchImpl);
  const liveQuote = await fetchLodgifyStayQuote({
    propertyId,
    arrival,
    departure,
    checkoutMode,
    taxRate,
    depositTiers: loadedTiers.tiers,
    depositSource: loadedTiers.source,
    apiKey: lodgifyApiKey,
    fetchImpl,
    now
  });

  if (!liveQuote.ok) {
    return jsonResponse(
      {
        ok: false,
        error: liveQuote.reason || 'Live pricing is temporarily unavailable. Please try again shortly.',
        code: liveQuote.code || 'quote_unavailable'
      },
      liveQuote.degraded === false ? 400 : 503,
      origin
    );
  }

  return jsonResponse(
    {
      ok: true,
      source: 'lodgify_live',
      checkoutMode,
      propertyId,
      propertyName: mapping.name,
      arrival,
      departure,
      checkinDate: arrival,
      checkoutDate: departure,
      nights: liveQuote.nights,
      guests,
      currency: 'usd',
      nightlyRatesCents: liveQuote.nightlyRatesCents,
      nightlyRateCents: liveQuote.nightlyRateCents,
      undiscountedSubtotalCents: liveQuote.undiscountedSubtotalCents,
      discountPercent: liveQuote.discountPercent,
      discountCents: liveQuote.discountCents,
      lodgingSubtotalCents: liveQuote.lodgingSubtotalCents,
      cleaningFeeCents: 0,
      taxRate: liveQuote.taxRate,
      estimatedTaxCents: liveQuote.estimatedTaxCents,
      stayTotalCents: liveQuote.stayTotalCents,
      depositAmountCents: liveQuote.depositAmountCents,
      depositRule: liveQuote.depositRule,
      totalCents: liveQuote.totalCents
    },
    200,
    origin
  );
}

const denoRuntime = (globalThis as { Deno?: { serve?: (handler: (req: Request) => Promise<Response>) => void } }).Deno;
if (typeof denoRuntime?.serve === 'function') {
  denoRuntime.serve((req: Request) => handleGetStayQuote(req));
}
