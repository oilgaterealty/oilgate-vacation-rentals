# Oilgate Vacation Rentals — Release Runbook (Round 8)

## How the site publishes now (since Dec 31, 2026)

**Merging to `main` publishes the site.** `.github/workflows/publish-site.yml` runs the security gate and every test, uploads the allow-listed public files to Cloudflare Pages, then checks the live site. If the check fails it puts the previous version back and the run fails, which emails the owner. It looks again every 6 hours for a change whose publish never ran.

- **Undo:** GitHub, Actions, **Publish site**, Run workflow, and put the earlier deployment id in **undo**. Each publish prints the id to use. An undone release stays off. Reverting it in `main` publishes by itself; after any other fix, run **Publish site** with **undo** left empty. If GitHub Actions itself is broken, press **Rollback** on the earlier deployment in Cloudflare (Workers & Pages, `oilgate-vacation-rentals`, Deployments).
- **Payment functions stay manual.** Publishing never touches Supabase. If payment pages and function code change together, publishing holds until the functions are released with Steps 1 and 2 below. `node scripts/publish-site.mjs functions` lists exactly which ones to deploy, shared code included. Check each one after deploying, then put the released commit's full id in `release-notes/functions-live.txt` and merge it. That merge publishes the pages.
- **GitHub down or locked:** the live site keeps running, because Cloudflare serves it. On the PC, run `release-notes/publish-without-github.ps1`. It takes the newest code from the GitLab copy, runs the tests and publishes with the same script. `-Undo <id>` puts an earlier version back.
- **The key** is `CLOUDFLARE_PAGES_TOKEN` in the `live-site` environment on GitHub, which only `main` can use. It can edit Cloudflare Pages in the Oilgate Realty account and nothing else. It is saved in Oilgate Keys as `cloudflare-realty-pages-token`.

The steps below are for payment function releases and for publishing by hand.

> **Round 8 runbook.** Payment function releases require explicit approval. Run the pre-release checks below before cutover.

No database schema migrations are required for this release. All atomic locking, operation journals, loyalty reservations, refund ledgers, review flags, and daily alert dedupe rows use the existing `public.ovr_payment_events` table.

## Live Target Accounts & Rollback Baseline

