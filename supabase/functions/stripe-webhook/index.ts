import { syncPaidBookingToLodgify, normalizeGuestName, normalizeGuestEmail, cleanGuestPhone, type OvrBookingRow } from '../_shared/lodgify.ts';
import { extendDepositTimerIfExtension } from '../_shared/extend-deposit-timer.ts';
import { assertDbOkSafe, safeErrorPayload, safeLog, SafeOperationError } from '../_shared/safe-error.ts';
import { enforceEdgeRateLimit } from '../_shared/rate-limit.ts';
import { finalizePointsRedemption, releasePointsReservation } from '../_shared/loyalty-redemption.ts';
import {
  acquireDepositLock,
  classifyStripeRefundAttribution,
  fetchAllStripeDepositRefunds,
  flagDepositRefundFailedNeedsReview,
  mapStripeRefundStatus,
  mergeDepositLedger,
  readDepositAuxOps,
  readDepositLedger,
  reconcileDepositRefundOpsFromEntries,
  recordDepositReviewFlag,
  releaseDepositLock,
  resolveDepositReviewOp,
  syncLinkedBookingForDeposit,
  trackPendingRefundOp,
  verifyStripeRefundFromProvider,
  type DepositRowLike,
  type LedgerRefundEntry
} from '../_shared/deposit-refund.ts';
// Supabase Edge Function: stripe-webhook
// Verifies Stripe-Signature HMAC-SHA256, checks completed stripe_event_id first
// (recording ovr_payment_events ONLY after all work succeeds so retries finish half-finished events),
// asserts res.ok on DB writes (returning HTTP 500 on failure so Stripe retries),
// verifies amount_received/currency, hydrates ovr_security_deposits + ovr_bookings with live schema columns,
// commits deferred loyalty redemptions & referrals atomically once per booking,
// and handles charge.refunded / charge.refund.updated idempotently using refunded_full / refunded_partial.

const DEPOSIT_REFUND_PURPOSES = new Set([
  'auto_refundable_security_deposit_refund',
  'damage_claim_resolution_refund',
  'security_deposit_refund'
]);

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyStripeSignature(payload: string, sigHeader: string, secret: string, nowMs: number = Date.now()): Promise<boolean> {
  const parts = sigHeader.split(',').map(p => p.trim()).filter(Boolean);
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === 't') timestamp = Number(v);
    else if (k === 'v1' && /^[a-f0-9]{64}$/i.test(v)) signatures.push(v.toLowerCase());
  }
  if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - timestamp) > 300) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const expectedHex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return signatures.some(sig => timingSafeEqualHex(sig, expectedHex));
}

function isPlaceholderGuestName(val: unknown): boolean {
  const s = String(val ?? '').trim().toLowerCase();
  return !s || s === 'guest checkout' || s === 'direct booking guest' || s === 'pending guest details' || s === 'guest';
}
function isPlaceholderGuestEmail(val: unknown): boolean {
  const s = String(val ?? '').trim().toLowerCase();
  return !s || s === 'pending@example.invalid' || s.endsWith('.invalid');
}
function isMissingGuestPhone(val: unknown): boolean {
  return String(val ?? '').trim().length === 0;
}
function cleanStr(val: unknown, maxLen: number): string | null {
  const s = String(val ?? '').trim();
  return s ? s.slice(0, maxLen) : null;
}

async function assertDbOk(res: Response, label: string): Promise<Response> {
  assertDbOkSafe(res, label);
  return res;
}

interface StripeBillingDetails { name: string | null; email: string | null; phone: string | null; }

async function fetchStripeBillingDetails(
  stripeSecret: string,
  paymentIntentId: string | null,
  chargeId: string | null,
  eventObj: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch
): Promise<StripeBillingDetails> {
  const out: StripeBillingDetails = { name: null, email: null, phone: null };
  const apply = (name: unknown, email: unknown, phone: unknown) => {
    if (!out.name && !isPlaceholderGuestName(name)) out.name = normalizeGuestName(cleanStr(name, 120)) || null;
    if (!out.email && !isPlaceholderGuestEmail(email)) out.email = normalizeGuestEmail(email) || null;
    if (!out.phone && !isMissingGuestPhone(phone)) out.phone = cleanGuestPhone(phone);
  };
  const chargesData = (eventObj.charges as Record<string, unknown> | undefined)?.data;
  const firstCharge = Array.isArray(chargesData) ? (chargesData[0] as Record<string, unknown> | undefined) : undefined;
  const chBilling = (firstCharge?.billing_details || {}) as Record<string, unknown>;
  const shipping = (eventObj.shipping || {}) as Record<string, unknown>;
  apply(chBilling.name, chBilling.email, chBilling.phone);
  apply(shipping.name, eventObj.receipt_email, shipping.phone);

  if (stripeSecret && (!out.name || !out.email || !out.phone)) {
    const authHeaders = { 'Authorization': `Bearer ${stripeSecret}` };
    if (chargeId) {
      try {
        const chRes = await fetchImpl(`https://api.stripe.com/v1/charges/${encodeURIComponent(chargeId)}`, { headers: authHeaders });
        if (chRes.ok) {
          const ch = await chRes.json().catch(() => null);
          apply(ch?.billing_details?.name, ch?.billing_details?.email, ch?.billing_details?.phone);
          apply(ch?.shipping?.name, ch?.receipt_email, ch?.shipping?.phone);
        }
      } catch { safeLog('warn', { op: 'stripe_charge_billing_lookup', status: 503, code: 'lookup_exception', id: chargeId }); }
    }
    if (paymentIntentId && (!out.name || !out.email || !out.phone)) {
      try {
        const piRes = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge&expand[]=payment_method`, { headers: authHeaders });
        if (piRes.ok) {
          const pi = await piRes.json().catch(() => null);
          apply(pi?.latest_charge?.billing_details?.name, pi?.latest_charge?.billing_details?.email, pi?.latest_charge?.billing_details?.phone);
          apply(pi?.payment_method?.billing_details?.name, pi?.payment_method?.billing_details?.email, pi?.payment_method?.billing_details?.phone);
          apply(pi?.shipping?.name, pi?.receipt_email, pi?.shipping?.phone);
          apply(pi?.latest_charge?.shipping?.name, pi?.latest_charge?.receipt_email, pi?.latest_charge?.shipping?.phone);
        }
      } catch { safeLog('warn', { op: 'stripe_pi_billing_lookup', status: 503, code: 'lookup_exception', id: paymentIntentId }); }
    }
  }
  return out;
}

interface DepositRecord {
  id: string;
  deposit_ref?: string;
  booking_id?: string | null;
  booking_ref?: string | null;
  guest_name?: string;
  guest_email?: string;
  guest_phone?: string | null;
  deposit_amount_cents: number;
  refunded_amount_cents: number;
  deposit_status: string;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
  deposit_refund_id?: string | null;
  stripe_refund_id?: string | null;
}

async function findDepositRecord(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  { paymentIntentId, chargeId, refundId }: { paymentIntentId: string | null; chargeId: string | null; refundId: string | null },
  fetchImpl: typeof fetch = fetch
): Promise<DepositRecord | null> {
  const filters: string[] = [];
  if (paymentIntentId) filters.push(`deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`);
  if (chargeId) filters.push(`deposit_charge_id=eq.${encodeURIComponent(chargeId)}`);
  if (refundId) {
    filters.push(`stripe_refund_id=eq.${encodeURIComponent(refundId)}`);
    filters.push(`deposit_refund_id=eq.${encodeURIComponent(refundId)}`);
  }
  for (const filter of filters) {
    let rows: unknown;
    try {
      const res = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?${filter}&limit=1`, { headers: dbHeaders });
      rows = res.ok ? await res.json() : null;
    } catch {
      throw new SafeOperationError('stripe_webhook_deposit_read', 'deposit_read_failed', 503);
    }
    if (!Array.isArray(rows)) throw new SafeOperationError('stripe_webhook_deposit_read', 'deposit_read_failed', 503);
    if (rows[0]) return rows[0];
  }
  return null;
}

