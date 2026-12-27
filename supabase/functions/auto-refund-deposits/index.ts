import { safeDbErrorCode, safeLog, SafeOperationError } from '../_shared/safe-error.ts';

// Supabase Edge Function: auto-refund-deposits
// Scheduled automatic refund runner for stay-tied refundable security deposits.
// Clean stays require ZERO host action: every collected deposit where
// now() >= auto_refund_at AND claim_hold = false AND refund IDs are null is
// automatically refunded via Stripe (checking existing Stripe refunds first to
// prevent double refunds) or via PayPal capture refund API for `paypal:` deposits
// with a fixed PayPal-Request-Id per deposit.

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const DEPOSIT_REFUND_PURPOSES = new Set([
  'auto_refundable_security_deposit_refund',
  'damage_claim_resolution_refund',
  'security_deposit_refund'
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
}

async function assertPatchOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`DB PATCH failed [${label}] HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
}

function isDepositAttributedStripeRefund(r: Record<string, unknown>, row: DepositRow): boolean {
  const meta = (r?.metadata || {}) as Record<string, unknown>;
  const purpose = String(meta.purpose || '').trim();
  if (meta.deposit_id && String(meta.deposit_id) === String(row.id)) return true;
  if (meta.deposit_ref && String(meta.deposit_ref) === String(row.deposit_ref)) return true;
  if (DEPOSIT_REFUND_PURPOSES.has(purpose)) return true;
  if (purpose) return false;
  return !row.booking_ref && !row.booking_id;
}

async function findExistingStripeDepositRefunds(
  stripeSecret: string,
  row: DepositRow,
  fetchImpl: typeof fetch
): Promise<{ totalCents: number; latestRefundId: string | null; latestChargeId: string | null }> {
  const queryParam = row.deposit_payment_intent_id
    ? `payment_intent=${encodeURIComponent(row.deposit_payment_intent_id)}`
    : (row.deposit_charge_id ? `charge=${encodeURIComponent(row.deposit_charge_id)}` : '');
  if (!queryParam) return { totalCents: 0, latestRefundId: null, latestChargeId: null };

  const res = await fetchImpl(`https://api.stripe.com/v1/refunds?${queryParam}&limit=100`, {
    headers: { 'Authorization': `Bearer ${stripeSecret}` }
  });
  if (!res.ok) return { totalCents: 0, latestRefundId: null, latestChargeId: null };
  const json = await res.json().catch(() => null);
  const items = Array.isArray(json?.data) ? (json.data as Array<Record<string, unknown>>) : [];
  let sum = 0;
  let latestRefundId: string | null = null;
  let latestChargeId: string | null = null;
  for (const r of items) {
    const st = String(r?.status || '').toLowerCase();
    if (st === 'failed' || st === 'canceled') continue;
    if (!isDepositAttributedStripeRefund(r, row)) continue;
    sum += Math.max(0, Math.round(Number(r?.amount || 0)));
    if (!latestRefundId && typeof r?.id === 'string') latestRefundId = r.id;
    if (!latestChargeId && typeof r?.charge === 'string') latestChargeId = r.charge;
  }
  return {
    totalCents: Math.min(Number(row.deposit_amount_cents || 0), sum),
    latestRefundId,
    latestChargeId
  };
}

