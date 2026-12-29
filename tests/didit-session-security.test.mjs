import test from 'node:test';
import assert from 'node:assert/strict';

const TOKEN_SECRET = 'test-didit-status-token-secret-1234567890';

async function loadDiditModule(envOverrides = {}, fetchHandler = async () => Response.json([])) {
  const oldDeno = globalThis.Deno;
  const oldFetch = globalThis.fetch;
  const vars = {
    SUPABASE_URL: 'https://fake-sb.local',
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    DIDIT_STATUS_TOKEN_SECRET: TOKEN_SECRET,
    DIDIT_API_KEY: 'fake-didit-key',
    DIDIT_WORKFLOW_ID: 'fake-workflow-id',
    RESEND_API_KEY: 'fake-resend-key',
    ...envOverrides
  };
  let handler = null;
  globalThis.Deno = {
    env: { get: (k) => vars[k] },
    serve: (fn) => { handler = fn; }
  };
  globalThis.fetch = fetchHandler;
  const mod = await import(`../supabase/functions/didit-create-session/index.ts?sec=${crypto.randomUUID()}`);
  return {
    mod,
    handler,
    restore() {
      globalThis.fetch = oldFetch;
      if (oldDeno === undefined) delete globalThis.Deno;
      else globalThis.Deno = oldDeno;
    }
  };
}

test('didit-create-session rejects unauthenticated GET lookups before touching the database', async () => {
  const dbCalls = [];
  const ctx = await loadDiditModule({}, async (url) => {
    dbCalls.push(String(url));
    return Response.json([]);
  });
  try {
    for (const qs of [
      '?bookingRef=OVR-603326-20270101-AAA111',
      '?sessionId=sid_secret_123',
      '?email=victim%40example.test',
      '?email=%25'
    ]) {
      const res = await ctx.handler(new Request(`https://fake.local${qs}`, { method: 'GET' }));
      assert.equal(res.status, 401, `expected 401 for GET ${qs}`);
      const body = await res.json();
      assert.equal(body.error, 'Authentication required');
    }
    assert.equal(dbCalls.length, 0, 'unauthenticated GET must not issue any Supabase or external calls');
  } finally {
    ctx.restore();
  }
});

test('didit-create-session rejects bookingRef-less POST bypass for both unauthenticated and authenticated callers', async () => {
  const externalCalls = [];
  const ctx = await loadDiditModule({
    TWILIO_ACCOUNT_SID: 'AC_fake',
    TWILIO_AUTH_TOKEN: 'fake_tok',
    TWILIO_FROM_NUMBER: '+13305550199',
    GVOICE_DISPATCH_PAT: 'fake_pat'
  }, async (url) => {
    const u = String(url);
    if (u.includes('/auth/v1/user')) {
      return Response.json({ id: 'og-user-1', email: 'guest@example.test' });
    }
    externalCalls.push(u);
    return Response.json([]);
  });
  try {
    // 1. Unauthenticated POST without bookingRef -> 401
    const unauthRes = await ctx.handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guestEmail: 'victim@example.test',
        guestName: '<script>alert(1)</script>',
        guestPhone: '3305550100',
        returnUrl: 'https://evil.example/phish'
      })
    }));
    assert.equal(unauthRes.status, 401);

    // 2. Authenticated Oilgate ID POST without bookingRef -> 403
    const authNoRefRes = await ctx.handler(new Request('https://fake.local', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-og-jwt'
      },
      body: JSON.stringify({
        guestEmail: 'guest@example.test',
        guestName: 'Test Guest',
        returnUrl: 'https://evil.example/phish'
      })
    }));
    assert.equal(authNoRefRes.status, 403);

    // 3. Unauthenticated POST with bookingRef but no proof -> 401
    const noProofRes = await ctx.handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingRef: 'OVR-603326-20270101-AAA111' })
    }));
    assert.equal(noProofRes.status, 401);

    assert.equal(externalCalls.length, 0, 'rejected POSTs must not trigger DB, Didit, SMS, Resend, or GitHub calls');
  } finally {
    ctx.restore();
  }
});

