import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');

test('universal-payments.js refreshes stale Stripe PI and never fakes checkout', () => {
  const src = read('payments/universal-payments.js');
  assert.match(src, /initializeStripeElements/);
  assert.doesNotMatch(src, /previewBtn\.click\(\)/);
  assert.match(src, /if \(!res\.ok\)[\s\S]{0,400}return;/);
  assert.match(src, /function normalizeGuestName\(/);
  assert.match(src, /latestQuote\.totalCents/);
  assert.match(src, /res\.ok/);
});

test('account.js reads property_address || street_address', () => {
  const src = read('assets/account.js');
  assert.match(src, /stay\.property_address\s*\|\|\s*stay\.street_address/);
});

test('lodgify.ts fails CLOSED on availability and rejects placeholder email', () => {
  const src = read('supabase/functions/_shared/lodgify.ts');
  assert.match(src, /degraded:\s*true/);
  assert.match(src, /available:\s*false/);
  assert.match(src, /pending@example\.invalid/);
  assert.match(src, /let bookedConfirmed = false;/);
  assert.match(src, /total_amount/);
  assert.match(src, /lodgify_sync_status:\s*syncStatus/);
});

test('create-payment-intent uses deterministic idempotency key and defers loyalty deduction', () => {
  const src = read('supabase/functions/create-payment-intent/index.ts');
  assert.match(src, /availability_unavailable/);
  assert.match(src, /points_pending_deduction/);
  assert.match(src, /normalizeGuestName/);
  assert.doesNotMatch(src, /idempotencyKey\s*=.*crypto\.randomUUID/);
});

test('stripe-webhook asserts DB ok, hydrates ovr_security_deposits, uses /2000 redeem divisor', () => {
  const src = read('supabase/functions/stripe-webhook/index.ts');
  assert.match(src, /assertDbOk/);
  assert.match(src, /ovr_security_deposits/);
  assert.match(src, /resolution=ignore-duplicates/);
  assert.match(src, /actualDeduct\s*\/\s*2000/);
  assert.match(src, /deposit_released_at/);
  assert.match(src, /status:\s*500/);
});

test('paypal-capture-order checks availability before capture and creates deposit row', () => {
  const src = read('supabase/functions/paypal-capture-order/index.ts');
  assert.match(src, /checkLodgifyAvailability/);
  assert.match(src, /amount_mismatch/);
  assert.match(src, /ovr_security_deposits/);
  assert.match(src, /auto_refund_at/);
  assert.match(src, /verifyOilgateUser/);
  const sql = read('supabase/migrations/20261218_ovr_paypal_unique.sql');
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS ovr_bookings_paypal_order_id_uniq/i);
});

test('didit functions, guest-account, refund functions, and workflow hardened', () => {
  assert.match(read('supabase/functions/didit-webhook/index.ts'), /id_verified:\s*true/);
  const dcs = read('supabase/functions/didit-create-session/index.ts');
  assert.match(dcs, /\$\$\{amt\}\s+refundable security deposit/);
  assert.match(dcs, /sent:\s*false,\s*provider:\s*'unconfigured'/);
  assert.match(dcs, /503,\s*origin/);
  const ga = read('supabase/functions/guest-account/index.ts');
  assert.match(ga, /escapedEmail/);
  assert.match(ga, /refStats\.completed\+\+.*total_points_earned/);
  const ard = read('supabase/functions/auto-refund-deposits/index.ts');
  assert.match(ard, /errors\.length > 0 \? 500 : 200/);
  assert.match(ard, /deposit_released_at/);
  const wf = read('.github/workflows/ovr-auto-refund-deposits.yml');
  assert.match(wf, /exit 1/);
  assert.doesNotMatch(wf, /exit 0/);
});

test('properties.json uses 3-tier deposit matrix without stale 25% copy', () => {
  const props = read('data/properties.json');
  assert.doesNotMatch(props, /25%\s*\/\s*USD\s*100\.00/i);
  assert.match(props, /\$100/);
  assert.match(props, /\$500/);
  assert.match(props, /\$1,000/);
});

test('checkout hardens live test-mode suppression, redirect early return, PayPal lockout, and backend Akron past-date checks', () => {
  const up = read('payments/universal-payments.js');
  assert.match(up, /data-up-preview-box\$\{validation\.mode === 'live' \? ' hidden' : ''\}/);
  assert.match(up, /data-up-live-fallback/);
  assert.match(up, /if \(validation\.mode === 'live'\)\s*\{[\s\S]*?previewBox\.hidden = true;/);
  assert.match(up, /paymentIntent\.status === 'succeeded'[\s\S]*?return;/);
  assert.match(up, /paymentIntent\.status === 'processing'[\s\S]*?return;/);
  assert.match(up, /paypalSlotEl\.style\.pointerEvents/);
  assert.match(up, /paypalSlotEl\.setAttribute\('aria-busy'/);
  assert.match(up, /buildCheckoutReturnUrl/);
  assert.match(up, /getAkronTodayIso/);

  const cpi = read('supabase/functions/create-payment-intent/index.ts');
  assert.match(cpi, /America\/New_York/);
  assert.match(cpi, /Check-in date cannot be in the past\./);
  assert.match(cpi, /Check-out date cannot be in the past\./);

  const pco = read('supabase/functions/paypal-capture-order/index.ts');
  assert.match(pco, /America\/New_York/);
  assert.match(pco, /Check-in date cannot be in the past\./);
  assert.match(pco, /Check-out date cannot be in the past\./);
});
