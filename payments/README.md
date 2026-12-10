# Oilgate Universal Online Payments Module

Framework-free, test-guarded Stripe Payment Element + Express Checkout Element checkout module built for static GitHub Pages sites and Supabase Edge Functions.

## Option A Architecture (Confirmed 2026-12-10)
Oilgate Vacation Rentals runs **Option A**:
1. **Lodgify channel sync stays intact** for Airbnb, Vrbo, and Booking.com, and the Lodgify direct-checkout fallback remains enabled while `payments-config.json` is in safe test mode.
2. **Refundable security deposits are actually charged/collected (`capture_method: "automatic"`), never expiring 5-day pre-authorizations.**
   - Card pre-authorization holds expire after ~5–7 days on most issuing banks, leaving longer stays (7, 30, 90+ days) unprotected.
   - Collecting the refundable security deposit via standard immediate capture keeps the deposit secured for the entire stay regardless of length.
   - After checkout inspection, an operator triggers a **one-click full or partial Stripe Refund** via `supabase/functions/refund-security-deposit`.
3. **Standalone deposit links for Lodgify / OTA reservations:**
   - Send guests booked via Airbnb, Vrbo, Booking.com, or Lodgify to:
     `https://vacationrentals.oilgaterealty.com/direct/checkout.html?mode=deposit&reservation=<RESERVATION_ID>&stay=<603326|603323|728474>&channel=<airbnb|vrbo|booking_com|lodgify>`
   - Optional query params: `&amount=100` (USD) or `&amountCents=10000`, `&arrival=YYYY-MM-DD`, `&departure=YYYY-MM-DD`.

## Stripe Refund Window & Processing Fee Policy (Operator Financial Clarity)
- **Refund Window:** Standard Stripe card refunds are supported well past typical stay lengths (**180+ days** and up to **1 year** on major US card networks such as Visa, Mastercard, Discover, and American Express; exact windows vary by card network, issuer, and payment method).
- **Stripe Processing Fees Are Not Returned on Refund:** Stripe **does not return the original payment processing fee** (for example, `2.9% + $0.30` on standard US cards — ~$3.20 on a `$100.00` deposit) when a full or partial refund is issued. Plan deposit economics and channel pricing with that fee in mind.

## Files
- `payments-core.js` — Isomorphic ES module (`PROPERTIES`, `calculateStayQuote`, `calculateDepositQuote`, `parseCheckoutUrlMode`, `buildPaymentIntentPayload`, `validateSecurityDepositRefund`, `resolveRefundWebhookUpdate`, `validatePaymentsConfig`, `buildStripeAppearance`, `buildPaymentElementOptions`, `buildExpressCheckoutOptions`, `buildLodgifyFallbackUrl`, `verifyStripeWebhookSignature`).
- `payments-config.json` — Public client-safe runtime config (`enabled`, `mode`, `stripePublishableKey`, `paymentIntentEndpoint`, `securityDeposit`, `lodgifyChannelSync`, wallet toggles, PayPal/Venmo readiness). **Never place secret keys here.**
- `universal-payments.js` — Browser UI & Stripe Elements / Express Checkout Element mounting adapter (supports direct stay + deposit and standalone `?mode=deposit&reservation=...`).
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
   Both enable strict Row-Level Security and revoke `anon`/`authenticated` table access (`service_role` only).
2. Set Supabase Edge Function secrets:
   - `STRIPE_SECRET_KEY` (`sk_test_...` for test, `sk_live_...` only when `STRIPE_MODE=live`)
   - `STRIPE_MODE` (`test` or `live`)
   - `STRIPE_WEBHOOK_SECRET` (`whsec_...`)
   - `OVR_ADMIN_REFUND_TOKEN` (strong bearer secret for `refund-security-deposit`)
   - Optional: `OVR_DEFAULT_DEPOSIT_CENTS` (defaults to `10000`), `OVR_TAX_RATE` (defaults to `0.1225`)
3. Deploy Edge Functions:
   - `supabase/functions/create-payment-intent`
   - `supabase/functions/refund-security-deposit`
   - `supabase/functions/stripe-webhook`
4. Subscribe Stripe Webhook to events:
   - `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.canceled`
   - `charge.refunded`, `charge.refund.updated` (plus `refund.updated`)

## Post-Checkout Refund API (`refund-security-deposit`)
Send an authenticated `POST` request with `Authorization: Bearer <OVR_ADMIN_REFUND_TOKEN>`:
```json
{
  "depositRef": "OVR-DEP-603326-20261220-AB12CD",
  "action": "refund",
  "refundAmountCents": 10000,
  "inspectionNotes": "Checkout inspection passed: no damage, keys/lock confirmed."
}
```
- Omit `refundAmountCents` to refund the full remaining collected deposit.
- Pass a smaller positive integer `refundAmountCents` for a partial refund (additional partial refunds can follow up to the remaining collected balance; amounts exceeding remaining balance are refused with HTTP `400`).
- Pass `"action": "retain"` with required `inspectionNotes` if damage retention is documented.

## Apple Pay Domain Verification on GitHub Pages
This repository includes `.nojekyll` at the root, so GitHub Pages serves dotfiles under `.well-known/`.
1. Download the domain association file from Stripe Dashboard -> Settings -> Payment methods -> Apple Pay -> Add new domain (`vacationrentals.oilgaterealty.com`).
2. Save it at `.well-known/apple-developer-merchantid-domain-association` in the repository root.
3. Verify `https://vacationrentals.oilgaterealty.com/.well-known/apple-developer-merchantid-domain-association` returns HTTP `200`, then click **Verify** in Stripe Dashboard.

## Reusing in `booking-site-starter` and Site Builder
1. Copy `payments/payments-core.js`, `payments/universal-payments.js`, and `payments/universal-payments.css`.
2. Replace or pass custom `brandTokens` into `buildStripeAppearance(brandTokens)` from the client's `config/client-features.json`.
3. Pass a custom `quoteResolver` (or booking line-item total from `bookingTotal(...)`) and `createIntentEndpoint` pointing to the client's Supabase Edge Function `create-payment-intent`.
4. Deploy `supabase/functions/create-payment-intent`, `supabase/functions/refund-security-deposit`, and `supabase/functions/stripe-webhook` to the client's Supabase project with secrets stored exclusively in Supabase Edge Function secrets.
