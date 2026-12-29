import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

test('guest-account/index.ts uses safeLog instead of raw console.warn(..., e)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'supabase/functions/guest-account/index.ts'), 'utf8');
  assert.match(src, /import\s+\{\s*safeLog\s*\}\s+from\s+['"]\.\.\/_shared\/safe-error\.ts['"]/);
  assert.doesNotMatch(src, /console\.warn\([^)]*,\s*e\)/);
  assert.match(src, /safeLog\('warn',\s*\{\s*op:\s*'guest_account_booking_backfill',\s*code:\s*'backfill_failed'\s*\}\)/);
  assert.match(src, /safeLog\('warn',\s*\{\s*op:\s*'guest_account_verif_backfill',\s*code:\s*'backfill_failed'\s*\}\)/);
});

test('guest-account/index.ts logs only structured safeLog payloads when backfill fetch rejects', async () => {
  let handler = null;
  const origDeno = globalThis.Deno;
  const origFetch = globalThis.fetch;
  const origWarn = console.warn;
  const warnCalls = [];

  globalThis.Deno = {
    env: {
      get: (k) => {
        if (k === 'SUPABASE_URL') return 'https://example.supabase.co';
        if (k === 'SUPABASE_SERVICE_ROLE_KEY') return 'service-role-test';
        return '';
      },
    },
    serve: (fn) => {
      handler = fn;
    },
  };

  console.warn = (...args) => {
    warnCalls.push(args.map(String).join(' '));
  };

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'user-1', email: 'guest-fake@example.test', user_metadata: { full_name: 'Test Guest' } }), { status: 200 });
    }
    if (u.includes('/functions/v1/oilgate-id/me')) {
      return new Response('{}', { status: 200 });
    }
    if (init?.method === 'PATCH' && (u.includes('/rest/v1/ovr_bookings') || u.includes('/rest/v1/guest_id_verifications'))) {
      throw new Error('fetch failed for guest-fake@example.test with secret token');
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  try {
    await import(`../supabase/functions/guest-account/index.ts?t=${Date.now()}`);
    assert.equal(typeof handler, 'function');
    const req = new Request('https://example.test/guest-account', {
      method: 'GET',
      headers: {
        authorization: 'Bearer fake-session-token',
        origin: 'https://vacationrentals.oilgaterealty.com',
      },
    });
    const res = await handler(req);
    assert.equal(res.status, 200);
    assert.equal(warnCalls.length, 2);
    for (const line of warnCalls) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.code, 'backfill_failed');
      assert.ok(
        parsed.op === 'guest_account_booking_backfill' || parsed.op === 'guest_account_verif_backfill',
        `unexpected op: ${parsed.op}`,
      );
      assert.ok(!line.includes('guest-fake@example.test'), 'raw guest email must never appear in logs');
      assert.ok(!line.includes('secret token'), 'raw exception message must never appear in logs');
    }
  } finally {
    globalThis.Deno = origDeno;
    globalThis.fetch = origFetch;
    console.warn = origWarn;
  }
});
