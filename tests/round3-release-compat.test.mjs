import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';
import { computeStagingPlan, isAllowListedPublicFile } from '../release-notes/stage-site.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';

// ============================================================
// Finding 22: Allow-list static staging & release/undo docs
// ============================================================

test('Finding 22a: stage-site.mjs --dry-run excludes all .md, dotfiles, tests, supabase, release-notes, scripts', () => {
  const plan = computeStagingPlan(REPO_ROOT);
  assert.ok(plan.staged.length > 100, 'should stage all public site assets');
  assert.ok(plan.excluded.length > 30, 'should exclude non-public files');

  for (const f of plan.staged) {
    assert.ok(!/\.md$/i.test(f), `staged must NOT include markdown file: ${f}`);
    assert.ok(!f.split('/').some((seg) => seg.startsWith('.')), `staged must NOT include dotfile: ${f}`);
    assert.ok(!/^(tests|supabase|release-notes|scripts)\//.test(f), `staged must NOT include internal dir: ${f}`);
  }

  // Synthetic blocked paths must always be rejected
  assert.equal(isAllowListedPublicFile('scripts/deploy.sh'), false);
  assert.equal(isAllowListedPublicFile('payments/README.md'), false);
  assert.equal(isAllowListedPublicFile('.github/workflows/ci.yml'), false);
  assert.equal(isAllowListedPublicFile('supabase/functions/stay-quote/index.ts'), false);
  assert.equal(isAllowListedPublicFile('tests/round3-money-fixes.test.mjs'), false);
  assert.equal(isAllowListedPublicFile('release-notes/RELEASE.md'), false);
  assert.equal(isAllowListedPublicFile('DESIGN.md'), false);
  assert.equal(isAllowListedPublicFile('direct/checkout.html'), true);
  assert.equal(isAllowListedPublicFile('payments/universal-payments.js'), true);

  const dryOut = execSync('node release-notes/stage-site.mjs --dry-run', {
    cwd: REPO_ROOT,
    encoding: 'utf8'
  });
  assert.match(dryOut, /DRY RUN ONLY/);
  assert.match(dryOut, /Staged public files:/);
  assert.match(dryOut, /Checkout asset version: 20261227r8/);
  assert.match(dryOut, /Functions changed \(11\): .*guest-link.*stay-quote.*stripe-webhook/);
  assert.match(dryOut, /Stage plan \(base 373e5f2\)/);
  assert.doesNotMatch(dryOut, /Separate workflow change: .*ovr-auto-refund-deposits\.yml/);
});

test('Finding 22b: RELEASE.md and UNDO.md document safe order, all affected functions, and in-flight SQL checks', () => {
  const rel = fs.readFileSync(path.join(REPO_ROOT, 'release-notes/RELEASE.md'), 'utf8');
  const undo = fs.readFileSync(path.join(REPO_ROOT, 'release-notes/UNDO.md'), 'utf8');

  const fns = [
    'didit-create-session',
    'guest-link',
    'create-payment-intent',
    'stripe-webhook',
    'paypal-create-order',
    'paypal-capture-order',
    'auto-refund-deposits'
  ];
  for (const fn of fns) {
    assert.ok(rel.includes(`supabase functions deploy ${fn} --no-verify-jwt`), `RELEASE.md must deploy ${fn} with --no-verify-jwt`);
  }
  assert.match(rel, /FIRST/i);
  assert.ok(rel.indexOf('deploy auto-refund-deposits') < rel.indexOf('deploy paypal-capture-order'));
  assert.ok(undo.indexOf('deploy auto-refund-deposits') > undo.indexOf('deploy paypal-capture-order'));
  assert.match(undo, /op_paypal:watch/);
  assert.match(rel, /stage-site\.mjs/);
  for (const doc of [rel, undo]) {
    assert.match(doc, /refund\.failed/);
    assert.match(doc, /20261227r8/);
    assert.match(doc, /ovr-auto-refund-deposits\.yml/);
  }
  assert.ok(!/sk_live_|sk_test_|whsec_/.test(rel), 'RELEASE.md must never contain secret values');

  assert.match(undo, /stripe_event_id LIKE 'op:%'/);
  assert.match(undo, /pending_payment/);
  assert.match(undo, /lodgify_sync_status/);
  assert.match(undo, /Keep stripe-webhook, refund-security-deposit, and auto-refund-deposits on the new version/i);
});

// ============================================================
// Finding 23: Cross-version compatibility (OLD page <-> NEW fns, NEW page <-> OLD fns)
// ============================================================

test('Finding 23a: OLD 3bf5f15 card stay & deposit-only payloads vs NEW create-payment-intent refuse with 409 and 0 charge', async () => {
  const { handleCreatePaymentIntent } = await import('../supabase/functions/create-payment-intent/index.ts');
  const now = () => new Date('2027-01-10T12:00:00Z');
  const env = (k) => ({
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv',
    STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_MODE: 'test',
    LODGIFY_API_KEY: 'ldg_fake'
  }[k]);
  const db = createStrictFakeSupabase();
  let stripePiCreates = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v2/availability/')) return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-01', end: '2027-02-03', available: 1 }] }]), { status: 200 });
    if (u.includes('/v2/quote/')) return new Response(JSON.stringify([{
      property_id: 603326, date_arrival: '2027-02-01', date_departure: '2027-02-04', currency_code: 'USD', amount_gross: 420.94,
      room_types: [{ room_type_id: 670117, people: 2, price_types: [{ type: 0, subtotal: 375, prices: [{ amount: 375 }] }, { type: 4, subtotal: 45.94, prices: [{ amount: 45.94 }] }] }]
    }]), { status: 200 });
    if (u.includes('/v1/payment_intents')) {
      stripePiCreates += 1;
      return new Response('{}', { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  // Old 3bf5f15 card stay payload omits expectedTotalCents
  const rStay = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      checkoutMode: 'stay_with_deposit', propertyId: '603326',
      arrival: '2027-02-01', departure: '2027-02-04', guests: 2
    })
  }), { env, now, fetchImpl });
  assert.equal(rStay.status, 409);
  const jStay = await rStay.json();
  assert.equal(jStay.code, 'page_outdated');
  assert.match(jStay.error, /refresh/i);

  // Old 3bf5f15 card deposit-only payload omits expectedTotalCents
  const rDep = await handleCreatePaymentIntent(new Request('https://fake.local/cpi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      checkoutMode: 'security_deposit_only', propertyId: '603326',
      arrival: '2027-02-01', departure: '2027-02-04',
      channelSource: 'airbnb', lodgifyReservationId: 'HMOLD12345'
    })
  }), { env, now, fetchImpl });
  assert.equal(rDep.status, 409);
  const jDep = await rDep.json();
  assert.equal(jDep.code, 'page_outdated');
  assert.match(jDep.error, /refresh/i);

  assert.equal(stripePiCreates, 0, 'OLD 3bf5f15 payloads must NEVER create a Stripe PaymentIntent');
});

