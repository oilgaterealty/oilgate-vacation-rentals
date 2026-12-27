// Shared Lodgify v1/v2 availability guard & idempotent booking push-back helper
import { safeDbErrorCode, safeLog } from './safe-error.ts';
import { isStaleOp, readOp, transitionOp, tryClaimOp } from './op-journal.ts';
export interface LodgifyRoomMapping {
  propertyId: number;
  roomTypeId: number;
  name: string;
}

// Verified live against GET https://api.lodgify.com/v2/properties/{id} on 2026-12-18
export const LODGIFY_ROOM_TYPES: Record<string, LodgifyRoomMapping> = {
  '603326': { propertyId: 603326, roomTypeId: 670117, name: 'Unit 1 at Oilgate at Oakdale' },
  '603323': { propertyId: 603323, roomTypeId: 670114, name: 'Unit 2 at Oilgate at Oakdale' },
  '728474': { propertyId: 728474, roomTypeId: 795590, name: 'Oilgate at Parkgate' }
};

export function normalizeGuestName(raw: unknown): string {
  const collapsed = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!collapsed) return '';
  return collapsed
    .split(' ')
    .map((token) => {
      const isAllLower = token === token.toLowerCase() && /[a-z]/.test(token);
      const isAllUpper = token === token.toUpperCase() && /[A-Z]/.test(token);
      if (!isAllLower && !isAllUpper) return token;
      return token.replace(/([A-Za-z]+)/g, (part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
    })
    .join(' ')
    .slice(0, 120);
}

export function normalizeGuestEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase().slice(0, 160);
}

