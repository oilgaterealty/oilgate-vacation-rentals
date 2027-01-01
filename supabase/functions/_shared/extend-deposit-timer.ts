// Automatically extends a collected security deposit timer when the same guest
// pays a back-to-back stay_only extension (checkout_date === extension arrival).
// Non-blocking: never fails payment confirmation or Lodgify sync.
import { cleanGuestPhone, isValidGuestEmail, normalizeGuestEmail, normalizeGuestName } from './lodgify.ts';
import { safeLog } from './safe-error.ts';
import { resolveServerAutoRefundDelayHours } from './stay-price.ts';

export interface ExtendDepositTimerBooking {
  property_id?: unknown;
  checkin_date?: unknown;
  checkout_date?: unknown;
  arrival?: unknown;
  departure?: unknown;
  guest_name?: unknown;
  guest_email?: unknown;
  guest_phone?: unknown;
  deposit_amount_cents?: unknown;
  booking_ref?: unknown;
}

export interface ExtendDepositTimerResult {
  action: 'skipped_not_stay_only' | 'skipped_missing_fields' | 'no_match' | 'ambiguous' | 'already_extended' | 'extended' | 'error';
  depositId?: string;
  depositRef?: string;
  previousCheckoutDate?: string;
  newCheckoutDate?: string;
  newAutoRefundAt?: string;
  count?: number;
  error?: string;
}

const PLACEHOLDER_NAMES = new Set(['', 'guest', 'guest checkout', 'unknown', 'n/a']);

function isIsoDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const d = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw;
}

export function computeAutoRefundAtIso(
  checkoutDate: string,
  delayHours?: number,
  env?: (key: string) => string | undefined
): string {
  const getEnv = env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const resolvedHours = typeof delayHours === 'number' && Number.isInteger(delayHours) && delayHours >= 1
    ? delayHours
    : resolveServerAutoRefundDelayHours(getEnv('OVR_AUTO_REFUND_DELAY_HOURS'));
  const baseMs = Date.parse(`${checkoutDate}T16:00:00.000Z`);
  return new Date(baseMs + resolvedHours * 3_600_000).toISOString();
}

