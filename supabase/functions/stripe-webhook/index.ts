import { syncPaidBookingToLodgify, normalizeGuestName, normalizeGuestEmail, cleanGuestPhone, type OvrBookingRow } from '../_shared/lodgify.ts';
// Supabase Edge Function: stripe-webhook
// Verifies Stripe-Signature HMAC-SHA256, deduplicates stripe_event_id,
// asserts res.ok on DB writes (returning HTTP 500 on transient failure so Stripe retries),
// verifies amount_received/currency, hydrates ovr_security_deposits + ovr_bookings,
// commits deferred loyalty redemptions & referrals atomically on payment_intent.succeeded,
// and handles charge.refunded / charge.refund.updated idempotently.

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyStripeSignature(payload: string, sigHeader: string, secret: string): Promise<boolean> {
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
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) return false;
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
  if (!res.ok) {
    const bodyTxt = await res.text().catch(() => '');
    throw new Error(`DB write failed [${label}] HTTP ${res.status}: ${bodyTxt.slice(0, 200)}`);
  }
  return res;
}

interface StripeBillingDetails { name: string | null; email: string | null; phone: string | null; }

async function fetchStripeBillingDetails(
  stripeSecret: string,
  paymentIntentId: string | null,
  chargeId: string | null,
  eventObj: Record<string, unknown>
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
        const chRes = await fetch(`https://api.stripe.com/v1/charges/${encodeURIComponent(chargeId)}`, { headers: authHeaders });
        if (chRes.ok) {
          const ch = await chRes.json().catch(() => null);
          apply(ch?.billing_details?.name, ch?.billing_details?.email, ch?.billing_details?.phone);
          apply(ch?.shipping?.name, ch?.receipt_email, ch?.shipping?.phone);
        }
      } catch (e) { console.warn('[stripe-webhook] Charge billing lookup failed:', e instanceof Error ? e.message : String(e)); }
    }
    if (paymentIntentId && (!out.name || !out.email || !out.phone)) {
      try {
        const piRes = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge&expand[]=payment_method`, { headers: authHeaders });
        if (piRes.ok) {
          const pi = await piRes.json().catch(() => null);
          apply(pi?.latest_charge?.billing_details?.name, pi?.latest_charge?.billing_details?.email, pi?.latest_charge?.billing_details?.phone);
          apply(pi?.payment_method?.billing_details?.name, pi?.payment_method?.billing_details?.email, pi?.payment_method?.billing_details?.phone);
          apply(pi?.shipping?.name, pi?.receipt_email, pi?.shipping?.phone);
          apply(pi?.latest_charge?.shipping?.name, pi?.latest_charge?.receipt_email, pi?.latest_charge?.shipping?.phone);
        }
      } catch (e) { console.warn('[stripe-webhook] PI billing lookup failed:', e instanceof Error ? e.message : String(e)); }
    }
  }
  return out;
}

interface DepositRecord {
  id: string; deposit_ref?: string | null; deposit_amount_cents: number; refunded_amount_cents: number;
  currency?: string | null; guest_name?: string | null; guest_email?: string | null; guest_phone?: string | null;
  deposit_status: string; deposit_payment_intent_id: string | null; deposit_charge_id: string | null;
}

async function findDepositRecord(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  { paymentIntentId, chargeId, refundId }: { paymentIntentId: string | null; chargeId: string | null; refundId: string | null }
): Promise<DepositRecord | null> {
  const filters: string[] = [];
  if (paymentIntentId) filters.push(`deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`);
  if (chargeId) filters.push(`deposit_charge_id=eq.${encodeURIComponent(chargeId)}`);
  if (refundId) {
    filters.push(`stripe_refund_id=eq.${encodeURIComponent(refundId)}`);
    filters.push(`deposit_refund_id=eq.${encodeURIComponent(refundId)}`);
  }
  for (const filter of filters) {
    const res = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?${filter}&limit=1`, { headers: dbHeaders });
    if (res.ok) {
      const rows = (await res.json().catch(() => [])) as DepositRecord[];
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
  }
  return null;
}

