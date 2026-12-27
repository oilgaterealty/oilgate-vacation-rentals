// Supabase Edge Function: auto-refund-deposits
// Scheduled automatic refund runner for stay-tied refundable security deposits.
// Clean stays require ZERO host action: every collected deposit where
// now() >= auto_refund_at AND claim_hold = false AND stripe_refund_id IS NULL
// is automatically refunded in full via Stripe Refunds API with deterministic
// Idempotency-Key (`ovr-auto-refund-<deposit_id>`).

import {
  getPayPalAccessToken,
  isPayPalDepositRow,
  refundPayPalCapture
} from '../_shared/paypal.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-ovr-cron-secret',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin)
    }
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface DepositRow {
  id: string;
  deposit_ref: string;
  booking_id: string | null;
  booking_ref: string | null;
  property_id: string;
  channel_source: string;
  lodgify_reservation_id: string | null;
  checkin_date: string | null;
  checkout_date: string | null;
  auto_refund_at: string | null;
  claim_hold: boolean;
  claim_hold_reason: string | null;
  deposit_amount_cents: number;
  refunded_amount_cents: number;
  deposit_status: string;
  deposit_payment_intent_id: string | null;
  deposit_charge_id: string | null;
  deposit_refund_id: string | null;
  stripe_refund_id: string | null;
  payment_method_type?: string | null;
  paypal_order_id?: string | null;
  paypal_capture_id?: string | null;
  paypal_refund_id?: string | null;
}

