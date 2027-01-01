import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { visibleStays } from '../supabase/functions/_shared/guest-stays.ts';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const ctx = (answer, more = {}) => ({
  supabaseUrl: 'https://db.test', dbHeaders: {}, stripeSecret: 'test',
  fetchImpl: async (url, init) => {
    assert.equal(init?.method || 'GET', 'GET', 'reads only');
    return answer(String(url), init);
  },
  ...more
});
const stripe = (status) => json({ status });
const pending = (ref, more = {}) => ({ booking_ref: ref, payment_status: 'pending_payment', status: 'pending', stripe_payment_intent_id: `pi_${ref}`, ...more });
const refs = (rows) => rows.map((r) => r.booking_ref);
const idOf = (url) => url.split('/pi_')[1];

test('a stay that Stripe already holds money for shows as processing, an abandoned checkout does not show', async () => {
  const rows = ['succeeded', 'processing', 'requires_capture', 'requires_payment_method', 'requires_confirmation', 'canceled'].map((s) => pending(s));
  const shown = await visibleStays(rows, ctx((url) => stripe(idOf(url))));
  assert.deepEqual(refs(shown), ['succeeded', 'processing', 'requires_capture']);
  assert.ok(shown.every((r) => r.payment_status === 'processing' && r.status === 'processing'), 'never claims paid, so no address is released');
});

test('a failed card followed by a good one stays visible while the payment is unrecorded', async () => {
  assert.deepEqual(refs(await visibleStays([pending('retry', { payment_status: 'failed' })], ctx(() => stripe('succeeded')))), ['retry']);
});

test('paid, processing, refunded and Lodgify stays show unchanged and nobody is asked', async () => {
  const rows = [
    { booking_ref: 'paid', payment_status: 'paid', status: 'confirmed' }, { booking_ref: 'processing', payment_status: 'processing' },
    { booking_ref: 'refunded', payment_status: 'refunded' }, { booking_ref: 'old', payment_status: null },
    { booking_ref: 'lodgify', payment_status: 'pending_payment', lodgify_booking_id: '9', stripe_payment_intent_id: 'pi_x' },
    { booking_ref: 'deposit', payment_status: 'canceled', lodgify_reservation_id: '8' }
  ];
  assert.deepEqual(await visibleStays(rows, ctx(() => assert.fail('asked'))), rows);
  assert.deepEqual(await visibleStays([{ booking_ref: 'x', payment_status: 'canceled', stripe_payment_intent_id: 'pi_x' }], ctx(() => assert.fail('asked'))), []);
});

test('a paid stay behind many newer abandoned checkouts is still found', async () => {
  const rows = [...Array.from({ length: 150 }, (_, i) => pending(`new${i}`)), pending('charged')];
  let open = 0, most = 0;
  const shown = await visibleStays(rows, ctx(async (url) => {
    most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 1)); open--;
    return stripe(idOf(url) === 'charged' ? 'succeeded' : 'requires_payment_method');
  }));
  assert.deepEqual(refs(shown), ['charged']);
  assert.ok(most <= 12, `at most 12 at once, saw ${most}`);
});

test('no answer keeps the stay, an unknown payment does not, and a silent provider cannot hold the page', async () => {
  const shown = await visibleStays(['down', 'error', 'unknown'].map((x) => pending(x)), ctx((url) => {
    if (idOf(url) === 'down') throw new Error('no answer');
    return json({}, idOf(url) === 'error' ? 500 : 404);
  }));
  assert.deepEqual(refs(shown), ['down', 'error']);
  const start = Date.now();
  const silent = (_, init) => new Promise((_ok, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)));
  const keepAlive = setTimeout(() => {}, 3000);
  assert.equal((await visibleStays(Array.from({ length: 25 }, (_, i) => pending(`s${i}`)), ctx(silent, { budgetMs: 80 }))).length, 25);
  clearTimeout(keepAlive);
  assert.ok(Date.now() - start < 1500, 'one budget for all lookups');
});

test('a PayPal stay shows once its capture starts', async () => {
  const states = ['pending', 'processing', 'finalizing', 'paid', 'watch', 'returned', 'closed', 'none'];
  const rows = states.map((x) => ({ booking_ref: x, payment_status: 'pending_payment', paypal_order_id: `O_${x}_` }));
  const shown = await visibleStays(rows, ctx((url) => { const s = states.find((x) => url.includes(`O_${x}_`)); return json(s === 'none' ? [] : [{ event_type: `op_paypal:${s}` }]); }));
  assert.deepEqual(refs(shown), ['processing', 'finalizing', 'paid']);
});

test('a checkout that never reached a payment is not a stay, and a bad answer is an empty list', async () => {
  assert.deepEqual(await visibleStays([{ booking_ref: 'x', payment_status: 'pending_payment' }], ctx(() => assert.fail('asked'))), []);
  assert.deepEqual(await visibleStays({ message: 'error' }, ctx(() => assert.fail('asked'))), []);
});

test('the account reads the stays once, so a payment recorded meanwhile cannot list a stay twice or drop it', () => {
  const ga = fs.readFileSync(new URL('../supabase/functions/guest-account/index.ts', import.meta.url), 'utf8');
  assert.equal(ga.split('ovr_bookings?${bookingsFilter}').length, 2);
  assert.match(ga, /limit=1000&select=lodgify_booking_id,lodgify_reservation_id,stripe_payment_intent_id,paypal_order_id,/);
  assert.match(ga, /await visibleStays\(/);
});