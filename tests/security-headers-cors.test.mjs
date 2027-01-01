import test from 'node:test';
import assert from 'node:assert/strict';

import {
  API_SECURITY_HEADERS,
  PRODUCTION_ALLOWED_ORIGINS,
  LOCAL_DEV_ORIGINS,
  buildCorsHeaders,
} from '../supabase/functions/_shared/security-headers.ts';
import { applySecurityHeaders, SECURITY_HEADERS } from '../cloudflare/security-headers/worker.mjs';
import { handleCreatePaymentIntent } from '../supabase/functions/create-payment-intent/index.ts';
import { handleStayQuote } from '../supabase/functions/stay-quote/index.ts';
import { handlePaypalCreateOrder } from '../supabase/functions/paypal-create-order/index.ts';
import { handlePaypalCaptureOrder } from '../supabase/functions/paypal-capture-order/index.ts';
import { handleAutoRefundDeposits } from '../supabase/functions/auto-refund-deposits/index.ts';
import { handleRefundSecurityDeposit } from '../supabase/functions/refund-security-deposit/index.ts';
import { handleGuestLink } from '../supabase/functions/guest-link/index.ts';
import { handleStripeWebhook } from '../supabase/functions/stripe-webhook/index.ts';
import { handleDiditWebhook } from '../supabase/functions/didit-webhook/index.ts';

const REQUIRED_HEADERS = [
  'Content-Security-Policy',
  'Strict-Transport-Security',
  'X-Content-Type-Options',
  'X-Frame-Options',
  'Referrer-Policy',
  'Permissions-Policy',
];

function assertAllSixHeaders(headers, label) {
  for (const name of REQUIRED_HEADERS) {
    const val = headers.get(name);
    assert.ok(val && val.trim().length > 0, `${label} missing required header ${name}`);
  }
  assert.match(headers.get('Content-Security-Policy') || '', /frame-ancestors 'none'/i, `${label} CSP must set frame-ancestors 'none'`);
  assert.equal(headers.get('X-Content-Type-Options'), 'nosniff', `${label} X-Content-Type-Options must be nosniff`);
  assert.equal(headers.get('X-Frame-Options'), 'DENY', `${label} X-Frame-Options must be DENY`);
}

test('Cloudflare edge worker applies all 6 security headers', () => {
  for (const name of REQUIRED_HEADERS) {
    assert.ok(SECURITY_HEADERS[name], `SECURITY_HEADERS missing ${name}`);
  }
  const upstream = new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  const secured = applySecurityHeaders(upstream);
  assertAllSixHeaders(secured.headers, 'Cloudflare worker');
  assert.match(secured.headers.get('Strict-Transport-Security') || '', /max-age=31536000/i);
});

test('Shared buildCorsHeaders enforces strict production allowlist and gates localhost behind ALLOW_LOCAL_CORS', () => {
  const prodEnv = () => undefined;
  const localEnv = (k) => (k === 'ALLOW_LOCAL_CORS' ? 'true' : undefined);

  for (const origin of PRODUCTION_ALLOWED_ORIGINS) {
    const h = buildCorsHeaders(origin, { methods: 'POST, OPTIONS', headers: 'Content-Type', getEnv: prodEnv });
    assert.equal(h['Access-Control-Allow-Origin'], origin);
    assert.equal(h['Vary'], 'Origin');
    for (const reqH of REQUIRED_HEADERS) {
      assert.equal(h[reqH], API_SECURITY_HEADERS[reqH]);
    }
  }

  for (const origin of LOCAL_DEV_ORIGINS) {
    const prodH = buildCorsHeaders(origin, { methods: 'POST, OPTIONS', headers: 'Content-Type', getEnv: prodEnv });
    assert.equal(prodH['Access-Control-Allow-Origin'], undefined, `localhost ${origin} must be omitted in prod`);
    assert.equal(prodH['Vary'], 'Origin');

    const localH = buildCorsHeaders(origin, { methods: 'POST, OPTIONS', headers: 'Content-Type', getEnv: localEnv });
    assert.equal(localH['Access-Control-Allow-Origin'], origin, `localhost ${origin} should be allowed with ALLOW_LOCAL_CORS=true`);
  }

  const evilH = buildCorsHeaders('https://evil.example', { methods: 'POST, OPTIONS', headers: 'Content-Type', getEnv: localEnv });
  assert.equal(evilH['Access-Control-Allow-Origin'], undefined);
  assert.equal(evilH['Vary'], 'Origin');
});

test('All exported OVR Edge Function handlers emit 6/6 security headers on OPTIONS and error responses', async () => {
  const corsHandlers = [
    ['create-payment-intent', handleCreatePaymentIntent],
    ['stay-quote', handleStayQuote],
    ['paypal-create-order', handlePaypalCreateOrder],
    ['paypal-capture-order', handlePaypalCaptureOrder],
    ['auto-refund-deposits', handleAutoRefundDeposits],
    ['refund-security-deposit', handleRefundSecurityDeposit],
    ['guest-link', handleGuestLink],
  ];

  const env = () => undefined;
  for (const [name, fn] of corsHandlers) {
    const optRes = await fn(
      new Request(`https://fake.local/${name}`, {
        method: 'OPTIONS',
        headers: { origin: 'https://vacationrentals.oilgaterealty.com' },
      }),
      { env }
    );
    assertAllSixHeaders(optRes.headers, `${name} OPTIONS`);
    assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), 'https://vacationrentals.oilgaterealty.com');
    assert.equal(optRes.headers.get('Vary'), 'Origin');

    const errRes = await fn(
      new Request(`https://fake.local/${name}`, {
        method: 'DELETE',
        headers: { origin: 'https://evil.example' },
      }),
      { env }
    );
    assertAllSixHeaders(errRes.headers, `${name} error`);
    assert.equal(errRes.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(errRes.headers.get('Vary'), 'Origin');
  }
});

test('Webhook handlers emit all 6/6 API security headers', async () => {
  const stripeRes = await handleStripeWebhook(new Request('https://fake.local/stripe-webhook', { method: 'GET' }), {
    env: () => undefined,
  });
  assert.equal(stripeRes.status, 405);
  assertAllSixHeaders(stripeRes.headers, 'stripe-webhook');

  const diditRes = await handleDiditWebhook(new Request('https://fake.local/didit-webhook', { method: 'GET' }));
  assert.equal(diditRes.status, 405);
  assertAllSixHeaders(diditRes.headers, 'didit-webhook');
});