test('didit-create-session HMAC-signed booking tokens enforce expiry, tampering, and booking scope', async () => {
  const booking = {
    booking_ref: 'OVR-BR-TOKEN-1',
    property_id: '603326',
    arrival: '2027-05-01',
    departure: '2027-05-04',
    nights: 3,
    guests: 2,
    total_cents: 45000,
    deposit_amount_cents: 10000,
    payment_status: 'paid',
    id_verification_status: 'pending',
    oilgate_user_id: 'og-owner',
    guest_email: 'owner@example.test'
  };
  const ctx = await loadDiditModule({}, async (url) => {
    const u = String(url);
    if (u.includes('/ovr_bookings?')) {
      if (u.includes('OVR-BR-TOKEN-1')) return Response.json([booking]);
      return Response.json([]);
    }
    return Response.json([]);
  });
  try {
    const validToken = await ctx.mod.signBookingToken('OVR-BR-TOKEN-1', TOKEN_SECRET, 'sid-1');
    assert.ok(validToken);

    // Valid token works for its own bookingRef
    const okRes = await ctx.handler(new Request(
      `https://fake.local?bookingRef=OVR-BR-TOKEN-1&token=${encodeURIComponent(validToken)}`
    ));
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.found, true);
    assert.equal(okData.booking.bookingRef, 'OVR-BR-TOKEN-1');

    // Cross-bookingRef access with token -> 403
    const crossRefRes = await ctx.handler(new Request(
      `https://fake.local?bookingRef=OVR-OTHER-BOOKING&token=${encodeURIComponent(validToken)}`
    ));
    assert.equal(crossRefRes.status, 403);

    // Arbitrary email query with booking token -> 403
    const emailRes = await ctx.handler(new Request(
      `https://fake.local?email=owner%40example.test&token=${encodeURIComponent(validToken)}`
    ));
    assert.equal(emailRes.status, 403);

    // Mismatched sessionId when token is session-bound -> 403
    const crossSidRes = await ctx.handler(new Request(
      `https://fake.local?bookingRef=OVR-BR-TOKEN-1&sessionId=sid-other&token=${encodeURIComponent(validToken)}`
    ));
    assert.equal(crossSidRes.status, 403);

    // Tampered token -> 401
    const tampered = validToken.slice(0, -1) + (validToken.endsWith('0') ? '1' : '0');
    const tamperedRes = await ctx.handler(new Request(
      `https://fake.local?bookingRef=OVR-BR-TOKEN-1&token=${encodeURIComponent(tampered)}`
    ));
    assert.equal(tamperedRes.status, 401);

    // Expired token -> 401
    const expiredToken = await ctx.mod.signBookingToken('OVR-BR-TOKEN-1', TOKEN_SECRET, 'sid-1', 60, Date.now() - 120_000);
    const expiredRes = await ctx.handler(new Request(
      `https://fake.local?bookingRef=OVR-BR-TOKEN-1&token=${encodeURIComponent(expiredToken)}`
    ));
    assert.equal(expiredRes.status, 401);
  } finally {
    ctx.restore();
  }
});

test('didit-create-session escapes PostgREST ilike wildcards (%, _, \\) and scopes Oilgate ID JWT lookups', async () => {
  const seenUrls = [];
  const ctx = await loadDiditModule({}, async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('/auth/v1/user')) {
      return Response.json({ id: 'og-wild-1', email: 'guest%50_test\\a@example.test' });
    }
    if (u.includes('/ovr_bookings?') && u.includes('OVR-OTHER-1')) {
      return Response.json([{
        booking_ref: 'OVR-OTHER-1',
        oilgate_user_id: 'og-someone-else',
        guest_email: 'other@example.test',
        payment_status: 'paid'
      }]);
    }
    return Response.json([]);
  });
  try {
    // Direct helper check
    assert.equal(ctx.mod.escapePostgrestIlike('a%b_c\\d@example.test'), 'a\\%b\\_c\\\\d@example.test');

    // End-to-end GET with Oilgate ID user whose email contains %, _, \
    const selfRes = await ctx.handler(new Request('https://fake.local', {
      method: 'GET',
      headers: { Authorization: 'Bearer og-jwt-wild' }
    }));
    assert.equal(selfRes.status, 200);
    const ilikeUrls = seenUrls.filter((u) => u.includes('ilike.'));
    assert.ok(ilikeUrls.length >= 2, 'expected ilike queries for guest_id_verifications and guest_payment_profiles');
    for (const u of ilikeUrls) {
      assert.ok(
        u.includes(encodeURIComponent('guest\\%50\\_test\\\\a@example.test')),
        `expected escaped ilike value in ${u}`
      );
    }

    // Mismatched email query param -> 403
    const otherEmailRes = await ctx.handler(new Request('https://fake.local?email=someoneelse%40example.test', {
      method: 'GET',
      headers: { Authorization: 'Bearer og-jwt-wild' }
    }));
    assert.equal(otherEmailRes.status, 403);

    // Requesting another user's bookingRef -> generic 404 (no existence disclosure)
    const otherBookingRes = await ctx.handler(new Request('https://fake.local?bookingRef=OVR-OTHER-1', {
      method: 'GET',
      headers: { Authorization: 'Bearer og-jwt-wild' }
    }));
    assert.equal(otherBookingRes.status, 404);
    assert.deepEqual(await otherBookingRes.json(), { found: false, status: 'not_found' });
  } finally {
    ctx.restore();
  }
});

