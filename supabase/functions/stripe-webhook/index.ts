import { syncPaidBookingToLodgify, type OvrBookingRow } from '../_shared/lodgify.ts';
// Supabase Edge Function: stripe-webhook
// Verifies Stripe-Signature HMAC-SHA256 and updates public.ovr_bookings and
// public.ovr_security_deposits idempotently, including charge.refunded and
// charge.refund.updated events.

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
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
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > 300) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  return signatures.some(sig => timingSafeEqualHex(sig, expectedHex));
}

function isPlaceholderGuestName(val: unknown): boolean {
  const s = String(val ?? '').trim().toLowerCase();
  return !s || s === 'guest checkout' || s === 'direct booking guest' || s === 'guest';
}

function isPlaceholderGuestEmail(val: unknown): boolean {
  const s = String(val ?? '').trim().toLowerCase();
  return !s || s === 'pending@example.invalid' || s.endsWith('.invalid');
}

function isMissingGuestPhone(val: unknown): boolean {
  return String(val ?? '').trim().length === 0;
}

interface StripeBillingDetails {
  name: string | null;
  email: string | null;
  phone: string | null;
}

function cleanStr(val: unknown, maxLen: number): string | null {
  const s = String(val ?? '').trim();
  return s ? s.slice(0, maxLen) : null;
}

async function fetchStripeBillingDetails(
  stripeSecret: string,
  paymentIntentId: string | null,
  chargeId: string | null,
  eventObj: Record<string, unknown>
): Promise<StripeBillingDetails> {
  const out: StripeBillingDetails = { name: null, email: null, phone: null };

  const applyCandidate = (name: unknown, email: unknown, phone: unknown) => {
    if (!out.name && !isPlaceholderGuestName(name)) out.name = cleanStr(name, 120);
    if (!out.email && !isPlaceholderGuestEmail(email)) out.email = cleanStr(String(email ?? '').toLowerCase(), 160);
    if (!out.phone && !isMissingGuestPhone(phone)) out.phone = cleanStr(phone, 40);
  };

  const chargesData = (eventObj.charges as Record<string, unknown> | undefined)?.data;
  const firstCharge = Array.isArray(chargesData) ? (chargesData[0] as Record<string, unknown> | undefined) : undefined;
  const chBilling = (firstCharge?.billing_details || {}) as Record<string, unknown>;
  const shipping = (eventObj.shipping || {}) as Record<string, unknown>;
  applyCandidate(chBilling.name, chBilling.email, chBilling.phone);
  applyCandidate(shipping.name, eventObj.receipt_email, shipping.phone);

  if (stripeSecret && (!out.name || !out.email || !out.phone)) {
    const authHeaders = { 'Authorization': `Bearer ${stripeSecret}` };
    if (chargeId) {
      try {
        const chRes = await fetch(`https://api.stripe.com/v1/charges/${encodeURIComponent(chargeId)}`, { headers: authHeaders });
        if (chRes.ok) {
          const ch = await chRes.json().catch(() => null);
          applyCandidate(ch?.billing_details?.name, ch?.billing_details?.email, ch?.billing_details?.phone);
          applyCandidate(ch?.shipping?.name, ch?.receipt_email, ch?.shipping?.phone);
        }
      } catch (e) {
        console.warn('[stripe-webhook] Charge billing lookup failed:', e instanceof Error ? e.message : String(e));
      }
    }

    if (paymentIntentId && (!out.name || !out.email || !out.phone)) {
      try {
        const piRes = await fetch(
          `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge&expand[]=payment_method`,
          { headers: authHeaders }
        );
        if (piRes.ok) {
          const pi = await piRes.json().catch(() => null);
          applyCandidate(pi?.latest_charge?.billing_details?.name, pi?.latest_charge?.billing_details?.email, pi?.latest_charge?.billing_details?.phone);
          applyCandidate(pi?.payment_method?.billing_details?.name, pi?.payment_method?.billing_details?.email, pi?.payment_method?.billing_details?.phone);
          applyCandidate(pi?.shipping?.name, pi?.receipt_email, pi?.shipping?.phone);
          applyCandidate(pi?.latest_charge?.shipping?.name, pi?.latest_charge?.receipt_email, pi?.latest_charge?.shipping?.phone);
        }
      } catch (e) {
        console.warn('[stripe-webhook] PaymentIntent billing lookup failed:', e instanceof Error ? e.message : String(e));
      }
    }
  }

  return out;
}

