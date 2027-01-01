// Sealed guest links: one opaque code that opens checkout with the guest's details filled in.
// The code is AES-GCM encrypted, so nothing in the address is readable and a changed code opens nothing.
// A Lodgify booking code holds only the booking number; name, email and phone are read from Lodgify
// when the guest opens the link. Nothing is stored in the database.
import { cleanGuestPhone, isValidGuestEmail, LODGIFY_ROOM_TYPES, normalizeGuestEmail, normalizeGuestName } from './lodgify.ts';
import type { LodgifyStayPriceOk } from './stay-price.ts';
import { safeLog } from './safe-error.ts';

export type GuestLinkKind = 'deposit' | 'quote';

export interface GuestDetails {
  name: string;
  email: string;
  phone: string;
}

export interface StayDetails {
  propertyId: string;
  checkin: string;
  checkout: string;
  guests: number;
}

export interface GuestLinkClaims {
  kind: GuestLinkKind;
  exp: number; // seconds since epoch
  bookingId?: string;
  stay?: StayDetails;
  guest?: Partial<GuestDetails>;
  waiveDeposit?: boolean;
  customRoomRateCents?: number;
  customNightlyCents?: number;
  cleaningFeeCents?: number;
  taxRateBps?: number;
  label?: string;
}

const LABEL = new TextEncoder().encode('ovr-guest-link:v1');
const IV_BYTES = 12;
const MAX_TOKEN_LENGTH = 1200;
const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const SHORT_CODE_RE = /^[A-Za-z0-9_-]{6,16}$/;

export function isShortGuestLinkCode(raw: string): boolean {
  return SHORT_CODE_RE.test(String(raw || '').trim());
}

export function generateShortGuestLinkCode(length = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i += 1) out += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
  return out;
}

export async function storeGuestLinkRecord(params: {
  supabaseUrl: string;
  serviceRoleKey: string;
  sealedToken: string;
  kind: GuestLinkKind;
  propertyId?: string | null;
  expiresAtIso: string;
  fetchImpl?: typeof fetch;
  codeLength?: number;
}): Promise<{ ok: true; code: string } | { ok: false; status: number; code: string; error: string }> {
  const { supabaseUrl, serviceRoleKey, sealedToken, kind, propertyId = null, expiresAtIso, fetchImpl = fetch, codeLength = 8 } = params;
  if (!supabaseUrl || !serviceRoleKey) {
    return { ok: false, status: 503, code: 'not_configured', error: 'Guest link storage is not configured.' };
  }
  const headers = { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const code = generateShortGuestLinkCode(codeLength);
    const res = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_guest_links`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code, sealed_token: sealedToken, kind, property_id: propertyId || null, expires_at: expiresAtIso })
    }).catch(() => null);
    if (!res) return { ok: false, status: 503, code: 'link_store_failed', error: 'Could not save the guest link right now. Try again.' };
    if (res.ok) return { ok: true, code };
    if (res.status === 409) continue;
    safeLog('error', { op: 'guest_link_store', status: res.status, code: 'db_insert_failed' });
    return { ok: false, status: 503, code: 'link_store_failed', error: 'Could not save the guest link right now. Try again.' };
  }
  return { ok: false, status: 503, code: 'link_code_collision', error: 'Could not allocate a short guest link code. Try again.' };
}

export async function resolveGuestLinkToken(
  rawToken: string,
  deps: { supabaseUrl?: string; serviceRoleKey?: string; fetchImpl?: typeof fetch; nowMs?: number } = {}
): Promise<{ ok: true; sealedToken: string; shortCode?: string } | { ok: false; status: number; code: string; retryable?: boolean; error: string }> {
  const token = String(rawToken || '').trim();
  if (!token) return { ok: false, status: 404, code: 'link_invalid', error: 'This link isn\u2019t complete. Please open it again from your message.' };
  if (!isShortGuestLinkCode(token)) return { ok: true, sealedToken: token };
  const envGet = (k: string) => (typeof Deno !== 'undefined' ? Deno.env.get(k) : undefined);
  const supabaseUrl = String(deps.supabaseUrl ?? envGet('SUPABASE_URL') ?? '').trim();
  const serviceRoleKey = String(deps.serviceRoleKey ?? envGet('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim();
  if (!supabaseUrl || !serviceRoleKey) {
    return { ok: false, status: 503, code: 'link_unavailable', retryable: true, error: 'Unable to load this guest link right now. Please try again.' };
  }
  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const query = new URLSearchParams({ code: `eq.${token}`, select: 'sealed_token,expires_at', limit: '1' });
  const res = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_guest_links?${query}`, {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
  }).catch(() => null);
  if (!res || !res.ok) {
    safeLog('error', { op: 'guest_link_resolve', status: res?.status || 503, code: 'db_lookup_failed' });
    return { ok: false, status: 503, code: 'link_unavailable', retryable: true, error: 'Unable to load this guest link right now. Please try again.' };
  }
  const rows = (await res.json().catch(() => [])) as Array<{ sealed_token?: unknown; expires_at?: unknown }>;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || typeof row.sealed_token !== 'string' || !row.sealed_token) {
    return { ok: false, status: 404, code: 'link_invalid', error: 'This guest link is invalid.' };
  }
  const expMs = Date.parse(String(row.expires_at || ''));
  if (Number.isFinite(expMs) && expMs <= nowMs) {
    return { ok: false, status: 410, code: 'link_expired', error: 'This guest link has expired. Message us for a new one.' };
  }
  return { ok: true, sealedToken: row.sealed_token, shortCode: token };
}

