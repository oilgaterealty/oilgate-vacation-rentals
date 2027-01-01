# Oilgate Universal Online Payments Module

Framework-free, test-guarded Stripe Payment Element + Express Checkout Element checkout module built for static GitHub Pages sites and Supabase Edge Functions.

## Option A Architecture (Stay-Tied Automatic Deposit Refunds — Updated 2026-12-10)
Oilgate Vacation Rentals runs **Option A with zero manual refunds on clean stays**:
1. **Lodgify channel sync stays intact** for Airbnb, Vrbo, and Booking.com, and the Lodgify direct-checkout fallback remains enabled while `payments-config.json` is in safe test mode.
2. **Refundable security deposits are actually charged/collected (`capture_method: "automatic"`), never expiring 5-day pre-authorizations.**
   - Card pre-authorization holds expire after ~5–7 days on most issuing banks, leaving longer stays (7, 30, 90+ days) unprotected.
   - Collecting the refundable security deposit via standard immediate capture keeps the deposit secured for the entire stay regardless of length.
3. **Zero manual refunds on clean stays:**
   - Every collected deposit is tied to `checkin_date` and `checkout_date`, with `auto_refund_at` computed automatically (`checkout_date` + configurable delay, default **48 hours** via `autoRefundDelayHours` / `OVR_AUTO_REFUND_DELAY_HOURS`).
   - Clean stays require **zero host action**: `supabase/functions/auto-refund-deposits` automatically sweeps all collected deposits where `now() >= auto_refund_at AND claim_hold = false AND stripe_refund_id IS NULL` and refunds the full amount via Stripe Refunds API using deterministic `Idempotency-Key` (`ovr-auto-refund-<deposit_id>`).
   - Scheduled execution runs via Supabase `pg_cron` + `pg_net` (when enabled) and the hourly GitHub Actions backup cron (`.github/workflows/ovr-auto-refund-deposits.yml`).
4. **1-Click "Pause Auto-Refund (Damage Claim)" for rare damaged stays:**
   - Only when actual damage occurs does a host click **Pause Auto-Refund (Damage Claim)** (`action: "pause_claim_hold"`), setting `claim_hold = true` on `ovr_security_deposits` and blocking the automatic refund sweep.
   - Once `claim_hold = true`, the host can release/resume auto-refund (`release_claim_hold`), issue a partial/full claim refund (`resolve_partial_refund`), or retain the deposit with documented notes (`retain`).
   - Plain manual refunds on clean stays (`claim_hold = false`) are explicitly refused (HTTP `409`).
5. **Links we send a guest: always make them with `scripts/guest-link.mjs`.**
   - `node scripts/guest-link.mjs deposit B12345678` or `node scripts/guest-link.mjs quote B12345678`. For a quote to someone who is not in Lodgify yet, pass `--stay --checkin --checkout --guests --name --email --phone`.
   - The link opens checkout with the home, dates, guest count, booking number, name, email and phone filled in, so the guest only accepts the terms and pays. The script lists anything we do not have. It needs `OVR_LINK_SECRET`, which can only make and open these links.
   - The address holds one sealed code (`?g=...`). It shows no guest detail and stops working if changed. Name, email and phone come from Lodgify through the `guest-link` function when the guest opens it. A deposit link ends with the check-out day and a quote link with the check-in day. If a stay is extended, send a new one. No link is made for a deposit that is already paid or a quote whose dates are taken.
   - Anyone holding the link can see that guest's name, email and phone, so send it only to the guest.
6. **Older plain deposit links (still work, guest types their details):**
   - Send guests booked via Airbnb, Vrbo, Booking.com, or Lodgify to:
     `https://vacationrentals.oilgaterealty.com/direct/checkout.html?mode=deposit&reservation=<RESERVATION_ID>&stay=<603326|603323|728474>&channel=<airbnb|vrbo|booking_com|lodgify>&checkout=YYYY-MM-DD`
   - Optional query params: `&amount=100` (USD) or `&amountCents=10000`, `&checkin=YYYY-MM-DD` (or `arrival` / `departure`). A valid checkout date is required so `auto_refund_at` is scheduled automatically.

## Stripe Refund Window & Processing Fee Policy (Operator Financial Clarity)
- **Refund Window:** Standard Stripe card refunds are supported well past typical stay lengths (**180+ days** and up to **1 year** on major US card networks such as Visa, Mastercard, Discover, and American Express; exact windows vary by card network, issuer, and payment method).
- **Stripe Processing Fees Are Not Returned on Refund:** Stripe **does not return the original payment processing fee** (for example, `2.9% + $0.30` on standard US cards — ~$3.20 on a `$100.00` deposit) when a full or partial refund is issued. Plan deposit economics and channel pricing with that fee in mind.

## Files
- `payments-core.js` — Isomorphic ES module (`PROPERTIES`, `DEFAULT_AUTO_REFUND_DELAY_HOURS`, `computeAutoRefundAt`, `buildAutoRefundIdempotencyKey`, `evaluateAutoRefundEligibility`, `validateClaimHoldAction`, `calculateStayQuote`, `calculateDepositQuote`, `parseCheckoutUrlMode`, `buildPaymentIntentPayload`, `validateSecurityDepositRefund`, `resolveRefundWebhookUpdate`, `validatePaymentsConfig`, `buildStripeAppearance`, `buildPaymentElementOptions`, `buildExpressCheckoutOptions`, `buildLodgifyFallbackUrl`, `verifyStripeWebhookSignature`).
- `payments-config.json` — Public client-safe runtime config (`enabled`, `mode`, `stripePublishableKey`, `paymentIntentEndpoint`, `securityDeposit.autoRefundDelayHours: 48`, `lodgifyChannelSync`, wallet toggles, PayPal/Venmo readiness). **Never place secret keys here.**
- `universal-payments.js` — Browser UI & Stripe Elements / Express Checkout Element mounting adapter (supports direct stay + deposit and standalone `?mode=deposit&reservation=...&checkout=...`).
- `universal-payments.css` — Mobile-first (`390px` + `1440px`) accessible styles inheriting site CSS custom properties.

