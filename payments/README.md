# Oilgate Universal Online Payments Module

Framework-free, test-guarded Stripe Payment Element + Express Checkout Element checkout module built for static GitHub Pages sites and Supabase Edge Functions.

## Files
- `payments-core.js` — Isomorphic ES module (`PROPERTIES`, `calculateStayQuote`, `validatePaymentsConfig`, `buildStripeAppearance`, `buildPaymentElementOptions`, `buildExpressCheckoutOptions`, `buildLodgifyFallbackUrl`, `verifyStripeWebhookSignature`).
- `payments-config.json` — Public client-safe runtime config (`enabled`, `mode`, `stripePublishableKey`, `paymentIntentEndpoint`, wallet toggles, PayPal/Venmo readiness). **Never place secret keys here.**
- `universal-payments.js` — Browser UI & Stripe Elements / Express Checkout Element mounting adapter.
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

## Apple Pay Domain Verification on GitHub Pages
This repository includes `.nojekyll` at the root, so GitHub Pages serves dotfiles under `.well-known/`.
1. Download the domain association file from Stripe Dashboard -> Settings -> Payment methods -> Apple Pay -> Add new domain (`vacationrentals.oilgaterealty.com`).
2. Save it at `.well-known/apple-developer-merchantid-domain-association` in the repository root.
3. Verify `https://vacationrentals.oilgaterealty.com/.well-known/apple-developer-merchantid-domain-association` returns HTTP `200`, then click **Verify** in Stripe Dashboard.

## Reusing in `booking-site-starter` and Site Builder
1. Copy `payments/payments-core.js`, `payments/universal-payments.js`, and `payments/universal-payments.css`.
2. Replace or pass custom `brandTokens` into `buildStripeAppearance(brandTokens)` from the client's `config/client-features.json`.
3. Pass a custom `quoteResolver` (or booking line-item total from `bookingTotal(...)`) and `createIntentEndpoint` pointing to the client's Supabase Edge Function `create-payment-intent`.
4. Deploy `supabase/functions/create-payment-intent` and `supabase/functions/stripe-webhook` to the client's Supabase project with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` stored exclusively in Supabase Edge Function secrets.