function lastTenDigits(raw: unknown): string {
  const cleaned = cleanGuestPhone(raw) || String(raw ?? '');
  const digits = cleaned.replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function normEmail(raw: unknown): string {
  const email = normalizeGuestEmail(raw);
  if (!email || !isValidGuestEmail(email)) return '';
  if (email.endsWith('@example.com') || email.endsWith('@invalid') || email.includes('noreply')) return '';
  return email.toLowerCase();
}

function normName(raw: unknown): string {
  const n = normalizeGuestName(String(raw ?? '')).toLowerCase().replace(/\s+/g, ' ').trim();
  return PLACEHOLDER_NAMES.has(n) ? '' : n;
}

export function depositGuestMatchesBooking(
  deposit: { guest_email?: unknown; guest_phone?: unknown; guest_name?: unknown },
  booking: { guest_email?: unknown; guest_phone?: unknown; guest_name?: unknown }
): boolean {
  const depEmail = normEmail(deposit.guest_email);
  const bkgEmail = normEmail(booking.guest_email);
  const depPhone = lastTenDigits(deposit.guest_phone);
  const bkgPhone = lastTenDigits(booking.guest_phone);
  if (depEmail && bkgEmail && depEmail !== bkgEmail) return false;
  if (depPhone && bkgPhone && depPhone !== bkgPhone) return false;
  if (depEmail && bkgEmail && depEmail === bkgEmail) return true;
  if (depPhone && bkgPhone && depPhone === bkgPhone) return true;
  const depName = normName(deposit.guest_name);
  const bkgName = normName(booking.guest_name);
  if (depName && bkgName && depName === bkgName) return true;
  return false;
}

export async function extendDepositTimerIfExtension(params: {
  supabaseUrl: string;
  dbHeaders: Record<string, string>;
  checkoutMode: string;
  booking: ExtendDepositTimerBooking;
  fetchImpl?: typeof fetch;
  nowIso?: string;
  autoRefundDelayHours?: number;
  env?: (key: string) => string | undefined;
}): Promise<ExtendDepositTimerResult> {
  const { supabaseUrl, dbHeaders, checkoutMode, booking, fetchImpl = fetch, nowIso = new Date().toISOString(), autoRefundDelayHours, env } = params;
  try {
    if (String(checkoutMode || '').trim() !== 'stay_only') return { action: 'skipped_not_stay_only' };
    const propertyId = String(booking.property_id ?? '').trim();
    const arrival = String(booking.checkin_date ?? booking.arrival ?? '').trim().slice(0, 10);
    const departure = String(booking.checkout_date ?? booking.departure ?? '').trim().slice(0, 10);
    if (!supabaseUrl || !propertyId || !isIsoDate(arrival) || !isIsoDate(departure) || departure <= arrival) {
      return { action: 'skipped_missing_fields' };
    }
    const query = new URLSearchParams({
      property_id: `eq.${propertyId}`,
      deposit_status: 'eq.collected',
      checkout_date: `eq.${arrival}`,
      select: 'id,deposit_ref,property_id,checkout_date,auto_refund_at,deposit_status,guest_email,guest_phone,guest_name',
      limit: '20'
    });
    const listRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?${query}`, { headers: dbHeaders });
    if (!listRes.ok) {
      safeLog('error', { op: 'extend_deposit_timer_lookup', status: listRes.status, code: 'db_lookup_failed' });
      return { action: 'error', error: `lookup_http_${listRes.status}` };
    }
    const rows = (await listRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (!Array.isArray(rows) || rows.length === 0) return { action: 'no_match' };
    const matches = rows.filter((row) => depositGuestMatchesBooking(row, booking));
    if (matches.length === 0) return { action: 'no_match' };
    if (matches.length > 1) {
      safeLog('warn', { op: 'extend_deposit_timer_ambiguous', count: matches.length, id: String(booking.booking_ref || propertyId) });
      return { action: 'ambiguous', count: matches.length };
    }
    const target = matches[0];
    const targetId = String(target.id || '');
    const targetRef = String(target.deposit_ref || '');
    const currentCheckout = String(target.checkout_date || '').slice(0, 10);
    if (!targetId || !isIsoDate(currentCheckout)) return { action: 'error', error: 'invalid_deposit_row' };
    if (departure <= currentCheckout) {
      return { action: 'already_extended', depositId: targetId, depositRef: targetRef, previousCheckoutDate: currentCheckout, newCheckoutDate: currentCheckout };
    }
    const newAutoRefundAt = computeAutoRefundAtIso(departure, autoRefundDelayHours, env);
    const patchRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(targetId)}&deposit_status=eq.collected&checkout_date=eq.${encodeURIComponent(currentCheckout)}`,
      {
        method: 'PATCH',
        headers: { ...dbHeaders, Prefer: 'return=representation' },
        body: JSON.stringify({ checkout_date: departure, auto_refund_at: newAutoRefundAt, updated_at: nowIso })
      }
    );
    if (!patchRes.ok) {
      safeLog('error', { op: 'extend_deposit_timer_patch', status: patchRes.status, code: 'db_patch_failed', id: targetRef || targetId });
      return { action: 'error', error: `patch_http_${patchRes.status}` };
    }
    const patched = (await patchRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (!Array.isArray(patched) || patched.length === 0) {
      return { action: 'already_extended', depositId: targetId, depositRef: targetRef, previousCheckoutDate: currentCheckout, newCheckoutDate: departure };
    }
    safeLog('info', { op: 'extend_deposit_timer', code: 'extended', id: targetRef || targetId, previousCheckoutDate: currentCheckout, newCheckoutDate: departure, newAutoRefundAt });
    return { action: 'extended', depositId: targetId, depositRef: targetRef, previousCheckoutDate: currentCheckout, newCheckoutDate: departure, newAutoRefundAt };
  } catch {
    safeLog('error', { op: 'extend_deposit_timer', status: 500, code: 'unexpected_error', id: String(booking.booking_ref || '') });
    return { action: 'error', error: 'unexpected_error' };
  }
}