export const MAX_CUSTOM_ROOM_RATE_CENTS = 5_000_000;
export const MAX_CUSTOM_NIGHTLY_CENTS = 1_000_000;
export const MAX_CLEANING_FEE_CENTS = 500_000;
export const MAX_TAX_RATE_BPS = 5000;
export const MAX_LABEL_LENGTH = 60;

export function hasCustomQuotePricing(claims: Pick<GuestLinkClaims, 'customRoomRateCents' | 'customNightlyCents' | 'cleaningFeeCents'>): boolean {
  return (
    typeof claims.customRoomRateCents === 'number' ||
    typeof claims.customNightlyCents === 'number' ||
    typeof claims.cleaningFeeCents === 'number'
  );
}

export function needsLodgifyQuoteForCustom(claims: GuestLinkClaims): boolean {
  if (!hasCustomQuotePricing(claims)) return true;
  const hasRoom = typeof claims.customRoomRateCents === 'number' || typeof claims.customNightlyCents === 'number';
  return !(hasRoom && typeof claims.taxRateBps === 'number');
}

export function sanitizeQuoteLabel(raw: unknown): string {
  return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH);
}

function intInRange(val: unknown, min: number, max: number): number | undefined {
  return typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max ? val : undefined;
}

async function linkKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: LABEL },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(raw: string): Uint8Array {
  return Uint8Array.from(atob(raw.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

// Positional fields keep the link short enough to text.
function packClaims(c: GuestLinkClaims): string {
  const row: unknown[] = [
    c.kind === 'deposit' ? 'd' : 'q', c.exp, c.bookingId || '',
    c.stay?.propertyId || '', c.stay?.checkin || '', c.stay?.checkout || '', c.stay?.guests || 0,
    c.guest?.name || '', c.guest?.email || '', c.guest?.phone || ''
  ];
  const ext: Record<string, unknown> = {};
  if (c.waiveDeposit) ext.wd = 1;
  if (typeof c.customRoomRateCents === 'number') ext.rr = c.customRoomRateCents;
  if (typeof c.customNightlyCents === 'number') ext.nr = c.customNightlyCents;
  if (typeof c.cleaningFeeCents === 'number') ext.cf = c.cleaningFeeCents;
  if (typeof c.taxRateBps === 'number') ext.tr = c.taxRateBps;
  if (c.label) ext.lb = sanitizeQuoteLabel(c.label);
  if (Object.keys(ext).length > 0) row.push(ext);
  else while (row.length > 3 && !row[row.length - 1]) row.pop();
  return JSON.stringify(row);
}

function unpackClaims(json: string): GuestLinkClaims {
  const [kind, exp, bookingId, propertyId, checkin, checkout, guests, name, email, phone, extRaw] = JSON.parse(json);
  const claims: GuestLinkClaims = {
    kind: kind === 'd' ? 'deposit' : 'quote',
    exp: Number(exp),
    ...(bookingId ? { bookingId } : {}),
    ...(propertyId ? { stay: { propertyId, checkin, checkout, guests } } : {}),
    guest: { name: name || '', email: email || '', phone: phone || '' }
  };
  if (extRaw && typeof extRaw === 'object' && !Array.isArray(extRaw)) {
    const ext = extRaw as Record<string, unknown>;
    if (ext.wd === 1) claims.waiveDeposit = true;
    const rr = intInRange(ext.rr, 1, MAX_CUSTOM_ROOM_RATE_CENTS);
    if (rr !== undefined) claims.customRoomRateCents = rr;
    const nr = intInRange(ext.nr, 1, MAX_CUSTOM_NIGHTLY_CENTS);
    if (nr !== undefined) claims.customNightlyCents = nr;
    const cf = intInRange(ext.cf, 0, MAX_CLEANING_FEE_CENTS);
    if (cf !== undefined) claims.cleaningFeeCents = cf;
    const tr = intInRange(ext.tr, 0, MAX_TAX_RATE_BPS);
    if (tr !== undefined) claims.taxRateBps = tr;
    if (typeof ext.lb === 'string') {
      const lb = sanitizeQuoteLabel(ext.lb);
      if (lb) claims.label = lb;
    }
  }
  return claims;
}

export async function sealGuestLink(claims: GuestLinkClaims, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: LABEL },
    await linkKey(secret),
    new TextEncoder().encode(packClaims(claims))
  ));
  const out = new Uint8Array(IV_BYTES + sealed.length);
  out.set(iv);
  out.set(sealed, IV_BYTES);
  return toBase64Url(out);
}