async function getPayPalAccessToken(
  clientId: string,
  clientSecret: string,
  apiBase: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const basic = btoa(`${clientId}:${clientSecret}`);
  const res = await fetchImpl(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token ? String(data.access_token) : null;
}

function bookingFilterForRow(row: DepositRow): string | null {
  if (row.booking_ref) return `booking_ref=eq.${encodeURIComponent(row.booking_ref)}`;
  if (row.deposit_payment_intent_id?.startsWith('paypal-order:')) {
    const ordId = row.deposit_payment_intent_id.slice('paypal-order:'.length);
    return `paypal_order_id=eq.${encodeURIComponent(ordId)}`;
  }
  if (row.deposit_payment_intent_id) {
    return `stripe_payment_intent_id=eq.${encodeURIComponent(row.deposit_payment_intent_id)}`;
  }
  return null;
}

export interface AutoRefundDeps {
  fetchImpl?: typeof fetch;
  env?: (key: string) => string | undefined;
  now?: () => Date;
}

export async function handleAutoRefundDeposits(req: Request, deps: AutoRefundDeps = {}): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now ? deps.now() : new Date();
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  const expectedCronSecret = getEnv('OVR_CRON_SECRET') || serviceRoleKey;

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

  const stripeSecret = getEnv('STRIPE_SECRET_KEY') || '';
  const stripeMode = getEnv('STRIPE_MODE') === 'live' ? 'live' : 'test';
  if (stripeMode !== 'live' && stripeSecret.startsWith('sk_live_')) {
    return jsonResponse({ error: 'Refused live Stripe secret key while STRIPE_MODE is not live.' }, 500, origin);
  }

  const paypalClientId = getEnv('PAYPAL_CLIENT_ID') || '';
  const paypalClientSecret = getEnv('PAYPAL_CLIENT_SECRET') || '';
  const paypalApiBase = getEnv('PAYPAL_API_BASE') || 'https://api-m.paypal.com';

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

  const nowMs = now.getTime();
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
    `&deposit_refund_id=is.null` +
    `&auto_refund_at=not.is.null` +
    `&auto_refund_at=lte.${encodeURIComponent(nowIso)}` +
    `&order=auto_refund_at.asc` +
    `&limit=${limit}`;

  const lookupRes = await fetchImpl(queryUrl, { headers: dbHeaders });
  if (!lookupRes.ok) {
    return jsonResponse({ error: 'Unable to query scheduled security deposits.' }, 502, origin);
  }

  const rows = (await lookupRes.json().catch(() => [])) as DepositRow[];
  const candidates = Array.isArray(rows) ? rows : [];

  let checked = 0;
  let refunded = 0;
  let skippedClaimHold = 0;
  let paypalAccessToken: string | null = null;
  const errors: Array<{ depositId: string; depositRef: string; error: string }> = [];
  const refundedDeposits: Array<{
    depositId: string;
    depositRef: string;
    amountCents: number;
    refundId?: string;
    idempotencyKey: string;
    provider?: 'stripe' | 'paypal';
    recordedExisting?: boolean;
    dryRun?: boolean;
  }> = [];

  for (const row of candidates) {
    checked += 1;

    if (row.claim_hold === true) {
      skippedClaimHold += 1;
      continue;
    }

    if (row.deposit_status !== 'collected' || row.stripe_refund_id || row.deposit_refund_id) {
      continue;
    }

    const scheduledMs = row.auto_refund_at ? Date.parse(row.auto_refund_at) : NaN;
    if (!Number.isFinite(scheduledMs) || nowMs < scheduledMs) {
      continue;
    }

    const depositCap = Number(row.deposit_amount_cents || 0);
    const alreadyRefundedDb = Math.max(0, Number(row.refunded_amount_cents || 0));
    const remainingDb = depositCap - alreadyRefundedDb;
    if (!Number.isInteger(remainingDb) || remainingDb <= 0) {
      continue;
    }

    const isPaypalDeposit =
      (typeof row.deposit_charge_id === 'string' && row.deposit_charge_id.startsWith('paypal:')) ||
      (typeof row.deposit_payment_intent_id === 'string' && row.deposit_payment_intent_id.startsWith('paypal-order:'));

    const idempotencyKey = isPaypalDeposit
      ? `ovr-pp-auto-refund-${row.id}`.slice(0, 120)
      : `ovr-auto-refund-${row.id}`.slice(0, 120);

    if (dryRun) {
      refundedDeposits.push({
        depositId: row.id,
        depositRef: row.deposit_ref,
        amountCents: remainingDb,
        idempotencyKey,
        provider: isPaypalDeposit ? 'paypal' : 'stripe',
        dryRun: true
      });
      continue;
    }

    const recordError = async (errCode: string, status?: number) => {
      const safeCode = safeDbErrorCode(errCode, status);
      safeLog('error', { op: 'auto_refund_deposit', status: status || 500, code: safeCode, id: row.id });
      await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          auto_refund_attempted_at: nowIso,
          auto_refund_error: safeCode,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');
      errors.push({ depositId: row.id, depositRef: row.deposit_ref, error: safeCode });
    };

    try {
      const bkFilter = bookingFilterForRow(row);

      if (isPaypalDeposit) {
        if (!row.deposit_charge_id || !row.deposit_charge_id.startsWith('paypal:')) {
          await recordError('PayPal deposit is missing its capture ID (paypal:<captureId>).');
          continue;
        }
        if (!paypalClientId || !paypalClientSecret) {
          await recordError('PayPal credentials are not configured for deposit refund.');
          continue;
        }
        if (!paypalAccessToken) {
          paypalAccessToken = await getPayPalAccessToken(paypalClientId, paypalClientSecret, paypalApiBase, fetchImpl);
        }
        if (!paypalAccessToken) {
          await recordError('Failed to authenticate with PayPal API.');
          continue;
        }

        const captureId = row.deposit_charge_id.slice('paypal:'.length).trim();
        const ppRes = await fetchImpl(`${paypalApiBase}/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${paypalAccessToken}`,
            'Content-Type': 'application/json',
            'PayPal-Request-Id': idempotencyKey
          },
          body: JSON.stringify({
            amount: {
              value: (remainingDb / 100).toFixed(2),
              currency_code: 'USD'
            }
          })
        });
        const ppRefund = await ppRes.json().catch(() => ({}));
        if (!ppRes.ok || !ppRefund?.id) {
          await recordError(String(ppRefund?.message || `PayPal refund failed (HTTP ${ppRes.status}).`));
          continue;
        }

        await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            deposit_status: 'refunded_full',
            deposit_refund_id: String(ppRefund.id),
            refunded_amount_cents: depositCap,
            refunded_at: nowIso,
            auto_refund_attempted_at: nowIso,
            auto_refund_error: null,
            updated_at: nowIso
          })
        }), 'ovr_security_deposits');

        if (bkFilter) {
          await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?${bkFilter}`, {
            method: 'PATCH',
            headers: dbHeaders,
            body: JSON.stringify({
              deposit_status: 'refunded_full',
              deposit_released_at: nowIso,
              deposit_refund_id: String(ppRefund.id),
              refunded_amount_cents: depositCap,
              refunded_at: nowIso,
              updated_at: nowIso
            })
          }), 'ovr_bookings');
        }

        refunded += 1;
        refundedDeposits.push({
          depositId: row.id,
          depositRef: row.deposit_ref,
          amountCents: remainingDb,
          refundId: String(ppRefund.id),
          idempotencyKey,
          provider: 'paypal'
        });
        continue;
      }

      // Stripe deposit path
      if (!stripeSecret) {
        await recordError('Stripe secret key is not configured.');
        continue;
      }
      if (!row.deposit_payment_intent_id && !row.deposit_charge_id) {
        await recordError('Deposit record is missing a Stripe PaymentIntent or Charge ID.');
        continue;
      }

      // FIX 2: Check Stripe for existing deposit refunds BEFORE issuing a new refund.
      const existingStripe = await findExistingStripeDepositRefunds(stripeSecret, row, fetchImpl);
      const effectiveAlready = Math.min(depositCap, Math.max(alreadyRefundedDb, existingStripe.totalCents));
      const remainingCents = Math.max(0, depositCap - effectiveAlready);

      let refundId: string;
      let resolvedChargeId = existingStripe.latestChargeId || row.deposit_charge_id;
      let recordedExisting = false;

      if (remainingCents === 0 && existingStripe.latestRefundId) {
        refundId = existingStripe.latestRefundId;
        recordedExisting = true;
      } else if (remainingCents <= 0) {
        await recordError('Deposit already fully refunded according to Stripe records.');
        continue;
      } else {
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

        const stripeRes = await fetchImpl('https://api.stripe.com/v1/refunds', {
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
          await recordError('stripe_refund_failed', stripeRes.status);
          continue;
        }
        refundId = String(stripeRefund.id);
        if (typeof stripeRefund.charge === 'string') resolvedChargeId = stripeRefund.charge;
      }

      await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_security_deposits?id=eq.${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        headers: dbHeaders,
        body: JSON.stringify({
          deposit_status: 'refunded_full',
          deposit_charge_id: resolvedChargeId,
          deposit_refund_id: refundId,
          stripe_refund_id: refundId,
          refunded_amount_cents: depositCap,
          refunded_at: nowIso,
          auto_refund_attempted_at: nowIso,
          auto_refund_error: null,
          updated_at: nowIso
        })
      }), 'ovr_security_deposits');

      if (bkFilter) {
        await assertPatchOk(await fetchImpl(`${supabaseUrl}/rest/v1/ovr_bookings?${bkFilter}`, {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            deposit_status: 'refunded_full',
            deposit_released_at: nowIso,
            deposit_charge_id: resolvedChargeId,
            deposit_refund_id: refundId,
            stripe_refund_id: refundId,
            refunded_amount_cents: depositCap,
            refunded_at: nowIso,
            updated_at: nowIso
          })
        }), 'ovr_bookings');
      }

      refunded += 1;
      refundedDeposits.push({
        depositId: row.id,
        depositRef: row.deposit_ref,
        amountCents: remainingCents,
        refundId,
        idempotencyKey,
        provider: 'stripe',
        ...(recordedExisting ? { recordedExisting: true } : {})
      });
    } catch (err) {
      const errCode = err instanceof SafeOperationError ? err.code : 'auto_refund_exception';
      const errStatus = err instanceof SafeOperationError ? err.status : 500;
      await recordError(errCode, errStatus);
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
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleAutoRefundDeposits(req));
}