## Payment Method Coverage
- **Stripe Payment Element (`automatic_payment_methods: { enabled: true }`):**
  - Credit & Debit Cards (Visa, Mastercard, American Express, Discover)
  - Apple Pay (via Express Checkout Element + Payment Element on Safari/iOS/macOS after domain association)
  - Google Pay (Chrome/Android/desktop)
  - Cash App Pay
  - PayPal (when enabled in Stripe Dashboard)
  - Link
- **Venmo Readiness:** Stripe US does not render Venmo inside Payment Element directly. `payments-config.json` includes `paypalVenmo` readiness (`fundingSources: ["paypal", "venmo"]`) so supplying a PayPal Client ID activates native Venmo + PayPal buttons alongside Stripe without refactoring checkout state.

## Database & Edge Functions
1. Run migrations in order on the dedicated OVR Supabase project:
   - `supabase/migrations/20261210_universal_payments.sql`
   - `supabase/migrations/20261210_universal_payments_deposits.sql`
   - `supabase/migrations/20261210_universal_payments_auto_refund.sql` (adds `checkin_date`, `checkout_date`, `auto_refund_at`, `claim_hold*`, `auto_refund_attempted_at`, `auto_refund_error`, `stripe_refund_id`, sweep index, and guarded `pg_cron` + `pg_net` hook)
   Both existing and follow-up tables enforce strict Row-Level Security and revoke `anon`/`authenticated` table access (`service_role` only).
2. Set Supabase Edge Function secrets:
   - `STRIPE_SECRET_KEY` (`sk_test_...` for test, `sk_live_...` only when `STRIPE_MODE=live`)
   - `STRIPE_MODE` (`test` or `live`)
   - `STRIPE_WEBHOOK_SECRET` (`whsec_...`)
   - `OVR_CRON_SECRET` (strong bearer secret for `auto-refund-deposits` scheduled sweeps; also add `SUPABASE_URL` + `OVR_CRON_SECRET` to GitHub Actions secrets for `.github/workflows/ovr-auto-refund-deposits.yml`)
   - `OVR_ADMIN_REFUND_TOKEN` (or `OVR_ADMIN_CLAIM_TOKEN`, strong bearer secret for `refund-security-deposit` claim hold / resolution)
   - Optional: `OVR_AUTO_REFUND_DELAY_HOURS` (defaults to `48`), `OVR_DEFAULT_DEPOSIT_CENTS` (defaults to `10000`), `OVR_TAX_RATE` (defaults to `0.1225`)
3. Deploy Edge Functions:
   - `supabase/functions/create-payment-intent`
   - `supabase/functions/auto-refund-deposits`
   - `supabase/functions/refund-security-deposit`
   - `supabase/functions/stripe-webhook`
4. Subscribe Stripe Webhook to events:
   - `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.canceled`
   - `charge.refunded`, `charge.refund.updated` (plus `refund.updated`)

## 1-Click Damage Claim Hold & Resolution API (`refund-security-deposit`)
Clean stays require **no API calls** (`auto-refund-deposits` handles full refunds automatically). For rare stays with damage, send an authenticated `POST` request with `Authorization: Bearer <OVR_ADMIN_REFUND_TOKEN>`:
```json
{
  "depositRef": "OVR-DEP-603326-20261220-AB12CD",
  "action": "pause_claim_hold",
  "claimHoldReason": "Scuffed living room wall reported by turnover cleaner",
  "claimHoldBy": "host"
}
```
Supported actions:
- `"pause_claim_hold"` — 1-click **"Pause Auto-Refund (Damage Claim)"** (`claim_hold = true`).
- `"release_claim_hold"` — Allowed only when `claim_hold = true`; clears the hold (`claim_hold = false`) so the scheduled auto-refund runs normally.
- `"resolve_partial_refund"` — Allowed only when `claim_hold = true`; pass positive integer `refundAmountCents` (`<= remaining`) to refund the non-damaged portion via Stripe `/v1/refunds`.
- `"retain"` — Allowed only when `claim_hold = true` with required damage notes to retain the deposit (`deposit_status = "retained"`).

## Apple Pay Domain Verification on GitHub Pages
This repository includes `.nojekyll` at the root, so GitHub Pages serves dotfiles under `.well-known/`.
1. Download the domain association file from Stripe Dashboard -> Settings -> Payment methods -> Apple Pay -> Add new domain (`vacationrentals.oilgaterealty.com`).
2. Save it at `.well-known/apple-developer-merchantid-domain-association` in the repository root.
3. Verify `https://vacationrentals.oilgaterealty.com/.well-known/apple-developer-merchantid-domain-association` returns HTTP `200`, then click **Verify** in Stripe Dashboard.

## Reusing in `booking-site-starter` and Site Builder
1. Copy `payments/payments-core.js`, `payments/universal-payments.js`, and `payments/universal-payments.css`.
2. Replace or pass custom `brandTokens` into `buildStripeAppearance(brandTokens)` from the client's `config/client-features.json`.
3. Pass a custom `quoteResolver` (or booking line-item total from `bookingTotal(...)`) and `createIntentEndpoint` pointing to the client's Supabase Edge Function `create-payment-intent`.
4. Deploy `supabase/functions/create-payment-intent`, `supabase/functions/auto-refund-deposits`, `supabase/functions/refund-security-deposit`, and `supabase/functions/stripe-webhook` to the client's Supabase project with secrets stored exclusively in Supabase Edge Function secrets.