function isDepositAttributedRefund(
  refundObj: Record<string, unknown>,
  dep: DepositRecord,
  chargeAmountCents: number
): boolean {
  const meta = (refundObj?.metadata || {}) as Record<string, unknown>;
  const purpose = String(meta.purpose || '').trim();
  if (meta.deposit_id && String(meta.deposit_id) === String(dep.id)) return true;
  if (meta.deposit_ref && dep.deposit_ref && String(meta.deposit_ref) === String(dep.deposit_ref)) return true;
  if (DEPOSIT_REFUND_PURPOSES.has(purpose)) return true;
  // If explicitly tagged with a non-deposit purpose (e.g. stay discount), do NOT count toward deposit
  if (purpose) return false;
  // Standalone deposit-only charge (no booking, or charge equals deposit amount)
  const isStandalone = (!dep.booking_ref && !dep.booking_id) ||
    (chargeAmountCents > 0 && chargeAmountCents === Number(dep.deposit_amount_cents || 0));
  return isStandalone;
}

function resolvePendingPointsToDeduct(booking: Record<string, unknown>, meta: Record<string, unknown>): number {
  const rawPending = meta.points_pending_deduction;
  const bookingPts = Math.floor(Number(booking.points_redeemed || 0));
  const metaPts = Math.floor(Number(meta.points_redeemed || 0));
  if (rawPending === 'true' || rawPending === true) {
    return Math.max(0, bookingPts > 0 ? bookingPts : metaPts);
  }
  const numPending = Math.floor(Number(rawPending || 0));
  if (Number.isFinite(numPending) && numPending > 0) return numPending;
  if (Number.isFinite(bookingPts) && bookingPts > 0) return bookingPts;
  if (Number.isFinite(metaPts) && metaPts > 0) return metaPts;
  return 0;
}