test('didit-create-session HTML-escapes guestName and diditUrl in Resend email and validates returnUrl origins', async () => {
  let sentEmailHtml = '';
  let sentDiditCallback = '';
  const booking = {
    booking_ref: 'OVR-HTML-1',
    payment_status: 'paid',
    stripe_payment_intent_id: 'pi_html_1',
    guest_name: 'Alice <img src=x onerror="alert(1)"> & \'Bob\'',
    guest_email: 'alice%1_test@example.test',
    guest_phone: '3305550100',
    deposit_amount_cents: 10000
  };
  const seenProfileUrls = [];
  const ctx = await loadDiditModule({}, async (url, init) => {
    const u = String(url);
    if (u.includes('/ovr_bookings?')) return Response.json([booking]);
    if (u.includes('/guest_payment_profiles?')) {
      seenProfileUrls.push(u);
      return Response.json([]);
    }
    if (u.includes('/ovr_payment_events')) return Response.json([JSON.parse(init.body)]);
    if (u.includes('/guest_id_verifications')) return Response.json([]);
    if (u.includes('verification.didit.me')) {
      sentDiditCallback = JSON.parse(init.body).callback;
      return Response.json({
        session_id: 'sid_html_1',
        url: 'https://verify.didit.me/session/abc?x=1&y="quoted"'
      });
    }
    if (u.includes('api.resend.com/emails')) {
      sentEmailHtml = JSON.parse(init.body).html;
      return Response.json({ id: 'email_1' });
    }
    return Response.json([]);
  });
  try {
    // Helper checks for sanitizeReturnUrl
    assert.equal(
      ctx.mod.sanitizeReturnUrl('https://evil.example/steal?x=1', 'OVR-1'),
      'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1&booking_ref=OVR-1'
    );
    assert.equal(
      ctx.mod.sanitizeReturnUrl('javascript:alert(1)', 'OVR-1'),
      'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1&booking_ref=OVR-1'
    );
    assert.equal(
      ctx.mod.sanitizeReturnUrl('http://localhost:3000/direct/checkout.html', 'OVR-1', false),
      'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1&booking_ref=OVR-1'
    );
    assert.equal(
      ctx.mod.sanitizeReturnUrl('http://localhost:3000/direct/checkout.html', 'OVR-1', true),
      'http://localhost:3000/direct/checkout.html?didit_return=1&booking_ref=OVR-1'
    );
    assert.equal(
      ctx.mod.sanitizeReturnUrl('https://oilgaterealty.github.io/direct/checkout.html', 'OVR-1', false),
      'https://oilgaterealty.github.io/direct/checkout.html?didit_return=1&booking_ref=OVR-1'
    );

    // End-to-end POST with disallowed returnUrl, HTML chars in guestName, and %/_ in guestEmail
    const res = await ctx.handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookingRef: 'OVR-HTML-1',
        paymentIntentId: 'pi_html_1',
        returnUrl: 'https://attacker.example/callback'
      })
    }));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sessionId, 'sid_html_1');
    assert.ok(data.statusToken);

    // Callback URL fell back to trusted https origin and includes signed token
    const parsedCb = new URL(sentDiditCallback);
    assert.equal(parsedCb.origin, 'https://vacationrentals.oilgaterealty.com');
    assert.equal(parsedCb.searchParams.get('didit_return'), '1');
    assert.equal(parsedCb.searchParams.get('booking_ref'), 'OVR-HTML-1');
    assert.ok(await ctx.mod.verifyBookingToken(parsedCb.searchParams.get('token'), TOKEN_SECRET));

    // Resend email HTML escaped guestName and diditUrl
    assert.ok(sentEmailHtml.includes('Alice &lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;Bob&#39;'));
    assert.doesNotMatch(sentEmailHtml, /<img\s/i);
    assert.ok(sentEmailHtml.includes('https://verify.didit.me/session/abc?x=1&amp;y=&quot;quoted&quot;'));

    // POST guest_payment_profiles lookup escaped % and _
    assert.ok(
      seenProfileUrls.some((u) => u.includes(encodeURIComponent('alice\\%1\\_test@example.test'))),
      'expected escaped email ilike query in POST guest_payment_profiles lookup'
    );
  } finally {
    ctx.restore();
  }
});

test('didit-create-session preserves idempotent reuse for active sessions and issues statusToken', async () => {
  let diditCalls = 0;
  const booking = {
    booking_ref: 'OVR-REUSE-1',
    payment_status: 'paid',
    stripe_payment_intent_id: 'pi_reuse_1',
    guest_name: 'Repeat Guest',
    guest_email: 'repeat@example.test',
    guest_phone: '3305550100',
    deposit_amount_cents: 10000,
    id_verification_status: 'pending'
  };
  const ctx = await loadDiditModule({}, async (url) => {
    const u = String(url);
    if (u.includes('/ovr_bookings?')) return Response.json([booking]);
    if (u.includes('/guest_id_verifications?')) {
      return Response.json([{
        didit_session_id: 'sid_active_1',
        didit_url: 'https://verify.didit.me/session/active-1',
        status: 'in_progress'
      }]);
    }
    if (u.includes('verification.didit.me')) {
      diditCalls += 1;
      return Response.json({ session_id: 'sid_new', url: 'https://verify.didit.me/session/new' });
    }
    return Response.json([]);
  });
  try {
    const res = await ctx.handler(new Request('https://fake.local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingRef: 'OVR-REUSE-1', paymentIntentId: 'pi_reuse_1' })
    }));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, 'in_progress');
    assert.equal(data.sessionId, 'sid_active_1');
    assert.equal(data.verificationUrl, 'https://verify.didit.me/session/active-1');
    assert.ok(data.statusToken);
    assert.equal(diditCalls, 0, 'active session must be reused without calling Didit again');
  } finally {
    ctx.restore();
  }
});