async function commitDeferredLoyaltyAndReferral(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  booking: Record<string, unknown>,
  meta: Record<string, unknown>,
  guestEmail: string | null
): Promise<void> {
  const bookingRef = String(booking.booking_ref || meta.booking_ref || '').trim();
  const pendingPts = Math.max(0, Math.floor(Number(meta.points_pending_deduction || 0)));
  const oilgateUserId = String(meta.oilgate_user_id || booking.oilgate_user_id || '').trim() || null;

  if (pendingPts > 0 && bookingRef) {
    const existingRes = await fetch(
      `${supabaseUrl}/rest/v1/ovr_loyalty_ledger?booking_ref=eq.${encodeURIComponent(bookingRef)}&reason=eq.redemption&limit=1`,
      { headers: dbHeaders }
    );
    await assertDbOk(existingRes, 'check_existing_redemption');
    const existingRows = (await existingRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (!existingRows.length) {
      const acctFilter = oilgateUserId
        ? `oilgate_user_id=eq.${encodeURIComponent(oilgateUserId)}`
        : (guestEmail ? `guest_email=eq.${encodeURIComponent(guestEmail)}` : '');
      if (acctFilter) {
        const acctRes = await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_accounts?${acctFilter}&limit=1`, { headers: dbHeaders });
        await assertDbOk(acctRes, 'fetch_loyalty_account');
        const accts = (await acctRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const acct = accts[0];
        if (acct && acct.id) {
          const curBal = Number(acct.points_balance || 0);
          const actualDeduct = Math.min(curBal, pendingPts);
          if (actualDeduct > 0) {
            const dollarVal = (actualDeduct / 2000).toFixed(2);
            const ledgerRes = await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_ledger`, {
              method: 'POST',
              headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
              body: JSON.stringify({
                account_id: acct.id,
                oilgate_user_id: oilgateUserId || acct.oilgate_user_id || null,
                guest_email: guestEmail || acct.guest_email || null,
                booking_ref: bookingRef,
                points_delta: -actualDeduct,
                reason: 'redemption',
                note: `Redeemed ${actualDeduct} pts (-$${dollarVal}) on booking ${bookingRef}`,
              }),
            });
            await assertDbOk(ledgerRes, 'insert_loyalty_redemption_ledger');

            const newBal = Math.max(0, curBal - actualDeduct);
            const patchAcctRes = await fetch(`${supabaseUrl}/rest/v1/ovr_loyalty_accounts?id=eq.${encodeURIComponent(String(acct.id))}`, {
              method: 'PATCH',
              headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
              body: JSON.stringify({ points_balance: newBal, updated_at: new Date().toISOString() }),
            });
            await assertDbOk(patchAcctRes, 'deduct_loyalty_account_balance');
          }
        }
      }
    }
  }

  const referralCode = String(meta.referral_code || booking.referral_code || '').trim().toUpperCase();
  if (referralCode && bookingRef) {
    const refCheckRes = await fetch(
      `${supabaseUrl}/rest/v1/ovr_referrals?booking_ref=eq.${encodeURIComponent(bookingRef)}&limit=1`,
      { headers: dbHeaders }
    );
    await assertDbOk(refCheckRes, 'check_existing_referral');
    const refRows = (await refCheckRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    if (refRows.length > 0) {
      const patchRefRes = await fetch(
        `${supabaseUrl}/rest/v1/ovr_referrals?id=eq.${encodeURIComponent(String(refRows[0].id))}`,
        {
          method: 'PATCH',
          headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ status: 'booked', updated_at: new Date().toISOString() }),
        }
      );
      await assertDbOk(patchRefRes, 'confirm_referral_booked');
    } else {
      const ownerAcctRes = await fetch(
        `${supabaseUrl}/rest/v1/ovr_loyalty_accounts?referral_code=eq.${encodeURIComponent(referralCode)}&limit=1`,
        { headers: dbHeaders }
      );
      if (ownerAcctRes.ok) {
        const owners = (await ownerAcctRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        const owner = owners[0];
        if (owner) {
          const insRefRes = await fetch(`${supabaseUrl}/rest/v1/ovr_referrals`, {
            method: 'POST',
            headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
            body: JSON.stringify({
              referral_code: referralCode,
              referrer_email: owner.guest_email || null,
              referrer_user_id: owner.oilgate_user_id || null,
              referred_email: guestEmail || null,
              booking_ref: bookingRef,
              status: 'booked',
              points_awarded: 2500,
            }),
          });
          await assertDbOk(insRefRes, 'insert_referral_booked');
        }
      }
    }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET') || '';
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!webhookSecret || !supabaseUrl || !serviceKey) {
    console.error('[stripe-webhook] Missing required secrets');
    return new Response(JSON.stringify({ error: 'Webhook not configured' }), { status: 500 });
  }
  const sigHeader = req.headers.get('stripe-signature') || '';
  const rawBody = await req.text();
  if (!(await verifyStripeSignature(rawBody, sigHeader, webhookSecret))) {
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
    if (eventId) {
      const evRes = await fetch(`${supabaseUrl}/rest/v1/ovr_payment_events?on_conflict=stripe_event_id`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify({
          stripe_event_id: eventId,
          event_type: eventType,
          booking_ref: cleanStr(meta.booking_ref, 80),
          payment_intent_id: eventType.startsWith('payment_intent.') ? cleanStr(obj.id, 120) : cleanStr(obj.payment_intent, 120),
          payload: event,
          processed_at: new Date().toISOString(),
        }),
      });
      await assertDbOk(evRes, 'insert_ovr_payment_events');
      const inserted = (await evRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(inserted) && inserted.length === 0) {
        return new Response(JSON.stringify({ received: true, duplicate: true, eventId }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    const nowIso = new Date().toISOString();

    if (eventType === 'payment_intent.succeeded') {
      const piId = String(obj.id || '');
      const amountReceived = Number(obj.amount_received ?? obj.amount ?? 0);
      const currency = String(obj.currency || '').toLowerCase();
      const bookingRefMeta = cleanStr(meta.booking_ref, 80);

      let booking: (OvrBookingRow & Record<string, unknown>) | null = null;
      if (piId) {
        const bRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}&limit=1`, { headers: dbHeaders });
        await assertDbOk(bRes, 'lookup_booking_by_pi');
        const rows = (await bRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (rows[0]) booking = rows[0];
      }
      if (!booking && bookingRefMeta) {
        const bRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRefMeta)}&limit=1`, { headers: dbHeaders });
        await assertDbOk(bRes, 'lookup_booking_by_ref');
        const rows = (await bRes.json().catch(() => [])) as Array<OvrBookingRow & Record<string, unknown>>;
        if (rows[0]) booking = rows[0];
      }

      if (booking) {
        const expectedTotal = Number(booking.total_cents || 0);
        const expectedCurrency = String(booking.currency || 'usd').toLowerCase();
        if (currency && currency !== expectedCurrency) {
          throw new Error(`Currency mismatch for ${booking.booking_ref}: got ${currency}, expected ${expectedCurrency}`);
        }
        if (expectedTotal > 0 && amountReceived < expectedTotal) {
          throw new Error(`Underpayment for ${booking.booking_ref}: received ${amountReceived}, expected ${expectedTotal}`);
        }

        const chargeId = cleanStr(obj.latest_charge, 120);
        const billing = await fetchStripeBillingDetails(stripeSecret, piId, chargeId, obj);
        const hydratedName = !isPlaceholderGuestName(booking.guest_name)
          ? normalizeGuestName(String(booking.guest_name))
          : (billing.name || normalizeGuestName(String(meta.guest_name || '')) || String(booking.guest_name || 'Guest Checkout'));
        const hydratedEmail = !isPlaceholderGuestEmail(booking.guest_email)
          ? normalizeGuestEmail(booking.guest_email)
          : (billing.email || normalizeGuestEmail(meta.guest_email) || String(booking.guest_email || ''));
        const hydratedPhone = !isMissingGuestPhone(booking.guest_phone)
          ? cleanGuestPhone(booking.guest_phone)
          : (billing.phone || cleanGuestPhone(meta.guest_phone) || '');

        const bookingPatch: Record<string, unknown> = {
          payment_status: 'paid',
          guest_name: hydratedName,
          guest_email: hydratedEmail,
          guest_phone: hydratedPhone,
          stripe_charge_id: chargeId || booking.stripe_charge_id || null,
          updated_at: nowIso,
        };
        const patchBookingRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
          body: JSON.stringify(bookingPatch),
        });
        await assertDbOk(patchBookingRes, 'patch_ovr_bookings_paid');

        const depPatch: Record<string, unknown> = {
          guest_name: hydratedName,
          guest_email: hydratedEmail,
          guest_phone: hydratedPhone,
          deposit_status: 'collected',
          deposit_charge_id: chargeId || null,
          updated_at: nowIso,
        };
        const depFilter = booking.booking_ref
          ? `booking_ref=eq.${encodeURIComponent(String(booking.booking_ref))}`
          : `deposit_payment_intent_id=eq.${encodeURIComponent(piId)}`;
        const patchDepRes = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?${depFilter}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
          body: JSON.stringify(depPatch),
        });
        await assertDbOk(patchDepRes, 'patch_ovr_security_deposits_hydrate');

        await commitDeferredLoyaltyAndReferral(supabaseUrl, dbHeaders, booking, meta, hydratedEmail || null);

        const mergedBooking = { ...booking, ...bookingPatch } as OvrBookingRow;
        await syncPaidBookingToLodgify(supabaseUrl, dbHeaders, mergedBooking, 'Stripe', Deno.env.get('LODGIFY_API_KEY') || '');
      } else {
        const depositRefMeta = cleanStr(meta.deposit_ref, 80);
        let deposit: (DepositRecord & Record<string, unknown>) | null = null;
        if (piId) {
          const dRes = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(piId)}&limit=1`, { headers: dbHeaders });
          await assertDbOk(dRes, 'lookup_deposit_by_pi');
          const rows = (await dRes.json().catch(() => [])) as Array<DepositRecord & Record<string, unknown>>;
          if (rows[0]) deposit = rows[0];
        }
        if (!deposit && depositRefMeta) {
          const dRes = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_ref=eq.${encodeURIComponent(depositRefMeta)}&limit=1`, { headers: dbHeaders });
          await assertDbOk(dRes, 'lookup_deposit_by_ref');
          const rows = (await dRes.json().catch(() => [])) as Array<DepositRecord & Record<string, unknown>>;
          if (rows[0]) deposit = rows[0];
        }

        if (deposit) {
          const expectedDeposit = Number(deposit.deposit_amount_cents || 0);
          const expectedCurrency = String(deposit.currency || 'usd').toLowerCase();
          if (currency && currency !== expectedCurrency) {
            throw new Error(`Currency mismatch for ${deposit.deposit_ref || deposit.id}: got ${currency}, expected ${expectedCurrency}`);
          }
          if (expectedDeposit > 0 && amountReceived < expectedDeposit) {
            throw new Error(`Underpayment for ${deposit.deposit_ref || deposit.id}: received ${amountReceived}, expected ${expectedDeposit}`);
          }

          const chargeId = cleanStr(obj.latest_charge, 120);
          const billing = await fetchStripeBillingDetails(stripeSecret, piId, chargeId, obj);
          const hydratedName = !isPlaceholderGuestName(deposit.guest_name)
            ? normalizeGuestName(String(deposit.guest_name))
            : (billing.name || normalizeGuestName(String(meta.guest_name || '')) || String(deposit.guest_name || 'Guest Checkout'));
          const hydratedEmail = !isPlaceholderGuestEmail(deposit.guest_email)
            ? normalizeGuestEmail(deposit.guest_email)
            : (billing.email || normalizeGuestEmail(meta.guest_email) || String(deposit.guest_email || ''));
          const hydratedPhone = !isMissingGuestPhone(deposit.guest_phone)
            ? cleanGuestPhone(deposit.guest_phone)
            : (billing.phone || cleanGuestPhone(meta.guest_phone) || '');

          const standaloneDepPatch: Record<string, unknown> = {
            guest_name: hydratedName,
            guest_email: hydratedEmail,
            guest_phone: hydratedPhone,
            deposit_status: 'collected',
            deposit_charge_id: chargeId || deposit.deposit_charge_id || null,
            deposit_payment_intent_id: deposit.deposit_payment_intent_id || piId || null,
            updated_at: nowIso,
          };
          const patchStandaloneDepRes = await fetch(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(deposit.id))}`,
            {
              method: 'PATCH',
              headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
              body: JSON.stringify(standaloneDepPatch),
            }
          );
          await assertDbOk(patchStandaloneDepRes, 'patch_ovr_security_deposits_standalone_collected');
        }
      }
    } else if (eventType === 'payment_intent.payment_failed') {
      const piId = String(obj.id || '');
      const depositRefMeta = cleanStr(meta.deposit_ref, 80);
      if (piId) {
        const failRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ payment_status: 'failed', updated_at: nowIso }),
        });
        await assertDbOk(failRes, 'patch_ovr_bookings_failed');

        const failDepRes = await fetch(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(piId)}&deposit_status=eq.pending`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
            body: JSON.stringify({ deposit_status: 'failed', updated_at: nowIso }),
          }
        );
        await assertDbOk(failDepRes, 'patch_ovr_security_deposits_failed');
      } else if (depositRefMeta) {
        const failDepRefRes = await fetch(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_ref=eq.${encodeURIComponent(depositRefMeta)}&deposit_status=eq.pending`,
          {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
            body: JSON.stringify({ deposit_status: 'failed', updated_at: nowIso }),
          }
        );
        await assertDbOk(failDepRefRes, 'patch_ovr_security_deposits_failed_by_ref');
      }
    } else if (eventType === 'charge.refunded' || eventType === 'charge.refund.updated') {
      const isRefundObj = eventType === 'charge.refund.updated';
      const refundId = isRefundObj ? cleanStr(obj.id, 120) : null;
      const chargeId = isRefundObj ? cleanStr(obj.charge, 120) : cleanStr(obj.id, 120);
      const piId = cleanStr(obj.payment_intent, 120);
      const dep = await findDepositRecord(supabaseUrl, dbHeaders, { paymentIntentId: piId, chargeId, refundId });
      if (dep) {
        const refundedCents = isRefundObj
          ? (String(obj.status || '') === 'succeeded' ? Number(obj.amount || dep.refunded_amount_cents || 0) : Number(dep.refunded_amount_cents || 0))
          : Number(obj.amount_refunded || dep.refunded_amount_cents || 0);
        const fullRefund = refundedCents >= Number(dep.deposit_amount_cents || 0) && Number(dep.deposit_amount_cents || 0) > 0;
        const newStatus = fullRefund ? 'refunded' : (refundedCents > 0 ? 'partially_refunded' : dep.deposit_status);
        const patchBody: Record<string, unknown> = {
          deposit_status: newStatus,
          refunded_amount_cents: refundedCents,
          updated_at: nowIso,
        };
        if (fullRefund) patchBody.deposit_released_at = nowIso;
        if (refundId) patchBody.stripe_refund_id = refundId;

        const patchDepRes = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(String(dep.id))}`, {
          method: 'PATCH',
          headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
          body: JSON.stringify(patchBody),
        });
        await assertDbOk(patchDepRes, 'patch_deposit_refund_state');

        if (piId) {
          const bkPatch: Record<string, unknown> = { deposit_status: newStatus, updated_at: nowIso };
          if (fullRefund) bkPatch.deposit_released_at = nowIso;
          const patchBkRes = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(piId)}`, {
            method: 'PATCH',
            headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
            body: JSON.stringify(bkPatch),
          });
          await assertDbOk(patchBkRes, 'patch_booking_refund_state');
        }
      }
    }

    return new Response(JSON.stringify({ received: true, eventId, eventType }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('[stripe-webhook] Processing failed:', err instanceof Error ? err.message : String(err));
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : 'Internal webhook error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});
