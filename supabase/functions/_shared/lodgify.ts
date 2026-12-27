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

export interface DepositPolicyTier {
  tier_code: string;
  min_nights: number;
  max_nights: number | null;
  deposit_cents: number;
  label: string;
  description: string;
  policy_summary?: string;
  release_window_days?: number;
  active?: boolean;
}

export interface DepositRule {
  tier: string;
  tierCode: string;
  label: string;
  description: string;
  minNights: number;
  maxNights: number | null;
  nights: number;
  source: 'db' | 'fallback' | 'explicit_override';
}

export const DEFAULT_TAX_RATE = 0.1225;
export const MAX_STAY_NIGHTS = 90;
export const AKRON_TIME_ZONE = 'America/New_York';

export const DEFAULT_DEPOSIT_POLICY_TIERS: DepositPolicyTier[] = [
  {
    tier_code: 'short_stay',
    min_nights: 1,
    max_nights: 6,
    deposit_cents: 10000,
    label: '1-6 nights',
    description: '$100 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5,
    active: true
  },
  {
    tier_code: 'weekly_stay',
    min_nights: 7,
    max_nights: 27,
    deposit_cents: 50000,
    label: '7-27 nights',
    description: '$500 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5,
    active: true
  },
  {
    tier_code: 'monthly_stay',
    min_nights: 28,
    max_nights: null,
    deposit_cents: 100000,
    label: '28+ nights',
    description: '$1,000 refundable security deposit',
    policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
    release_window_days: 5,
    active: true
  }
];

export function parseIsoDateUtc(val: unknown): number | null {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return null;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime();
}

