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

export interface AvailabilityResult {
  available: boolean;
  reason?: string;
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
    console.warn('[lodgify] LODGIFY_API_KEY missing; skipping live availability guard');
    return { available: true, degraded: true, checkedRange: { start: arrival, end: lastNight } };
  }
  const url = `https://api.lodgify.com/v2/availability/${mapping.propertyId}?start=${encodeURIComponent(arrival)}&end=${encodeURIComponent(lastNight)}&includeDetails=false`;
  try {
    const res = await fetch(url, { method: 'GET', headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' } });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[lodgify] availability HTTP ${res.status} for ${propertyId}: ${errText.slice(0, 200)}`);
      return { available: true, degraded: true, checkedRange: { start: arrival, end: lastNight } };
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
            reason: 'Selected dates are no longer available on the live property calendar. Please pick different dates.',
            checkedRange: { start: arrival, end: lastNight }
          };
        }
      }
    }
    return { available: true, checkedRange: { start: arrival, end: lastNight } };
  } catch (err) {
    console.warn('[lodgify] availability check exception:', err instanceof Error ? err.message : String(err));
    return { available: true, degraded: true, checkedRange: { start: arrival, end: lastNight } };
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
  apiKey: string;
}

export interface CreateLodgifyBookingResult {
  ok: boolean;
  lodgifyBookingId?: string;
  bookedConfirmed?: boolean;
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

  const guestsCount = Math.max(1, Math.min(20, Math.round(Number(params.guests) || 1)));
  const guestPayload: Record<string, string> = {
    name: (params.guestName || 'Direct Booking Guest').trim().slice(0, 120),
    email: (params.guestEmail || '').trim().slice(0, 160)
  };
  const cleanPhone = (params.guestPhone || '').trim().slice(0, 40);
  if (cleanPhone) guestPayload.phone = cleanPhone;

  const payload = {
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
    notes: `Paid direct booking via vacationrentals.oilgaterealty.com (${params.paymentSource || 'Stripe'}${params.bookingRef ? `, Ref: ${params.bookingRef}` : ''})`
  };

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
    try {
      const bookRes = await fetch(`https://api.lodgify.com/v1/reservation/booking/${encodeURIComponent(lodgifyBookingId)}/book`, {
        method: 'PUT',
        headers: { 'X-ApiKey': params.apiKey, 'Accept': 'application/json' }
      });
      bookedConfirmed = bookRes.ok || bookRes.status === 204;
    } catch (bookEx) {
      console.warn('[lodgify] /book confirm exception:', bookEx instanceof Error ? bookEx.message : String(bookEx));
    }
    return { ok: true, lodgifyBookingId, bookedConfirmed };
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
  lodgify_booking_id?: string | null;
  lodgify_reservation_id?: string | null;
  lodgify_sync_status?: string | null;
}

export interface SyncBookingResult {
  action: 'synced' | 'skipped_already_synced' | 'skipped_deposit_only' | 'failed';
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
  if (booking.lodgify_booking_id && String(booking.lodgify_booking_id).trim()) {
    return { action: 'skipped_already_synced', lodgifyBookingId: String(booking.lodgify_booking_id).trim() };
  }
  const nowIso = new Date().toISOString();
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
    apiKey
  });
  if (result.ok && result.lodgifyBookingId) {
    await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
      method: 'PATCH',
      headers: dbHeaders,
      body: JSON.stringify({
        lodgify_booking_id: result.lodgifyBookingId,
        lodgify_reservation_id: booking.lodgify_reservation_id || result.lodgifyBookingId,
        lodgify_sync_status: 'synced',
        lodgify_sync_error: null,
        lodgify_synced_at: nowIso,
        updated_at: nowIso
      })
    }).catch((e) => console.warn('[lodgify] failed to persist synced status:', e));
    return { action: 'synced', lodgifyBookingId: result.lodgifyBookingId };
  }
  const errMsg = (result.error || 'Unknown Lodgify booking sync error').slice(0, 500);
  console.error(`[lodgify] sync failed for booking ${booking.id}: ${errMsg}`);
  await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
    method: 'PATCH',
    headers: dbHeaders,
    body: JSON.stringify({ lodgify_sync_status: 'failed', lodgify_sync_error: errMsg, updated_at: nowIso })
  }).catch((e) => console.warn('[lodgify] failed to persist failed status:', e));
  return { action: 'failed', error: errMsg };
}