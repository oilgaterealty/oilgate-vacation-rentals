// Supabase Edge Function: guest-link
// create (needs OVR_LINK_SECRET as the bearer): makes a deposit or quote link for one guest.
// open (guest): turns the code in that link into the stay and the guest's own details.
// OVR_LINK_SECRET can only make and open these links. It has no database, payment or refund access.
import { LODGIFY_ROOM_TYPES } from '../_shared/lodgify.ts';
import {
  cleanGuest, openGuestLinkToken, readLodgifyBooking, sealGuestLink,
  type GuestDetails, type GuestLinkKind, type StayDetails
} from '../_shared/guest-link.ts';

const SITE = 'https://vacationrentals.oilgaterealty.com';
const ALLOWED_ORIGINS = new Set([
  SITE,
  'http://127.0.0.1:4173',
  'http://localhost:4173'
]);
const DAY_MS = 86_400_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 30;
const ipHits = new Map<string, number[]>();

export interface GuestLinkDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': origin && ALLOWED_ORIGINS.has(origin) ? origin : SITE,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info',
      Vary: 'Origin'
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

function mergeGuest(first: Partial<GuestDetails> | undefined, then: GuestDetails | undefined): GuestDetails {
  return {
    name: first?.name || then?.name || '',
    email: first?.email || then?.email || '',
    phone: first?.phone || then?.phone || ''
  };
}

export async function handleGuestLink(req: Request, deps: GuestLinkDeps = {}): Promise<Response> {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return json({}, 200, origin);
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405, origin);

  const env = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const linkSecret = env('OVR_LINK_SECRET') || '';
  const lodgifyKey = env('LODGIFY_API_KEY') || '';
  if (!linkSecret) return json({ ok: false, code: 'not_configured', retryable: true, error: 'Please try again in a moment.' }, 503, origin);

  if (!underRateLimit(req, nowMs)) {
    return json({ ok: false, code: 'rate_limited', retryable: true, error: 'Please wait a minute and try again.' }, 429, origin);
  }

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'Invalid JSON body.' }, 400, origin);

  if (body.action !== 'create') {
    const claims = await openGuestLinkToken(String(body.token || ''), linkSecret);
    if (!claims) return json({ ok: false, code: 'link_invalid', error: 'This link isn\u2019t complete. Please open it again from your message.' }, 404, origin);
    if (claims.exp * 1000 <= nowMs) return json({ ok: false, code: 'link_expired', error: 'This link has expired. Message us for a new one.' }, 410, origin);

    let stay = claims.stay;
    let guest = mergeGuest(claims.guest, undefined);
    let reservation = '';
    let channel = 'direct';
    if (claims.bookingId) {
      const found = await readLodgifyBooking(claims.bookingId, lodgifyKey, fetchImpl);
      if (found.status === 'unavailable') {
        return json({ ok: false, code: 'booking_unavailable', retryable: true, error: 'We couldn\u2019t load your booking. Please try again.' }, 503, origin);
      }
      if (found.status === 'not_found' || !found.booking.active) {
        return json({ ok: false, code: 'booking_inactive', error: 'This booking is no longer active. Message us and we\u2019ll help.' }, 410, origin);
      }
      if (claims.kind === 'quote' && found.booking.status === 'Booked') {
        return json({ ok: false, code: 'already_booked', error: 'This stay is already booked.' }, 409, origin);
      }
      stay = found.booking.stay;
      guest = mergeGuest(claims.guest, found.booking.guest);
      if (claims.kind === 'deposit') {
        reservation = found.booking.reservation;
        channel = found.booking.channel;
      }
    }
    if (!stay || stayProblem(stay)) {
      return json({ ok: false, code: 'link_invalid', error: 'This link isn\u2019t complete. Message us for a new one.' }, 404, origin);
    }
    return json({ ok: true, kind: claims.kind, stay, reservation, channel, guest }, 200, origin);
  }

  const presented = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!presented || !sameToken(presented, linkSecret)) {
    return json({ ok: false, error: 'Unauthorized: the link secret is required.' }, 401, origin);
  }

  const kind = body.kind as GuestLinkKind;
  if (kind !== 'deposit' && kind !== 'quote') return json({ ok: false, error: 'kind must be deposit or quote.' }, 400, origin);
  const bookingId = String(body.booking ?? '').trim().replace(/^B/i, '');
  if (bookingId && !/^\d{4,12}$/.test(bookingId)) return json({ ok: false, error: 'booking must be a Lodgify number like B12345678.' }, 400, origin);
  if (kind === 'deposit' && !bookingId) return json({ ok: false, error: 'A deposit link needs the Lodgify booking number.' }, 400, origin);

  // Details passed in win over Lodgify, for example the real email behind a Booking.com relay address.
  const given = cleanGuest(body);
  const badGiven = (['email', 'phone'] as const).filter((k) => String(body[k] ?? '').trim() && !given[k]);
  if (badGiven.length) return json({ ok: false, error: `Check the ${badGiven.join(' and ')}.` }, 400, origin);

  let stay: StayDetails = {
    propertyId: String(body.stay ?? ''), checkin: String(body.checkin ?? ''),
    checkout: String(body.checkout ?? ''), guests: Number(body.guests ?? 0)
  };
  let guest = given;
  if (bookingId) {
    const found = await readLodgifyBooking(bookingId, lodgifyKey, fetchImpl);
    if (found.status === 'unavailable') return json({ ok: false, retryable: true, error: 'Lodgify did not answer. Try again.' }, 503, origin);
    if (found.status === 'not_found') return json({ ok: false, error: 'Lodgify has no such booking for our homes.' }, 404, origin);
    if (!found.booking.active) return json({ ok: false, error: 'That booking is declined or cancelled.' }, 409, origin);
    if (kind === 'quote' && found.booking.status === 'Booked') {
      return json({ ok: false, error: 'That stay is already booked, so checkout would refuse the dates. Send a deposit link instead.' }, 409, origin);
    }
    stay = found.booking.stay;
    guest = mergeGuest(given, found.booking.guest);
  } else if (!Number.isInteger(stay.guests) || stay.guests < 1 || stay.guests > 6) {
    return json({ ok: false, error: 'guests must be 1 to 6.' }, 400, origin);
  }
  const problem = stayProblem(stay);
  if (problem) return json({ ok: false, error: problem }, 400, origin);

  // A deposit link lasts until three days after checkout, a quote until the end of the check-in day.
  const expMs = kind === 'deposit'
    ? Date.parse(`${stay.checkout}T00:00:00Z`) + 3 * DAY_MS
    : Date.parse(`${stay.checkin}T00:00:00Z`) + DAY_MS;
  if (expMs <= nowMs) return json({ ok: false, error: 'Those dates have passed.' }, 409, origin);

  const token = await sealGuestLink({
    kind,
    exp: Math.floor(expMs / 1000),
    ...(bookingId ? { bookingId } : { stay }),
    guest: given
  }, linkSecret);
  const missing = (['name', 'email', 'phone'] as const).filter((k) => !guest[k]);
  return json({
    ok: true,
    url: `${SITE}/direct/checkout#g=${token}`,
    expiresAt: new Date(expMs).toISOString(),
    home: LODGIFY_ROOM_TYPES[stay.propertyId].name,
    checkin: stay.checkin,
    checkout: stay.checkout,
    guestName: guest.name,
    missing
  }, 200, origin);
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleGuestLink(req));
}