async function assertPatchOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`DB PATCH failed [${label}] HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const expectedCronSecret = Deno.env.get('OVR_CRON_SECRET') || serviceRoleKey;

  if (!expectedCronSecret) {
    return jsonResponse({ error: 'Cron authorization secret is not configured on the server.' }, 503, origin);
  }

  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const bearerToken = bearerMatch ? bearerMatch[1].trim() : '';
  const headerCronSecret = (req.headers.get('x-ovr-cron-secret') || '').trim();
  const presentedToken = bearerToken || headerCronSecret;

  const authorized =
    Boolean(presentedToken) &&
    (timingSafeEqual(presentedToken, expectedCronSecret) ||
      (Boolean(serviceRoleKey) && timingSafeEqual(presentedToken, serviceRoleKey)));

  if (!authorized) {
    return jsonResponse({ error: 'Unauthorized: valid cron bearer token is required.' }, 401, origin);
  }

  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  const stripeMode = Deno.env.get('STRIPE_MODE') === 'live' ? 'live' : 'test';
  const paypalClientId = Deno.env.get('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = Deno.env.get('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = Deno.env.get('PAYPAL_API_BASE') || 'https://api-m.paypal.com';
  const hasPayPalConfig = Boolean(paypalClientId && paypalClientSecret);

  if (!stripeSecret && !hasPayPalConfig) {
    return jsonResponse({ error: 'Neither Stripe nor PayPal refund credentials are configured.' }, 503, origin);
  }
  if (stripeSecret && stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
    return jsonResponse({ error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' }, 500, origin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Supabase service configuration is missing.' }, 503, origin);
  }

  let body: Record<string, unknown> = {};
  try {
    const rawText = await req.text();
    if (rawText.trim()) {
      body = JSON.parse(rawText);
    }
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400, origin);
  }

  const dryRun = body.dryRun === true || body.dryRun === 'true';
  const requestedLimit = Number(body.limit ?? 50);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(100, Math.max(1, requestedLimit))
    : 50;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  const queryUrl =
    `${supabaseUrl}/rest/v1/ovr_security_deposits` +
    `?deposit_status=eq.collected` +
    `&stripe_refund_id=is.null` +
    `&paypal_refund_id=is.null` +
    `&deposit_refund_id=is.null` +
    `&auto_refund_at=not.is.null` +
    `&auto_refund_at=lte.${encodeURIComponent(nowIso)}` +
    `&order=auto_refund_at.asc` +
    `&limit=${limit}`;

  const lookupRes = await fetch(queryUrl, { headers: dbHeaders });
  if (!lookupRes.ok) {
    return jsonResponse({ error: 'Unable to query scheduled security deposits.' }, 502, origin);
  }

  const rows = (await lookupRes.json().catch(() => [])) as DepositRow[];
  const candidates = Array.isArray(rows) ? rows : [];

  let checked = 0;
  let refunded = 0;
  let skippedClaimHold = 0;
  const errors: Array<{ depositId: string; depositRef: string; error: string }> = [];
  const refundedDeposits: Array<{
    depositId: string;
    depositRef: string;
    amountCents: number;
    refundId?: string;
    idempotencyKey: string;
    dryRun?: boolean;
  }> = [];

  let cachedPayPalToken: string | null = null;

  for (const row of candidates) {
    checked += 1;

    if (row.claim_hold === true) {
      skippedClaimHold += 1;
      continue;
    }

    if (row.deposit_status !== 'collected' || row.stripe_refund_id || row.paypal_refund_id || row.deposit_refund_id) {
      continue;
    }

    const scheduledMs = row.auto_refund_at ? Date.parse(row.auto_refund_at) : NaN;
    if (!Number.isFinite(scheduledMs) || nowMs < scheduledMs) {
      continue;
    }

    const alreadyRefunded = Number(row.refunded_amount_cents || 0);
    const remainingCents = Number(row.deposit_amount_cents || 0) - alreadyRefunded;
    if (!Number.isInteger(remainingCents) || remainingCents <= 0) {
      continue;
    }

    const idempotencyKey = `ovr-auto-refund-${row.id}`.slice(0, 120);

    if (dryRun) {
      refundedDeposits.push({
        depositId: row.id,
        depositRef: row.deposit_ref,
        amountCents: remainingCents,
        idempotencyKey,
        dryRun: true
      });
      continue;
    }

    if (isPayPalDepositRow(row)) {
      const captureId = String(row.paypal_capture_id || '').trim();
      if (!captureId) {
        const missingErr = 'PayPal/Venmo deposit record is missing a paypal_capture_id.';
        await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            auto_refund_attempted_at: nowIso,
            auto_refund_error: missingErr,
            updated_at: nowIso
          })
        }), 'ovr_security_deposits');
        errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: missingErr });
        continue;
      }

      if (!hasPayPalConfig) {
        const missingCfgErr = 'PayPal server credentials are not configured for PayPal deposit refunds.';
        await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            auto_refund_attempted_at: nowIso,
            auto_refund_error: missingCfgErr,
            updated_at: nowIso
          })
        }), 'ovr_security_deposits');
        errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: missingCfgErr });
        continue;
      }

      try {
        if (!cachedPayPalToken) {
          cachedPayPalToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase);
        }
        if (!cachedPayPalToken) {
          throw new Error('Failed to authenticate with PayPal OAuth API.');
        }

        const ppRefund = await refundPayPalCapture({
          apiBase: paypalApiBase,
          accessToken: cachedPayPalToken,
          captureId,
          amountCents: remainingCents,
          requestId: idempotencyKey,
          noteToPayer: `Automatic refundable security deposit refund (${row.deposit_ref})`
        });

        if (!ppRefund.ok || !ppRefund.refundId) {
          const ppErr = ppRefund.error || 'PayPal refund failed.';
          await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify({
              auto_refund_attempted_at: nowIso,
              auto_refund_error: ppErr,
              updated_at: nowIso
            })
          }), 'ovr_security_deposits');
          errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: ppErr });
          continue;
        }

        await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            deposit_status: 'refunded_full',
            deposit_released_at: nowIso,
            deposit_refund_id: ppRefund.refundId,
            paypal_refund_id: ppRefund.refundId,
            refunded_amount_cents: row.deposit_amount_cents,
            refunded_at: nowIso,
            auto_refund_attempted_at: nowIso,
            auto_refund_error: null,
            updated_at: nowIso
          })
        }), 'ovr_security_deposits');

        const bookingFilter = row.deposit_payment_intent_id
          ? `stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`
          : (row.paypal_order_id ? `paypal_order_id=eq.${encodeURIComponent(row.paypal_order_id)}` : '');

        if (bookingFilter) {
          await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?${bookingFilter}`, {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify({
              deposit_status: 'refunded_full',
              deposit_released_at: nowIso,
              deposit_refund_id: ppRefund.refundId,
              paypal_refund_id: ppRefund.refundId,
              refunded_amount_cents: row.deposit_amount_cents,
              refunded_at: nowIso,
              updated_at: nowIso
            })
          });
        }

        refunded += 1;
        refundedDeposits.push({
          depositId: row.id,
          depositRef: row.deposit_ref,
          amountCents: remainingCents,
          refundId: ppRefund.refundId,
          idempotencyKey
        });
      } catch (err) {
        const errMsg = String(err instanceof Error ? err.message : err || 'Unexpected PayPal auto-refund error.').slice(0, 500);
        await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            auto_refund_attempted_at: nowIso,
            auto_refund_error: errMsg,
            updated_at: nowIso
          })
        }), 'ovr_security_deposits');
        errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: errMsg });
      }
      continue;
    }

    if (!stripeSecret) {
      const missingStripeErr = 'Stripe secret key is not configured for Stripe deposit refund.';
      await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          auto_refund_attempted_at: nowIso,
          auto_refund_error: missingStripeErr,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: missingStripeErr });
      continue;
    }

    if (!row.deposit_payment_intent_id && !row.deposit_charge_id) {
      const missingErr = 'Deposit record is missing a Stripe PaymentIntent or Charge ID.';
      await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          auto_refund_attempted_at: nowIso,
          auto_refund_error: missingErr,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: missingErr });
      continue;
    }

    const formParams = new URLSearchParams();
    if (row.deposit_payment_intent_id) {
      formParams.set('payment_intent', row.deposit_payment_intent_id);
    } else if (row.deposit_charge_id) {
      formParams.set('charge', row.deposit_charge_id);
    }
    formParams.set('amount', String(remainingCents));
    formParams.set('reason', 'requested_by_customer');
    formParams.set('metadata[purpose]', 'auto_refundable_security_deposit_refund');
    formParams.set('metadata[auto_refund]', 'true');
    formParams.set('metadata[deposit_id]', row.id);
    formParams.set('metadata[deposit_ref]', row.deposit_ref);
    formParams.set('metadata[property_id]', row.property_id);
    if (row.checkout_date) {
      formParams.set('metadata[checkout_date]', row.checkout_date);
    }
    if (row.lodgify_reservation_id) {
      formParams.set('metadata[lodgify_reservation_id]', row.lodgify_reservation_id);
    }

    try {
      const stripeRes = await fetch('https://api.stripe.com/v1/refunds', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${stripeSecret}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': idempotencyKey
        },
        body: formParams.toString()
      });

      const stripeRefund = await stripeRes.json().catch(() => ({}));
      if (!stripeRes.ok || !stripeRefund?.id) {
        const stripeErr = String(stripeRefund?.error?.message || `Stripe refund failed (HTTP ${stripeRes.status}).`).slice(0, 500);
        await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            auto_refund_attempted_at: nowIso,
            auto_refund_error: stripeErr,
            updated_at: nowIso
          })
        }), 'ovr_security_deposits');
        errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: stripeErr });
        continue;
      }

      const resolvedChargeId =
        typeof stripeRefund.charge === 'string' ? stripeRefund.charge : row.deposit_charge_id;

      await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: 'refunded_full',
          deposit_released_at: nowIso,
          deposit_charge_id: resolvedChargeId,
          deposit_refund_id: stripeRefund.id,
          stripe_refund_id: stripeRefund.id,
          refunded_amount_cents: row.deposit_amount_cents,
          refunded_at: nowIso,
          auto_refund_attempted_at: nowIso,
          auto_refund_error: null,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');

      if (row.deposit_payment_intent_id) {
        await fetch(
          `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`,
          {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify({
              deposit_status: 'refunded_full',
              deposit_released_at: nowIso,
              deposit_charge_id: resolvedChargeId,
              deposit_refund_id: stripeRefund.id,
              stripe_refund_id: stripeRefund.id,
              refunded_amount_cents: row.deposit_amount_cents,
              refunded_at: nowIso,
              updated_at: nowIso
            })
          }
        );
      }

      refunded += 1;
      refundedDeposits.push({
        depositId: row.id,
        depositRef: row.deposit_ref,
        amountCents: remainingCents,
        refundId: stripeRefund.id,
        idempotencyKey
      });
    } catch (err) {
      const errMsg = String(err instanceof Error ? err.message : err || 'Unexpected auto-refund error.').slice(0, 500);
      await assertPatchOk(await fetch(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          auto_refund_attempted_at: nowIso,
          auto_refund_error: errMsg,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: errMsg });
    }
  }

  return jsonResponse({
      ok: errors.length === 0,
      mode: stripeMode,
      dryRun,
      runAt: nowIso,
      checked,
      refunded,
      skipped_claim_hold: skippedClaimHold,
      errors,
      refundedDeposits
    },
    errors.length > 0 ? 500 : 200,
    origin
  );
});