async function commitDeferredLoyaltyAndReferral(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  booking: Record<string, unknown>,
  meta: Record<string, unknown>,
  guestEmail: string | null,
  fetchImpl: typeof fetch = fetch,
  nowIso: string = new Date().toISOString()
): Promise<void> {
  const bookingRef = String(booking.booking_ref || meta.booking_ref || '').trim();
  const pendingPts = resolvePendingPointsToDeduct(booking, meta);
  const oilgateUserId = String(meta.oilgate_user_id || booking.oilgate_user_id || '').trim() || null;

  if (pendingPts > 0 && bookingRef) {
    // Use stored booking owner first; never guess by payer email when owner is bound (Finding 10 & 11).
    const storedOwnerId = String(booking.oilgate_user_id || oilgateUserId || '').trim();
    if (storedOwnerId) {
      const ptsRes = await finalizePointsRedemption(
        { supabaseUrl, dbHeaders, fetchImpl },
        {
          bookingRef,
          oilgateUserId: storedOwnerId,
          points: pendingPts,
          discountCents: Math.max(0, Math.floor(Number(booking.points_discount_cents || Math.round((pendingPts / 2000) * 100)))),
          paymentId: String(booking.stripe_payment_intent_id || '') || null,
          provider: 'stripe',
          nowIso
        }
      );
      if (!ptsRes.ok && ptsRes.retryable) {
        throw new SafeOperationError('stripe_webhook_points', ptsRes.code, 503);
      }
      if (!ptsRes.ok) {
        safeLog('error', { op: 'stripe_webhook_points', status: ptsRes.status, code: ptsRes.code, id: bookingRef });
      }
    }
  }

  const referralCode = String(meta.referral_code || booking.referral_code || '').trim().toUpperCase();
  if (referralCode && bookingRef) {
    const refCheckRes = await fetchImpl(
      `${supabaseUrl}/rest/v1/ovr_referrals?booking_ref=eq.${encodeURIComponent(bookingRef)}&limit=1`,
      { headers: dbHeaders }
    );
    await assertDbOk(refCheckRes, 'check_existing_referral');
    const refRows = (await refCheckRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (refRows.length > 0) {
      const patchRefRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_referrals?id=eq.${encodeURIComponent(String(refRows[0].id))}`,
        {
          method: 'PATCH',
          headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ status: 'booked' }),
        }
      );
      await assertDbOk(patchRefRes, 'confirm_referral_booked');
    } else {
      const ownerAcctRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?referral_code=eq.${encodeURIComponent(referralCode)}&limit=1`,
        { headers: dbHeaders }
      );
      if (ownerAcctRes.ok) {
        const owners = (await ownerAcctRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const owner = owners[0];
        if (owner && owner.oilgate_user_id) {
          const insRefRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_referrals`, {
            method: 'POST',
            headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
            body: JSON.stringify({
              referrer_user_id: String(owner.oilgate_user_id),
              referral_code: referralCode,
              referred_email: guestEmail || null,
              booking_ref: bookingRef,
              status: 'booked',
              reward_points: 50000,
            }),
          });
          await assertDbOk(insRefRes, 'insert_referral_booked');
        }
      }
    }
  }
}

export interface StripeWebhookDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handleStripeWebhook(req: Request, deps: StripeWebhookDeps = {}): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now ? deps.now() : new Date();
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const webhookSecret = getEnv('STRIPE_WEBHOOK_SECRET') || '';
  const stripeSecret = getEnv('STRIPE_SECRET_KEY') || '';
  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  const limited = await enforceEdgeRateLimit(
    req,
    { scope: 'ovr:stripe-webhook', tier: 'webhook', windowSeconds: 60, maxRequests: 300 },
    {},
    { supabaseUrl, serviceRoleKey: serviceKey, fetchImpl, nowMs: now.getTime() },
  );
  if (limited) return limited;
  if (!webhookSecret || !supabaseUrl || !serviceKey) {
    safeLog('error', { op: 'stripe_webhook_init', status: 500, code: 'webhook_not_configured' });
    return new Response(JSON.stringify(safeErrorPayload('webhook_not_configured', 'Webhook not configured')), { status: 500 });
  }
  const sigHeader = req.headers.get('stripe-signature') || '';
  const rawBody = await req.text();
  if (!(await verifyStripeSignature(rawBody, sigHeader, webhookSecret, now.getTime()))) {
    return new Response(JSON.stringify({ error: 'Invalid Stripe signature' }), { status: 400 });
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), { status: 400 });
  }

  const eventId = String(event.id || '');
  const eventType = String(event.type || '');
  const obj = ((event.data as Record<string, unknown> | undefined)?.object || {}) as Record<string, unknown>;
  const meta = (obj.metadata || {}) as Record<string, unknown>;
  const dbHeaders = {
    'apikey': serviceKey,
    'Authorization': `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Check if this event already FINISHED cleanly (never block retries of half-finished events).
    if (eventId) {
      const checkEvRes = await fetchImpl(
        `${supabaseUrl}/rest/v1/ovr_payment_events?stripe_event_id=eq.${encodeURIComponent(eventId)}&select=id&limit=1`,
        { headers: dbHeaders }
      );
      await assertDbOk(checkEvRes, 'check_ovr_payment_events');
      const existingEv = (await checkEvRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(existingEv) && existingEv.length > 0) {
        return new Response(JSON.stringify({ received: true, duplicate: true, eventId }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    const nowIso = now.toISOString();
    let eventPiId: string | null = eventType.startsWith('payment_intent.')
      ? cleanStr(obj.id, 120)
      : cleanStr(obj.payment_intent, 120);
    let eventChargeId: string | null = eventType === 'payment_intent.succeeded'
      ? cleanStr(obj.latest_charge, 120)
      : (eventType === 'charge.refunded' ? cleanStr(obj.id, 120) : cleanStr(obj.charge, 120));
    let eventRefundId: string | null =
      (eventType === 'charge.refund.updated' || eventType === 'refund.failed' || eventType === 'refund.updated')
        ? cleanStr(obj.id, 120)
        : null;

    if (eventType === 'payment_intent.succeeded') {
      const piId = String(obj.id || '');
      const amountReceived = Number(obj.amount_received ?? obj.amount ?? 0);
      const currency = String(obj.currency || '').toLowerCase();
      const bookingRefMeta = cleanStr(meta.booking_ref, 80);
      const chargeId = cleanStr(obj.latest_charge, 120);
      eventPiId = cleanStr(piId, 120);
      eventChargeId = chargeId;

      let booking: (OvrBookingRow & Record<string, unknown>) | null = null;
      if (piId) {
        const bRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}&limit=1`, { headers: dbHeaders });
        await assertDbOk(bRes, 'lookup_booking_by_pi');
        const rows = (await bRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (rows[0]) booking = rows[0];
      }
      if (!booking && bookingRefMeta) {
        const bRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRefMeta)}&limit=1`, { headers: dbHeaders });
        await assertDbOk(bRes, 'lookup_booking_by_ref');
        const rows = (await bRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (rows[0]) booking = rows[0];
      }

      const modeMeta = String(meta.checkout_mode || '').trim().toLowerCase();
      const isExpectedStayCheckout = modeMeta === 'stay_with_deposit' || modeMeta === 'stay_only' || Boolean(bookingRefMeta);
      const isExpectedDepositCheckout = modeMeta === 'security_deposit_only' || modeMeta === 'stay_with_deposit' || Boolean(cleanStr(meta.deposit_ref, 80));
      const TERMINAL_OR_COLLECTED_DEP = new Set(['collected', 'held', 'inspection_pending', 'refunded_full', 'refunded_partial', 'released', 'retained', 'deducted']);

      if (booking) {
        const expectedTotal = Number(booking.total_cents || 0);
        const expectedCurrency = String(booking.currency || 'usd').toLowerCase();
        if (currency && currency !== expectedCurrency) {
          throw new SafeOperationError('stripe_webhook_currency', 'currency_mismatch', 400);
        }
        if (expectedTotal > 0 && amountReceived < expectedTotal) {
          throw new SafeOperationError('stripe_webhook_underpayment', 'amount_underpaid', 400);
        }

        const billing = await fetchStripeBillingDetails(stripeSecret, piId, chargeId, obj, fetchImpl);
        const hydratedName = !isPlaceholderGuestName(booking.guest_name)
          ? normalizeGuestName(String(booking.guest_name))
          : (billing.name || normalizeGuestName(String(meta.guest_name || '')) || String(booking.guest_name || 'Guest Checkout'));
        const hydratedEmail = !isPlaceholderGuestEmail(booking.guest_email)
          ? normalizeGuestEmail(booking.guest_email)
          : (billing.email || normalizeGuestEmail(meta.guest_email) || String(booking.guest_email || ''));
        const hydratedPhone = !isMissingGuestPhone(booking.guest_phone)
          ? cleanGuestPhone(booking.guest_phone)
          : (billing.phone || cleanGuestPhone(meta.guest_phone) || null);

        const hasDeposit = Number(booking.deposit_amount_cents || 0) > 0;
        const currentDepStatus = String(booking.deposit_status || 'pending');
        const shouldSetDepCollected = hasDeposit && !TERMINAL_OR_COLLECTED_DEP.has(currentDepStatus);

        const metaRef = String(meta.referral_code || '').trim().toUpperCase();
        const existingRef = String(booking.referral_code || '').trim().toUpperCase();
        const bookingPatch: Record<string, unknown> = {
          payment_status: 'paid',
          status: 'confirmed',
          guest_name: hydratedName,
          guest_email: hydratedEmail,
          guest_phone: hydratedPhone,
          ...(!existingRef && metaRef ? { referral_code: metaRef } : {}),
          ...(shouldSetDepCollected ? { deposit_status: 'collected' } : {}),
          ...(hasDeposit && chargeId && !booking.deposit_charge_id ? { deposit_charge_id: chargeId } : {}),
          updated_at: nowIso,
        };
        const patchBookingRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}&payment_status=in.(pending_payment,processing,failed)`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=representation' },
            body: JSON.stringify(bookingPatch),
          }
        );
        await assertDbOk(patchBookingRes, 'patch_ovr_bookings_paid');
        const patchedBookings = (await patchBookingRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (!Array.isArray(patchedBookings) || patchedBookings.length === 0) {
          // Verify booking already sits in a paid/refunded terminal state rather than missing/deleted.
          const recheckRes = await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}&select=id,payment_status,deposit_status&limit=1`,
            { headers: dbHeaders }
          );
          await assertDbOk(recheckRes, 'recheck_booking_paid');
          const recheckRows = (await recheckRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          const st = String(recheckRows[0]?.payment_status || '');
          if (!recheckRows[0] || !['paid', 'refunded'].includes(st)) {
            throw new SafeOperationError('stripe_webhook_booking_state', 'booking_transition_failed', 503);
          }
        }

        if (hasDeposit) {
          const depFilter = booking.booking_ref
            ? `booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}`
            : `deposit_payment_intent_id=eq.${encodeURIComponent(piId)}`;
          const depPatch: Record<string, unknown> = {
            guest_name: hydratedName,
            guest_email: hydratedEmail,
            guest_phone: hydratedPhone,
            deposit_status: 'collected',
            ...(chargeId ? { deposit_charge_id: chargeId } : {}),
            updated_at: nowIso,
          };
          const patchDepRes = await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?${depFilter}&deposit_status=in.(pending,failed)`,
            {
              method: 'PATCH',
              headers: { ...dbHeaders, 'Prefer': 'return=representation' },
              body: JSON.stringify(depPatch),
            }
          );
          await assertDbOk(patchDepRes, 'patch_ovr_security_deposits_hydrate');
          const patchedDeps = (await patchDepRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          if (!Array.isArray(patchedDeps) || patchedDeps.length === 0) {
            const depCheck = await fetchImpl(
              `${supabaseUrl}/rest/v1/ovr_security_deposits?${depFilter}&select=id,deposit_status&limit=1`,
              { headers: dbHeaders }
            );
            await assertDbOk(depCheck, 'recheck_deposit_hydrate');
            const depRows = (await depCheck.json().catch(() => [])) as Array<Record<string, unknown>>;
            if (!depRows[0]) {
              throw new SafeOperationError('stripe_webhook_missing_deposit', 'missing_deposit_row', 503);
            }
            // Existing deposit is already collected/refunded/retained — preserve it untouched.
          }
        }

        await commitDeferredLoyaltyAndReferral(supabaseUrl, dbHeaders, booking, meta, hydratedEmail || null, fetchImpl, nowIso);

        const lodgifyApiKey = getEnv('LODGIFY_API_KEY') || '';
        const mergedBooking = { ...booking, ...bookingPatch } as OvrBookingRow;
        const syncRes = await syncPaidBookingToLodgify(supabaseUrl, dbHeaders, mergedBooking, 'Stripe', lodgifyApiKey, fetchImpl, { nowMs: now.getTime(), getEnv });
        if (lodgifyApiKey && (syncRes.retryable || syncRes.action === 'failed' || syncRes.action === 'partial' || syncRes.action === 'in_progress')) {
          throw new SafeOperationError('stripe_webhook_lodgify', syncRes.error || `lodgify_${syncRes.action}`, 503);
        }
        if (modeMeta === 'stay_only') {
          await extendDepositTimerIfExtension({ supabaseUrl, dbHeaders, checkoutMode: modeMeta, booking: mergedBooking, fetchImpl, nowIso });
        }
      } else if (isExpectedStayCheckout) {
        // Known stay checkout with zero matching booking rows MUST be retried, never acked 200.
        throw new SafeOperationError('stripe_webhook_missing_booking', 'missing_booking_row', 503);
      } else if (piId) {
        // Standalone Stripe security_deposit_only payment (no ovr_bookings row)
        const dep = await findDepositRecord(supabaseUrl, dbHeaders, { paymentIntentId: piId, chargeId, refundId: null }, fetchImpl);
        if (!dep) {
          if (isExpectedDepositCheckout) {
            throw new SafeOperationError('stripe_webhook_missing_deposit', 'missing_deposit_row', 503);
          }
        } else {
          const expectedDep = Number(dep.deposit_amount_cents || 0);
          if (expectedDep > 0 && amountReceived < expectedDep) {
            throw new SafeOperationError('stripe_webhook_underpayment', 'deposit_amount_underpaid', 400);
          }
          const billing = await fetchStripeBillingDetails(stripeSecret, piId, chargeId, obj, fetchImpl);
          const hydratedName = !isPlaceholderGuestName(dep.guest_name)
            ? normalizeGuestName(String(dep.guest_name))
            : (billing.name || normalizeGuestName(String(meta.guest_name || '')) || String(dep.guest_name || 'Guest Checkout'));
          const hydratedEmail = !isPlaceholderGuestEmail(dep.guest_email)
            ? normalizeGuestEmail(dep.guest_email)
            : (billing.email || normalizeGuestEmail(meta.guest_email) || String(dep.guest_email || ''));
          const hydratedPhone = !isMissingGuestPhone(dep.guest_phone)
            ? cleanGuestPhone(dep.guest_phone)
            : (billing.phone || cleanGuestPhone(meta.guest_phone) || null);
          const patchDepRes = await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(dep.id))}&deposit_status=in.(pending,failed)`,
            {
              method: 'PATCH',
              headers: { ...dbHeaders, 'Prefer': 'return=representation' },
              body: JSON.stringify({
                guest_name: hydratedName,
                guest_email: hydratedEmail,
                guest_phone: hydratedPhone,
                deposit_status: 'collected',
                deposit_charge_id: chargeId || dep.deposit_charge_id || null,
                updated_at: nowIso,
              }),
            }
          );
          await assertDbOk(patchDepRes, 'patch_standalone_deposit_collected');
        }
      }
    } else if (eventType === 'payment_intent.processing') {
      const piId = String(obj.id || '');
      const bookingRefMeta = cleanStr(meta.booking_ref, 80);
      const modeMeta = String(meta.checkout_mode || '').trim().toLowerCase();
      const isExpectedStayCheckout = modeMeta === 'stay_with_deposit' || modeMeta === 'stay_only' || Boolean(bookingRefMeta);
      eventPiId = cleanStr(piId, 120);

      let booking: Record<string, unknown> | null = null;
      if (piId) {
        const bRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}&limit=1`, { headers: dbHeaders });
        await assertDbOk(bRes, 'lookup_booking_processing_by_pi');
        const rows = (await bRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (rows[0]) booking = rows[0];
      }
      if (!booking && bookingRefMeta) {
        const bRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRefMeta)}&limit=1`, { headers: dbHeaders });
        await assertDbOk(bRes, 'lookup_booking_processing_by_ref');
        const rows = (await bRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (rows[0]) booking = rows[0];
      }

      if (booking) {
        // Monotonic guard: mark processing from pending_payment/failed only — NEVER lower paid/refunded/canceled.
        const procRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}&payment_status=in.(pending_payment,failed)`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=representation' },
            body: JSON.stringify({ payment_status: 'processing', updated_at: nowIso }),
          }
        );
        await assertDbOk(procRes, 'patch_ovr_bookings_processing');
        const patched = (await procRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (!Array.isArray(patched) || patched.length === 0) {
          const recheckRes = await fetchImpl(
            `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}&select=id,payment_status&limit=1`,
            { headers: dbHeaders }
          );
          await assertDbOk(recheckRes, 'recheck_booking_processing');
          const recheckRows = (await recheckRes.json().catch(() => [])) as Array<Record<string, unknown>>;
          const st = String(recheckRows[0]?.payment_status || '');
          if (!recheckRows[0] || !['processing', 'paid', 'refunded', 'canceled'].includes(st)) {
            throw new SafeOperationError('stripe_webhook_processing_state', 'booking_transition_failed', 503);
          }
        }
        // Do NOT create Lodgify booking, mark deposit collected, or touch points until payment_intent.succeeded.
      } else if (isExpectedStayCheckout) {
        throw new SafeOperationError('stripe_webhook_missing_booking', 'missing_booking_row', 503);
      }
    } else if (eventType === 'payment_intent.payment_failed' || eventType === 'payment_intent.canceled') {
      const piId = String(obj.id || '');
      const nextStatus = eventType === 'payment_intent.canceled' ? 'canceled' : 'failed';
      eventPiId = cleanStr(piId, 120);
      if (piId) {
        // Monotonic guard (Finding 9): late failure/cancel NEVER overwrites paid or refunded bookings/deposits.
        // payment_intent.canceled also transitions previously declined (failed) bookings so reserved points are released.
        const statusFilter = eventType === 'payment_intent.canceled'
          ? 'in.(pending_payment,processing,failed)'
          : 'in.(pending_payment,processing)';
        const failRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}&payment_status=${statusFilter}`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=representation' },
            body: JSON.stringify({ payment_status: nextStatus, updated_at: nowIso }),
          }
        );
        await assertDbOk(failRes, 'patch_ovr_bookings_failed');
        const transitionedRows = (await failRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const failDepRes = await fetchImpl(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(piId)}&deposit_status=eq.pending`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=representation' },
            body: JSON.stringify({ deposit_status: 'failed', updated_at: nowIso }),
          }
        );
        await assertDbOk(failDepRes, 'patch_ovr_security_deposits_failed');
        // Release reserved points ONLY when the PaymentIntent is permanently canceled.
        // On payment_intent.payment_failed, Stripe keeps the PI open for another card attempt.
        const relRef = String(transitionedRows[0]?.booking_ref || cleanStr(meta.booking_ref, 80) || '').trim();
        const relOwner = String(transitionedRows[0]?.oilgate_user_id || cleanStr(meta.oilgate_user_id, 120) || '').trim();
        if (eventType === 'payment_intent.canceled' && transitionedRows.length > 0 && relRef) {
          await releasePointsReservation(
            { supabaseUrl, dbHeaders, fetchImpl },
            { bookingRef: relRef, oilgateUserId: relOwner || null, reason: nextStatus, nowIso }
          );
        }
      }
    } else if (
      eventType === 'charge.refunded' ||
      eventType === 'charge.refund.updated' ||
      eventType === 'refund.failed' ||
      eventType === 'refund.updated'
    ) {
      const isRefundObj =
        eventType === 'charge.refund.updated' ||
        eventType === 'refund.failed' ||
        eventType === 'refund.updated';
      const refundId = isRefundObj ? cleanStr(obj.id, 120) : null;
      const chargeId = isRefundObj ? cleanStr(obj.charge, 120) : cleanStr(obj.id, 120);
      const piId = cleanStr(obj.payment_intent, 120);
      eventPiId = piId;
      eventChargeId = chargeId;
      eventRefundId = refundId;

      const dep = await findDepositRecord(supabaseUrl, dbHeaders, { paymentIntentId: piId, chargeId, refundId }, fetchImpl);
      if (dep) {
        const depLike: DepositRowLike = {
          id: String(dep.id),
          deposit_ref: String(dep.deposit_ref || ''),
          booking_id: dep.booking_id ? String(dep.booking_id) : null,
          booking_ref: dep.booking_ref ? String(dep.booking_ref) : null,
          deposit_amount_cents: Number(dep.deposit_amount_cents || 0),
          refunded_amount_cents: Number(dep.refunded_amount_cents || 0),
          deposit_status: String(dep.deposit_status || 'collected'),
          deposit_payment_intent_id: (dep.deposit_payment_intent_id ? String(dep.deposit_payment_intent_id) : null) || piId,
          deposit_charge_id: (dep.deposit_charge_id ? String(dep.deposit_charge_id) : null) || chargeId,
          deposit_refund_id: dep.deposit_refund_id ? String(dep.deposit_refund_id) : null,
          stripe_refund_id: dep.stripe_refund_id ? String(dep.stripe_refund_id) : null,
        };
        const sbCtx = { supabaseUrl, dbHeaders, fetchImpl };
        const lock = await acquireDepositLock(sbCtx, depLike.id, 'webhook', nowIso);
        if (!lock.locked) {
          throw new SafeOperationError('stripe_webhook_deposit_lock', lock.code || 'refund_in_progress', 503);
        }
        try {
          const depositCap = Number(depLike.deposit_amount_cents || 0);
          const alreadyDbSettled = Math.max(0, Number(depLike.refunded_amount_cents || 0));
          const [ledgerRead, auxOps] = await Promise.all([
            readDepositLedger(sbCtx, depLike.id, depositCap),
            readDepositAuxOps(sbCtx, depLike.id)
          ]);
          if (!ledgerRead.ok) {
            throw new SafeOperationError('deposit_refund_ledger', 'refund_ledger_unavailable', 503);
          }
          if (!auxOps.ok) {
            throw new SafeOperationError('deposit_refund_ledger', 'refund_journal_unavailable', 503);
          }
          const hadPriorLedger = Object.keys(ledgerRead.ledger.refunds).length > 0;
          const knownIds = new Set<string>(Object.keys(ledgerRead.ledger.refunds));
          if (depLike.deposit_refund_id) knownIds.add(depLike.deposit_refund_id);
          if (depLike.stripe_refund_id) knownIds.add(depLike.stripe_refund_id);

          const incomingEntries: LedgerRefundEntry[] = [];
          let depositRefundId: string | null = null;
          let fallbackStandaloneSettled = 0;
          let flaggedAmbiguous = false;

          const flagAmbiguousAndPersist = async (ambId: string | null) => {
            flaggedAmbiguous = true;
            await recordDepositReviewFlag(sbCtx, depLike, 'ambiguous_refund_attribution', ambId, nowIso);
            const errPatchRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(depLike.id)}`, {
              method: 'PATCH',
              headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
              body: JSON.stringify({ auto_refund_error: 'ambiguous_refund_attribution', updated_at: nowIso }),
            });
            await assertDbOk(errPatchRes, 'patch_deposit_ambiguous_error');
          };

          if (isRefundObj) {
            if (refundId) {
              const attribution = classifyStripeRefundAttribution(obj, depLike, knownIds, auxOps.attributions);
              if (attribution === 'deposit') {
                let rState = mapStripeRefundStatus(obj.status);
                let refundAmt = Math.max(0, Math.round(Number(obj.amount || 0)));
                let verifiedFromProvider = false;
                let entryChargeId = chargeId;
                // Re-read failed/canceled refunds directly from Stripe before reopening or flagging.
                if (rState === 'failed' || rState === 'canceled' || eventType === 'refund.failed') {
                  const verified = await verifyStripeRefundFromProvider(stripeSecret, refundId, fetchImpl);
                  if (!verified.ok) {
                    throw new SafeOperationError('stripe_refund_verify', verified.code, 503);
                  }
                  rState = verified.state || rState;
                  if (verified.cents !== undefined) refundAmt = verified.cents;
                  if (verified.chargeId) entryChargeId = verified.chargeId;
                  verifiedFromProvider = true;
                }
                incomingEntries.push({
                  id: refundId,
                  cents: refundAmt,
                  state: rState,
                  source: 'stripe',
                  chargeId: entryChargeId,
                  verifiedFromProvider
                });
                if (rState === 'settled') depositRefundId = refundId;
              } else if (attribution === 'ambiguous') {
                const rState = mapStripeRefundStatus(obj.status);
                if (rState === 'settled' || rState === 'pending') {
                  const full = await fetchAllStripeDepositRefunds(stripeSecret, depLike, fetchImpl, knownIds, {
                    manualAttributions: auxOps.attributions
                  });
                  if (full.ok) {
                    for (const e of full.refunds) {
                      incomingEntries.push(e);
                      if (e.state === 'settled' && !depositRefundId) depositRefundId = e.id;
                    }
                  } else if (full.code === 'ambiguous_refund_attribution') {
                    await flagAmbiguousAndPersist(full.ambiguousRefundId || refundId);
                  } else {
                    throw new SafeOperationError('stripe_refund_history', full.code, full.status >= 500 ? full.status : 503);
                  }
                }
              }
            }
          } else {
            const refundsObj = obj.refunds as Record<string, unknown> | undefined;
            const hasMore = refundsObj?.has_more === true;
            const chargeAmountCents = Number(obj.amount || 0);
            const amountRefundedCents = Number(obj.amount_refunded || 0);
            const isChargeFullyRefunded =
              obj.refunded === true || (chargeAmountCents > 0 && amountRefundedCents >= chargeAmountCents);
            const hasUsableExpandedData =
              Array.isArray(refundsObj?.data) &&
              !hasMore &&
              (refundsObj!.data.length > 0 || amountRefundedCents === 0);

            if (hasUsableExpandedData) {
              const refundsData = refundsObj!.data as Array<Record<string, unknown>>;
              const expandedAmbiguous: LedgerRefundEntry[] = [];
              for (const r of refundsData) {
                const rid = cleanStr(r?.id, 120);
                if (!rid) continue;
                const attribution = classifyStripeRefundAttribution(r, depLike, knownIds, auxOps.attributions);
                if (attribution === 'other') continue;
                let st = mapStripeRefundStatus(r?.status);
                let amt = Math.max(0, Math.round(Number(r?.amount || 0)));
                let verifiedFromProvider = false;
                if (st === 'failed' || st === 'canceled') {
                  const verified = await verifyStripeRefundFromProvider(stripeSecret, rid, fetchImpl);
                  if (!verified.ok) {
                    throw new SafeOperationError('stripe_refund_verify', verified.code, 503);
                  }
                  st = verified.state || st;
                  if (verified.cents !== undefined) amt = verified.cents;
                  verifiedFromProvider = true;
                }
                const entry: LedgerRefundEntry = { id: rid, cents: amt, state: st, source: 'stripe', chargeId, verifiedFromProvider };
                if (attribution === 'ambiguous') {
                  if (st === 'settled' || st === 'pending') expandedAmbiguous.push(entry);
                  continue;
                }
                incomingEntries.push(entry);
                if (st === 'settled' && !depositRefundId) depositRefundId = rid;
              }
              if (expandedAmbiguous.length > 0) {
                if (isChargeFullyRefunded && expandedAmbiguous.some((e) => e.state === 'settled')) {
                  let settledSum = incomingEntries.reduce((s, e) => s + (e.state === 'settled' ? e.cents : 0), 0);
                  let lastAmbIdx = -1;
                  for (const ae of expandedAmbiguous) {
                    if (ae.state !== 'settled') continue;
                    const amt = Math.min(ae.cents, depositCap);
                    incomingEntries.push({ ...ae, cents: amt });
                    settledSum += amt;
                    lastAmbIdx = incomingEntries.length - 1;
                    if (!depositRefundId) depositRefundId = ae.id;
                  }
                  if (lastAmbIdx >= 0 && settledSum < depositCap) {
                    incomingEntries[lastAmbIdx] = { ...incomingEntries[lastAmbIdx], cents: depositCap };
                  }
                } else {
                  await flagAmbiguousAndPersist(expandedAmbiguous[0].id);
                }
              }
            } else if (stripeSecret && (depLike.deposit_payment_intent_id || depLike.deposit_charge_id)) {
              const full = await fetchAllStripeDepositRefunds(stripeSecret, depLike, fetchImpl, knownIds, {
                manualAttributions: auxOps.attributions,
                chargeFullRefunded: isChargeFullyRefunded
              });
              if (!full.ok) {
                if (full.code === 'ambiguous_refund_attribution') {
                  await flagAmbiguousAndPersist(full.ambiguousRefundId || null);
                } else {
                  throw new SafeOperationError('stripe_refund_history', full.code, full.status >= 500 ? full.status : 503);
                }
              } else {
                for (const e of full.refunds) {
                  incomingEntries.push(e);
                  if (e.state === 'settled' && !depositRefundId) depositRefundId = e.id;
                }
              }
            } else if ((!depLike.booking_ref && !depLike.booking_id) || (chargeAmountCents > 0 && chargeAmountCents === depositCap)) {
              fallbackStandaloneSettled = Math.min(depositCap, Math.max(0, Math.round(amountRefundedCents)));
            }
          }

          // Track pending refunds so the hourly sweep flags any refund stuck pending > 7 days.
          for (const e of incomingEntries) {
            if (e.state === 'pending') {
              await trackPendingRefundOp(sbCtx, depLike, e.id, 'stripe', nowIso);
            }
          }

          // For pre-release deposits with NO prior op:deposit-ledger row, fetch full provider refund list
          // when a verified failed/canceled refund arrives so any other settled refunds are preserved.
          const verifiedFailedIds = incomingEntries
            .filter((e) => e.verifiedFromProvider && (e.state === 'failed' || e.state === 'canceled'))
            .map((e) => e.id);
          if (
            verifiedFailedIds.length > 0 &&
            !hadPriorLedger &&
            alreadyDbSettled > 0 &&
            stripeSecret &&
            (depLike.deposit_payment_intent_id || depLike.deposit_charge_id)
          ) {
            const full = await fetchAllStripeDepositRefunds(stripeSecret, depLike, fetchImpl, knownIds, {
              manualAttributions: auxOps.attributions
            });
            if (!full.ok) {
              if (full.code !== 'ambiguous_refund_attribution') {
                throw new SafeOperationError('stripe_refund_history', full.code, full.status >= 500 ? full.status : 503);
              }
            } else {
              const byId = new Map<string, LedgerRefundEntry>();
              for (const e of full.refunds) byId.set(e.id, e);
              for (const e of incomingEntries) byId.set(e.id, e);
              incomingEntries.length = 0;
              for (const e of byId.values()) incomingEntries.push(e);
            }
          }

          let depositRefundedCents = alreadyDbSettled;
          let handledReopen = false;
          if (incomingEntries.length > 0) {
            const merged = await mergeDepositLedger(sbCtx, depLike.id, depositCap, incomingEntries, nowIso);
            if (!merged.ok) {
              throw new SafeOperationError('deposit_refund_ledger', 'refund_ledger_unavailable', 503);
            }
            await reconcileDepositRefundOpsFromEntries(sbCtx, depLike.id, incomingEntries, nowIso);

            // Item 4: flag whenever verified failed refund AND ledger settled < row settled (even if ledger already says failed).
            const unackedFailedIds = verifiedFailedIds.filter((fid) => !auxOps.ackedFailedIds.has(fid));
            const ledgerLowerThanRow = verifiedFailedIds.length > 0 && merged.ledger.settledCents < alreadyDbSettled;
            // Item 1: flag pending-then-failed OR first-answer-failed whenever money is still owed.
            const failedWhileMoneyOwed =
              unackedFailedIds.length > 0 &&
              merged.ledger.settledCents < depositCap &&
              depLike.deposit_status !== 'retained';

            if (merged.reopenedRefundIds.length > 0 || ledgerLowerThanRow || failedWhileMoneyOwed) {
              const failedRefId = merged.reopenedRefundIds[0] || unackedFailedIds[0] || verifiedFailedIds[0];
              await flagDepositRefundFailedNeedsReview(sbCtx, depLike, merged.ledger, failedRefId, nowIso);
              handledReopen = true;
            } else {
              // Recompute strictly from full per-refund-ID ledger (never lowered by out-of-order updates).
              depositRefundedCents = Math.min(depositCap, Math.max(alreadyDbSettled, merged.ledger.settledCents));
              if (!depositRefundId && merged.ledger.latestSettledRefundId) {
                depositRefundId = merged.ledger.latestSettledRefundId;
              }
            }
          } else if (fallbackStandaloneSettled > 0) {
            depositRefundedCents = Math.min(depositCap, Math.max(alreadyDbSettled, fallbackStandaloneSettled));
          }

          if (!handledReopen && !flaggedAmbiguous && depositRefundedCents > 0 && depositRefundedCents >= alreadyDbSettled) {
            const settledNowIncreased = depositRefundedCents > alreadyDbSettled;
            const statusNeedsSync = depLike.deposit_status !== 'refunded_full' && (depositCap > 0 && depositRefundedCents >= depositCap);
            if (settledNowIncreased || statusNeedsSync || (!isRefundObj && depositRefundedCents > 0 && depLike.deposit_status === 'collected')) {
              if (depositRefundId) eventRefundId = depositRefundId;
              const fullRefund = depositCap > 0 && depositRefundedCents >= depositCap;
              const newStatus = fullRefund ? 'refunded_full' : 'refunded_partial';
              const patchBody: Record<string, unknown> = {
                deposit_status: newStatus,
                refunded_amount_cents: depositRefundedCents,
                refunded_at: nowIso,
                ...(fullRefund ? { auto_refund_error: null } : {}),
                updated_at: nowIso,
              };
              if (depositRefundId) {
                patchBody.stripe_refund_id = depositRefundId;
                patchBody.deposit_refund_id = depositRefundId;
              }

              const patchDepRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(depLike.id)}`, {
                method: 'PATCH',
                headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
                body: JSON.stringify(patchBody),
              });
              await assertDbOk(patchDepRes, 'patch_deposit_refund_state');

              const bkPatch: Record<string, unknown> = {
                deposit_status: newStatus,
                refunded_amount_cents: depositRefundedCents,
                refunded_at: nowIso,
                updated_at: nowIso,
              };
              if (fullRefund) bkPatch.deposit_released_at = nowIso;
              if (depositRefundId) {
                bkPatch.stripe_refund_id = depositRefundId;
                bkPatch.deposit_refund_id = depositRefundId;
              }
              await syncLinkedBookingForDeposit(sbCtx, depLike, bkPatch);

              if (fullRefund) {
                await resolveDepositReviewOp(sbCtx, depLike.id, depLike.deposit_ref || '', 'deposit_refunded_full', nowIso, { resolveRefundNeedsReview: true });
              }
            }
          }
        } finally {
          await releaseDepositLock(sbCtx, depLike.id, 'webhook', nowIso, lock.leaseToken);
        }
      }
    }

    // 2. Record completed event ONLY after all work succeeded. payload_summary holds ZERO guest PII.
    if (eventId) {
      const payloadSummary: Record<string, unknown> = {
        event_type: eventType,
        object_id: cleanStr(obj.id, 120),
        status: cleanStr(obj.status, 60),
        amount_cents: Number(obj.amount_received ?? obj.amount_refunded ?? obj.amount ?? 0),
        currency: cleanStr(obj.currency, 10),
        booking_ref: cleanStr(meta.booking_ref, 80),
        deposit_ref: cleanStr(meta.deposit_ref, 80),
        checkout_mode: cleanStr(meta.checkout_mode, 40),
      };
      const evRes = await fetchImpl(`${supabaseUrl}/rest/v1/ovr_payment_events?on_conflict=stripe_event_id`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify({
          stripe_event_id: eventId,
          event_type: eventType,
          payment_intent_id: eventPiId,
          charge_id: eventChargeId,
          refund_id: eventRefundId,
          payload_summary: payloadSummary,
          received_at: nowIso,
        }),
      });
      await assertDbOk(evRes, 'insert_ovr_payment_events');
    }

    return new Response(JSON.stringify({ received: true, eventId, eventType }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    const status = err instanceof SafeOperationError ? err.status : 500;
    const code = err instanceof SafeOperationError ? err.code : 'webhook_internal_error';
    const id = err instanceof SafeOperationError ? err.correlationId : undefined;
    safeLog('error', { op: 'stripe_webhook', status, code, id });
    return new Response(JSON.stringify(safeErrorPayload(code, 'Internal webhook error', id)), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleStripeWebhook(req));
}