interface DepositRecord {
  id: string;
  deposit_amount_cents: number;
  refunded_amount_cents: number;
  deposit_status: string;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
}

async function findDepositRecord(
  supabaseUrl: string,
  dbHeaders: Record<string, string>,
  {
    paymentIntentId,
    chargeId,
    refundId
  }: { paymentIntentId: string | null; chargeId: string | null; refundId: string | null }
): Promise<DepositRecord | null> {
  const filters: string[] = [];
  if (paymentIntentId) filters.push(`deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`);
  if (chargeId) filters.push(`deposit_charge_id=eq.${encodeURIComponent(chargeId)}`);
  if (refundId) {
    filters.push(`stripe_refund_id=eq.${encodeURIComponent(refundId)}`);
    filters.push(`deposit_refund_id=eq.${encodeURIComponent(refundId)}`);
  }

  for (const filter of filters) {
    const res = await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?${filter}&limit=1`, {
      headers: dbHeaders
    });
    if (res.ok) {
      const rows = (await res.json().catch(() => [])) as DepositRecord[];
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405 });
  }

  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET') || '';
  const sigHeader = req.headers.get('stripe-signature') || '';
  if (!webhookSecret || !sigHeader) {
    return new Response(JSON.stringify({ error: 'Missing webhook signature configuration.' }), { status: 400 });
  }

  const rawBody = await req.text();
  const valid = await verifyStripeSignature(rawBody, sigHeader, webhookSecret);
  if (!valid) {
    return new Response(JSON.stringify({ error: 'Invalid Stripe signature.' }), { status: 400 });
  }

  const event = JSON.parse(rawBody);
  const eventId = String(event.id || '');
  const eventType = String(event.type || '');
  const obj = event.data?.object || {};

  const isPaymentIntent = obj.object === 'payment_intent';
  const isCharge = obj.object === 'charge';
  const isRefund = obj.object === 'refund';

  const paymentIntentId: string | null = isPaymentIntent
    ? (obj.id || null)
    : (typeof obj.payment_intent === 'string' ? obj.payment_intent : (obj.payment_intent?.id || null));

  const chargeId: string | null = isCharge
    ? (obj.id || null)
    : isPaymentIntent
      ? (typeof obj.latest_charge === 'string' ? obj.latest_charge : (obj.latest_charge?.id || null))
      : (typeof obj.charge === 'string' ? obj.charge : (obj.charge?.id || null));

  const refundId: string | null = isRefund
    ? (obj.id || null)
    : (obj.refunds?.data?.[0]?.id || null);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (supabaseUrl && serviceRoleKey && eventId) {
    const dbHeaders = {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json'
    };

    const nowIso = new Date().toISOString();

    await fetch(`${supabaseUrl}/rest/v1/ovr_payment_events`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'resolution=ignore-duplicates' },
      body: JSON.stringify({
        stripe_event_id: eventId,
        event_type: eventType,
        payment_intent_id: paymentIntentId,
        charge_id: chargeId,
        refund_id: refundId,
        payload_summary: {
          amount: obj.amount || null,
          amount_refunded: obj.amount_refunded ?? null,
          currency: obj.currency || null,
          status: obj.status || null,
          refunded: obj.refunded ?? null,
          payment_method_types: obj.payment_method_types || null
        }
      })
    });

    if (
      eventType === 'payment_intent.succeeded' ||
      eventType === 'payment_intent.processing' ||
      eventType === 'payment_intent.payment_failed' ||
      eventType === 'payment_intent.canceled'
    ) {
      const bookingStatusMap: Record<string, string> = {
        'payment_intent.succeeded': 'paid',
        'payment_intent.processing': 'processing',
        'payment_intent.payment_failed': 'failed',
        'payment_intent.canceled': 'canceled'
      };
      const nextBookingStatus = bookingStatusMap[eventType];
      const methodType =
        obj.payment_method_types?.[0] ||
        obj.payment_method_details?.type ||
        null;

      if (paymentIntentId) {
        const depositMetaCents = Number(obj.metadata?.deposit_amount_cents || 0);
        const bookingPatch: Record<string, unknown> = {
          payment_status: nextBookingStatus,
          payment_method_type: methodType,
          updated_at: nowIso
        };
        if (chargeId) bookingPatch.deposit_charge_id = chargeId;
        if (eventType === 'payment_intent.succeeded' && depositMetaCents > 0) {
          bookingPatch.deposit_status = 'collected';
        } else if (
          (eventType === 'payment_intent.payment_failed' || eventType === 'payment_intent.canceled') &&
          depositMetaCents > 0
        ) {
          bookingPatch.deposit_status = 'failed';
        }

        await fetch(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`,
          {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify(bookingPatch)
          }
        );

        if (eventType === 'payment_intent.succeeded') {
          await fetch(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`,
            {
              method: 'PATCH',
              headers: dbHeaders,
              body: JSON.stringify({
                deposit_status: 'collected',
                deposit_charge_id: chargeId,
                updated_at: nowIso
              })
            }
          );

          // Hydrate missing/placeholder guest billing details from Stripe BEFORE
          // syncing to Lodgify so express wallet (Apple Pay / Google Pay / Link)
          // bookings persist real name, email, and phone in ovr_bookings and Lodgify.
          try {
            const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
            const lodgifyApiKey = Deno.env.get('LODGIFY_API_KEY') || '';
            const bookingLookup = await fetch(
              `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}&select=id,booking_ref,property_id,checkout_mode,arrival,departure,guests,guest_name,guest_email,guest_phone,lodgify_booking_id,lodgify_reservation_id,lodgify_sync_status&limit=1`,
              { headers: dbHeaders }
            );
            if (bookingLookup.ok) {
              const rows = (await bookingLookup.json().catch(() => [])) as OvrBookingRow[];
              if (Array.isArray(rows) && rows[0]) {
                const bookingRow = { ...rows[0] };
                const needsName = isPlaceholderGuestName(bookingRow.guest_name);
                const needsEmail = isPlaceholderGuestEmail(bookingRow.guest_email);
                const needsPhone = isMissingGuestPhone(bookingRow.guest_phone);

                if (needsName || needsEmail || needsPhone) {
                  const billing = await fetchStripeBillingDetails(stripeSecret, paymentIntentId, chargeId, obj);
                  const billingPatch: Record<string, unknown> = {};
                  if (needsName && billing.name) {
                    billingPatch.guest_name = billing.name;
                    bookingRow.guest_name = billing.name;
                  }
                  if (needsEmail && billing.email) {
                    billingPatch.guest_email = billing.email;
                    bookingRow.guest_email = billing.email;
                  }
                  if (needsPhone && billing.phone) {
                    billingPatch.guest_phone = billing.phone;
                    bookingRow.guest_phone = billing.phone;
                  }
                  if (Object.keys(billingPatch).length > 0) {
                    billingPatch.updated_at = nowIso;
                    await fetch(
                      `${supabaseUrl}/rest/v1/ovr_bookings?id=eq.${encodeURIComponent(bookingRow.id)}`,
                      {
                        method: 'PATCH',
                        headers: dbHeaders,
                        body: JSON.stringify(billingPatch)
                      }
                    );
                  }
                }

                await syncPaidBookingToLodgify(
                  supabaseUrl,
                  dbHeaders,
                  bookingRow,
                  `Stripe (${methodType || 'card'})`,
                  lodgifyApiKey
                );
              }
            }
          } catch (lodgifyErr) {
            console.error('[stripe-webhook] Lodgify push-back error:', lodgifyErr instanceof Error ? lodgifyErr.message : String(lodgifyErr));
          }
        } else if (eventType === 'payment_intent.payment_failed' || eventType === 'payment_intent.canceled') {
          await fetch(
            `${supabaseUrl}/rest/v1/ovr_security_deposits?deposit_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`,
            {
              method: 'PATCH',
              headers: dbHeaders,
              body: JSON.stringify({
                deposit_status: 'failed',
                updated_at: nowIso
              })
            }
          );
        }
      }
    } else if (eventType === 'charge.refunded') {
      const amountRefunded = Number(obj.amount_refunded || 0);
      const amountTotal = Number(obj.amount || 0);
      const existingDeposit = await findDepositRecord(supabaseUrl, dbHeaders, {
        paymentIntentId,
        chargeId,
        refundId
      });

      const effectiveDepositRefunded = existingDeposit
        ? Math.min(amountRefunded, existingDeposit.deposit_amount_cents)
        : amountRefunded;

      const nextDepositStatus = existingDeposit
        ? (effectiveDepositRefunded >= existingDeposit.deposit_amount_cents
            ? 'refunded_full'
            : effectiveDepositRefunded > 0
              ? 'refunded_partial'
              : existingDeposit.deposit_status)
        : (obj.refunded === true ? 'refunded_full' : 'refunded_partial');

      if (existingDeposit) {
        await fetch(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(existingDeposit.id)}`,
          {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify({
              deposit_status: nextDepositStatus,
              deposit_charge_id: chargeId || existingDeposit.deposit_charge_id,
              deposit_refund_id: refundId,
              stripe_refund_id: refundId,
              refunded_amount_cents: effectiveDepositRefunded,
              refunded_at: nowIso,
              updated_at: nowIso
            })
          }
        );
      }

      if (paymentIntentId) {
        const isFullChargeRefund = obj.refunded === true || (amountTotal > 0 && amountRefunded >= amountTotal);
        const bookingPatch: Record<string, unknown> = {
          deposit_status: nextDepositStatus,
          deposit_charge_id: chargeId,
          deposit_refund_id: refundId,
          stripe_refund_id: refundId,
          refunded_amount_cents: effectiveDepositRefunded,
          refunded_at: nowIso,
          updated_at: nowIso
        };
        // Only mark the stay booking itself 'refunded' if the full charge was refunded
        if (isFullChargeRefund) {
          bookingPatch.payment_status = 'refunded';
        }
        await fetch(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`,
          {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify(bookingPatch)
          }
        );
      }
    } else if (eventType === 'charge.refund.updated' || eventType === 'refund.updated') {
      const refundStatus = String(obj.status || '').toLowerCase();
      const refundAmount = Number(obj.amount || 0);
      const existingDeposit = await findDepositRecord(supabaseUrl, dbHeaders, {
        paymentIntentId,
        chargeId,
        refundId
      });

      if (refundStatus === 'succeeded' && existingDeposit) {
        const newRefunded = Math.min(
          existingDeposit.deposit_amount_cents,
          Math.max(Number(existingDeposit.refunded_amount_cents || 0), refundAmount)
        );
        const nextDepositStatus =
          newRefunded >= existingDeposit.deposit_amount_cents ? 'refunded_full' : 'refunded_partial';

        await fetch(
          `${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(existingDeposit.id)}`,
          {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify({
              deposit_status: nextDepositStatus,
              deposit_charge_id: chargeId || existingDeposit.deposit_charge_id,
              deposit_refund_id: refundId,
              stripe_refund_id: refundId,
              refunded_amount_cents: newRefunded,
              refunded_at: nowIso,
              updated_at: nowIso
            })
          }
        );

        const targetPi = paymentIntentId || existingDeposit.deposit_payment_intent_id;
        if (targetPi) {
          await fetch(
            `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(targetPi)}`,
            {
              method: 'PATCH',
              headers: dbHeaders,
              body: JSON.stringify({
                deposit_status: nextDepositStatus,
                deposit_refund_id: refundId,
                stripe_refund_id: refundId,
                refunded_amount_cents: newRefunded,
                refunded_at: nowIso,
                updated_at: nowIso
              })
            }
          );
        }
      }
    }
  }

  return new Response(JSON.stringify({ received: true, eventId, eventType }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
});
