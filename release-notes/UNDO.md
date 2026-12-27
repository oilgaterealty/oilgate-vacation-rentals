# Rollback (Undo) Plan — Oilgate Vacation Rentals (Round 2)

> **Status:** Rollback runbook only. Do **not** run any rollback, deploy, or push command until LaVante gives his explicit yes.

Use these steps to restore today's exact live state (Cloudflare Pages deployment starting with **`6e39db20`** matching commit **`3bf5f15`**, and the 5 prior Supabase Edge Functions) with **no** database rollback needed.

## Pre-Release Baseline (Verified 2026-12-26)

- **Static site host:** **Cloudflare Pages** project **`oilgate-vacation-rentals`** in the **Oilgate Realty** Cloudflare account (`d89433a4f23085ae180ad50e3ad20812`, `oilgaterealty@gmail.com`'s Account).
  - **NOT** GitHub Pages. Do **not** target the Oilgate AI Cloudflare account (`4c883fbcb3e3d13215ee4bd3c777e91e`).
- **Live static site deployment:** starts with **`6e39db20`**, matching commit **`3bf5f15`** (`feat(deposit): add reusable mobile-first multi-method /deposit page`).
- **Live domain:** `https://vacationrentals.oilgaterealty.com`
- **Supabase project:** `Oilgate Realty` (`ylvgptemlfdjcnjmhgta`, org `rdkektyoqsegzpyqcldn`)
- **Saved server function snapshot (read-only):** `C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226`
  - `create-payment-intent` v16 (updated `2026-12-19 00:05:28 UTC`, `verify_jwt: false`)
  - `paypal-capture-order` v2 (updated `2026-12-18 23:57:51 UTC`, `verify_jwt: false`)
  - `stripe-webhook` v10 (updated `2026-12-18 23:57:44 UTC`, `verify_jwt: false`)
  - `auto-refund-deposits` v8 (updated `2026-12-18 23:58:20 UTC`, `verify_jwt: false`)
  - `refund-security-deposit` v8 (updated `2026-12-18 23:58:27 UTC`, `verify_jwt: false`)
- **Database:** No migrations and no new columns were added; no DB rollback is needed.

## Exact Rollback Order (Site First, Then Functions)

Roll back the **Cloudflare Pages site first** so browsers stop calling `stay-quote` / `paypal-create-order` before restoring the prior server functions.

### Step 1 — Roll Back Cloudflare Pages Site to `6e39db20` (`3bf5f15`)
1. Confirm `wrangler` is authenticated to the **Oilgate Realty** account (`d89433a4f23085ae180ad50e3ad20812`, `oilgaterealty@gmail.com`'s Account):
   ```powershell
   wrangler whoami
   ```
   (If it shows the Oilgate AI account `4c883fbcb3e3d13215ee4bd3c777e91e`, stop and switch to Oilgate Realty first.)
2. List deployments to get the full UUID starting with `6e39db20`:
   ```powershell
   $env:CLOUDFLARE_ACCOUNT_ID = "d89433a4f23085ae180ad50e3ad20812"
   wrangler pages deployment list --project-name oilgate-vacation-rentals
   ```
3. Roll back to `<full-6e39db20-uuid>` in the **Cloudflare Pages dashboard** (*Workers & Pages → `oilgate-vacation-rentals` → Deployments → `6e39db20...` → Rollback to this deployment*), or via the Cloudflare API with an Oilgate Realty token (never print or commit tokens):
   ```powershell
   # POST https://api.cloudflare.com/client/v4/accounts/d89433a4f23085ae180ad50e3ad20812/pages/projects/oilgate-vacation-rentals/deployments/<full-6e39db20-uuid>/rollback
   ```
4. **Verify (read-only):**
   - `GET https://vacationrentals.oilgaterealty.com/direct/checkout.html` loads `../payments/universal-payments.js?v=20261218fix3`.

### Step 2 — Re-Deploy the 5 Saved Prior Functions (Keep `--no-verify-jwt`)
Run from `C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226`:

```powershell
supabase functions deploy create-payment-intent --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy paypal-capture-order --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy stripe-webhook --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy auto-refund-deposits --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
supabase functions deploy refund-security-deposit --project-ref ylvgptemlfdjcnjmhgta --no-verify-jwt
```

**Verify (read-only, zero POSTs):**
```powershell
supabase functions list --project-ref ylvgptemlfdjcnjmhgta --output json | ConvertFrom-Json | Where-Object { $_.slug -in 'create-payment-intent','paypal-capture-order','stripe-webhook','auto-refund-deposits','refund-security-deposit' } | Select-Object slug,version,status,verify_jwt,updated_at
Invoke-RestMethod "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/create-payment-intent?tiers=1"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/paypal-capture-order"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/stripe-webhook"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/auto-refund-deposits"
curl.exe -i -X GET "https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/refund-security-deposit"
```
Expect:
- All 5 functions `ACTIVE` with `verify_jwt: false`.
- `create-payment-intent?tiers=1` returns HTTP `200`.
- The other 4 functions return HTTP `405` (reached function code, not gateway `401`).

### Step 3 — Optional Cleanup of the 2 New Functions
Leaving `stay-quote` and `paypal-create-order` deployed after rolling back the site is harmless, or remove them if desired:

```powershell
supabase functions delete stay-quote --project-ref ylvgptemlfdjcnjmhgta
supabase functions delete paypal-create-order --project-ref ylvgptemlfdjcnjmhgta
```

### Step 4 — Only If GitHub Was Pushed Separately
Cloudflare Pages is **not** GitHub Pages. Only run this if the release branch was separately pushed to `oilgaterealty/oilgate-vacation-rentals` (`main`) and LaVante explicitly approves reverting on GitHub:

```powershell
git revert --no-commit <merge-commit>
git commit -m "revert: restore pre-pricing-fix checkout (3bf5f15)"
git push origin main
```

## Warning
Rolling back restores the known round-1 and round-2 bugs from `3bf5f15` (double-taxed averages, missing 28+ night 48% discount, browser-set PayPal amounts, schema-mismatched webhook/refund/loyalty writes, and silent deposit refund failures). Only roll back if a live blocker occurs, and re-verify checkout immediately.
