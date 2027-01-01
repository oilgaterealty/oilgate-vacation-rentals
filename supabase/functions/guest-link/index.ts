// Supabase Edge Function: guest-link
// create (needs OVR_LINK_SECRET as the bearer): makes a deposit or quote link for one guest.
// open (guest): turns the code in that link into the stay and the guest's own details.
// OVR_LINK_SECRET can only make and open these links. It has no database, payment or refund access.
import { checkLodgifyAvailability, LODGIFY_ROOM_TYPES } from '../_shared/lodgify.ts';
import { buildCorsHeaders, type EnvReader } from '../_shared/security-headers.ts';
import {
  cleanGuest, hasCustomQuotePricing, MAX_CLEANING_FEE_CENTS, MAX_CUSTOM_NIGHTLY_CENTS, MAX_CUSTOM_ROOM_RATE_CENTS, MAX_TAX_RATE_BPS,
  openGuestLinkToken, readLodgifyBooking, resolveGuestLinkToken, sanitizeQuoteLabel, sealGuestLink, storeGuestLinkRecord,
  type GuestDetails, type GuestLinkKind, type LodgifyGuestBooking, type StayDetails
} from '../_shared/guest-link.ts';

const SITE = 'https://vacationrentals.oilgaterealty.com';
// A day ends at midnight in Akron, which is 5:00 UTC in winter.
const AKRON_DAY_END_MS = 29 * 3_600_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 30;
const ipHits = new Map<string, number[]>();

export interface GuestLinkDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

function json(body: unknown, status: number, origin: string | null, env?: EnvReader): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...buildCorsHeaders(origin, {
        methods: 'POST, OPTIONS',
        headers: 'Content-Type, Authorization, apikey, x-client-info',
        getEnv: env,
      }),
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    }
  });
}

