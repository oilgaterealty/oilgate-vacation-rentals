// Shared server-authoritative Lodgify v2 quote pricing helper.
// Source of truth: GET https://api.lodgify.com/v2/quote/{propertyId}
// Never falls back to averaged or hardcoded nightly rates.

import { LODGIFY_ROOM_TYPES } from './lodgify.ts';
import { safeDbErrorCode, safeLog } from './safe-error.ts';

export const QUOTE_TIMEOUT_MS = 8000;
export const MIN_NIGHTS = 1;
export const MAX_NIGHTS = 90;
export const MIN_GUESTS = 1;
export const MAX_GUESTS = 6;
export const DEFAULT_AUTO_REFUND_DELAY_HOURS = 48;
export const MAX_AUTO_REFUND_DELAY_HOURS = 336;
export const PRICE_UNAVAILABLE_MESSAGE = "We can't load your price right now. Please try again.";

export function resolveServerAutoRefundDelayHours(envRaw: string | undefined): number {
  const parsed = Number(envRaw || String(DEFAULT_AUTO_REFUND_DELAY_HOURS));
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_AUTO_REFUND_DELAY_HOURS) {
    return parsed;
  }
  return DEFAULT_AUTO_REFUND_DELAY_HOURS;
}

export async function checkReservationDeposit(
  supabaseUrl: string, key: string, propertyId: string, reservation: string, fetchImpl: typeof fetch
): Promise<'paid' | 'unknown' | { attemptSuffix: string }> {
  const query = new URLSearchParams({
    property_id: 'eq.' + propertyId, lodgify_reservation_id: 'eq.' + reservation,
    select: 'id,deposit_status', limit: '101'
  });
  const res = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  }).catch(() => null);
  const rows = res?.ok ? await res.json().catch(() => null) : null;
  if (!Array.isArray(rows) || rows.length > 100) return 'unknown';
  if (rows.some(row => !['pending', 'failed', 'refunded_full'].includes(row.deposit_status))) return 'paid';
  // A fully refunded intent still reads as succeeded. Start a fresh shared attempt
  // for both providers without changing the reservation lock or any pending attempt.
  const refunded = rows.filter(row => row.deposit_status === 'refunded_full').map(row => row.id).sort();
  return { attemptSuffix: refunded.length ? '#refund:' + refunded.join(',') : '' };
}

export function validateDepositOnlyDates(params: {
  arrival: unknown;
  departure: unknown;
  now?: Date;
}): { ok: true; arrival: string; departure: string; nights: number | null } | StayParamsValidationErr {
  const arrival = String(params.arrival ?? '').trim().slice(0, 10);
  const departure = String(params.departure ?? '').trim().slice(0, 10);
  const endMs = parseIsoUtc(departure);
  if (endMs === null) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_dates',
      error: 'A valid check-out date (YYYY-MM-DD) is required to schedule automatic deposit refund.'
    };
  }
  const todayAkron = getAkronTodayIso(params.now);
  if (departure < todayAkron) {
    return {
      ok: false,
      status: 400,
      code: 'past_checkout_date',
      error: 'Check-out date cannot be in the past.'
    };
  }
  if (!arrival) {
    return { ok: true, arrival: '', departure, nights: null };
  }
  const startMs = parseIsoUtc(arrival);
  if (startMs === null || endMs <= startMs) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_dates',
      error: 'If provided, check-out date must be after check-in date.'
    };
  }
  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights > MAX_NIGHTS) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_nights',
      error: `Stay length must be between ${MIN_NIGHTS} and ${MAX_NIGHTS} nights.`
    };
  }
  return { ok: true, arrival, departure, nights };
}

export function getAkronTodayIso(now: Date = new Date()): string {
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = fmt.formatToParts(safeNow);
  const y = parts.find((p) => p.type === 'year')?.value || '';
  const m = parts.find((p) => p.type === 'month')?.value || '';
  const d = parts.find((p) => p.type === 'day')?.value || '';
  return `${y}-${m}-${d}`;
}

export function parseIsoUtc(val: unknown): number | null {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val.trim())) return null;
  const s = val.trim();
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime();
}

