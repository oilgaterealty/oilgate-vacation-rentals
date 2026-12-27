# Release Plan — Oilgate Vacation Rentals Checkout & Money Fixes (Round 2)

> **Status:** LOCAL TEST COPY ONLY (`fix/lodgify-prices` in `C:\Users\vtae4\Oilgate-Builds\ovr-price-fix-20261226`).
> Do **not** run any command below that deploys or pushes until LaVante gives his explicit yes.

## Live Target Accounts & Baseline (Corrected)

- **Static site host:** **Cloudflare Pages** project **`oilgate-vacation-rentals`** in the **Oilgate Realty** Cloudflare account (`d89433a4f23085ae180ad50e3ad20812`, `oilgaterealty@gmail.com`'s Account), uploaded with **`wrangler pages deploy`**.
  - **NOT** GitHub Pages. Pushing to GitHub does **not** deploy the live site.
  - **Do NOT** deploy into the Oilgate AI Cloudflare account (`4c883fbcb3e3d13215ee4bd3c777e91e`).
- **Today's live release baseline:** Cloudflare Pages deployment starting with **`6e39db20`**, matching commit **`3bf5f15`**.
- **Live domain:** `https://vacationrentals.oilgaterealty.com`
- **Supabase project:** `Oilgate Realty` (`ylvgptemlfdjcnjmhgta`, org `rdkektyoqsegzpyqcldn`)
- **Database:** **No migrations and no new columns.** Works with the live tables exactly as they are today.

## Live `verify_jwt` Setting Proof (Keep Exact Settings)

All 5 existing payment/webhook/refund Edge Functions run live with **`verify_jwt: false`** (so every deploy command below **must** pass `--no-verify-jwt`):

| Function | Live Status | Live Version | `verify_jwt` | Action in Release |
|---|---|---:|---|---|
| `stay-quote` | not deployed yet (HTTP `404`) | — | `false` (`--no-verify-jwt`) | **Deploy new** (public read-only GET quote) |
| `paypal-create-order` | not deployed yet (HTTP `404`) | — | `false` (`--no-verify-jwt`) | **Deploy new** (guest checkout; verifies OG-ID JWT inside code when redeeming points) |
| `stripe-webhook` | `ACTIVE` (updated `2026-12-18 23:57:44 UTC`) | v10 | `false` (`--no-verify-jwt`) | **Update** (verifies `Stripe-Signature` HMAC inside code) |
| `auto-refund-deposits` | `ACTIVE` (updated `2026-12-18 23:58:20 UTC`) | v8 | `false` (`--no-verify-jwt`) | **Update** (verifies `OVR_CRON_SECRET` / service-role Bearer inside code) |
| `refund-security-deposit` | `ACTIVE` (updated `2026-12-18 23:58:27 UTC`) | v8 | `false` (`--no-verify-jwt`) | **Update** (verifies `OVR_ADMIN_CLAIM_TOKEN` / service-role Bearer inside code) |
| `create-payment-intent` | `ACTIVE` (updated `2026-12-19 00:05:28 UTC`) | v16 | `false` (`--no-verify-jwt`) | **Update** (guest checkout; verifies OG-ID JWT inside code when redeeming points) |
| `paypal-capture-order` | `ACTIVE` (updated `2026-12-18 23:57:51 UTC`) | v2 | `false` (`--no-verify-jwt`) | **Update** (guest checkout; verifies HMAC `custom_id` & OG-ID JWT inside code) |

**How we know `verify_jwt` is `false` (both read-only checks run 2026-12-26):**
1. Read-only Supabase CLI metadata:
   `supabase functions list --project-ref ylvgptemlfdjcnjmhgta --output json`
   returned `"verify_jwt": false` on all 5 live functions (`stripe-webhook` v10, `refund-security-deposit` v8, `auto-refund-deposits` v8, `create-payment-intent` v16, `paypal-capture-order` v2).
2. Read-only unauthenticated HTTP `GET` probe (zero `POST`s):
   - `create-payment-intent`: HTTP `200` (reached function code, not gateway `401`).
   - `paypal-capture-order`, `stripe-webhook`, `auto-refund-deposits`, `refund-security-deposit`: HTTP `405 Method not allowed` (reached function code, not gateway `401`).
   - `stay-quote`, `paypal-create-order`: HTTP `404 NOT_FOUND` (not deployed yet).

## Required Supabase Secrets (by name only — confirm they exist, never print values)

- `LODGIFY_API_KEY`
- `STRIPE_SECRET_KEY`
- `STRIPE_MODE` (`live` in production)
- `STRIPE_WEBHOOK_SECRET`
- `PAYPAL_CLIENT_ID`
- `PAYPAL_CLIENT_SECRET`
- `PAYPAL_API_BASE` (optional; defaults to `https://api-m.paypal.com`)
- `OVR_ORDER_SIGNING_SECRET` (optional; falls back to `PAYPAL_CLIENT_SECRET`)
- `OVR_CRON_SECRET` (optional; falls back to `SUPABASE_SERVICE_ROLE_KEY`)
- `OVR_ADMIN_CLAIM_TOKEN` / `OVR_ADMIN_REFUND_TOKEN` (optional; falls back to `SUPABASE_SERVICE_ROLE_KEY`)
- `OVR_AUTO_REFUND_DELAY_HOURS` (optional; defaults to `48`)
- `SUPABASE_URL` & `SUPABASE_SERVICE_ROLE_KEY` (built-in)

## Exact Release Order (Functions First, Then Cloudflare Pages Site)

Run from `C:\Users\vtae4\Oilgate-Builds\ovr-price-fix-20261226` (using the approved `supabase` binary / `npx supabase`). **Do not skip `--no-verify-jwt`.**

### Step 0 — Read-Only Pre-Flight Checks
```powershell
supabase functions list --project-ref ylvgptemlfdjcnjmhgta --output json
supabase secrets list --project-ref ylvgptemlfdjcnjmhgta
wrangler whoami
```
Confirm:
- `supabase secrets list` contains the secret names above (names only).
- `wrangler whoami` shows the **Oilgate Realty** account (`d89433a4f23085ae180ad50e3ad20812`, `oilgaterealty@gmail.com`'s Account).
  If `wrangler` is logged into the wrong account, stop and sign in to Oilgate Realty first (or pass the Oilgate Realty scoped token — never commit or print tokens).
- Record current live deployment UUID starting with `6e39db20`:
  ```powershell
  $env:CLOUDFLARE_ACCOUNT_ID = "d89433a4f23085ae180ad50e3ad20812"
  wrangler pages deployment list --project-name oilgate-vacation-rentals
  ```

### Step 1 — Deploy New Read-Only & Order-Creation Functions First
```powershell
supabase functions deploy stay-quote --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy paypal-create-order --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
```
**Read-only verify (no booking, no payment):**
```powershell
Invoke-RestMethod "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/stay-quote?propertyId=603326&arrival=2027-02-01&departure=2027-02-04&guests=2"
curl.exe -i -X OPTIONS -H "Origin: https://vacationrentals.oilgaterealty.com" "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/paypal-create-order"
```
Expect:
- `stay-quote` HTTP `200`, `ok: true`, `stayTotalCents: 42094`, `depositAmountCents: 10000`, `totalCents: 52094` (or matching live Lodgify quote if dates are open).
- `paypal-create-order` `OPTIONS` HTTP `204` with `Access-Control-Allow-Origin: https://vacationrentals.oilgaterealty.com`.

### Step 2 — Deploy Webhook & Refund Functions
```powershell
supabase functions deploy stripe-webhook --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy auto-refund-deposits --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy refund-security-deposit --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
```
**Read-only verify (zero POSTs):**
```powershell
supabase functions list --project-ref ylvgptemlfdjcnjmhgta --output json | ConvertFrom-Json | Where-Object { $_.slug -in 'stripe-webhook','auto-refund-deposits','refund-security-deposit' } | Select-Object slug,version,status,verify_jwt,updated_at
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/stripe-webhook"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/auto-refund-deposits"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/refund-security-deposit"
```
Expect: new active versions with `verify_jwt: false`, and HTTP `405` (reached function code, no gateway `401`).

### Step 3 — Deploy Checkout Payment Functions
```powershell
supabase functions deploy create-payment-intent --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy paypal-capture-order --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
```
**Read-only verify (zero POSTs):**
```powershell
Invoke-RestMethod "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/create-payment-intent?tiers=1"
curl.exe -i -X OPTIONS -H "Origin: https://vacationrentals.oilgaterealty.com" "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/create-payment-intent"
curl.exe -i -X OPTIONS -H "Origin: https://www.oilgaterealty.com" "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/create-payment-intent"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/paypal-capture-order"
supabase functions list --project-ref ylvgptemlfdjcnjmhgta --output json | ConvertFrom-Json | Where-Object { $_.slug -in 'create-payment-intent','paypal-capture-order' } | Select-Object slug,version,status,verify_jwt,updated_at
```
Expect:
- `create-payment-intent?tiers=1` HTTP `200` with 3 deposit tiers (`$100`, `$500`, `$1,000`).
- `OPTIONS` echoes `https://vacationrentals.oilgaterealty.com` and does **not** echo `https://www.oilgaterealty.com`.
- `paypal-capture-order` HTTP `405`.
- Both show `verify_jwt: false`.
- **Safe transition:** Any cached old browser page (`3bf5f15`) hitting `create-payment-intent` or `paypal-create-order` without `expectedTotalCents` receives HTTP `409` `page_outdated` (`"Please refresh this page to see the current price."`) and cannot pay.

### Step 4 — Upload Static Site to Cloudflare Pages (`oilgate-vacation-rentals`)
Stage ONLY static site files (exclude `.git`, `supabase`, `tests`, `release-notes`, `.github`):
```powershell
$stage = Join-Path $env:TEMP "ovr-cf-pages-stage"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Path $stage | Out-Null
robocopy "C:\Users\vtae4\Oilgate-Builds\ovr-price-fix-20261226" $stage /E /XD .git supabase tests release-notes .github node_modules /NFL /NDL /NJH /NJS

$env:CLOUDFLARE_ACCOUNT_ID = "d89433a4f23085ae180ad50e3ad20812"
wrangler pages deploy $stage --project-name oilgate-vacation-rentals --branch main
```
**Read-only verify:**
1. Record the new Cloudflare Pages deployment ID from the output.
2. `GET https://vacationrentals.oilgaterealty.com/direct/checkout.html` includes `../payments/universal-payments.js?v=20261226price1`.
3. `GET https://vacationrentals.oilgaterealty.com/payments/universal-payments.js?v=20261226price1` imports `./payments-core.js?v=20261226price1`.
4. `GET https://vacationrentals.oilgaterealty.com/direct/index.html` shows `Redirecting…` (no `?`).
5. `GET https://vacationrentals.oilgaterealty.com/deposit.html` states `deposits come back in 7 to 10 days, depending on your card`.
6. Check Pepper pricing copy and Parkgate ramp wording on the live site.
7. Clean up `$stage` afterward (`Remove-Item -Recurse -Force $stage`).

## Separate Step — Pushing to GitHub (Requires Its Own Yes)

Pushing `fix/lodgify-prices` / `main` to GitHub (`oilgaterealty/oilgate-vacation-rentals`) does **not** deploy Cloudflare Pages and requires its own explicit yes from LaVante before adding a remote or running `git push`.

## Local Side-by-Side Preview (No Card Form, No Payment Scripts, Made-Up Guest Only)

Serve the **new** site and the **old** read-only site (`3bf5f15`) on two separate ports:

```powershell
# Terminal 1 — NEW site (port 4173)
node release-notes/local-preview.mjs --site . --port 4173

# Terminal 2 — OLD live site baseline 3bf5f15 (read-only, port 4174)
node release-notes/local-preview.mjs --site C:\Users\vtae4\Oilgate-Builds\oilgate-vacation-rentals --port 4174
```

Both servers force `mode: "test"`, blank out Stripe/PayPal keys, load zero payment SDK scripts, and serve the 12 saved fake quotes (`2027-02-01` and `2027-06-11` across all 3 homes for 3 and 7 nights; list at `/api/saved-quotes`).