function underRateLimit(req: Request, nowMs: number): boolean {
  const ip = (req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
  const fresh = (ipHits.get(ip) || []).filter((t) => nowMs - t < RATE_WINDOW_MS);
  if (fresh.length < RATE_MAX_REQ) fresh.push(nowMs);
  else return false;
  if (ipHits.size > 500) ipHits.clear();
  ipHits.set(ip, fresh);
  return true;
}

function sameToken(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

function isIsoDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const d = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw;
}

function stayProblem(stay: StayDetails): string {
  if (!LODGIFY_ROOM_TYPES[stay.propertyId]) return 'stay must be 603326, 603323 or 728474.';
  if (!isIsoDate(stay.checkin) || !isIsoDate(stay.checkout)) return 'checkin and checkout must be YYYY-MM-DD.';
  if (stay.checkout <= stay.checkin) return 'checkout must be after checkin.';
  return '';
}

function guestCountProblem(kind: GuestLinkKind, stay: StayDetails): boolean {
  return kind === 'quote' && !(Number.isInteger(stay.guests) && stay.guests >= 1 && stay.guests <= 6);
}

// Checkout blocks a second deposit for the same home and booking number. This also catches one paid
// before the guest was moved to another home, or under another number for the same booking.
async function depositPaid(
  booking: LodgifyGuestBooking,
  env: (key: string) => string | undefined,
  fetchImpl: typeof fetch
): Promise<boolean | null> {
  const url = env('SUPABASE_URL');
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return null;
  const refs = [booking.reservation, ...booking.otherReferences].map((r) => `"${r}"`).join(',');
  const query = new URLSearchParams({
    lodgify_reservation_id: `in.(${refs})`,
    deposit_status: 'not.in.(pending,failed,refunded_full)',
    select: 'deposit_status',
    limit: '1'
  });
  const res = await fetchImpl(`${url}/rest/v1/ovr_security_deposits?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  }).catch(() => null);
  const rows = res?.ok ? await res.json().catch(() => null) : null;
  return Array.isArray(rows) ? rows.length > 0 : null;
}

function mergeGuest(first: Partial<GuestDetails> | undefined, then: GuestDetails | undefined): GuestDetails {
  return {
    name: first?.name || then?.name || '',
    email: first?.email || then?.email || '',
    phone: first?.phone || then?.phone || ''
  };
}

export async function handleGuestLink(req: Request, deps: GuestLinkDeps = {}): Promise<Response> {
  const origin = req.headers.get('origin');
  const env = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const respond = (body: unknown, status: number) => json(body, status, origin, env);
  if (req.method === 'OPTIONS') return respond({}, 200);
  if (req.method !== 'POST') return respond({ ok: false, error: 'Method not allowed' }, 405);

  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const linkSecret = env('OVR_LINK_SECRET') || '';
  const lodgifyKey = env('LODGIFY_API_KEY') || '';
  if (!linkSecret) return respond({ ok: false, code: 'not_configured', retryable: true, error: 'Please try again in a moment.' }, 503);

  if (!underRateLimit(req, nowMs)) {
    return respond({ ok: false, code: 'rate_limited', retryable: true, error: 'Please wait a minute and try again.' }, 429);
  }

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return respond({ ok: false, error: 'Invalid JSON body.' }, 400);

  if (body.action !== 'create') {
    const resolved = await resolveGuestLinkToken(String(body.token || ''), {
      supabaseUrl: env('SUPABASE_URL') || '',
      serviceRoleKey: env('SUPABASE_SERVICE_ROLE_KEY') || '',
      fetchImpl,
      nowMs
    });
    if (!resolved.ok) {
      return respond({ ok: false, code: resolved.code, ...(resolved.retryable ? { retryable: true } : {}), error: resolved.error }, resolved.status);
    }
    const claims = await openGuestLinkToken(resolved.sealedToken, linkSecret);
    if (!claims) return respond({ ok: false, code: 'link_invalid', error: 'This link isn\u2019t complete. Please open it again from your message.' }, 404);
    if (claims.exp * 1000 <= nowMs) return respond({ ok: false, code: 'link_expired', error: 'This link has expired. Message us for a new one.' }, 410);

    let stay = claims.stay;
    let guest = mergeGuest(claims.guest, undefined);
    let reservation = '';
    let channel = 'direct';
    if (claims.bookingId) {
      const found = await readLodgifyBooking(claims.bookingId, lodgifyKey, fetchImpl);
      if (found.status === 'unavailable') {
        return respond({ ok: false, code: 'booking_unavailable', retryable: true, error: 'We couldn\u2019t load your booking. Please try again.' }, 503);
      }
      if (found.status === 'not_found' || !found.booking.active) {
        return respond({ ok: false, code: 'booking_inactive', error: 'This booking is no longer active. Message us and we\u2019ll help.' }, 410);
      }
      if (claims.kind === 'quote' && found.booking.status === 'Booked') {
        return respond({ ok: false, code: 'already_booked', error: 'This stay is already booked.' }, 409);
      }
      stay = found.booking.stay;
      guest = mergeGuest(claims.guest, found.booking.guest);
      if (claims.kind === 'deposit') {
        const paid = await depositPaid(found.booking, env, fetchImpl);
        if (paid === null) return respond({ ok: false, code: 'booking_unavailable', retryable: true, error: 'We couldn\u2019t load your booking. Please try again.' }, 503);
        if (paid) return respond({ ok: false, code: 'deposit_paid', error: 'Your deposit is already paid.' }, 409);
        reservation = found.booking.reservation;
        channel = found.booking.channel;
      }
    }
    if (!stay || stayProblem(stay) || guestCountProblem(claims.kind, stay)) {
      return respond({ ok: false, code: 'link_invalid', error: 'This link isn\u2019t complete. Message us for a new one.' }, 404);
    }
    const openMode = claims.kind === 'deposit' ? 'security_deposit_only' : (claims.waiveDeposit ? 'stay_only' : 'stay_with_deposit');
    const customQuote = claims.kind === 'quote' && hasCustomQuotePricing(claims);
    return respond({
      ok: true,
      kind: claims.kind,
      mode: openMode,
      waiveDeposit: Boolean(claims.kind === 'quote' && claims.waiveDeposit),
      customQuote,
      ...(claims.kind === 'quote' && claims.waiveDeposit ? { depositAmountCents: 0 } : {}),
      ...(claims.label ? { label: claims.label } : {}),
      stay, reservation, channel, guest
    }, 200);
  }

  const presented = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!presented || !sameToken(presented, linkSecret)) {
    return respond({ ok: false, error: 'Unauthorized: the link secret is required.' }, 401);
  }

  const kind = body.kind as GuestLinkKind;
  if (kind !== 'deposit' && kind !== 'quote') return respond({ ok: false, error: 'kind must be deposit or quote.' }, 400);

  const parseOptInt = (raw: unknown, min: number, max: number, field: string): { ok: true; value?: number } | { ok: false; error: string } => {
    if (raw === undefined || raw === null || raw === '') return { ok: true };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      return { ok: false, error: `${field} must be an integer between ${min} and ${max}.` };
    }
    return { ok: true, value: n };
  };
  const waiveDeposit = body.waiveDeposit === true || body.noDeposit === true || body.includeDeposit === false || String(body.mode || '').trim() === 'stay_only';
  const rrRes = parseOptInt(body.customRoomRateCents, 1, MAX_CUSTOM_ROOM_RATE_CENTS, 'customRoomRateCents');
  if (!rrRes.ok) return respond({ ok: false, error: rrRes.error }, 400);
  const nrRes = parseOptInt(body.customNightlyCents, 1, MAX_CUSTOM_NIGHTLY_CENTS, 'customNightlyCents');
  if (!nrRes.ok) return respond({ ok: false, error: nrRes.error }, 400);
  const cfRes = parseOptInt(body.cleaningFeeCents, 0, MAX_CLEANING_FEE_CENTS, 'cleaningFeeCents');
  if (!cfRes.ok) return respond({ ok: false, error: cfRes.error }, 400);
  const trRes = parseOptInt(body.taxRateBps, 0, MAX_TAX_RATE_BPS, 'taxRateBps');
  if (!trRes.ok) return respond({ ok: false, error: trRes.error }, 400);
  const label = sanitizeQuoteLabel(body.label ?? body.note);
  const hasCustomOptions = Boolean(waiveDeposit || rrRes.value !== undefined || nrRes.value !== undefined || cfRes.value !== undefined || trRes.value !== undefined || label);
  if (kind === 'deposit' && hasCustomOptions) {
    return respond({ ok: false, error: 'Custom pricing and deposit waiver only apply to quote links.' }, 400);
  }
  if (rrRes.value !== undefined && nrRes.value !== undefined) {
    return respond({ ok: false, error: 'Provide either customRoomRateCents or customNightlyCents, not both.' }, 400);
  }
  const bookingId = String(body.booking ?? '').trim().replace(/^B/i, '');
  if (bookingId && !/^\d{4,12}$/.test(bookingId)) return respond({ ok: false, error: 'booking must be a Lodgify number like B12345678.' }, 400);
  if (kind === 'deposit' && !bookingId) return respond({ ok: false, error: 'A deposit link needs the Lodgify booking number.' }, 400);

  // Details passed in win over Lodgify, for example the real email behind a Booking.com relay address.
  const given = cleanGuest(body);
  const badGiven = (['email', 'phone'] as const).filter((k) => String(body[k] ?? '').trim() && !given[k]);
  if (badGiven.length) return respond({ ok: false, error: `Check the ${badGiven.join(' and ')}.` }, 400);

  let stay: StayDetails = {
    propertyId: String(body.stay ?? ''), checkin: String(body.checkin ?? ''),
    checkout: String(body.checkout ?? ''), guests: Number(body.guests ?? 0)
  };
  let guest = given;
  if (bookingId && ['stay', 'checkin', 'checkout', 'guests'].some((k) => body[k] != null)) {
    return respond({ ok: false, error: 'Home, dates and guest count come from the booking. Change them in Lodgify first.' }, 400);
  }
  if (bookingId) {
    const found = await readLodgifyBooking(bookingId, lodgifyKey, fetchImpl);
    if (found.status === 'unavailable') return respond({ ok: false, retryable: true, error: 'Lodgify did not answer. Try again.' }, 503);
    if (found.status === 'not_found') return respond({ ok: false, error: 'Lodgify has no such booking for our homes.' }, 404);
    if (!found.booking.active) return respond({ ok: false, error: 'That booking is declined or cancelled.' }, 409);
    if (kind === 'quote' && found.booking.status === 'Booked') {
      return respond({ ok: false, error: 'That stay is already booked. Send a deposit link instead.' }, 409);
    }
    if (kind === 'deposit') {
      const paid = await depositPaid(found.booking, env, fetchImpl);
      if (paid === null) return respond({ ok: false, retryable: true, error: 'Could not check for a paid deposit. Try again.' }, 503);
      if (paid) return respond({ ok: false, error: 'That deposit is already paid.' }, 409);
    }
    stay = found.booking.stay;
    guest = mergeGuest(given, found.booking.guest);
  }
  const problem = stayProblem(stay) || (guestCountProblem(kind, stay) ? 'A quote needs 1 to 6 guests.' : '');
  if (problem) return respond({ ok: false, error: problem }, 400);

  // Checkout stops taking a deposit after the check-out day and a stay after the check-in day.
  const lastDay = kind === 'deposit' ? stay.checkout : stay.checkin;
  const expMs = Date.parse(`${lastDay}T00:00:00Z`) + AKRON_DAY_END_MS;
  if (expMs <= nowMs) return respond({ ok: false, error: 'Those dates have passed.' }, 409);

  if (kind === 'quote') {
    const open = await checkLodgifyAvailability(stay.propertyId, stay.checkin, stay.checkout, lodgifyKey, fetchImpl);
    if (open.degraded) return respond({ ok: false, retryable: true, error: 'Lodgify did not answer. Try again.' }, 503);
    if (!open.available) return respond({ ok: false, error: 'Those dates are not open on the calendar.' }, 409);
  }

  const token = await sealGuestLink({
    kind,
    exp: Math.floor(expMs / 1000),
    ...(bookingId ? { bookingId } : { stay }),
    guest: given,
    ...(kind === 'quote' && waiveDeposit ? { waiveDeposit: true } : {}),
    ...(rrRes.value !== undefined ? { customRoomRateCents: rrRes.value } : {}),
    ...(nrRes.value !== undefined ? { customNightlyCents: nrRes.value } : {}),
    ...(cfRes.value !== undefined ? { cleaningFeeCents: cfRes.value } : {}),
    ...(trRes.value !== undefined ? { taxRateBps: trRes.value } : {}),
    ...(label ? { label } : {})
  }, linkSecret);
  const expiresAtIso = new Date(expMs).toISOString();
  const stored = await storeGuestLinkRecord({
    supabaseUrl: env('SUPABASE_URL') || '',
    serviceRoleKey: env('SUPABASE_SERVICE_ROLE_KEY') || '',
    sealedToken: token,
    kind,
    propertyId: stay.propertyId,
    expiresAtIso,
    fetchImpl
  });
  if (!stored.ok) {
    return respond({ ok: false, code: stored.code, retryable: true, error: stored.error }, stored.status);
  }
  const missing = (['name', 'email', 'phone'] as const).filter((k) => !guest[k]);
  const createdMode = kind === 'deposit' ? 'security_deposit_only' : (waiveDeposit ? 'stay_only' : 'stay_with_deposit');
  const createdCustomQuote = rrRes.value !== undefined || nrRes.value !== undefined || cfRes.value !== undefined;
  return respond({
    ok: true,
    url: `${SITE}/p/${stored.code}`,
    code: stored.code,
    token,
    expiresAt: expiresAtIso,
    mode: createdMode,
    waiveDeposit: Boolean(kind === 'quote' && waiveDeposit),
    customQuote: createdCustomQuote,
    ...(kind === 'quote' && waiveDeposit ? { depositAmountCents: 0 } : {}),
    ...(label ? { label } : {}),
    home: LODGIFY_ROOM_TYPES[stay.propertyId].name,
    checkin: stay.checkin,
    checkout: stay.checkout,
    guestName: guest.name,
    missing
  }, 200);
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleGuestLink(req));
}
