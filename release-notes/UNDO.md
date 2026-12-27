# Oilgate Vacation Rentals — Rollback & Undo Runbook (Round 7)

Match the 22 public file changes listed in RELEASE.md against `3bf5f15`. Restore the static baseline first. Keep `.github/workflows/ovr-auto-refund-deposits.yml` and Stripe’s `refund.failed` subscription active until all in-flight refunds and payments are reconciled. Confirm the scheduled workflow still reaches the owner.

The changed functions are `stay-quote`, `create-payment-intent`, `stripe-webhook`, `paypal-create-order`, `paypal-capture-order`, `refund-security-deposit` and `auto-refund-deposits`. Match each restored entry point to its original shared files. Treat `op_lodgify:checking`, `op_lodgify:creating`, `op_lodgify:reconciling` and `op_paypal:processing` as unfinished work.

> **Status:** Rollback runbook only. Do **not** run any rollback, deploy, or push command until LaVante gives his explicit yes.

No database schema migrations were applied, so no destructive SQL rollback is needed.

**CRITICAL:** Do **NOT** roll back `stripe-webhook`, `refund-security-deposit`, or `auto-refund-deposits` while payments or refunds started under the new release are still in flight. Follow the exact order below.

## Live Baseline & Account Check

- **Static site host:** **Cloudflare Pages** project **`oilgate-vacation-rentals`** in the **Oilgate Realty** Cloudflare account (`d89433a4f23085ae180ad50e3ad20812`, `oilgaterealty@gmail.com`'s Account).
  - **WARNING — WRONG ACCOUNT ON THIS PC:** The `wrangler` CLI currently signed in on this PC belongs to **Oilgate AI** (`4c883fbcb3e3d13215ee4bd3c777e91e`). Run `wrangler whoami` FIRST and **STOP** if it does not show `d89433a4f23085ae180ad50e3ad20812`.
- **Previous live deployment to roll back to:** Cloudflare Pages deployment **`6e39db20`** (commit **`3bf5f15`**).
- **Supabase project:** `Oilgate Realty` (`ylvgptemlfdjcnjmhgta`).
- **Saved backup of all 8 old functions:** `C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226`

## Step 1 — Roll back the Cloudflare Pages static site FIRST

```powershell
# 1. MANDATORY account check — STOP immediately if account ID is not d89433a4f23085ae180ad50e3ad20812
wrangler whoami
# If wrangler shows Oilgate AI (4c883fbcb3e3d13215ee4bd3c777e91e), STOP and switch to Oilgate Realty first!

# 2. List deployments to copy the full UUID starting with 6e39db20
$env:CLOUDFLARE_ACCOUNT_ID = "d89433a4f23085ae180ad50e3ad20812"
wrangler pages deployment list --project-name oilgate-vacation-rentals

# 3. Roll back to 6e39db20 (commit 3bf5f15) via Cloudflare Dashboard:
#    Workers & Pages -> oilgate-vacation-rentals -> Deployments -> 6e39db20... -> Rollback to this deployment
#    Or re-upload an allow-list staged copy of 3bf5f15 via stage-site.mjs:
#    git worktree add ../ovr-rollback-3bf5f15 3bf5f15
#    node release-notes/stage-site.mjs --out ../ovr-rollback-staged   (from ../ovr-rollback-3bf5f15)
#    wrangler pages deploy ../ovr-rollback-staged --project-name oilgate-vacation-rentals --branch main
```

What happens immediately after rolling back the static site while the **new** Edge Functions are still live:
- Old `3bf5f15` card checkout omits `expectedTotalCents` -> new `create-payment-intent` refuses safely with HTTP `409` (`page_outdated`, `"Please refresh"`), taking zero money.
- Old `3bf5f15` PayPal checkout creates client-side orders without `op:paypal` -> new `paypal-capture-order` refuses safely with HTTP `409`/`400`, capturing zero money.

## Step 2 — Check for payments made just before the undo (read-only SQL)

Run these read-only queries in the Supabase SQL Editor before rolling back any Edge Function:

```sql
-- 1. Bookings still in flight or not synced to Lodgify (excludes old never-paid pending_payment rows)
SELECT booking_ref, property_id, payment_status, lodgify_sync_status, lodgify_sync_error,
       stripe_payment_intent_id, paypal_order_id, deposit_status, created_at, updated_at
FROM public.ovr_bookings
WHERE payment_status = 'processing'
   OR (payment_status = 'paid' AND COALESCE(lodgify_sync_status, '') <> 'synced')
   OR (
        payment_status = 'pending_payment'
        AND updated_at >= NOW() - INTERVAL '7 days'
        AND (stripe_payment_intent_id IS NOT NULL OR paypal_order_id IS NOT NULL)
      )
ORDER BY updated_at DESC;

-- 2. Open/in-progress operation journal rows (Lodgify, PayPal, points, refunds, locks, reviews)
--    Excludes stale op_paypal:pending rows older than 7 days.
SELECT stripe_event_id, event_type, payment_intent_id, charge_id, refund_id,
       payload_summary, received_at
FROM public.ovr_payment_events
WHERE stripe_event_id LIKE 'op:%'
  AND (
    event_type IN (
      'op_lodgify:creating',
      'op_lodgify:created',
      'op_lodgify:reconciling',
      'op_lodgify:needs_review',
      'op_paypal:processing',
      'op_points:reserved',
      'op_points:needs_review',
      'op_deposit_refund:creating',
      'op_deposit_refund:pending',
      'op_deposit_refund:needs_review',
      'op_deposit_pending:active',
      'op_deposit_review:needs_review',
      'op_deposit_lock:refunding',
      'op_deposit_lock:auto_refund',
      'op_deposit_lock:claim_hold',
      'op_deposit_lock:webhook'
    )
    OR (event_type = 'op_paypal:pending' AND received_at >= NOW() - INTERVAL '7 days')
  )
ORDER BY received_at DESC;
```

## Step 3 — Settle every in-flight payment BEFORE downgrading backend functions

1. **`op_lodgify:creating` / `op_lodgify:created` / `op_lodgify:needs_review`**:
   - Look up `booking_ref` in Lodgify manually first. If present, confirm it and set `lodgify_booking_id` and `lodgify_sync_status = 'synced'` — never create a duplicate booking.
2. **`op_paypal:pending` / `op_paypal:processing`**:
   - Check the `order_id` in PayPal Dashboard (or let the **new** `auto-refund-deposits` sweep re-check it). If captured/`COMPLETED`, let the **new** `paypal-capture-order` finish processing it before downgrading.
3. **`op_points:reserved` / `op_points:needs_review`**:
   - Wait for `stripe-webhook` (`payment_intent.succeeded` or `payment_intent.canceled`) to finalize or release reserved points. Do **not** adjust `points_balance` while a Stripe PI is still open.
4. **`op_deposit_refund:creating` / `pending` / `needs_review` / `op_deposit_review:needs_review` / `op_deposit_lock:*`**:
   - Verify the refund status in Stripe or PayPal Dashboard using `idempotency_key` / `refund_id`. Resolve or settle every row before downgrading refund functions.

## Step 4 — Put the 8 old functions back from backup ONLY after Step 2 is clear

**Keep stripe-webhook, refund-security-deposit, and auto-refund-deposits on the new version** unless you have confirmed zero active `op:deposit-*`, `op:points:*`, or `op:paypal:*` rows remain.

Exact commands to restore the **8 old functions** from `C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226` (keep `--no-verify-jwt` on each):

```powershell
cd C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226

# Checkout creation / capture functions (only after Step 1 site rollback)
supabase functions deploy create-payment-intent --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy paypal-capture-order --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta

# Webhook & refund functions (ONLY after Step 2 returns zero unresolved op:* rows)
supabase functions deploy stripe-webhook --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy auto-refund-deposits --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy refund-security-deposit --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta

# Unchanged backup functions (only needed if accidentally overwritten)
supabase functions deploy didit-create-session --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy didit-webhook --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy guest-account --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
```

## Step 5 — What happens to the 2 NEW functions (`stay-quote`, `paypal-create-order`)

- **Harmless to leave deployed:** Once the site is rolled back to `6e39db20` (`3bf5f15`), nothing calls `stay-quote` or `paypal-create-order`. Leaving them deployed keeps any open cached tab working safely.
- **Optional removal** (only after confirming zero browser tabs still run `?v=20261227r7`):

```powershell
supabase functions delete stay-quote --project-ref ylvgptemlfdjcnjmhgta
supabase functions delete paypal-create-order --project-ref ylvgptemlfdjcnjmhgta
```

Do not drop or delete `op:*` rows from `public.ovr_payment_events` — they are safe audit history and contain zero guest PII.