export function isValidGuestEmail(email: string): boolean {
  if (!email) return false;
  if (email === 'pending@example.invalid' || email.endsWith('.invalid')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export function cleanGuestPhone(raw: unknown): string | null {
  const s = String(raw ?? '').trim().replace(/[^\d+\-() ]+/g, '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 40) : null;
}

export interface AvailabilityResult {
  available: boolean;
  reason?: string;
  error?: string;
  degraded?: boolean;
  checkedRange?: { start: string; end: string };
}

function addDaysIso(isoDate: string, deltaDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

const AVAILABILITY_TIMEOUT_MS = 8000;

export async function checkLodgifyAvailability(
  propertyId: string,
  arrival: string,
  departure: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<AvailabilityResult> {
  const mapping = LODGIFY_ROOM_TYPES[String(propertyId)];
  if (!mapping) return { available: false, reason: 'Unsupported property ID for calendar verification.' };
  const lastNight = addDaysIso(departure, -1);
  if (!arrival || !lastNight || lastNight < arrival) {
    return { available: false, reason: 'Invalid check-in or check-out date range.' };
  }
  if (!apiKey) {
    safeLog('error', { op: 'lodgify_availability', code: 'lodgify_api_key_missing' });
    return {
      available: false,
      degraded: true,
      error: 'lodgify_api_key_missing',
      reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
      checkedRange: { start: arrival, end: lastNight }
    };
  }
  const url = `https://api.lodgify.com/v2/availability/${mapping.propertyId}?start=${encodeURIComponent(arrival)}&end=${encodeURIComponent(lastNight)}&includeDetails=false`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AVAILABILITY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) {
      safeLog('error', { op: 'lodgify_availability', status: res.status, code: 'lodgify_availability_http_error', id: String(propertyId) });
      return {
        available: false,
        degraded: true,
        error: safeDbErrorCode('lodgify_availability', res.status),
        reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
        checkedRange: { start: arrival, end: lastNight }
      };
    }
    const raw = await res.json().catch(() => null);
    if (!Array.isArray(raw) || raw.length === 0) {
      safeLog('error', { op: 'lodgify_availability', status: 503, code: 'lodgify_availability_empty_or_invalid', id: String(propertyId) });
      return {
        available: false,
        degraded: true,
        error: 'lodgify_availability_empty_or_invalid',
        reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
        checkedRange: { start: arrival, end: lastNight }
      };
    }

    const matchingItems = raw.filter((item) => item && typeof item === 'object' && String((item as Record<string, unknown>).property_id ?? '').trim() === String(mapping.propertyId));
    if (matchingItems.length === 0) {
      safeLog('error', { op: 'lodgify_availability', status: 503, code: 'lodgify_availability_property_mismatch', id: String(propertyId) });
      return {
        available: false,
        degraded: true,
        error: 'lodgify_availability_property_mismatch',
        reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
        checkedRange: { start: arrival, end: lastNight }
      };
    }

    // Build exact set of every occupied night [arrival, lastNight] inclusive.
    const requiredNights: string[] = [];
    let cursor = arrival;
    for (let guard = 0; guard < 3660 && cursor && cursor <= lastNight; guard += 1) {
      requiredNights.push(cursor);
      const next = addDaysIso(cursor, 1);
      if (!next || next <= cursor) break;
      cursor = next;
    }
    if (requiredNights.length === 0) {
      return { available: false, degraded: true, error: 'lodgify_availability_bad_range', reason: 'Invalid check-in or check-out date range.', checkedRange: { start: arrival, end: lastNight } };
    }

    const coveredPositive = new Set<string>();
    for (const item of matchingItems) {
      const periods = Array.isArray((item as Record<string, unknown>).periods)
        ? ((item as Record<string, unknown>).periods as Array<Record<string, unknown>>)
        : [];
      for (const period of periods) {
        if (!period || typeof period !== 'object') {
          return { available: false, degraded: true, error: 'lodgify_availability_malformed_period', reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.', checkedRange: { start: arrival, end: lastNight } };
        }
        const pStart = String(period.start || '').slice(0, 10);
        const pEnd = String(period.end || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(pStart) || !/^\d{4}-\d{2}-\d{2}$/.test(pEnd) || pEnd < pStart) {
          return { available: false, degraded: true, error: 'lodgify_availability_malformed_dates', reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.', checkedRange: { start: arrival, end: lastNight } };
        }
        if (pEnd < arrival || pStart > lastNight) continue;
        const rawAvail = period.available;
        const availCount = typeof rawAvail === 'number' ? rawAvail : (typeof rawAvail === 'string' && rawAvail.trim() !== '' ? Number(rawAvail) : NaN);
        if (!Number.isFinite(availCount) || !Number.isInteger(availCount)) {
          return { available: false, degraded: true, error: 'lodgify_availability_invalid_count', reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.', checkedRange: { start: arrival, end: lastNight } };
        }
        if (availCount <= 0 || period.closed_period != null) {
          return {
            available: false,
            degraded: false,
            reason: 'Selected dates are no longer available on the live property calendar. Please pick different dates.',
            checkedRange: { start: arrival, end: lastNight }
          };
        }
        for (const night of requiredNights) {
          if (night >= pStart && night <= pEnd) coveredPositive.add(night);
        }
      }
    }

    if (coveredPositive.size !== requiredNights.length) {
      safeLog('error', { op: 'lodgify_availability', status: 409, code: 'lodgify_availability_incomplete_coverage', id: String(propertyId) });
      return {
        available: false,
        degraded: false,
        error: 'lodgify_availability_incomplete_coverage',
        reason: 'Selected dates are not fully available on the live property calendar. Please pick different dates.',
        checkedRange: { start: arrival, end: lastNight }
      };
    }

    return { available: true, degraded: false, checkedRange: { start: arrival, end: lastNight } };
  } catch {
    safeLog('error', { op: 'lodgify_availability', status: 503, code: 'lodgify_availability_exception', id: String(propertyId) });
    return {
      available: false,
      degraded: true,
      error: 'lodgify_availability_exception',
      reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
      checkedRange: { start: arrival, end: lastNight }
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface CreateLodgifyBookingParams {
  propertyId: string;
  arrival: string;
  departure: string;
  guests: number;
  guestName: string;
  guestEmail: string;
  guestPhone?: string | null;
  bookingRef?: string | null;
  paymentSource?: string;
  paymentRef?: string | null;
  totalAmountCents?: number | null;
  depositAmountCents?: number | null;
  apiKey: string;
}

export interface CreateLodgifyBookingResult {
  ok: boolean;
  lodgifyBookingId?: string;
  bookedConfirmed?: boolean;
  bookError?: string;
  error?: string;
}

function extractLodgifyId(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'number' && Number.isFinite(parsed)) return String(parsed);
    if (typeof parsed === 'string' && /^\d+$/.test(parsed.trim())) return parsed.trim();
    if (parsed && typeof parsed === 'object') {
      const id = parsed.id ?? parsed.booking_id ?? parsed.reservation_id;
      if (id != null && String(id).trim()) return String(id).trim();
    }
  } catch { /* ignore */ }
  return null;
}

export async function createLodgifyBooking(
  params: CreateLodgifyBookingParams,
  fetchImpl: typeof fetch = fetch
): Promise<CreateLodgifyBookingResult> {
  const mapping = LODGIFY_ROOM_TYPES[String(params.propertyId)];
  if (!mapping) return { ok: false, error: 'lodgify_unknown_property' };
  if (!params.apiKey) return { ok: false, error: 'lodgify_api_key_missing' };

  const cleanEmail = normalizeGuestEmail(params.guestEmail);
  if (!isValidGuestEmail(cleanEmail)) {
    return { ok: false, error: 'lodgify_invalid_guest_email' };
  }

  const normalizedName = normalizeGuestName(params.guestName) || 'Direct Booking Guest';
  const cleanPhone = cleanGuestPhone(params.guestPhone);
  const guestsCount = Math.max(1, Math.min(20, Math.round(Number(params.guests) || 1)));
  const totalCents = Math.max(0, Math.round(Number(params.totalAmountCents ?? 0)));
  const depositCents = Math.max(0, Math.round(Number(params.depositAmountCents ?? 0)));
  const totalAmount = totalCents > 0 ? Number((totalCents / 100).toFixed(2)) : undefined;

  const guestPayload: Record<string, string> = {
    name: normalizedName,
    email: cleanEmail
  };
  if (cleanPhone) guestPayload.phone = cleanPhone;

  const breakdownParts = [
    `Paid in full via vacationrentals.oilgaterealty.com (${params.paymentSource || 'Stripe'})`
  ];
  if (params.bookingRef) breakdownParts.push(`Ref: ${params.bookingRef}`);
  if (params.paymentRef) breakdownParts.push(`Payment ID: ${params.paymentRef}`);
  if (totalCents > 0) breakdownParts.push(`Total Paid: $${(totalCents / 100).toFixed(2)}`);
  if (depositCents > 0) breakdownParts.push(`Incl. Refundable Deposit: $${(depositCents / 100).toFixed(2)}`);
  const noteText = breakdownParts.join(' | ');

  const payload: Record<string, unknown> = {
    property_id: mapping.propertyId,
    arrival: params.arrival,
    departure: params.departure,
    rooms: [{
      room_type_id: mapping.roomTypeId,
      people: guestsCount,
      guest_breakdown: { adults: guestsCount, children: 0, infants: 0, pets: 0 }
    }],
    guest: guestPayload,
    status: 'Booked',
    origin: 'Direct',
    source_text: 'Oilgate Direct',
    send_email: false,
    note: noteText,
    notes: noteText
  };
  if (totalAmount !== undefined) {
    payload.total_amount = totalAmount;
    payload.currency_code = 'USD';
  }

  try {
    const createRes = await fetchImpl('https://api.lodgify.com/v1/reservation/booking', {
      method: 'POST',
      headers: { 'X-ApiKey': params.apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    });
    const rawText = await createRes.text().catch(() => '');
    if (!createRes.ok) {
      const code = safeDbErrorCode('lodgify_create', createRes.status);
      safeLog('error', { op: 'lodgify_create', status: createRes.status, code, id: params.bookingRef });
      return { ok: false, error: code };
    }
    const lodgifyBookingId = extractLodgifyId(rawText);
    if (!lodgifyBookingId) {
      const code = safeDbErrorCode('lodgify_create_no_id', createRes.status);
      safeLog('error', { op: 'lodgify_create', status: createRes.status, code, id: params.bookingRef });
      return { ok: false, error: code };
    }
    let bookedConfirmed = false;
    let bookError: string | undefined;
    try {
      const bookRes = await fetchImpl(`https://api.lodgify.com/v1/reservation/booking/${encodeURIComponent(lodgifyBookingId)}/book`, {
        method: 'PUT',
        headers: { 'X-ApiKey': params.apiKey, 'Accept': 'application/json' }
      });
      if (bookRes.ok || bookRes.status === 204) {
        bookedConfirmed = true;
      } else {
        bookError = safeDbErrorCode('lodgify_confirm', bookRes.status);
        safeLog('error', { op: 'lodgify_confirm', status: bookRes.status, code: bookError, id: lodgifyBookingId });
      }
    } catch {
      bookError = 'lodgify_confirm_exception';
      safeLog('error', { op: 'lodgify_confirm', status: 503, code: bookError, id: lodgifyBookingId });
    }
    return { ok: true, lodgifyBookingId, bookedConfirmed, ...(bookError ? { bookError } : {}) };
  } catch {
    safeLog('error', { op: 'lodgify_create', status: 503, code: 'lodgify_create_exception', id: params.bookingRef });
    return { ok: false, error: 'lodgify_create_exception' };
  }
}

export interface OvrBookingRow {
  id: string;
  booking_ref?: string | null;
  property_id: string;
  checkout_mode: string;
  arrival: string;
  departure: string;
  guests: number;
  guest_name: string;
  guest_email: string;
  guest_phone?: string | null;
  total_cents?: number | null;
  deposit_cents?: number | null;
  deposit_amount_cents?: number | null;
  stripe_payment_intent_id?: string | null;
  paypal_order_id?: string | null;
  lodgify_booking_id?: string | null;
  lodgify_reservation_id?: string | null;
  lodgify_sync_status?: string | null;
}

export interface SyncBookingResult {
  action: 'synced' | 'partial' | 'skipped_already_synced' | 'skipped_deposit_only' | 'needs_review' | 'in_progress' | 'failed';
  lodgifyBookingId?: string;
  retryable?: boolean;
  error?: string;
}

export async function confirmLodgifyBooking(
  lodgifyBookingId: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string }> {
  try {
    const bookRes = await fetchImpl(`https://api.lodgify.com/v1/reservation/booking/${encodeURIComponent(lodgifyBookingId)}/book`, {
      method: 'PUT',
      headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' }
    });
    if (bookRes.ok || bookRes.status === 204) {
      return { ok: true };
    }
    const errCode = safeDbErrorCode('lodgify_confirm', bookRes.status);
    safeLog('error', { op: 'lodgify_confirm', status: bookRes.status, code: errCode, id: lodgifyBookingId });
    return { ok: false, error: errCode };
  } catch {
    safeLog('error', { op: 'lodgify_confirm', status: 503, code: 'lodgify_confirm_exception', id: lodgifyBookingId });
    return { ok: false, error: 'lodgify_confirm_exception' };
  }
}

export async function findLodgifyBookingByRef(
  propertyId: string,
  bookingRef: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ status: 'found'; lodgifyBookingId: string } | { status: 'not_found' } | { status: 'unavailable' }> {
  if (!apiKey || !bookingRef) return { status: 'unavailable' };
  try {
    for (let page = 1; page <= 5; page += 1) {
      const res = await fetchImpl(
        `https://api.lodgify.com/v1/reservation/booking?property_id=${encodeURIComponent(String(propertyId))}&page=${page}&size=50`,
        { method: 'GET', headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' } }
      );
      if (!res.ok) return { status: 'unavailable' };
      const data = await res.json().catch(() => null);
      if (!Array.isArray(data) && !Array.isArray(data?.items)) return { status: 'unavailable' };
      const items: Array<Record<string, unknown>> = Array.isArray(data)
        ? data
        : (Array.isArray(data?.items) ? data.items : []);
      for (const item of items) {
        const hay = JSON.stringify({
          note: item?.note,
          notes: item?.notes,
          source_text: item?.source_text,
          external_id: item?.external_id,
          id: item?.id
        });
        if (hay.includes(bookingRef) && item?.id != null) {
          return { status: 'found', lodgifyBookingId: String(item.id) };
        }
      }
      if (items.length < 50) {
        return { status: 'not_found' };
      }
    }
    // A full last page means the bounded lookup was inconclusive.
    return { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}

export async function syncPaidBookingToLodgify(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  booking: OvrBookingRow,
  paymentSource: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  opts: { nowMs?: number; staleAfterMs?: number; skipAvailabilityCheck?: boolean; getEnv?: (key: string) => string | undefined } = {}
): Promise<SyncBookingResult> {
  const mode = String(booking.checkout_mode || '').trim();
  if (mode !== 'stay_with_deposit' && mode !== 'stay_only') {
    return { action: 'skipped_deposit_only' };
  }
  const opKeyRef = String(booking.booking_ref || booking.id || '').trim();
  const opJournalKey = `op:lodgify:${opKeyRef}`;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const sb = { supabaseUrl, dbHeaders, fetchImpl };

  const patchBookingRow = async (fields: Record<string, unknown>): Promise<boolean> => {
    try {
      const res = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
        method: 'PATCH',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({ ...fields, updated_at: nowIso })
      });
      if (!res.ok) {
        safeLog('error', { op: 'lodgify_persist_status', status: res.status, code: 'db_unavailable', id: opKeyRef });
        return false;
      }
      const rows = (await res.json().catch(() => null)) as Array<Record<string, unknown>> | null;
      return Array.isArray(rows) && rows.length === 1;
    } catch {
      safeLog('error', { op: 'lodgify_persist_status', status: 503, code: 'db_exception', id: opKeyRef });
      return false;
    }
  };

  if (booking.lodgify_booking_id && String(booking.lodgify_booking_id).trim() && booking.lodgify_sync_status === 'synced') {
    return { action: 'skipped_already_synced', lodgifyBookingId: String(booking.lodgify_booking_id).trim() };
  }
  if (booking.lodgify_sync_status === 'needs_review') {
    return { action: 'needs_review', error: 'lodgify_needs_review' };
  }

  // Helper: confirm an already-created Lodgify ID and durably persist synced status.
  const finishConfirmWithSavedId = async (lodgifyBookingId: string): Promise<SyncBookingResult> => {
    const savedPartial = await patchBookingRow({
      lodgify_booking_id: lodgifyBookingId,
      lodgify_reservation_id: booking.lodgify_reservation_id || lodgifyBookingId,
      lodgify_sync_status: 'partial'
    });
    if (!savedPartial) {
      return { action: 'partial', lodgifyBookingId, retryable: true, error: 'db_save_id_failed' };
    }
    const conf = await confirmLodgifyBooking(lodgifyBookingId, apiKey, fetchImpl);
    if (!conf.ok) {
      const errCode = safeDbErrorCode(conf.error || 'lodgify_confirm_failed');
      await patchBookingRow({
        lodgify_booking_id: lodgifyBookingId,
        lodgify_reservation_id: booking.lodgify_reservation_id || lodgifyBookingId,
        lodgify_sync_status: 'partial',
        lodgify_sync_error: errCode
      });
      await transitionOp(sb, {
        key: opJournalKey,
        fromStates: ['op_lodgify:creating', 'op_lodgify:created', 'op_lodgify:reconciling'],
        toState: 'op_lodgify:created',
        summary: { booking_ref: opKeyRef, lodgify_booking_id: lodgifyBookingId, error_code: errCode },
        nowIso
      });
      return { action: 'partial', lodgifyBookingId, retryable: true, error: errCode };
    }
    const savedSynced = await patchBookingRow({
      lodgify_booking_id: lodgifyBookingId,
      lodgify_reservation_id: booking.lodgify_reservation_id || lodgifyBookingId,
      lodgify_sync_status: 'synced',
      lodgify_sync_error: null,
      lodgify_synced_at: nowIso
    });
    if (!savedSynced) {
      return { action: 'partial', lodgifyBookingId, retryable: true, error: 'db_save_synced_failed' };
    }
    await transitionOp(sb, {
      key: opJournalKey,
      fromStates: ['op_lodgify:creating', 'op_lodgify:created', 'op_lodgify:reconciling'],
      toState: 'op_lodgify:synced',
      summary: { booking_ref: opKeyRef, lodgify_booking_id: lodgifyBookingId },
      nowIso
    });
    return { action: 'synced', lodgifyBookingId };
  };

  // If booking row already has a saved ID (partial confirm recovery), confirm ONLY — never re-POST.
  if (booking.lodgify_booking_id && String(booking.lodgify_booking_id).trim()) {
    return finishConfirmWithSavedId(String(booking.lodgify_booking_id).trim());
  }

  // Atomically claim sync ownership in ovr_payment_events (zero schema changes).
  let claim = await tryClaimOp(sb, {
    key: opJournalKey,
    state: 'op_lodgify:checking',
    paymentIntentId: booking.stripe_payment_intent_id || booking.paypal_order_id || null,
    summary: { booking_ref: opKeyRef, property_id: String(booking.property_id) },
    nowIso
  });

  if (claim.error) {
    return { action: 'failed', retryable: true, error: 'op_journal_unavailable' };
  }

  // No POST can start until checking -> creating succeeds for this lease.
  const retryCheck = claim.row?.event_type === 'op_lodgify:checking' && claim.row.payload_summary?.reason_code === 'not_created';
  if (!claim.claimed && !retryCheck && claim.row?.event_type === 'op_lodgify:checking' && isStaleOp(claim.row, nowMs, opts.staleAfterMs)) {
    const lease = await transitionOp(sb, {
      key: opJournalKey, fromStates: ['op_lodgify:checking'], toState: 'op_lodgify:checking',
      extraFilters: { received_at: `eq.${encodeURIComponent(String(claim.row.received_at))}` },
      receivedAt: nowIso, summary: { ...claim.row.payload_summary, booking_ref: opKeyRef }, nowIso
    });
    if (!lease.ok) return { action: 'in_progress', retryable: true, error: 'lodgify_sync_in_progress' };
    claim = { ...claim, claimed: true, row: lease.row };
  }

  const maxCreates = 3;
  const previousCreates = Number(claim.row?.payload_summary?.seq ?? 0);
  if (!claim.claimed) {
    const existing = claim.row;
    const state = String(existing?.event_type || '');
    const savedId = existing?.payload_summary?.lodgify_booking_id
      ? String(existing.payload_summary.lodgify_booking_id)
      : '';
    if (state === 'op_lodgify:synced') {
      if (booking.lodgify_sync_status !== 'synced' && savedId) {
        await patchBookingRow({
          lodgify_booking_id: savedId,
          lodgify_reservation_id: booking.lodgify_reservation_id || savedId,
          lodgify_sync_status: 'synced',
          lodgify_sync_error: null,
          lodgify_synced_at: nowIso
        });
      }
      return { action: 'skipped_already_synced', ...(savedId ? { lodgifyBookingId: savedId } : {}) };
    }
    if (state === 'op_lodgify:needs_review') {
      const code = String(existing?.payload_summary?.error_code || 'lodgify_needs_review');
      if (booking.lodgify_sync_status !== 'needs_review') {
        await patchBookingRow({ lodgify_sync_status: 'needs_review', lodgify_sync_error: code });
      }
      return { action: 'needs_review', error: code };
    }
    if (state === 'op_lodgify:created' && savedId) {
      return finishConfirmWithSavedId(savedId);
    }
    if ((retryCheck || state === 'op_lodgify:creating' || state === 'op_lodgify:reconciling') && existing && isStaleOp(existing, nowMs, opts.staleAfterMs)) {
      const reconClaim = await transitionOp(sb, {
        key: opJournalKey,
        fromStates: [state],
        toState: 'op_lodgify:reconciling',
        receivedAt: nowIso,
        ...(existing.received_at ? { extraFilters: { received_at: `eq.${encodeURIComponent(String(existing.received_at))}` } } : {}),
        summary: { ...(existing.payload_summary || {}), booking_ref: opKeyRef },
        nowIso
      });
      if (!reconClaim.ok) {
        return { action: 'in_progress', retryable: true, error: 'lodgify_sync_in_progress' };
      }
      const lookup = await findLodgifyBookingByRef(String(booking.property_id), opKeyRef, apiKey, fetchImpl);
      if (lookup.status === 'found') {
        await transitionOp(sb, {
          key: opJournalKey,
          fromStates: ['op_lodgify:reconciling'],
          toState: 'op_lodgify:created',
          summary: { booking_ref: opKeyRef, lodgify_booking_id: lookup.lodgifyBookingId },
          nowIso
        });
        return finishConfirmWithSavedId(lookup.lodgifyBookingId);
      }
      if (lookup.status === 'unavailable') {
        return { action: 'failed', retryable: true, error: 'lodgify_lookup_unavailable' };
      }
      // Only a definite refusal permits a new POST. A missed lookup alone never does.
      if (existing.payload_summary?.reason_code === 'not_created' && previousCreates < maxCreates) {
        const retry = await transitionOp(sb, {
          key: opJournalKey, fromStates: ['op_lodgify:reconciling'], toState: 'op_lodgify:checking',
          extraFilters: { received_at: `eq.${encodeURIComponent(nowIso)}` },
          receivedAt: nowIso, summary: { ...existing.payload_summary, booking_ref: opKeyRef }, nowIso
        });
        if (!retry.ok) return { action: 'in_progress', retryable: true };
      } else {
        await patchBookingRow({
          lodgify_sync_status: 'needs_review',
          lodgify_sync_error: 'lodgify_create_uncertain'
        });
        await transitionOp(sb, {
          key: opJournalKey,
          fromStates: ['op_lodgify:reconciling'],
          toState: 'op_lodgify:needs_review',
          summary: { booking_ref: opKeyRef, error_code: 'lodgify_create_uncertain' },
          nowIso
        });
        return { action: 'needs_review', error: 'lodgify_create_uncertain' };
      }
    } else {
      // Active concurrent worker holds the lock.
      return { action: 'in_progress', retryable: true, error: 'lodgify_sync_in_progress' };
    }
  }

  // Re-check live availability right before creating (Finding 15 guard for paid bookings whose dates disappeared).
  if (!opts.skipAvailabilityCheck && apiKey) {
    const avail = await checkLodgifyAvailability(
      String(booking.property_id),
      String(booking.arrival).slice(0, 10),
      String(booking.departure).slice(0, 10),
      apiKey,
      fetchImpl
    );
    if (avail.degraded) return { action: 'failed', retryable: true, error: 'lodgify_availability_unavailable' };
    if (!avail.available) {
      safeLog('error', { op: 'lodgify_sync', status: 409, code: 'lodgify_dates_unavailable', id: opKeyRef });
      await patchBookingRow({
        lodgify_sync_status: 'needs_review',
        lodgify_sync_error: 'lodgify_dates_unavailable'
      });
      await transitionOp(sb, {
        key: opJournalKey,
        fromStates: ['op_lodgify:checking'],
        toState: 'op_lodgify:needs_review',
        summary: { booking_ref: opKeyRef, error_code: 'lodgify_dates_unavailable' },
        nowIso
      });
      // The hourly sweep remains the fallback. Only the booking reference leaves the app.
      const mailKey = opts.getEnv?.('RESEND_API_KEY');
      const owner = opts.getEnv?.('OVR_OWNER_EMAIL');
      if (mailKey && owner) {
        const sent = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST', signal: AbortSignal.timeout(5000),
          headers: {
            Authorization: `Bearer ${mailKey}`, 'Content-Type': 'application/json',
            'Idempotency-Key': `ovr-dates-${opKeyRef}`
          },
          body: JSON.stringify({
            from: opts.getEnv?.('OVR_FROM_EMAIL') || 'Oilgate Vacation Rentals <vacationrentals@oilgaterealty.com>',
            to: [owner], subject: 'Paid stay needs a date check',
            text: `Lodgify reports unavailable dates for paid booking ${opKeyRef}. Check the calendar and contact the guest. No stay refund was issued.`
          })
        }).catch(() => null);
        if (sent?.ok) {
          await tryClaimOp(sb, {
            key: `op:alert:${opKeyRef}:${nowIso.slice(0, 10)}`, state: 'op_alert:sent',
            summary: { reason_code: 'lodgify_dates_unavailable', booking_ref: opKeyRef }, nowIso
          });
        }
      }
      return { action: 'needs_review', error: 'lodgify_dates_unavailable' };
    }
  }

  // Create booking (without auto-retrying POST) and immediately record its returned ID.
  const paymentRef = booking.stripe_payment_intent_id || booking.paypal_order_id || null;
  const mapping = LODGIFY_ROOM_TYPES[String(booking.property_id)];
  if (!mapping || !apiKey) {
    const code = !mapping ? 'lodgify_unknown_property' : 'lodgify_api_key_missing';
    await patchBookingRow({ lodgify_sync_status: 'needs_review', lodgify_sync_error: code });
    await transitionOp(sb, {
      key: opJournalKey,
      fromStates: ['op_lodgify:checking'],
      toState: 'op_lodgify:needs_review',
      summary: { booking_ref: opKeyRef, error_code: code },
      nowIso
    });
    return { action: 'needs_review', error: code };
  }

  const cleanEmail = normalizeGuestEmail(booking.guest_email);
  if (!isValidGuestEmail(cleanEmail)) {
    const code = 'lodgify_invalid_guest_email';
    await patchBookingRow({ lodgify_sync_status: 'needs_review', lodgify_sync_error: code });
    await transitionOp(sb, {
      key: opJournalKey,
      fromStates: ['op_lodgify:checking'],
      toState: 'op_lodgify:needs_review',
      summary: { booking_ref: opKeyRef, error_code: code },
      nowIso
    });
    return { action: 'needs_review', error: code };
  }

  const normalizedName = normalizeGuestName(booking.guest_name) || 'Direct Booking Guest';
  const cleanPhone = cleanGuestPhone(booking.guest_phone);
  const guestsCount = Math.max(1, Math.min(20, Math.round(Number(booking.guests) || 1)));
  const totalCents = Math.max(0, Math.round(Number(booking.total_cents ?? 0)));
  const depositCents = Math.max(0, Math.round(Number(booking.deposit_cents ?? booking.deposit_amount_cents ?? 0)));
  const totalAmount = totalCents > 0 ? Number((totalCents / 100).toFixed(2)) : undefined;
  const noteParts = [
    booking.booking_ref ? `Ref: ${booking.booking_ref}` : null,
    paymentSource ? `Paid via ${paymentSource}` : null,
    paymentRef ? `Payment: ${paymentRef}` : null,
    depositCents > 0 ? `Includes refundable deposit: $${(depositCents / 100).toFixed(2)}` : null
  ].filter(Boolean);

  const noteText = noteParts.join(' | ');
  const payload = {
    guest: {
      name: normalizedName,
      email: cleanEmail,
      ...(cleanPhone ? { phone: cleanPhone } : {})
    },
    property_id: mapping.propertyId,
    arrival: String(booking.arrival).slice(0, 10),
    departure: String(booking.departure).slice(0, 10),
    rooms: [{ room_type_id: mapping.roomTypeId, people: guestsCount }],
    source: 'website',
    source_text: `Oilgate Direct${paymentSource ? ` - ${paymentSource}` : ''}`,
    status: 'Booked',
    origin: 'api',
    ...(totalAmount !== undefined ? { total: totalAmount, currency_code: 'USD' } : {}),
    note: noteText,
    notes: noteText
  };

  const sending = await transitionOp(sb, {
    key: opJournalKey, fromStates: ['op_lodgify:checking'], toState: 'op_lodgify:creating',
    extraFilters: { received_at: `eq.${encodeURIComponent(nowIso)}` },
    summary: { booking_ref: opKeyRef, property_id: String(booking.property_id), seq: previousCreates + 1 }, nowIso
  });
  if (!sending.ok) return { action: 'in_progress', retryable: true, error: 'lodgify_sync_in_progress' };
  let createdId: string | null = null;
  let createStatus = 503;
  try {
    const createRes = await fetchImpl('https://api.lodgify.com/v1/reservation/booking', {
      method: 'POST',
      headers: { 'X-ApiKey': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    });
    createStatus = createRes.status;
    const rawText = await createRes.text().catch(() => '');
    if (!createRes.ok) {
      const errCode = safeDbErrorCode('lodgify_create', createRes.status);
      safeLog('error', { op: 'lodgify_create', status: createRes.status, code: errCode, id: opKeyRef });
      // A generic 503 or timeout may have committed. Never infer refusal from an empty body.
      let notCreated = createRes.status === 429;
      if (createRes.status === 503) {
        try {
          const reply = JSON.parse(rawText);
          notCreated = reply?.created === false && !extractLodgifyId(rawText);
        } catch { /* ambiguous */ }
      }
      if (notCreated) {
        const exhausted = previousCreates + 1 >= maxCreates;
        const saved = await transitionOp(sb, {
          key: opJournalKey, fromStates: ['op_lodgify:creating'],
          toState: exhausted ? 'op_lodgify:needs_review' : 'op_lodgify:creating',
          extraFilters: { received_at: `eq.${encodeURIComponent(nowIso)}` },
          summary: { booking_ref: opKeyRef, seq: previousCreates + 1, reason_code: 'not_created',
            http_status: createRes.status, error_code: errCode }, nowIso
        });
        if (!saved.ok) return { action: 'failed', retryable: true, error: 'op_journal_unavailable' };
        if (exhausted) {
          await patchBookingRow({ lodgify_sync_status: 'needs_review', lodgify_sync_error: errCode });
          return { action: 'needs_review', error: errCode };
        }
      }
      if (createRes.status >= 400 && createRes.status < 500 && ![401, 408, 409, 429].includes(createRes.status)) {
        await patchBookingRow({ lodgify_sync_status: 'needs_review', lodgify_sync_error: errCode });
        await transitionOp(sb, {
          key: opJournalKey,
          fromStates: ['op_lodgify:creating'],
          toState: 'op_lodgify:needs_review',
          summary: { booking_ref: opKeyRef, error_code: errCode, http_status: createRes.status },
          nowIso
        });
        return { action: 'needs_review', error: errCode };
      }
      await patchBookingRow({ lodgify_sync_status: 'failed', lodgify_sync_error: errCode });
      return { action: 'failed', retryable: true, error: errCode };
    }
    createdId = extractLodgifyId(rawText);
    if (!createdId) {
      const errCode = safeDbErrorCode('lodgify_create_no_id', createStatus);
      safeLog('error', { op: 'lodgify_create', status: createStatus, code: errCode, id: opKeyRef });
      await patchBookingRow({ lodgify_sync_status: 'failed', lodgify_sync_error: errCode });
      return { action: 'failed', retryable: true, error: errCode };
    }
  } catch {
    safeLog('error', { op: 'lodgify_create', status: 503, code: 'lodgify_create_exception', id: opKeyRef });
    await patchBookingRow({ lodgify_sync_status: 'failed', lodgify_sync_error: 'lodgify_create_exception' });
    return { action: 'failed', retryable: true, error: 'lodgify_create_exception' };
  }

  // Persist created Lodgify ID IMMEDIATELY into op-journal before confirm/DB booking update!
  await transitionOp(sb, {
    key: opJournalKey,
    fromStates: ['op_lodgify:creating'],
    toState: 'op_lodgify:created',
    summary: { booking_ref: opKeyRef, lodgify_booking_id: createdId },
    nowIso
  });

  return finishConfirmWithSavedId(createdId);
}
