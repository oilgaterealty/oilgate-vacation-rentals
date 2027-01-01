import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  generateShortGuestLinkCode, isShortGuestLinkCode, resolveGuestLinkToken,
  sealGuestLink, storeGuestLinkRecord, openGuestLinkToken
} from '../supabase/functions/_shared/guest-link.ts';
import { handleGuestLink } from '../supabase/functions/guest-link/index.ts';
import {
  computeAutoRefundAtIso, depositGuestMatchesBooking, extendDepositTimerIfExtension
} from '../supabase/functions/_shared/extend-deposit-timer.ts';
import { isAllowListedPublicFile } from '../release-notes/stage-site.mjs';

const SECRET = 'test-ovr-link-secret-32-chars-min!!';
const SB_URL = 'https://example.supabase.co';
const SB_KEY = 'service-role-test-key';

test('short codes are 8-char unambiguous and legacy tokens pass through', async () => {
  for (let i = 0; i < 15; i += 1) {
    const code = generateShortGuestLinkCode(8);
    assert.match(code, /^[A-HJ-NP-Za-km-z2-9]{8}$/);
    assert.equal(isShortGuestLinkCode(code), true);
  }
  assert.equal(isShortGuestLinkCode('a'.repeat(120)), false);
  const sealed = await sealGuestLink({
    kind: 'quote', exp: Math.floor(Date.parse('2027-01-03T05:00:00Z') / 1000),
    stay: { propertyId: '603326', checkin: '2027-01-01', checkout: '2027-01-02', guests: 2 },
    guest: { name: 'Guest', email: 'g@test.com', phone: '3305550101' }, waiveDeposit: true
  }, SECRET);
  const legacy = await resolveGuestLinkToken(sealed, { fetchImpl: () => { throw new Error('no db'); } });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.sealedToken, sealed);
});

test('short link store, resolve, expire, missing, and guest-link create/open', async () => {
  const rows = new Map();
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('api.lodgify.com/v2/availability')) {
      const pu = new URL(u);
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: pu.searchParams.get('start'), end: pu.searchParams.get('end'), available: 1 }] }]), { status: 200 });
    }
    if (u.includes('/rest/v1/ovr_guest_links') && init.method === 'POST') {
      const b = JSON.parse(init.body);
      if (rows.has(b.code)) return new Response('{}', { status: 409 });
      rows.set(b.code, b);
      return new Response('', { status: 201 });
    }
    if (u.includes('/rest/v1/ovr_guest_links')) {
      const code = new URL(u).searchParams.get('code')?.replace(/^eq\./, '');
      return new Response(JSON.stringify(rows.has(code) ? [rows.get(code)] : []), { status: 200 });
    }
    throw new Error('Unexpected: ' + u);
  };
  const env = { OVR_LINK_SECRET: SECRET, LODGIFY_API_KEY: 'lk', SUPABASE_URL: SB_URL, SUPABASE_SERVICE_ROLE_KEY: SB_KEY };
  const deps = { fetchImpl: fakeFetch, env: (k) => env[k], now: () => new Date('2027-01-01T12:00:00Z') };

  const created = await (await handleGuestLink(new Request('https://x.test/gl', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({
      action: 'create', kind: 'quote', stay: '603326', checkin: '2027-01-01', checkout: '2027-01-02',
      guests: 2, waiveDeposit: true, cleaningFeeCents: 0, customRoomRateCents: 13300, taxRateBps: 1225,
      name: 'Jimar Johnson', email: 'jimar@test.com', phone: '3305550199'
    })
  }), deps)).json();
  assert.equal(created.ok, true);
  assert.match(created.url, /^https:\/\/vacationrentals\.oilgaterealty\.com\/p\/[A-HJ-NP-Za-km-z2-9]{8}$/);
  assert.equal(created.mode, 'stay_only');

  const openShort = await (await handleGuestLink(new Request('https://x.test/gl', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: created.code })
  }), deps)).json();
  assert.equal(openShort.ok, true);
  assert.equal(openShort.depositAmountCents, 0);

  const openLong = await (await handleGuestLink(new Request('https://x.test/gl', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: created.token })
  }), deps)).json();
  assert.equal(openLong.ok, true);
  assert.equal(openLong.mode, 'stay_only');

  const exp = await resolveGuestLinkToken(created.code, {
    supabaseUrl: SB_URL, serviceRoleKey: SB_KEY, fetchImpl: fakeFetch, nowMs: Date.parse('2027-01-04T00:00:00Z')
  });
  assert.equal(exp.status, 410);
  const miss = await resolveGuestLinkToken('ZZZZ9999', { supabaseUrl: SB_URL, serviceRoleKey: SB_KEY, fetchImpl: fakeFetch });
  assert.equal(miss.status, 404);
  const claims = await openGuestLinkToken(created.token, SECRET);
  assert.equal(claims?.waiveDeposit, true);
  const stored2 = await storeGuestLinkRecord({
    supabaseUrl: SB_URL, serviceRoleKey: SB_KEY, sealedToken: created.token, kind: 'quote',
    propertyId: '603326', expiresAtIso: '2027-01-03T05:00:00.000Z', fetchImpl: fakeFetch
  });
  assert.equal(stored2.ok, true);
});

