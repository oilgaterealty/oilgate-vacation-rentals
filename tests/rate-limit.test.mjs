import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  checkInMemorySlidingWindow,
  extractTrustedClientIp,
  resetFallbackRateLimits,
} from '../supabase/functions/_shared/rate-limit.ts';
import { handleStayQuote } from '../supabase/functions/stay-quote/index.ts';
import { handleCreatePaymentIntent } from '../supabase/functions/create-payment-intent/index.ts';
import { handlePaypalCreateOrder } from '../supabase/functions/paypal-create-order/index.ts';
import { handlePaypalCaptureOrder } from '../supabase/functions/_shared/paypal-capture.ts';
import { handleDiditCreateSession } from '../supabase/functions/didit-create-session/index.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function makeRpcDenyFetch(retryAfterSeconds = 42, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET' });
    if (String(url).includes('/rest/v1/rpc/oilgate_check_rate_limit')) {
      return new Response(
        JSON.stringify([{ allowed: false, remaining: 0, retry_after_seconds: retryAfterSeconds }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected downstream call after 429 block: ${url}`);
  };
}

const baseEnv = (key) => {
  const map = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
    STRIPE_SECRET_KEY: 'sk_test_123',
    STRIPE_MODE: 'test',
    PAYPAL_CLIENT_ID: 'pp_client',
    PAYPAL_CLIENT_SECRET: 'pp_secret',
    DIDIT_API_KEY: 'didit_test',
  };
  return map[key];
};

test('didit-create-session returns HTTP 429 with numeric Retry-After and Cache-Control: no-store before downstream calls', async () => {
  const calls = [];
  const res = await handleDiditCreateSession(
    new Request('https://example.supabase.co/functions/v1/didit-create-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.10' },
      body: JSON.stringify({ bookingRef: 'OVR-TEST-1' }),
    }),
    { env: baseEnv, fetchImpl: makeRpcDenyFetch(37, calls) },
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '37');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/oilgate_check_rate_limit$/);
});

test('create-payment-intent returns HTTP 429 with numeric Retry-After before Stripe API calls', async () => {
  const calls = [];
  const res = await handleCreatePaymentIntent(
    new Request('https://example.supabase.co/functions/v1/create-payment-intent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.11' },
      body: JSON.stringify({ propertyId: 'oakdale-unit-1' }),
    }),
    { env: baseEnv, fetchImpl: makeRpcDenyFetch(29, calls) },
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '29');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
});

test('paypal-create-order returns HTTP 429 with numeric Retry-After before PayPal API calls', async () => {
  const calls = [];
  const res = await handlePaypalCreateOrder(
    new Request('https://example.supabase.co/functions/v1/paypal-create-order', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.12' },
      body: JSON.stringify({ propertyId: 'oakdale-unit-1' }),
    }),
    { env: baseEnv, fetchImpl: makeRpcDenyFetch(44, calls) },
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '44');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
});

test('paypal-capture-order returns HTTP 429 with numeric Retry-After before PayPal capture', async () => {
  const calls = [];
  const res = await handlePaypalCaptureOrder(
    new Request('https://example.supabase.co/functions/v1/paypal-capture-order', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.13' },
      body: JSON.stringify({ orderId: 'ORDER-123', propertyId: 'oakdale-unit-1' }),
    }),
    { env: baseEnv, fetchImpl: makeRpcDenyFetch(51, calls) },
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '51');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
});

test('stay-quote uses shared sliding-window RPC instead of per-isolate Map and returns Retry-After', async () => {
  const calls = [];
  const res = await handleStayQuote(
    new Request('https://example.supabase.co/functions/v1/stay-quote?propertyId=oakdale-unit-1', {
      method: 'GET',
      headers: { 'x-real-ip': '203.0.113.14' },
    }),
    { env: baseEnv, fetchImpl: makeRpcDenyFetch(19, calls) },
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '19');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);

  const stayQuoteSrc = readFileSync(`${repoRoot}supabase/functions/stay-quote/index.ts`, 'utf8');
  assert.doesNotMatch(stayQuoteSrc, /new Map<string, number\[\]>\(\)/);
  assert.doesNotMatch(stayQuoteSrc, /cf-connecting-ip/);
});

test('extractTrustedClientIp ignores spoofed cf-connecting-ip and trusts x-real-ip or rightmost x-forwarded-for', () => {
  const r1 = new Request('https://example.com', {
    headers: { 'x-real-ip': '198.51.100.8', 'cf-connecting-ip': '10.0.0.1' },
  });
  const r2 = new Request('https://example.com', {
    headers: { 'x-real-ip': '198.51.100.8', 'cf-connecting-ip': '10.0.0.2' },
  });
  assert.equal(extractTrustedClientIp(r1), '198.51.100.8');
  assert.equal(extractTrustedClientIp(r2), '198.51.100.8');

  const r3 = new Request('https://example.com', {
    headers: { 'x-forwarded-for': '10.0.0.5, 198.51.100.9', 'cf-connecting-ip': '10.0.0.99' },
  });
  assert.equal(extractTrustedClientIp(r3), '198.51.100.9');
});

test('sliding window prevents burst traffic straddling a minute boundary', () => {
  resetFallbackRateLimits();
  const minuteBoundary = 1_700_000_040_000;
  const before = minuteBoundary - 2_000;
  const after = minuteBoundary + 2_000;

  for (let i = 0; i < 3; i += 1) {
    assert.equal(checkInMemorySlidingWindow('ovr:boundary', 60, 3, before).allowed, true);
  }
  const blocked = checkInMemorySlidingWindow('ovr:boundary', 60, 3, after);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 56);

  const allowedLater = checkInMemorySlidingWindow('ovr:boundary', 60, 3, before + 60_001);
  assert.equal(allowedLater.allowed, true);
  resetFallbackRateLimits();
});

test('forward and undo SQL migrations exist with SECURITY DEFINER and service_role-only grants', () => {
  const fwd = `${repoRoot}supabase/migrations/20261229_ovr_sliding_window_rate_limits.sql`;
  const undo = `${repoRoot}supabase/rollback/20261229_ovr_sliding_window_rate_limits.sql`;
  assert.equal(existsSync(fwd), true);
  assert.equal(existsSync(undo), true);
  const sql = readFileSync(fwd, 'utf8').toLowerCase();
  assert.match(sql, /security definer/);
  assert.match(sql, /grant execute on function public\.oilgate_check_rate_limit.*to service_role/);
  assert.match(sql, /revoke all on function public\.oilgate_check_rate_limit.*from public, anon, authenticated/);
});
