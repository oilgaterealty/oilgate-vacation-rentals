# Oilgate Vacation Rentals — Release Runbook (Round 3)

No database schema migrations are required for this release. All atomic locking, operation journals, loyalty reservations, and refund ledgers use the existing `public.ovr_payment_events` table.

**Strict release order:** Deploy **all 7 Edge Functions FIRST**, verify their health, then stage and deploy the static site **SECOND**. (Old `3bf5f15` pages talking to new functions refuse safely with HTTP `409` `"Please refresh"` and take zero money; new pages hitting missing `stay-quote` / `paypal-create-order` functions cannot enable pay buttons.)

## Step 1 — Verify required Edge Function secrets (NAMES only — never commit values)

Confirm these secret names exist in Supabase Edge Function secrets before deploying:

| Edge Function | `verify_jwt` | Required secret names |
| --- | --- | --- |
| `stay-quote` | `false` (`--no-verify-jwt`) | `LODGIFY_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |
| `create-payment-intent` | `false` (`--no-verify-jwt`) | `LODGIFY_API_KEY`, `OVR_AUTO_REFUND_DELAY_HOURS`, `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |
| `stripe-webhook` | `false` (`--no-verify-jwt`) | `LODGIFY_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |
| `paypal-create-order` | `false` (`--no-verify-jwt`) | `LODGIFY_API_KEY`, `OVR_ORDER_SIGNING_SECRET`, `PAYPAL_API_BASE`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |
| `paypal-capture-order` | `false` (`--no-verify-jwt`) | `LODGIFY_API_KEY`, `OVR_ORDER_SIGNING_SECRET`, `PAYPAL_API_BASE`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |
| `refund-security-deposit` | `false` (`--no-verify-jwt`) | `OVR_ADMIN_CLAIM_TOKEN`, `OVR_ADMIN_REFUND_TOKEN`, `PAYPAL_API_BASE`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |
| `auto-refund-deposits` | `false` (`--no-verify-jwt`) | `OVR_CRON_SECRET`, `PAYPAL_API_BASE`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` |

## Step 2 — Deploy all 7 Edge Functions FIRST (`--no-verify-jwt`)

```bash
supabase functions deploy stay-quote --no-verify-jwt
supabase functions deploy create-payment-intent --no-verify-jwt
supabase functions deploy stripe-webhook --no-verify-jwt
supabase functions deploy paypal-create-order --no-verify-jwt
supabase functions deploy paypal-capture-order --no-verify-jwt
supabase functions deploy refund-security-deposit --no-verify-jwt
supabase functions deploy auto-refund-deposits --no-verify-jwt
```

Smoke-check after function deploy:
- `POST /functions/v1/stay-quote` with valid dates returns `200`, `Cache-Control: no-store`, and exact Lodgify cents.
- `POST /functions/v1/create-payment-intent` without `expectedTotalCents` returns `409` (`page_outdated`) and creates zero Stripe PaymentIntents.
- `POST /functions/v1/paypal-capture-order` with an unsigned/legacy order ID returns `409`/`400` and captures zero money.

## Step 3 — Stage and deploy the static site SECOND (allow-list only)

Never publish the repository root directly. Always stage through `release-notes/stage-site.mjs`, which enforces an explicit public allow-list and excludes all `.md` files, dotfiles, `tests/`, `supabase/`, `release-notes/`, `scripts/`, and agent files:

```bash
# Preview exact file list and diff vs baseline 3bf5f15 (copies nothing)
node release-notes/stage-site.mjs --dry-run

# Copy ONLY allow-listed public files to a clean staging directory
node release-notes/stage-site.mjs --out ../ovr-site-staged
```

Publish the contents of `../ovr-site-staged` to your static host. Do **not** include `.github/`, `.nojekyll`, `DESIGN.md`, `ROADMAP.md`, `STITCH_CONTEXT.md`, `payments/README.md`, `release-notes/`, `supabase/`, or `tests/`.

## Verified dry-run summary vs `3bf5f15`

- Public files staged: **230** (vs `3bf5f15`: **0 added**, **0 removed**, **19 modified**)
- Non-public files excluded: **51** (all `.md`, dotfiles, `release-notes/*`, `supabase/*`, `tests/*`)
- Modified public files (19):
  - `404.html`, `account.html`, `data/properties.json`, `deposit.css`, `deposit.html`, `direct/checkout.html`, `direct/index.html`, `index.html`, `oilgate-at-parkgate.html`, `payments/payments-config.json`, `payments/payments-core.js`, `payments/universal-payments.css`, `payments/universal-payments.js`, `unit-1-at-oilgate-at-oakdale.html`, `unit-2-at-oilgate-at-oakdale.html`, `v5-preview/assets/pepper-booking.js`, `v5-preview/assets/pepper-core.js`, `v5-preview/assets/pepper-knowledge.json`, `v5-preview/assets/pepper.js`

Note: `direct/checkout.html`, `payments/universal-payments.js`, and `deposit.html` carry bumped `?v=20261227r3` cache-busting parameters so browsers immediately fetch the updated CSS/JS.

## Step 4 — Post-deploy verification

1. Hard-refresh `direct/checkout.html` and confirm `universal-payments.css?v=20261227r3`, `universal-payments.js?v=20261227r3`, and `payments-core.js?v=20261227r3` load with HTTP `200`.
2. Verify hidden discount/deposit rows remain visually hidden (no flex override).
3. Verify multi-night stays with varying nightly rates display plain `N nights` (not `avg × N nights`).
4. Monitor `ovr_payment_events` for any `op_lodgify:needs_review` or stuck `op_deposit_refund:creating` rows during the first 24 hours.