export interface StayParamsValidationOk {
  ok: true;
  propertyId: string;
  roomTypeId: number;
  propertyName: string;
  arrival: string;
  departure: string;
  nights: number;
  guests: number;
}

export interface StayParamsValidationErr {
  ok: false;
  status: number;
  code: string;
  error: string;
}

export function validateStayParams(params: {
  propertyId: unknown;
  arrival: unknown;
  departure: unknown;
  guests: unknown;
  now?: Date;
}): StayParamsValidationOk | StayParamsValidationErr {
  const propertyId = String(params.propertyId ?? '').trim();
  const mapping = LODGIFY_ROOM_TYPES[propertyId];
  if (!mapping) {
    return { ok: false, status: 400, code: 'invalid_property', error: 'Unsupported property selection.' };
  }

  const arrival = String(params.arrival ?? '').trim();
  const departure = String(params.departure ?? '').trim();
  const startMs = parseIsoUtc(arrival);
  const endMs = parseIsoUtc(departure);
  if (startMs === null || endMs === null) {
    return { ok: false, status: 400, code: 'invalid_dates', error: 'Valid check-in and check-out dates (YYYY-MM-DD) are required.' };
  }

  const todayAkron = getAkronTodayIso(params.now);
  if (arrival < todayAkron) {
    return { ok: false, status: 400, code: 'past_checkin_date', error: 'Check-in date cannot be in the past.' };
  }

  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights < MIN_NIGHTS) {
    return { ok: false, status: 400, code: 'invalid_dates', error: 'Check-out date must be after check-in date.' };
  }
  if (nights > MAX_NIGHTS) {
    return { ok: false, status: 400, code: 'invalid_nights', error: `Stay length must be between ${MIN_NIGHTS} and ${MAX_NIGHTS} nights.` };
  }

  const rawGuests = params.guests === '' || params.guests === null || params.guests === undefined ? NaN : Number(params.guests);
  if (!Number.isInteger(rawGuests) || rawGuests < MIN_GUESTS || rawGuests > MAX_GUESTS) {
    return { ok: false, status: 400, code: 'invalid_guests', error: `Guest count must be between ${MIN_GUESTS} and ${MAX_GUESTS}.` };
  }

  return {
    ok: true,
    propertyId,
    roomTypeId: mapping.roomTypeId,
    propertyName: mapping.name,
    arrival,
    departure,
    nights,
    guests: rawGuests
  };
}

