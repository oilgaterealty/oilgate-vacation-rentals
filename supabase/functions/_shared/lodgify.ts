// Shared Lodgify v1/v2 availability guard & idempotent booking push-back helper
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
  apiKey: string
): Promise<AvailabilityResult> {
  const mapping = LODGIFY_ROOM_TYPES[String(propertyId)];
  if (!mapping) return { available: false, reason: 'Unsupported property ID for calendar verification.' };
  const lastNight = addDaysIso(departure, -1);
  if (!arrival || !lastNight || lastNight < arrival) {
    return { available: false, reason: 'Invalid check-in or check-out date range.' };
  }
  if (!apiKey) {
    console.error('[lodgify] LODGIFY_API_KEY missing; failing CLOSED on live availability check');
    return {
      available: false,
      degraded: true,
      error: 'LODGIFY_API_KEY is missing',
      reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
      checkedRange: { start: arrival, end: lastNight }
    };
  }
  const url = `https://api.lodgify.com/v2/availability/${mapping.propertyId}?start=${encodeURIComponent(arrival)}&end=${encodeURIComponent(lastNight)}&includeDetails=false`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AVAILABILITY_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.error(`[lodgify] availability HTTP ${res.status} for ${propertyId}: ${errText.slice(0, 200)}`);
      return {
        available: false,
        degraded: true,
        error: `Lodgify availability HTTP ${res.status}`,
        reason: 'Live calendar verification is temporarily unavailable. Please try again shortly.',
        checkedRange: { start: arrival, end: lastNight }
      };
    }
    const raw = await res.json().catch(() => null);
    const items = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    for (const item of items) {
      const periods = Array.isArray(item?.periods) ? item.periods : [];
      for (const period of periods) {
        const pStart = String(period?.start || '').slice(0, 10);
        const pEnd = String(period?.end || '').slice(0, 10);
        if (!pStart || !pEnd || pEnd < arrival || pStart > lastNight) continue;
        const availCount = Number(period?.available ?? 0);
        if (availCount < 1 || period?.closed_period != null) {
          return {
            available: false,
            degraded: false,
            reason: 'Selected dates are no longer available on the live property calendar. Please pick different dates.',
            checkedRange: { start: arrival, end: lastNight }
          };
        }
      }
    }
    return { available: true, degraded: false, checkedRange: { start: arrival, end: lastNight } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[lodgify] availability check exception (failing CLOSED):', msg);
    return {
      available: false,
      degraded: true,
      error: `Lodgify availability error: ${msg}`,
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

export async function createLodgifyBooking(params: CreateLodgifyBookingParams): Promise<CreateLodgifyBookingResult> {
  const mapping = LODGIFY_ROOM_TYPES[String(params.propertyId)];
  if (!mapping) return { ok: false, error: `Unknown property_id ${params.propertyId}` };
  if (!params.apiKey) return { ok: false, error: 'LODGIFY_API_KEY is not configured in Supabase secrets.' };

  const cleanEmail = normalizeGuestEmail(params.guestEmail);
  if (!isValidGuestEmail(cleanEmail)) {
    return { ok: false, error: `Refused Lodgify sync: invalid or placeholder guest email "${cleanEmail || '(empty)'}".` };
  }

  const normalizedName = normalizeGuestName(params.guestName) || 'Direct Booking Guest';
  const cleanPhone = cleanGuestPhone(params.guestPhone);
  const guestsCount = Math.max(1, Math.min(20, Math.round(Number(params.guests) || 1)));
  const totalCents = Math.max(0, Math.round(Number(params.totalAmountCents ?? 0)));
  const depositCents = Math.max(0, Math.round(Number(params.depositAmountCents ?? 0)));
  const stayOnlyCents = Math.max(0, totalCents - depositCents);
  const totalAmount = stayOnlyCents > 0 ? Number((stayOnlyCents / 100).toFixed(2)) : undefined;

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
    const createRes = await fetch('https://api.lodgify.com/v1/reservation/booking', {
      method: 'POST',
      headers: { 'X-ApiKey': params.apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    });
    const rawText = await createRes.text().catch(() => '');
    if (!createRes.ok) {
      return { ok: false, error: `Lodgify create booking HTTP ${createRes.status}: ${rawText.slice(0, 350)}` };
    }
    const lodgifyBookingId = extractLodgifyId(rawText);
    if (!lodgifyBookingId) {
      return { ok: false, error: `Lodgify create booking HTTP ${createRes.status} without booking ID: ${rawText.slice(0, 200)}` };
    }
    let bookedConfirmed = false;
    let bookError: string | undefined;
    try {
      const bookRes = await fetch(`https://api.lodgify.com/v1/reservation/booking/${encodeURIComponent(lodgifyBookingId)}/book`, {
        method: 'PUT',
        headers: { 'X-ApiKey': params.apiKey, 'Accept': 'application/json' }
      });
      if (bookRes.ok || bookRes.status === 204) {
        bookedConfirmed = true;
      } else {
        const bookBody = await bookRes.text().catch(() => '');
        bookError = `PUT /book HTTP ${bookRes.status}: ${bookBody.slice(0, 300)}`;
        console.error(`[lodgify] /book confirm failed for ${lodgifyBookingId}: ${bookError}`);
      }
    } catch (bookEx) {
      bookError = `PUT /book exception: ${bookEx instanceof Error ? bookEx.message : String(bookEx)}`;
      console.error(`[lodgify] /book confirm exception for ${lodgifyBookingId}: ${bookError}`);
    }
    return { ok: true, lodgifyBookingId, bookedConfirmed, ...(bookError ? { bookError } : {}) };
  } catch (err) {
    return { ok: false, error: `Lodgify request failed: ${err instanceof Error ? err.message : String(err)}` };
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
  action: 'synced' | 'partial' | 'skipped_already_synced' | 'skipped_deposit_only' | 'failed';
  lodgifyBookingId?: string;
  error?: string;
}

export async function syncPaidBookingToLodgify(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  booking: OvrBookingRow,
  paymentSource: string,
  apiKey: string
): Promise<SyncBookingResult> {
  const mode = String(booking.checkout_mode || '').trim();
  if (mode !== 'stay_with_deposit' && mode !== 'stay_only') {
    return { action: 'skipped_deposit_only' };
  }
  const existingLodgifyId = String(booking.lodgify_booking_id || '').trim();
  if (existingLodgifyId && booking.lodgify_sync_status === 'synced') {
    return { action: 'skipped_already_synced', lodgifyBookingId: existingLodgifyId };
  }
  const nowIso = new Date().toISOString();
  if (existingLodgifyId && booking.lodgify_sync_status === 'partial') {
    if (!apiKey) {
      const errMsg = 'LODGIFY_API_KEY is not configured in Supabase secrets.';
      return { action: 'failed', lodgifyBookingId: existingLodgifyId, error: errMsg };
    }
    let bookedConfirmed = false;
    let bookError: string | undefined;
    try {
      const bookRes = await fetch(`https://api.lodgify.com/v1/reservation/booking/${encodeURIComponent(existingLodgifyId)}/book`, {
        method: 'PUT',
        headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' }
      });
      if (bookRes.ok || bookRes.status === 204) {
        bookedConfirmed = true;
      } else {
        const bookBody = await bookRes.text().catch(() => '');
        bookError = `PUT /book HTTP ${bookRes.status}: ${bookBody.slice(0, 300)}`;
        console.error(`[lodgify] /book retry confirm failed for ${existingLodgifyId}: ${bookError}`);
      }
    } catch (bookEx) {
      bookError = `PUT /book exception: ${bookEx instanceof Error ? bookEx.message : String(bookEx)}`;
      console.error(`[lodgify] /book retry confirm exception for ${existingLodgifyId}: ${bookError}`);
    }
    const syncStatus = bookedConfirmed ? 'synced' : 'partial';
    const syncError = bookedConfirmed ? null : (bookError || 'PUT /book did not confirm booking status').slice(0, 500);
    const patchRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        lodgify_booking_id: existingLodgifyId,
        lodgify_reservation_id: booking.lodgify_reservation_id || existingLodgifyId,
        lodgify_sync_status: syncStatus,
        lodgify_sync_error: syncError,
        lodgify_synced_at: bookedConfirmed ? nowIso : null,
        updated_at: nowIso
      })
    }).catch((e) => {
      console.error('[lodgify] failed to persist partial retry status:', e);
      return null;
    });
    if (!patchRes || !patchRes.ok) {
      console.error(`[lodgify] failed to persist ${syncStatus} status HTTP ${patchRes?.status}`);
    }
    return {
      action: syncStatus,
      lodgifyBookingId: existingLodgifyId,
      ...(syncError ? { error: syncError } : {})
    };
  }
  const paymentRef = booking.stripe_payment_intent_id || booking.paypal_order_id || null;
  const result = await createLodgifyBooking({
    propertyId: booking.property_id,
    arrival: String(booking.arrival).slice(0, 10),
    departure: String(booking.departure).slice(0, 10),
    guests: Number(booking.guests) || 1,
    guestName: booking.guest_name,
    guestEmail: booking.guest_email,
    guestPhone: booking.guest_phone,
    bookingRef: booking.booking_ref,
    paymentSource,
    paymentRef,
    totalAmountCents: booking.total_cents ?? null,
    depositAmountCents: booking.deposit_cents ?? booking.deposit_amount_cents ?? null,
    apiKey
  });
  if (result.ok && result.lodgifyBookingId) {
    const syncStatus = result.bookedConfirmed ? 'synced' : 'partial';
    const syncError = result.bookedConfirmed ? null : (result.bookError || 'PUT /book did not confirm booking status').slice(0, 500);
    const patchRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        lodgify_booking_id: result.lodgifyBookingId,
        lodgify_reservation_id: booking.lodgify_reservation_id || result.lodgifyBookingId,
        lodgify_sync_status: syncStatus,
        lodgify_sync_error: syncError,
        lodgify_synced_at: result.bookedConfirmed ? nowIso : null,
        updated_at: nowIso
      })
    }).catch((e) => {
      console.error('[lodgify] failed to persist sync status:', e);
      return null;
    });
    if (!patchRes || !patchRes.ok) {
      console.error(`[lodgify] failed to persist ${syncStatus} status HTTP ${patchRes?.status}`);
    }
    return {
      action: syncStatus,
      lodgifyBookingId: result.lodgifyBookingId,
      ...(syncError ? { error: syncError } : {})
    };
  }
  const errMsg = (result.error || 'Unknown Lodgify booking sync error').slice(0, 500);
  console.error(`[lodgify] sync failed for booking ${booking.id}: ${errMsg}`);
  await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
    method: 'PATCH',
    headers: dbHeaders,
    body: JSON.stringify({ lodgify_sync_status: 'failed', lodgify_sync_error: errMsg, updated_at: nowIso })
  }).catch((e) => console.error('[lodgify] failed to persist failed status:', e));
  return { action: 'failed', error: errMsg };
}
