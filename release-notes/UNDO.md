# Rollback (Undo) Plan — Oilgate Vacation Rentals Pricing Fix

Use these steps to restore today's exact live state (commit `3bf5f15`) for both the static site and Supabase Edge Functions.

## Pre-Release Baseline (Verified 2026-12-26)

- **Static site commit:** `3bf5f15` (`feat(deposit): add reusable mobile-first multi-method /deposit page`)
- **Supabase project:** `Oilgate Realty` (`ylvgptemlfdjcnjmhgta`, org `rdkektyoqsegzpyqcldn`)
- **Deployed backup folder (read-only snapshot):** `C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226`
  - `create-payment-intent` v16 (updated `2026-12-19 00:05:28 UTC`)
  - `paypal-capture-order` v2 (updated `2026-12-18 23:57:51 UTC`)
  - `_shared/lodgify.ts`
- **Database:** No migrations were added or run; no DB rollback is needed.

## Exact Rollback Order (Site First, Then Server)

Roll back the **static site first** so browsers stop calling `stay-quote` / `paypal-create-order` before restoring the old server functions.

### Step 1 — Restore Static Site to `3bf5f15`
- **Repository:** GitHub `oilgaterealty/oilgate-vacation-rentals` (`main`)
- **Command:**
  ```powershell
  git revert --no-commit <merge-commit>
  git commit -m "revert: restore pre-pricing-fix checkout (3bf5f15)"
  git push origin main
  ```
  (Or check out a rollback branch from `3bf5f15` if reverting multiple commits.)
- **Verify:**
  - `https://vacationrentals.oilgaterealty.com/direct/checkout.html` loads `../payments/universal-payments.js?v=20261218fix3`.

### Step 2 — Re-Deploy Prior `create-payment-intent` and `paypal-capture-order`
- **Project:** Supabase `ylvgptemlfdjcnjmhgta`
- **Command** (run from `C:\Users\vtae4\Oilgate-Builds\ovr-deployed-functions-20261226` or a clean checkout of `3bf5f15`):
  ```powershell
  supabase functions deploy create-payment-intent --project-ref ylvgptemlfdjcnjmhgta
  supabase functions deploy paypal-capture-order --project-ref ylvgptemlfdjcnjmhgta
  ```
- **Verify:**
  - `supabase functions list --project-ref ylvgptemlfdjcnjmhgta` shows new active versions for `create-payment-intent` and `paypal-capture-order`.
  - `GET https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/create-payment-intent?tiers=1` returns HTTP `200`.

### Step 3 — Optional Cleanup of New Functions
Leaving `stay-quote` and `paypal-create-order` deployed after reverting the site is harmless, or remove them if desired:

```powershell
supabase functions delete stay-quote --project-ref ylvgptemlfdjcnjmhgta
supabase functions delete paypal-create-order --project-ref ylvgptemlfdjcnjmhgta
```

## Warning
Rolling back restores the known pricing bugs from `3bf5f15` (double-taxed averages, missing 28+ night 48% discount, and browser-set PayPal amounts). Only roll back if a live blocker occurs, and re-verify checkout immediately.