function toCentsStrict(val: unknown): number | null {
  if (typeof val !== 'number' && typeof val !== 'string') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

export interface LodgifyStayPriceOk {
  ok: true;
  source: 'lodgify';
  propertyId: string;
  roomTypeId: number;
  arrival: string;
  departure: string;
  nights: number;
  guests: number;
  currency: 'USD';
  roomRateCents: number;
  discountCents: number;
  discountName: string | null;
  feesCents: number;
  taxCents: number;
  lodgingSubtotalCents: number;
  stayTotalCents: number;
  effectiveNightlyCents: number;
}

export interface LodgifyStayPriceErr {
  ok: false;
  status: number;
  code: string;
  error: string;
  detail?: string;
}

function unavailable(detail: string): LodgifyStayPriceErr {
  const safeCode = safeDbErrorCode(detail);
  safeLog('error', { op: 'stay_price', status: 503, code: safeCode });
  return {
    ok: false,
    status: 503,
    code: 'price_unavailable',
    error: PRICE_UNAVAILABLE_MESSAGE,
    detail: safeCode
  };
}

export async function fetchLodgifyStayPrice(params: {
  propertyId: unknown;
  arrival: unknown;
  departure: unknown;
  guests: unknown;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: Date;
}): Promise<LodgifyStayPriceOk | LodgifyStayPriceErr> {
  const valid = validateStayParams({
    propertyId: params.propertyId,
    arrival: params.arrival,
    departure: params.departure,
    guests: params.guests,
    now: params.now
  });
  if (!valid.ok) return valid;

  const apiKey = String(params.apiKey || '').trim();
  if (!apiKey) return unavailable('LODGIFY_API_KEY is missing');

  const fetchFn = params.fetchImpl || fetch;
  const timeoutMs = Number.isFinite(Number(params.timeoutMs)) && Number(params.timeoutMs) > 0
    ? Number(params.timeoutMs)
    : QUOTE_TIMEOUT_MS;

  const url =
    `https://api.lodgify.com/v2/quote/${valid.propertyId}` +
    `?arrival=${encodeURIComponent(valid.arrival)}` +
    `&departure=${encodeURIComponent(valid.departure)}` +
    `&roomTypes[0].Id=${valid.roomTypeId}` +
    `&roomTypes[0].People=${valid.guests}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let raw: unknown;
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { 'X-ApiKey': apiKey, Accept: 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) {
      return unavailable(safeDbErrorCode('lodgify_quote', res.status));
    }
    raw = await res.json().catch(() => null);
  } catch {
    return unavailable('lodgify_quote_exception');
  } finally {
    clearTimeout(timeoutId);
  }

  if (!Array.isArray(raw) || raw.length !== 1 || !raw[0] || typeof raw[0] !== 'object') {
    return unavailable('Lodgify quote response must be a 1-item array');
  }

  const item = raw[0] as Record<string, unknown>;
  const currency = String(item.currency_code ?? item.currency ?? '').trim().toUpperCase();
  if (currency !== 'USD') {
    return unavailable(`Unexpected currency "${currency || 'missing'}"`);
  }

  const respPropertyId = item.property_id != null ? String(item.property_id).trim() : '';
  if (respPropertyId !== valid.propertyId) {
    return unavailable(`Property mismatch: expected ${valid.propertyId}, got ${respPropertyId || 'missing'}`);
  }

  const respArrival = String(item.date_arrival ?? item.arrival ?? '').trim().slice(0, 10);
  const respDeparture = String(item.date_departure ?? item.departure ?? '').trim().slice(0, 10);
  if (respArrival !== valid.arrival || respDeparture !== valid.departure) {
    return unavailable(`Date mismatch: expected ${valid.arrival}..${valid.departure}, got ${respArrival || 'missing'}..${respDeparture || 'missing'}`);
  }

  const stayTotalCents = toCentsStrict(item.amount_gross);
  if (stayTotalCents === null || stayTotalCents <= 0) {
    return unavailable('Missing or non-positive amount_gross');
  }

  const roomTypes = Array.isArray(item.room_types) ? item.room_types : [];
  if (roomTypes.length !== 1 || !roomTypes[0] || typeof roomTypes[0] !== 'object') {
    return unavailable('Missing room_types[0] breakdown');
  }
  const rt = roomTypes[0] as Record<string, unknown>;
  const rawRoomTypeId = rt.room_type_id ?? rt.id;
  if (rawRoomTypeId == null || rawRoomTypeId === '' || !Number.isInteger(Number(rawRoomTypeId)) || Number(rawRoomTypeId) !== valid.roomTypeId) {
    return unavailable('room_type_id_mismatch');
  }
  const rawPeople = rt.people;
  if (rawPeople == null || rawPeople === '' || !Number.isInteger(Number(rawPeople)) || Number(rawPeople) !== valid.guests) {
    return unavailable('quote_people_mismatch');
  }

  const priceTypes = Array.isArray(rt.price_types) ? rt.price_types : [];
  if (priceTypes.length === 0) {
    return unavailable('Missing price_types breakdown');
  }

  let roomRateCents = 0;
  let discountCents = 0;
  let discountName: string | null = null;
  let feesCents = 0;
  let taxCents = 0;

  for (const ptRaw of priceTypes) {
    if (!ptRaw || typeof ptRaw !== 'object') return unavailable('Malformed price_types entry');
    const pt = ptRaw as Record<string, unknown>;
    const pType = Number(pt.type);
    const subCents = toCentsStrict(pt.subtotal);
    if (subCents === null) return unavailable(`Invalid subtotal for price type ${String(pt.type)}`);

    if (pType === 0) {
      roomRateCents += subCents;
    } else if (pType === 1) {
      if (subCents > 0) return unavailable(`Promotion price type 1 must not be positive (${subCents})`);
      discountCents += subCents;
      if (!discountName && subCents < 0) {
        const prices = Array.isArray(pt.prices) ? pt.prices : [];
        const firstDesc = prices[0] && typeof prices[0] === 'object'
          ? String((prices[0] as Record<string, unknown>).description || '').trim()
          : '';
        const ptDesc = String(pt.description || '').trim();
        discountName = firstDesc || ptDesc || 'Discount';
      }
    } else if (pType === 2) {
      if (subCents < 0) return unavailable(`Fee price type 2 must not be negative (${subCents})`);
      feesCents += subCents;
    } else if (pType === 4) {
      if (subCents < 0) return unavailable(`Tax price type 4 must not be negative (${subCents})`);
      taxCents += subCents;
    } else if (subCents !== 0) {
      return unavailable(`Unsupported non-zero price type ${String(pt.type)} (${subCents})`);
    }
  }

  if (roomRateCents <= 0) {
    return unavailable('non_positive_room_rate');
  }

  const lodgingSubtotalCents = roomRateCents + discountCents;
  if (lodgingSubtotalCents <= 0) {
    return unavailable('non_positive_lodging_subtotal');
  }

  const effectiveNightlyCents = Math.round(roomRateCents / valid.nights);
  if (!Number.isInteger(effectiveNightlyCents) || effectiveNightlyCents <= 0) {
    return unavailable('non_positive_nightly_rate');
  }

  const partsSumCents = roomRateCents + discountCents + feesCents + taxCents;
  if (Math.abs(partsSumCents - stayTotalCents) > 1) {
    return unavailable(`Quote parts (${partsSumCents}c) do not match amount_gross (${stayTotalCents}c)`);
  }

  return {
    ok: true,
    source: 'lodgify',
    propertyId: valid.propertyId,
    roomTypeId: valid.roomTypeId,
    arrival: valid.arrival,
    departure: valid.departure,
    nights: valid.nights,
    guests: valid.guests,
    currency: 'USD',
    roomRateCents,
    discountCents,
    discountName,
    feesCents,
    taxCents,
    lodgingSubtotalCents,
    stayTotalCents,
    effectiveNightlyCents
  };
}

export interface LocalOverlapCheckResult {
  ok: boolean;
  available: boolean;
  degraded?: boolean;
  status: number;
  conflictRef?: string | null;
}

/**
 * Half-open date overlap check against local ovr_bookings rows in paid or processing state.
 * Checkout day may equal the next guest's check-in day (arrival < departure AND departure > arrival).
 */
export async function checkLocalBookingOverlap(opts: {
  supabaseUrl: string;
  dbHeaders: Record<string, string>;
  propertyId: string;
  arrival: string;
  departure: string;
  excludePaymentIntentId?: string | null;
  excludePaypalOrderId?: string | null;
  fetchImpl: typeof fetch;
}): Promise<LocalOverlapCheckResult> {
  const { supabaseUrl, dbHeaders, propertyId, arrival, departure, excludePaymentIntentId, excludePaypalOrderId, fetchImpl } = opts;
  if (!supabaseUrl || !propertyId || !arrival || !departure) {
    return { ok: false, available: false, degraded: true, status: 503 };
  }
  try {
    const res = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_bookings?property_id=eq.${encodeURIComponent(propertyId)}&payment_status=in.(paid,processing)&arrival=lt.${encodeURIComponent(departure)}&departure=gt.${encodeURIComponent(arrival)}&select=id,booking_ref,arrival,departure,payment_status,stripe_payment_intent_id,paypal_order_id&limit=10`,
      { headers: dbHeaders }
    );
    if (!res.ok) {
      return { ok: false, available: false, degraded: true, status: 503 };
    }
    const rows = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (!Array.isArray(rows)) {
      return { ok: false, available: false, degraded: true, status: 503 };
    }
    const conflict = rows.find((r) => {
      if (excludePaymentIntentId && String(r.stripe_payment_intent_id || '') === excludePaymentIntentId) return false;
      if (excludePaypalOrderId && String(r.paypal_order_id || '') === excludePaypalOrderId) return false;
      return true;
    });
    if (conflict) {
      return { ok: true, available: false, status: 409, conflictRef: conflict.booking_ref ? String(conflict.booking_ref) : null };
    }
    return { ok: true, available: true, status: 200 };
  } catch {
    return { ok: false, available: false, degraded: true, status: 503 };
  }
}
