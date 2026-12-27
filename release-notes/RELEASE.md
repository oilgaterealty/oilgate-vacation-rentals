# Release Plan — Oilgate Vacation Rentals Pricing Fix

> **Status:** LOCAL TEST COPY ONLY (`fix/lodgify-prices` in `C:\Users\vtae4\Oilgate-Builds\ovr-price-fix-20261226`).
> Do **not** run any step below until LaVante gives explicit approval to go live.

## Target Accounts & Projects

- **Supabase project:** `Oilgate Realty` (`ylvgptemlfdjcnjmhgta`, org `rdkektyoqsegzpyqcldn`)
- **Static site repository:** GitHub `oilgaterealty/oilgate-vacation-rentals` (`main` branch, GitHub Pages)
- **Live domain:** `https://vacationrentals.oilgaterealty.com`
- **No database migrations required.** All existing tables (`ovr_bookings`, `ovr_security_deposits`, `ovr_deposit_policy_tiers`, `ovr_loyalty_accounts`) stay as-is.

## Required Supabase Secrets (by name only — verify they already exist)

Do **not** print or paste values into chat or files. Confirm these names exist in project `ylvgptemlfdjcnjmhgta`:

- `LODGIFY_API_KEY` (required — live `/v2/quote` and `/v2/availability`)
- `STRIPE_SECRET_KEY` (required)
- `STRIPE_MODE` (required — `live` in production)
- `PAYPAL_CLIENT_ID` (required)
- `PAYPAL_CLIENT_SECRET` (required — also used to sign PayPal order `custom_id` bindings unless `OVR_ORDER_SIGNING_SECRET` is set)
- `PAYPAL_API_BASE` (optional; defaults to `https://api-m.paypal.com`)
- `SUPABASE_URL` (built-in)
- `SUPABASE_SERVICE_ROLE_KEY` (built-in)
- `OVR_ORDER_SIGNING_SECRET` (optional; falls back to `PAYPAL_CLIENT_SECRET`)
- `OVR_DEFAULT_DEPOSIT_CENTS` (optional)
- `OVR_AUTO_REFUND_DELAY_HOURS` (optional; defaults to `48`)

## Exact Deploy Order (Prevents Old-Page / New-Server Charge Mismatches)

Deploy the **new** read-only and order-creation endpoints **first**, then update the existing payment endpoints, then immediately publish the static site so browsers pick up the bumped `?v=20261226price1` assets.

### Step 1 — Deploy `stay-quote` (read-only)
- **Project:** Supabase `ylvgptemlfdjcnjmhgta`
- **Command:**
  ```powershell
  supabase functions deploy stay-quote --project-ref ylvgptemlfdjcnjmhgta
  ```
- **Verify:** Run a read-only `GET` request (no booking, no payment) and confirm exact Lodgify cents:
  ```powershell
  Invoke-RestMethod "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/stay-quote?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2"
  ```
  Expect HTTP `200`, `ok: true`, `stayTotalCents: 42094`, `depositAmountCents: 10000`, `totalCents: 52094`. (If those dates are booked on Lodgify, pick an open date pair and confirm it matches Lodgify's own quote.)

### Step 2 — Deploy `paypal-create-order`
- **Project:** Supabase `ylvgptemlfdjcnjmhgta`
- **Command:**
  ```powershell
  supabase functions deploy paypal-create-order --project-ref ylvgptemlfdjcnjmhgta
  ```
- **Verify:** Confirm `OPTIONS` returns HTTP `204` with `Access-Control-Allow-Origin: https://vacationrentals.oilgaterealty.com`. (Do **not** create a real PayPal order during verification.)

### Step 3 — Deploy `create-payment-intent` and `paypal-capture-order`
- **Project:** Supabase `ylvgptemlfdjcnjmhgta`
- **Command:**
  ```powershell
  supabase functions deploy create-payment-intent --project-ref ylvgptemlfdjcnjmhgta
  supabase functions deploy paypal-capture-order --project-ref ylvgptemlfdjcnjmhgta
  ```
- **Verify:**
  - `GET https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/create-payment-intent?tiers=1` returns HTTP `200` with the 3 deposit tiers (`$100` / `$500` / `$1,000`).
  - `POST` with an empty/bad JSON body to both functions returns HTTP `400` (proves new functions are live without creating any Stripe or PayPal object).
  - Note: Any cached old browser page attempting a browser-created PayPal order without our signed `custom_id` will be refused **before** `/capture` is called (no wrongful charge).

### Step 4 — Immediately Push Static Site to GitHub Pages
- **Repository:** `oilgaterealty/oilgate-vacation-rentals` (`main`)
- **Action:** Merge `fix/lodgify-prices` onto `main` and push to GitHub so GitHub Pages updates `https://vacationrentals.oilgaterealty.com`.
- **Verify:**
  1. `https://vacationrentals.oilgaterealty.com/direct/checkout.html` references `../payments/universal-payments.js?v=20261226price1`.
  2. `https://vacationrentals.oilgaterealty.com/payments/universal-payments.js?v=20261226price1` imports `./payments-core.js?v=20261226price1`.
  3. Checkout displays room rate, discount (for 7+ and 28+ night stays), `$0.00` cleaning fee, tax once, deposit, and exact server total matching Lodgify.
  4. `https://vacationrentals.oilgaterealty.com/direct/index.html` shows `Redirecting…` (no `?`).
  5. `https://vacationrentals.oilgaterealty.com/deposit.html` states `deposits come back in 7 to 10 days, depending on your card`.
  6. Pepper chat directs guests to Reserve for exact prices and states Parkgate has a ramp at the front with one bedroom unreachable by wheelchair.
  7. Run `node --test tests/*.test.mjs` on `main` (expect `66/66` pass, `0` fail).

## Local Preview (No Card Form, No Real Guest Details)

Run from the repository root:

```powershell
node release-notes/local-preview.mjs
```

Then open `http://127.0.0.1:4173/direct/checkout.html?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2`.
The preview server forces `mode: "test"`, blanks out payment SDK keys (no card form, no Stripe/PayPal scripts), and serves saved fake Lodgify quotes from `tests/fixtures/lodgify-quotes.mjs`.