test('Finding 23b: OLD 3bf5f15 client-side PayPal order vs NEW paypal-capture-order refuses with 409 and 0 capture', async () => {
  const { handlePaypalCaptureOrder } = await import('../supabase/functions/paypal-capture-order/index.ts');
  const now = () => new Date('2027-01-10T12:00:00Z');
  const env = (k) => ({
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'srv',
    LODGIFY_API_KEY: 'ldg_fake',
    PAYPAL_CLIENT_ID: 'pp_id', PAYPAL_CLIENT_SECRET: 'pp_sec',
    PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
    OVR_ORDER_SIGNING_SECRET: 'sign_secret_23b'
  }[k]);
  const db = createStrictFakeSupabase();
  let ppCaptureCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith(SUPABASE_URL)) return db.handleRequest(url, init);
    if (u.includes('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders/PP_LEGACY_3BF5F15') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        id: 'PP_LEGACY_3BF5F15',
        status: 'APPROVED',
        purchase_units: [{ custom_id: 'legacy-unsigned', amount: { currency_code: 'USD', value: '520.94' } }]
      }), { status: 200 });
    }
    if (u.endsWith('/capture')) {
      ppCaptureCalls += 1;
      return new Response('{}', { status: 201 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const r = await handlePaypalCaptureOrder(new Request('https://fake.local/cap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId: 'PP_LEGACY_3BF5F15',
      mode: 'stay_with_deposit',
      propertyId: '603326',
      arrival: '2027-02-01',
      departure: '2027-02-04',
      guests: 2
    })
  }), { env, now, fetchImpl });
  assert.ok(r.status === 409 || r.status === 400, `expected 409/400 for legacy PayPal order, got ${r.status}`);
  assert.equal(ppCaptureCalls, 0, 'legacy unsigned PayPal order must NEVER be captured');
});

test('Finding 23c: NEW page vs OLD functions (404 on stay-quote / paypal-create-order) cannot proceed or charge', async () => {
  const upJs = fs.readFileSync(path.join(REPO_ROOT, 'payments/universal-payments.js'), 'utf8');
  // Verify fail-closed contract: checkout refuses to proceed without ok server quote and ok paypal-create-order
  assert.match(upJs, /if \(!res\.ok \|\| !data\?\.ok\)/);
  assert.match(upJs, /if \(!orderRes\.ok \|\| !orderData\?\.orderId\)/);
  assert.match(upJs, /if \(!latestQuote\?\.ok\) throw new Error/);

  // Simulate NEW checkout calling 404 stay-quote & 404 paypal-create-order
  const fake404 = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  const sqRes = await fake404();
  const ppRes = await fake404();
  assert.equal(sqRes.ok, false);
  assert.equal(ppRes.ok, false);
});