test('deposit timer extension matches guest, bumps +48h@16:00Z, ignores non-match, and is idempotent', async () => {
  assert.equal(computeAutoRefundAtIso('2027-01-02'), '2027-01-04T16:00:00.000Z');
  const dep = { guest_email: 'Jimar@Test.com', guest_phone: '+1 (330) 555-0199', guest_name: 'Jimar  Johnson' };
  assert.equal(depositGuestMatchesBooking(dep, { guest_email: 'jimar@test.com' }), true);
  assert.equal(depositGuestMatchesBooking(dep, { guest_phone: '3305550199' }), true);
  assert.equal(depositGuestMatchesBooking(dep, { guest_name: 'jimar johnson' }), true);
  assert.equal(depositGuestMatchesBooking(dep, { guest_email: 'x@y.com', guest_phone: '3305559999', guest_name: 'Other' }), false);

  const dbRows = [{
    id: 'dep-1', deposit_ref: 'OVR-DEP-1', property_id: '603326', checkout_date: '2027-01-01',
    auto_refund_at: '2027-01-03T16:00:00.000Z', deposit_status: 'collected',
    guest_email: 'jimar@test.com', guest_phone: '3305550199', guest_name: 'Jimar Johnson'
  }];
  let patches = 0;
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (init.method === 'PATCH') {
      patches += 1;
      const b = JSON.parse(init.body);
      const r = dbRows[0];
      if (r.checkout_date !== u.searchParams.get('checkout_date')?.replace(/^eq\./, '')) return new Response('[]', { status: 200 });
      r.checkout_date = b.checkout_date;
      r.auto_refund_at = b.auto_refund_at;
      return new Response(JSON.stringify([r]), { status: 200 });
    }
    const ck = u.searchParams.get('checkout_date')?.replace(/^eq\./, '');
    const prop = u.searchParams.get('property_id')?.replace(/^eq\./, '');
    return new Response(JSON.stringify(dbRows.filter((r) => r.property_id === prop && r.checkout_date === ck)), { status: 200 });
  };
  const dbHeaders = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' };
  const bkg = { property_id: '603326', checkin_date: '2027-01-01', checkout_date: '2027-01-02', guest_email: 'JIMAR@TEST.COM' };

  assert.equal((await extendDepositTimerIfExtension({ supabaseUrl: SB_URL, dbHeaders, checkoutMode: 'stay_with_deposit', booking: bkg, fetchImpl: fakeFetch })).action, 'skipped_not_stay_only');
  assert.equal((await extendDepositTimerIfExtension({ supabaseUrl: SB_URL, dbHeaders, checkoutMode: 'stay_only', booking: { ...bkg, guest_email: 'other@test.com' }, fetchImpl: fakeFetch })).action, 'no_match');
  const ext = await extendDepositTimerIfExtension({ supabaseUrl: SB_URL, dbHeaders, checkoutMode: 'stay_only', booking: bkg, fetchImpl: fakeFetch });
  assert.equal(ext.action, 'extended');
  assert.equal(dbRows[0].checkout_date, '2027-01-02');
  assert.equal(dbRows[0].auto_refund_at, '2027-01-04T16:00:00.000Z');
  assert.equal(patches, 1);
  assert.equal((await extendDepositTimerIfExtension({ supabaseUrl: SB_URL, dbHeaders, checkoutMode: 'stay_only', booking: bkg, fetchImpl: fakeFetch })).action, 'no_match');
  assert.equal(patches, 1);

  const err = await extendDepositTimerIfExtension({ supabaseUrl: SB_URL, dbHeaders, checkoutMode: 'stay_only', booking: bkg, fetchImpl: () => { throw new Error('down'); } });
  assert.equal(err.action, 'error');
});

test('webhook wiring, _redirects, and stage-site allow-list', () => {
  assert.ok(fs.readFileSync(new URL('../supabase/functions/stripe-webhook/index.ts', import.meta.url), 'utf8').includes('extendDepositTimerIfExtension'));
  assert.ok(fs.readFileSync(new URL('../supabase/functions/_shared/paypal-capture.ts', import.meta.url), 'utf8').includes('extendDepositTimerIfExtension'));
  assert.ok(fs.readFileSync(new URL('../_redirects', import.meta.url), 'utf8').includes('/p/* /p-go 200'));
  assert.equal(isAllowListedPublicFile('_redirects'), true);
});

test('depositGuestMatchesBooking rejects conflicting email or phone even when name matches', () => {
  const dep = { guest_email: 'Jimar@Test.com', guest_phone: '+1 (330) 555-0199', guest_name: 'Jimar Johnson' };
  assert.equal(depositGuestMatchesBooking(dep, { guest_email: 'other@test.com', guest_name: 'Jimar Johnson' }), false);
  assert.equal(depositGuestMatchesBooking(dep, { guest_phone: '3305559999', guest_name: 'Jimar Johnson' }), false);
  assert.equal(depositGuestMatchesBooking(dep, { guest_email: 'jimar@test.com', guest_phone: '3305559999', guest_name: 'Jimar Johnson' }), false);
  assert.equal(depositGuestMatchesBooking(dep, { guest_email: 'other@test.com', guest_phone: '3305550199', guest_name: 'Jimar Johnson' }), false);
  assert.equal(depositGuestMatchesBooking(dep, { guest_email: 'jimar@test.com', guest_phone: '3305550199', guest_name: 'Jimar Johnson' }), true);
  assert.equal(computeAutoRefundAtIso('2027-01-02', undefined, (k) => (k === 'OVR_AUTO_REFUND_DELAY_HOURS' ? '72' : undefined)), '2027-01-05T16:00:00.000Z');
  assert.equal(computeAutoRefundAtIso('2027-01-02', 24), '2027-01-03T16:00:00.000Z');
});
