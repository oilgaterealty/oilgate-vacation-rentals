# Oilgate Vacation Rentals — Rollback & Undo Runbook (Round 3)

No database schema migrations were applied, so no destructive SQL rollback is needed.

**CRITICAL:** Do **NOT** roll back `stripe-webhook`, `refund-security-deposit`, or `auto-refund-deposits` while payments or refunds started under the new release are still in flight. Follow the exact order below.

## Step 1 — Roll back the static site FIRST

Deploy the previous static baseline (`3bf5f15`) staged through an allow-list directory (do **not** publish `.md`, dotfiles, `supabase/`, or `tests/`).

```bash
git worktree add ../ovr-rollback-3bf5f15 3bf5f15
# Copy only allow-listed public files from ../ovr-rollback-3bf5f15 and publish to your static host.
```

What happens immediately after rolling back the static site while the **new** Edge Functions are still live:
- Old `3bf5f15` card checkout omits `expectedTotalCents` -> new `create-payment-intent` refuses safely with HTTP `409` (`page_outdated`, `"Please refresh"`), taking zero money.
- Old `3bf5f15` PayPal checkout creates client-side orders without `op:paypal` -> new `paypal-capture-order` refuses safely with HTTP `409`, capturing zero money.

## Step 2 — Check for payments made just before the undo (read-only SQL)

Run these read-only queries in the Supabase SQL Editor before rolling back any Edge Function:

```sql
-- 1. Bookings still in flight or not synced to Lodgify
SELECT booking_ref, property_id, payment_status, lodgify_sync_status, lodgify_sync_error,
       stripe_payment_intent_id, paypal_order_id, deposit_status, created_at, updated_at
FROM public.ovr_bookings
WHERE payment_status IN ('pending_payment', 'processing')
   OR (payment_status = 'paid' AND COALESCE(lodgify_sync_status, '') <> 'synced')
ORDER BY updated_at DESC;

-- 2. Open/in-progress operation journal rows (Lodgify, PayPal, points, refunds, locks)
SELECT stripe_event_id, event_type, payment_intent_id, charge_id, refund_id,
       payload_summary, received_at
FROM public.ovr_payment_events
WHERE stripe_event_id LIKE 'op:%'
  AND event_type IN (
    'op_lodgify:creating',
    'op_lodgify:created',
    'op_lodgify:reconciling',
    'op_lodgify:needs_review',
    'op_paypal:pending',
    'op_paypal:processing',
    'op_points:reserved',
    'op_deposit_refund:creating',
    'op_deposit_refund:pending',
    'op_deposit_lock:refunding',
    'op_deposit_lock:auto_refund',
    'op_deposit_lock:claim_hold'
  )
ORDER BY received_at DESC;
```

## Step 3 — Settle every in-flight payment BEFORE downgrading backend functions

1. **`op_lodgify:creating` / `op_lodgify:created` / `op_lodgify:needs_review`**:
   - Look up the `booking_ref` in Lodgify manually first.
   - If the reservation already exists in Lodgify, confirm its status and update `lodgify_booking_id` and `lodgify_sync_status = 'synced'` in `ovr_bookings` — never create a duplicate booking.
   - If `reason_code = 'lodgify_dates_unavailable'`, the guest has already paid; contact the guest to rebook or refund via Stripe/PayPal.
2. **`op_paypal:pending` / `op_paypal:processing`**:
   - Check the `order_id` in PayPal Dashboard. If captured/`COMPLETED`, let the **new** `paypal-capture-order` finish processing it before downgrading. If abandoned/void, cancel nothing manually and let it expire.
3. **`op_points:reserved`**:
   - Wait for `stripe-webhook` (`payment_intent.succeeded`, `payment_intent.payment_failed`, or `payment_intent.canceled`) to finalize or release the reserved points. Do **not** manually adjust `points_balance` while the Stripe PI is still open.
4. **`op_deposit_refund:creating` / `op_deposit_refund:pending` / `op_deposit_lock:*`**:
   - Check the refund status in Stripe or PayPal Dashboard using the saved `idempotency_key` / `refund_id`. Wait until the refund settles (`succeeded`/`COMPLETED`) or definitively fails (`failed`/`FAILED`) before downgrading `refund-security-deposit` or `auto-refund-deposits`.

## Step 4 — Roll back Edge Functions ONLY after Step 2 returns zero unresolved rows

Once zero paid bookings are unsynced and zero `op:*` rows are stuck in flight:

```bash
# Deploy checkout creation functions back to 3bf5f15 only if returning to full 3bf5f15
supabase functions deploy create-payment-intent --no-verify-jwt
supabase functions deploy paypal-capture-order --no-verify-jwt

# Keep stripe-webhook, refund-security-deposit, and auto-refund-deposits on the new version
# unless you have confirmed zero active op:deposit-* or op:points:* rows remain.
```

Notes:
- Keep `stay-quote` and `paypal-create-order` deployed (or undeploy them only after confirming zero browser tabs still run the new `?v=20261227r3` checkout JS).
- Do not drop or delete `op:*` rows from `ovr_payment_events` — they are safe audit history and contain zero guest PII.