export function getAkronTodayIso(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AKRON_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

export function isPastAkronDate(isoDate: string, now: Date = new Date()): boolean {
  if (parseIsoDateUtc(isoDate) === null) return false;
  return isoDate < getAkronTodayIso(now);
}

export function addDaysIso(isoDate: string, deltaDays: number): string | null {
  const ms = parseIsoDateUtc(String(isoDate || '').trim());
  if (ms === null) return null;
  const d = new Date(ms);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

export function enumerateNightDates(arrival: string, departure: string): string[] | null {
  const startMs = parseIsoDateUtc(arrival);
  const endMs = parseIsoDateUtc(departure);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  const nights = Math.round((endMs - startMs) / 86400000);
  if (nights < 1 || nights > MAX_STAY_NIGHTS) return null;
  const dates: string[] = [];
  for (let i = 0; i < nights; i++) {
    const dt = new Date(startMs + i * 86400000);
    dates.push(dt.toISOString().slice(0, 10));
  }
  return dates;
}

export function calculateTieredDepositCents(
  nights: number,
  tiers: DepositPolicyTier[] = DEFAULT_DEPOSIT_POLICY_TIERS,
  source: 'db' | 'fallback' = 'fallback'
): { depositAmountCents: number; depositRule: DepositRule } {
  const safeNights = Number.isInteger(nights) && nights >= 1 ? nights : 1;
  const activeTiers = (Array.isArray(tiers) && tiers.length > 0 ? tiers : DEFAULT_DEPOSIT_POLICY_TIERS)
    .slice()
    .sort((a, b) => a.min_nights - b.min_nights);
  const matched =
    activeTiers.find((t) => safeNights >= t.min_nights && (t.max_nights == null || safeNights <= t.max_nights)) ||
    activeTiers[activeTiers.length - 1] ||
    DEFAULT_DEPOSIT_POLICY_TIERS[0];
  return {
    depositAmountCents: matched.deposit_cents,
    depositRule: {
      tier: matched.tier_code,
      tierCode: matched.tier_code,
      label: matched.label,
      description: matched.description,
      minNights: matched.min_nights,
      maxNights: matched.max_nights,
      nights: safeNights,
      source
    }
  };
}

export function resolveStayDiscountPercent(nights: number): number {
  if (nights >= 28) return 48;
  if (nights >= 7) return 20;
  return 0;
}

export interface StayQuoteCalculation {
  nights: number;
  nightlyRatesCents: number[];
  nightlyRateCents: number;
  undiscountedSubtotalCents: number;
  discountPercent: number;
  discountCents: number;
  lodgingSubtotalCents: number;
  cleaningFeeCents: number;
  taxRate: number;
  estimatedTaxCents: number;
  stayTotalCents: number;
  depositAmountCents: number;
  depositRule: DepositRule | null;
  totalCents: number;
}

export function calculateLodgifyStayTotals(params: {
  nightlyRatesCents: number[];
  taxRate?: number;
  checkoutMode?: 'stay_with_deposit' | 'stay_only' | 'security_deposit_only';
  depositTiers?: DepositPolicyTier[];
  depositSource?: 'db' | 'fallback';
}): StayQuoteCalculation {
  const {
    nightlyRatesCents,
    taxRate = DEFAULT_TAX_RATE,
    checkoutMode = 'stay_with_deposit',
    depositTiers = DEFAULT_DEPOSIT_POLICY_TIERS,
    depositSource = 'fallback'
  } = params;
  const nights = nightlyRatesCents.length;
  const safeTaxRate = Number.isFinite(taxRate) && taxRate >= 0 && taxRate <= 0.35 ? taxRate : DEFAULT_TAX_RATE;
  const undiscountedSubtotalCents = nightlyRatesCents.reduce((sum, c) => sum + c, 0);
  const discountPercent = resolveStayDiscountPercent(nights);
  const discountCents = Math.round(undiscountedSubtotalCents * (discountPercent / 100));
  const lodgingSubtotalCents = undiscountedSubtotalCents - discountCents;
  const cleaningFeeCents = 0;
  const estimatedTaxCents = Math.round(lodgingSubtotalCents * safeTaxRate);
  const stayTotalCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;
  const nightlyRateCents = nights > 0 ? Math.round(lodgingSubtotalCents / nights) : 0;

  let depositAmountCents = 0;
  let depositRule: DepositRule | null = null;
  if (checkoutMode !== 'stay_only') {
    const dep = calculateTieredDepositCents(nights, depositTiers, depositSource);
    depositAmountCents = dep.depositAmountCents;
    depositRule = dep.depositRule;
  }
  const totalCents = stayTotalCents + depositAmountCents;

  return {
    nights,
    nightlyRatesCents,
    nightlyRateCents,
    undiscountedSubtotalCents,
    discountPercent,
    discountCents,
    lodgingSubtotalCents,
    cleaningFeeCents,
    taxRate: safeTaxRate,
    estimatedTaxCents,
    stayTotalCents,
    depositAmountCents,
    depositRule,
    totalCents
  };
}

export interface LodgifyStayQuoteResult {
  ok: boolean;
  degraded?: boolean;
  code?: string;
  reason?: string;
  error?: string;
  propertyId?: string;
  arrival?: string;
  departure?: string;
  nights?: number;
  nightlyRatesCents?: number[];
  nightlyRateCents?: number;
  undiscountedSubtotalCents?: number;
  discountPercent?: number;
  discountCents?: number;
  lodgingSubtotalCents?: number;
  cleaningFeeCents?: number;
  taxRate?: number;
  estimatedTaxCents?: number;
  stayTotalCents?: number;
  depositAmountCents?: number;
  depositRule?: DepositRule | null;
  totalCents?: number;
}

function extractCalendarItemPriceUsd(item: Record<string, unknown>): number | null {
  if (!item || typeof item !== 'object') return null;
  const prices = Array.isArray(item.prices) ? item.prices : null;
  if (prices && prices.length > 0) {
    // Prefer the base nightly rate bracket (min_stay <= 1 or smallest min_stay)
    const sorted = prices
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
      .slice()
      .sort((a, b) => (Number(a.min_stay ?? 1) || 1) - (Number(b.min_stay ?? 1) || 1));
    for (const entry of sorted) {
      const candidate = Number(entry.price_per_day ?? entry.price ?? entry.rate);
      if (Number.isFinite(candidate) && candidate > 0) return candidate;
    }
  }
  const direct = Number(item.price_per_day ?? item.price ?? item.rate);
  if (Number.isFinite(direct) && direct > 0) return direct;
  return null;
}

const AVAILABILITY_TIMEOUT_MS = 8000;
const QUOTE_TIMEOUT_MS = 8000;

export async function fetchLodgifyStayQuote(params: {
  propertyId: string;
  arrival: string;
  departure: string;
  checkoutMode?: 'stay_with_deposit' | 'stay_only';
  taxRate?: number;
  depositTiers?: DepositPolicyTier[];
  depositSource?: 'db' | 'fallback';
  apiKey: string;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<LodgifyStayQuoteResult> {
  const {
    propertyId,
    arrival,
    departure,
    checkoutMode = 'stay_with_deposit',
    taxRate = DEFAULT_TAX_RATE,
    depositTiers = DEFAULT_DEPOSIT_POLICY_TIERS,
    depositSource = 'fallback',
    apiKey,
    fetchImpl = fetch,
    now = new Date()
  } = params;

  const mapping = LODGIFY_ROOM_TYPES[String(propertyId)];
  if (!mapping) {
    return { ok: false, degraded: false, code: 'invalid_property', reason: 'Unsupported property selection.' };
  }

  const nightDates = enumerateNightDates(arrival, departure);
  if (!nightDates) {
    return { ok: false, degraded: false, code: 'invalid_dates', reason: 'Valid check-in and check-out dates (1 to 90 nights) are required.' };
  }

  if (isPastAkronDate(arrival, now)) {
    return {
      ok: false,
      degraded: false,
      code: 'past_checkin_date',
      reason: 'Check-in date cannot be in the past. Please choose today or a future date.'
    };
  }

  if (!apiKey) {
    console.error('[lodgify] LODGIFY_API_KEY missing; failing CLOSED on live stay quote');
    return {
      ok: false,
      degraded: true,
      code: 'quote_unavailable',
      error: 'LODGIFY_API_KEY is missing',
      reason: 'Live pricing is temporarily unavailable. Please try again shortly.'
    };
  }

  const lastNight = nightDates[nightDates.length - 1];
  const url =
    `https://api.lodgify.com/v2/rates/calendar` +
    `?HouseId=${encodeURIComponent(String(mapping.propertyId))}` +
    `&RoomTypeId=${encodeURIComponent(String(mapping.roomTypeId))}` +
    `&StartDate=${encodeURIComponent(arrival)}` +
    `&EndDate=${encodeURIComponent(lastNight)}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), QUOTE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'X-ApiKey': apiKey, 'Accept': 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.error(`[lodgify] rates/calendar HTTP ${res.status} for ${propertyId}: ${errText.slice(0, 200)}`);
      return {
        ok: false,
        degraded: true,
        code: 'quote_unavailable',
        error: `Lodgify rates/calendar HTTP ${res.status}`,
        reason: 'Live pricing is temporarily unavailable. Please try again shortly.'
      };
    }

    const raw = await res.json().catch(() => null);
    const calendarItems: Record<string, unknown>[] = Array.isArray(raw?.calendar_items)
      ? raw.calendar_items
      : Array.isArray(raw)
        ? raw
        : [];

    const rateByDate = new Map<string, number>();
    let defaultNightlyCents: number | null = null;
    for (const item of calendarItems) {
      if (!item || typeof item !== 'object') continue;
      const priceUsd = extractCalendarItemPriceUsd(item);
      if (priceUsd === null) continue;
      const cents = Math.round(priceUsd * 100);
      if (item.is_default === true && !item.date) {
        defaultNightlyCents = cents;
        continue;
      }
      const dateStr = String(item.date || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        rateByDate.set(dateStr, cents);
      }
    }

    const nightlyRatesCents: number[] = [];
    for (const dateIso of nightDates) {
      const rateCents = rateByDate.get(dateIso) ?? defaultNightlyCents;
      if (!Number.isInteger(rateCents) || (rateCents as number) <= 0) {
        console.error(`[lodgify] missing or invalid nightly rate for ${propertyId} on ${dateIso}; failing CLOSED`);
        return {
          ok: false,
          degraded: true,
          code: 'quote_unavailable',
          error: `Missing Lodgify nightly rate for ${dateIso}`,
          reason: 'Live pricing is temporarily unavailable for these dates. Please try again shortly.'
        };
      }
      nightlyRatesCents.push(rateCents as number);
    }

    const totals = calculateLodgifyStayTotals({
      nightlyRatesCents,
      taxRate,
      checkoutMode,
      depositTiers,
      depositSource
    });

    return {
      ok: true,
      degraded: false,
      propertyId: String(mapping.propertyId),
      arrival,
      departure,
      ...totals
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[lodgify] live stay quote exception (failing CLOSED):', msg);
    return {
      ok: false,
      degraded: true,
      code: 'quote_unavailable',
      error: `Lodgify quote error: ${msg}`,
      reason: 'Live pricing is temporarily unavailable. Please try again shortly.'
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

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
    const res = await fetchImpl(url, {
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
  fetchImpl?: typeof fetch;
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

  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const createRes = await fetchImpl('https://api.lodgify.com/v1/reservation/booking', {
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
      const bookRes = await fetchImpl(`https://api.lodgify.com/v1/reservation/booking/${encodeURIComponent(lodgifyBookingId)}/book`, {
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
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<SyncBookingResult> {
  const mode = String(booking.checkout_mode || '').trim();
  if (mode !== 'stay_with_deposit' && mode !== 'stay_only') {
    return { action: 'skipped_deposit_only' };
  }
  if (booking.lodgify_booking_id && String(booking.lodgify_booking_id).trim() && booking.lodgify_sync_status === 'synced') {
    return { action: 'skipped_already_synced', lodgifyBookingId: String(booking.lodgify_booking_id).trim() };
  }
  const nowIso = new Date().toISOString();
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
    apiKey,
    fetchImpl
  });
  if (result.ok && result.lodgifyBookingId) {
    const syncStatus = result.bookedConfirmed ? 'synced' : 'partial';
    const syncError = result.bookedConfirmed ? null : (result.bookError || 'PUT /book did not confirm booking status').slice(0, 500);
    const patchRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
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
  await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(booking.id)}`, {
    method: 'PATCH',
    headers: dbHeaders,
    body: JSON.stringify({ lodgify_sync_status: 'failed', lodgify_sync_error: errMsg, updated_at: nowIso })
  }).catch((e) => console.error('[lodgify] failed to persist failed status:', e));
  return { action: 'failed', error: errMsg };
}