export async function openGuestLinkToken(token: string, secret: string): Promise<GuestLinkClaims | null> {
  if (!/^[A-Za-z0-9_-]{40,}$/.test(token) || token.length > MAX_TOKEN_LENGTH) return null;
  try {
    const raw = fromBase64Url(token);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: raw.slice(0, IV_BYTES), additionalData: LABEL },
      await linkKey(secret),
      raw.slice(IV_BYTES)
    );
    return unpackClaims(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

export function cleanGuest(raw: { name?: unknown; email?: unknown; phone?: unknown } | null | undefined): GuestDetails {
  const email = normalizeGuestEmail(raw?.email);
  const phone = cleanGuestPhone(raw?.phone) || '';
  return {
    name: normalizeGuestName(raw?.name),
    email: isValidGuestEmail(email) ? email : '',
    phone: phone.replace(/\D/g, '').length >= 10 ? phone : ''
  };
}

export interface LodgifyGuestBooking {
  reservation: string;
  otherReferences: string[]; // how older links and payments may have named this booking
  status: string;
  active: boolean;
  channel: string;
  stay: StayDetails;
  guest: GuestDetails;
}

const CHANNEL_BY_SOURCE: Record<string, string> = {
  BookingCom: 'booking_com',
  Airbnb: 'airbnb',
  AirbnbIntegration: 'airbnb',
  HomeAway: 'vrbo'
};

export async function readLodgifyBooking(
  bookingId: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ status: 'found'; booking: LodgifyGuestBooking } | { status: 'not_found' } | { status: 'unavailable' }> {
  if (!apiKey) return { status: 'unavailable' };
  try {
    const res = await fetchImpl(`https://api.lodgify.com/v2/reservations/bookings/${encodeURIComponent(bookingId)}`, {
      headers: { 'X-ApiKey': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000)
    });
    if (res.status === 404) return { status: 'not_found' };
    if (!res.ok) {
      safeLog('error', { op: 'guest_link_booking', status: res.status, code: 'lodgify_booking_http_error' });
      return { status: 'unavailable' };
    }
    const raw = await res.json();
    // Never hand out a guest for a booking other than the one asked for.
    if (String(raw?.id ?? '') !== bookingId) return { status: 'unavailable' };
    const propertyId = String(raw.property_id ?? '');
    if (!LODGIFY_ROOM_TYPES[propertyId]) return { status: 'not_found' };
    const rooms = Array.isArray(raw.rooms) ? raw.rooms : [];
    const people = rooms.reduce((sum: number, r: { people?: unknown }) => sum + (Number(r?.people) || 0), 0);
    return {
      status: 'found',
      booking: {
        reservation: `B${bookingId}`,
        otherReferences: [bookingId, String(raw.external_booking || '')].filter((r) => /^[A-Za-z0-9._-]{4,80}$/.test(r)),
        status: String(raw.status || ''),
        active: raw.status !== 'Declined' && !raw.is_deleted && !raw.canceled_at,
        channel: CHANNEL_BY_SOURCE[String(raw.source || '')] || 'lodgify',
        stay: {
          propertyId,
          checkin: String(raw.arrival || '').slice(0, 10),
          checkout: String(raw.departure || '').slice(0, 10),
          guests: people
        },
        guest: cleanGuest(raw.guest)
      }
    };
  } catch {
    safeLog('error', { op: 'guest_link_booking', status: 503, code: 'lodgify_booking_exception' });
    return { status: 'unavailable' };
  }
}

export type SealedQuoteOverrideOk = {
  ok: true;
  claims: GuestLinkClaims;
  waiveDeposit: boolean;
  hasCustomPricing: boolean;
  label: string;
};

export type SealedQuoteOverrideErr = {
  ok: false;
  status: number;
  code: string;
  error: string;
};

export async function resolveSealedQuoteOverride(opts: {
  token: string;
  linkSecret: string;
  propertyId: string;
  arrival: string;
  departure: string;
  guests: number;
  now?: Date;
  supabaseUrl?: string;
  serviceRoleKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<SealedQuoteOverrideOk | SealedQuoteOverrideErr> {
  const token = String(opts.token || '').trim();
  const linkSecret = String(opts.linkSecret || '').trim();
  if (!linkSecret) return { ok: false, status: 503, code: 'not_configured', error: 'Unable to verify this guest link right now.' };
  const nowMs = (opts.now ? opts.now : new Date()).getTime();
  const resolved = await resolveGuestLinkToken(token, { supabaseUrl: opts.supabaseUrl, serviceRoleKey: opts.serviceRoleKey, fetchImpl: opts.fetchImpl, nowMs });
  if (!resolved.ok) return { ok: false, status: resolved.status, code: resolved.code, error: resolved.error };
  const claims = await openGuestLinkToken(resolved.sealedToken, linkSecret);
  if (!claims || claims.kind !== 'quote') return { ok: false, status: 404, code: 'link_invalid', error: 'This guest link is invalid.' };
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= nowMs) {
    return { ok: false, status: 410, code: 'link_expired', error: 'This guest link has expired. Message us for a new one.' };
  }
  if (claims.stay && (
    String(claims.stay.propertyId) !== String(opts.propertyId) ||
    String(claims.stay.checkin) !== String(opts.arrival) ||
    String(claims.stay.checkout) !== String(opts.departure) ||
    Number(claims.stay.guests) !== Number(opts.guests)
  )) {
    return { ok: false, status: 409, code: 'link_stay_mismatch', error: 'This custom quote link only applies to its original home, dates, and guest count.' };
  }
  return { ok: true, claims, waiveDeposit: Boolean(claims.waiveDeposit), hasCustomPricing: hasCustomQuotePricing(claims), label: claims.label || '' };
}

export function computeCustomStayPrice(
  claims: GuestLinkClaims,
  stay: { propertyId: string; roomTypeId: number; arrival: string; departure: string; nights: number; guests: number },
  lodgifyFallback?: LodgifyStayPriceOk | null
): Omit<LodgifyStayPriceOk, 'source'> & { source: 'custom_quote'; cleaningFeeCents: number } {
  const nights = Math.max(1, Math.floor(Number(stay.nights || 1)));
  const hasRoomOverride = typeof claims.customRoomRateCents === 'number' || typeof claims.customNightlyCents === 'number';
  const roomRateCents = typeof claims.customRoomRateCents === 'number'
    ? claims.customRoomRateCents
    : typeof claims.customNightlyCents === 'number'
    ? claims.customNightlyCents * nights
    : Number(lodgifyFallback?.roomRateCents || 0);
  const discountCents = hasRoomOverride ? 0 : Number(lodgifyFallback?.discountCents || 0);
  const discountName = hasRoomOverride ? null : (lodgifyFallback?.discountName || null);
  const feesCents = typeof claims.cleaningFeeCents === 'number' ? claims.cleaningFeeCents : Number(lodgifyFallback?.feesCents || 0);
  const cleaningFeeCents = typeof claims.cleaningFeeCents === 'number' ? claims.cleaningFeeCents : 0;
  const lodgingSubtotalCents = Math.max(0, roomRateCents + discountCents);
  const taxableBaseCents = lodgingSubtotalCents + feesCents;
  let taxCents = 0;
  if (typeof claims.taxRateBps === 'number') {
    taxCents = Math.round(taxableBaseCents * (claims.taxRateBps / 10000));
  } else if (lodgifyFallback) {
    const fallbackBase = lodgifyFallback.lodgingSubtotalCents + lodgifyFallback.feesCents;
    taxCents = Math.round(taxableBaseCents * (fallbackBase > 0 ? lodgifyFallback.taxCents / fallbackBase : 0));
  }
  return {
    ok: true, source: 'custom_quote', propertyId: stay.propertyId, roomTypeId: stay.roomTypeId,
    arrival: stay.arrival, departure: stay.departure, nights, guests: stay.guests, currency: 'USD',
    roomRateCents, discountCents, discountName, feesCents, cleaningFeeCents, taxCents,
    lodgingSubtotalCents, stayTotalCents: lodgingSubtotalCents + feesCents + taxCents,
    effectiveNightlyCents: Math.round(roomRateCents / nights)
  };
}