- **Static site host:** **Cloudflare Pages** project **`oilgate-vacation-rentals`** in the **Oilgate Realty** Cloudflare account (`d89433a4f23085ae180ad50e3ad20812`, `oilgaterealty@gmail.com`'s Account).
  - **WARNING — WRONG ACCOUNT ON THIS PC:** The `wrangler` CLI currently signed in on this PC belongs to the **Oilgate AI** Cloudflare account (`4c883fbcb3e3d13215ee4bd3c777e91e`), **NOT** Oilgate Realty. Check `wrangler whoami` FIRST and **STOP** if it does not show `d89433a4f23085ae180ad50e3ad20812`.
  - **NOT** GitHub Pages. GitHub publishes to Cloudflare through `publish-site.yml`.
- **Live now:** run `node scripts/publish-site.mjs status`, or open the latest **Publish site** run. Releases before automatic publishing: `51533633` (commit `ea69636`, Dec 31, PRs 38, 39 and 42), `40311612` (`a97400b`, Dec 31, guest links), `5a581570` (`7c63a1e`, Dec 28), `cb5300b5` (`373e5f2`, Dec 27).
- **Live domain:** `https://vacationrentals.oilgaterealty.com`
- **Supabase project:** `Oilgate Realty` (`ylvgptemlfdjcnjmhgta`, org `rdkektyoqsegzpyqcldn`)
- Deploy the functions below FIRST with their matching shared code. Verify recovery before serving the three public files. No schema or scheduler changes.

## Step 1 — Verify Edge Function secrets (NAMES only — Required vs Optional)

Check `supabase secrets list --project-ref ylvgptemlfdjcnjmhgta` (names only; never print or commit secret values).

| Secret name | Status | Fallback / actual code behavior |
| --- | --- | --- |
| `RESEND_API_KEY` and `OVR_OWNER_EMAIL` | Required for immediate date-conflict alerts | Check the owner recipient and verified sender (`OVR_FROM_EMAIL`) before release. If email cannot be sent, the hourly sweep reports the conflict. |
| `SUPABASE_URL` | **Required** (built-in) | Checkout, webhooks, refunds, and sweep return `503`/`500` if missing. |
| `SUPABASE_SERVICE_ROLE_KEY` | **Required** (built-in) | Same as above; also serves as fallback auth token for `auto-refund-deposits` and `refund-security-deposit` when dedicated tokens are unset. |
| `LODGIFY_API_KEY` | **Required** | Used by `stay-quote`, `create-payment-intent`, `stripe-webhook`, `paypal-create-order`, `paypal-capture-order`, and **`auto-refund-deposits`** (for the hourly paid-booking sync safety sweep). |
| `STRIPE_SECRET_KEY` | **Required** | Used by Stripe intent creation, webhook refund verification/history, manual claim tool, and auto-refund sweep. |
| `STRIPE_MODE` | **Required** (`live` in prod) | Defaults to `test` when unset and refuses live Stripe secret keys unless set to `live`. |
| `STRIPE_WEBHOOK_SECRET` | **Required** | Required for `Stripe-Signature` HMAC verification in `stripe-webhook`. |
| `PAYPAL_CLIENT_ID` | **Required** | Required for PayPal/Venmo order creation, capture, sweep re-checks, and refunds. |
| `PAYPAL_CLIENT_SECRET` | **Required** | Required for PayPal OAuth and fallback HMAC signing of `custom_id`. |
| `OVR_LINK_SECRET` | **Required** for `guest-link` (live since Dec 31, 2026) | Seals guest links and lets `scripts/guest-link.mjs` make them. Saved in Oilgate Keys as `ovr-guest-link-secret`. It has no database, payment or refund access. Changing it ends every link already sent. |
| `OVR_CRON_SECRET` | **Optional** (recommended; set in GitHub Actions) | `auto-refund-deposits` accepts `OVR_CRON_SECRET` OR `SUPABASE_SERVICE_ROLE_KEY` as Bearer token (falls back to `SUPABASE_SERVICE_ROLE_KEY` if unset). |
| `OVR_OWNER_HOME_URL` | **Required** for `guest-profile` and `guest-account` | The back end address the owner's own emails are sent to after signing in. A setting, kept out of the public code. If unset, owner emails still get no guest account, but nothing sends them on. |
| `OVR_ORDER_SIGNING_SECRET` | **Optional** (not set live today) | Falls back to `PAYPAL_CLIENT_SECRET` in `paypal-create-order` and `paypal-capture-order`. |
| `PAYPAL_API_BASE` | **Optional** (not set live today) | Defaults to `https://api-m.paypal.com` (live) in all 4 PayPal functions. |
| `OVR_AUTO_REFUND_DELAY_HOURS` | **Optional** (not set live today) | Defaults to `48` hours after checkout (`create-payment-intent`). |
| `OVR_ADMIN_CLAIM_TOKEN` | **Optional** (not set live today) | **Claim tool behavior without it:** `refund-security-deposit` checks `OVR_ADMIN_CLAIM_TOKEN`, then `OVR_ADMIN_REFUND_TOKEN`, then falls back to `SUPABASE_SERVICE_ROLE_KEY` as the required Bearer token. |
| `OVR_ADMIN_REFUND_TOKEN` | **Optional** (not set live today) | Secondary fallback before `SUPABASE_SERVICE_ROLE_KEY` in `refund-security-deposit`. |

| Edge Function | `verify_jwt` | Secrets read by code |
| --- | --- | --- |
| `stay-quote` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| `create-payment-intent` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`; Optional: `OVR_AUTO_REFUND_DELAY_HOURS` |
| `stripe-webhook` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| `paypal-create-order` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`; Optional: `OVR_ORDER_SIGNING_SECRET`, `PAYPAL_API_BASE` |
| `paypal-capture-order` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`; Optional: `OVR_ORDER_SIGNING_SECRET`, `PAYPAL_API_BASE` |
| `refund-security-deposit` | `false` (`--no-verify-jwt`) | Required: `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`; Optional: `OVR_ADMIN_CLAIM_TOKEN`, `OVR_ADMIN_REFUND_TOKEN`, `PAYPAL_API_BASE` |
| `guest-link` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `OVR_LINK_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| `guest-profile`, `guest-account` | `false` (`--no-verify-jwt`) | Required: `OVR_OWNER_HOME_URL`, `STRIPE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. Oilgate ID decides owner or guest (`_shared/owner-account.ts`). |
| `auto-refund-deposits` | `false` (`--no-verify-jwt`) | Required: `LODGIFY_API_KEY`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`; Optional: `OVR_CRON_SECRET`, `PAYPAL_API_BASE` |

## Step 2 — Deploy functions FIRST

Run `node scripts/publish-site.mjs functions` for the list to deploy now. The list below is the Round 8 one and does not cover later changes.

Deploy the sweep before enabling local PayPal closure. Include `stripe-webhook` because it bundles the changed Lodgify sync, even though its entry point is unchanged. The other five entry points changed directly.

```powershell
supabase functions deploy auto-refund-deposits --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy stripe-webhook --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy paypal-capture-order --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy paypal-create-order --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy create-payment-intent --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy didit-create-session --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
supabase functions deploy guest-link --no-verify-jwt --project-ref ylvgptemlfdjcnjmhgta
```

Smoke-check after function deploy:
- `GET /functions/v1/stay-quote` with valid dates returns `200`, `Cache-Control: no-store`, and exact Lodgify cents.
- `POST /functions/v1/create-payment-intent` without `expectedTotalCents` returns `409` (`page_outdated`) and creates zero Stripe PaymentIntents.
- `POST /functions/v1/paypal-capture-order` with an unsigned/legacy order ID returns `409`/`400` and captures zero money.
- `POST /functions/v1/auto-refund-deposits` with `{"dryRun":true}` returns `200` and writes zero rows.
- `POST /functions/v1/guest-link` with `{"token":"x"}` returns `404`, and with `{"action":"create"}` and no bearer returns `401`.

## Step 3 — Static site SECOND (merging to `main` does this; by hand only if needed)

Never publish the repository root directly. The **only** allowed upload folder is the output of `release-notes/stage-site.mjs`, which enforces an explicit public allow-list and excludes all `.md` files, dotfiles, `tests/`, `supabase/`, `release-notes/`, `scripts/`, and agent files:

```powershell
# 1. MANDATORY account check — STOP immediately if account ID is not d89433a4f23085ae180ad50e3ad20812
wrangler whoami
# If wrangler shows Oilgate AI (4c883fbcb3e3d13215ee4bd3c777e91e), STOP and switch to Oilgate Realty first!

# 2. Preview exact file list and diff vs baseline 373e5f2 (copies nothing)
node release-notes/stage-site.mjs --dry-run

# 3. Stage ONLY allow-listed public files, into a folder that does not exist yet
if (Test-Path ../ovr-site-staged) { throw 'Remove ../ovr-site-staged first' }
node release-notes/stage-site.mjs --out ../ovr-site-staged
if ($LASTEXITCODE) { throw 'Staging failed. Do not deploy.' }

# 4. Verify account again and deploy ONLY ../ovr-site-staged to Cloudflare Pages
$env:CLOUDFLARE_ACCOUNT_ID = "d89433a4f23085ae180ad50e3ad20812"
wrangler pages deployment list --project-name oilgate-vacation-rentals
wrangler pages deploy ../ovr-site-staged --project-name oilgate-vacation-rentals --branch main
```

(Verify the current live deployment ID is recorded before uploading so rollback takes one step.)

## Public changes from `373e5f2`

Only `deposit.html`, `direct/checkout.html` and `payments/universal-payments.js` change. The four matched asset references use `20261227r8c`. Confirm the list with the staging dry run.

## Step 4 — Post-deploy verification

1. Hard-refresh `direct/checkout.html` and confirm `universal-payments.css?v=20261227r8c`, `universal-payments.js?v=20261227r8c`, and `payments-core.js?v=20261227r8c` load with HTTP `200`.
2. Verify hidden discount/deposit rows remain visually hidden (no flex override).
3. Verify multi-night stays with varying nightly rates display plain `N nights` (not `avg × N nights`).
4. Verify the hourly GitHub Actions failure recipient. A 409 returns a code and reference in `needsPerson` once per UTC day. Check for `stripe_succeeded_booking_unpaid` and `lodgify_dates_unavailable`. Reconcile the payment before taking action. Never issue an automatic stay refund for a date conflict.
5. Simulate a delayed payment webhook. Check for one photo ID session and one notification per channel. After a minute without confirmation, use **Check for ID link**. A cached PayPal page with a different typed email must send only to the paid booking contacts.

## Step 5 — Round 8 pre-release checks

### 5a. Stripe webhook endpoint subscribed events (Dashboard check — names only)
Verify in the Stripe Dashboard that the live endpoint pointing to `/functions/v1/stripe-webhook` is subscribed to ALL 8 events below (names only; never paste signing secrets):
- `payment_intent.succeeded`
- `payment_intent.processing`
- `payment_intent.payment_failed`
- `payment_intent.canceled`
- `charge.refunded`
- `charge.refund.updated`
- `refund.updated`
- `refund.failed` was previously reported missing. Verify the subscription and include it at release. This local test run did not check the live endpoint.

### 5b. GitHub Actions workflow branch & failure-email recipient
- `.github/workflows/ovr-auto-refund-deposits.yml` **must** live on the **default branch (`main`)** of `oilgaterealty/oilgate-vacation-rentals` to run on schedule.
  - Keep the existing hourly workflow running. Check its last successful run and confirm coverage of locally closed PayPal orders.
- GitHub emails **whoever last edited** the scheduled workflow file when a run fails. Before release, check `git log -n 1 -- .github/workflows/ovr-auto-refund-deposits.yml` (and GitHub commit author) to confirm it is the owner (`oilgaterealty`).

### 5c. Pre-release read-only check: no PayPal payment is half done
Run this read-only SQL query in the Supabase SQL Editor right before release:

```sql
-- PayPal orders currently pending/processing (recent 7 days for pending)
SELECT stripe_event_id, event_type, payment_intent_id, payload_summary, received_at
FROM public.ovr_payment_events
WHERE event_type IN ('op_paypal:processing','op_paypal:finalizing','op_paypal:watch','op_deposit_checkout:held')
   OR (event_type = 'op_paypal:pending' AND received_at >= NOW() - INTERVAL '7 days')
ORDER BY received_at DESC;

-- Bookings still processing or paid with a pending deposit row
SELECT b.booking_ref, b.payment_status, b.paypal_order_id, b.stripe_payment_intent_id,
       d.deposit_ref, d.deposit_status, b.updated_at
FROM public.ovr_bookings b
LEFT JOIN public.ovr_security_deposits d
  ON (d.booking_ref = b.booking_ref OR d.deposit_payment_intent_id = 'paypal-order:' || b.paypal_order_id)
WHERE b.payment_status = 'processing'
   OR (b.payment_status = 'paid' AND COALESCE(b.deposit_amount_cents, 0) > 0 AND d.deposit_status = 'pending')
ORDER BY b.updated_at DESC;
```

Do not cut over while any `op_paypal:processing` row, `payment_status = 'processing'` booking, or paid booking with `deposit_status = 'pending'` remains unresolved.

