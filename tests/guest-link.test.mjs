import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleGuestLink } from '../supabase/functions/guest-link/index.ts';
import { handleStayQuote } from '../supabase/functions/stay-quote/index.ts';
import { LODGIFY_ROOM_TYPES } from '../supabase/functions/_shared/lodgify.ts';
import { parseCheckoutUrlMode } from '../payments/payments-core.js';

globalThis.document ??= { querySelector: () => null };
const { openGuestLink } = await import('../payments/universal-payments.js');

const ENV = { OVR_LINK_SECRET: 'test-only-secret', LODGIFY_API_KEY: 'test-only-key', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db-key' };
const NOW = new Date('2027-01-20T12:00:00Z');
const BOOKING = {
  id: 25000001, property_id: 603326, arrival: '2027-02-01', departure: '2027-02-02', status: 'Booked',
  source: 'BookingCom', rooms: [{ people: 2 }], is_deleted: false, canceled_at: null,
  guest: { name: 'casey example', email: 'casey.1@guest.booking.com', phone: '+1 330 555 0142' }
};
const guestLinkRows = new Map();
const lodgify = (booking = BOOKING, status = 200, { deposits = [], nights = 1 } = {}) => async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'db.test') {
    if (u.pathname === '/rest/v1/ovr_guest_links') {
      if (init.method === 'POST') {
        const b = JSON.parse(init.body);
        guestLinkRows.set(b.code, b);
        return new Response('', { status: 201 });
      }
      const code = u.searchParams.get('code')?.replace(/^eq\./, '');
      return new Response(JSON.stringify(guestLinkRows.has(code) ? [guestLinkRows.get(code)] : []));
    }
    assert.equal(u.pathname, '/rest/v1/ovr_security_deposits');
    assert.equal(u.searchParams.get('deposit_status'), 'not.in.(pending,failed,refunded_full)');
    const refs = u.searchParams.get('lodgify_reservation_id');
    return new Response(JSON.stringify(deposits.filter((d) => refs.includes(`"${d}"`)).map(() => ({ deposit_status: 'collected' }))));
  }
  if (u.pathname.startsWith('/v2/availability/')) {
    return new Response(JSON.stringify([{
      property_id: Number(u.pathname.split('/').pop()),
      periods: [{ start: u.searchParams.get('start'), end: u.searchParams.get('end'), available: nights }]
    }]));
  }
  assert.equal(new Headers(init.headers).get('X-ApiKey'), 'test-only-key');
  assert.match(String(url), /\/v2\/reservations\/bookings\/\d+$/);
  return new Response(JSON.stringify(booking), { status });
};
let ip = 0;
async function call(body, { fetchImpl = lodgify(), auth = 'Bearer test-only-secret', now = NOW, env = ENV } = {}) {
  const res = await handleGuestLink(new Request('http://localhost/guest-link', {
    method: 'POST',
    headers: { 'x-forwarded-for': `10.0.0.${ip++}`, ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify(body)
  }), { fetchImpl, env: (k) => env[k], now: () => now });
  return { status: res.status, headers: res.headers, ...(await res.json()) };
}
const create = (body, opts) => call({ action: 'create', ...body }, opts);
const tokenOf = (url) => {
  const u = new URL(url);
  if (u.pathname.startsWith('/p/')) return u.pathname.slice(3);
  return u.searchParams.get('g');
};
const open = (url, opts) => call({ token: tokenOf(url) }, { auth: '', ...opts });

test('deposit link opens with the guest, home, dates and booking filled in', async () => {
  const made = await create({ kind: 'deposit', booking: 'B25000001' });
  assert.equal(made.status, 200);
  assert.deepEqual(made.missing, []);
  const got = await open(made.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('cache-control'), 'no-store');
  assert.deepEqual(got.guest, { name: 'Casey Example', email: 'casey.1@guest.booking.com', phone: '+1 330 555 0142' });
  assert.deepEqual([got.reservation, got.channel], ['B25000001', 'booking_com']);
  assert.deepEqual(got.stay, { propertyId: '603326', checkin: '2027-02-01', checkout: '2027-02-02', guests: 2 });
});

test('the link shows no guest detail and stays short', async () => {
  const { url, token } = await create({ kind: 'deposit', booking: '25000001' });
  assert.match(url, /^https:\/\/vacationrentals\.oilgaterealty\.com\/p\/[A-HJ-NP-Za-km-z2-9]{8}$/);
  assert.ok(url.length < 60, `link is ${url.length} characters`);
  const decoded = Buffer.from(token, 'base64url').toString('latin1');
  for (const leak of ['asey', '555', 'booking', '25000001']) assert.ok(!url.includes(leak) && !decoded.includes(leak), leak);
});

test('no changed code opens anything, and codes from another secret are refused', async () => {
  const { token } = await create({ kind: 'deposit', booking: 'B25000001' });
  const never = async () => assert.fail('Lodgify must not be asked');
  for (let i = 0; i < token.length - 1; i += 1) {
    const bad = token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);
    const got = await call({ token: bad }, { auth: '', fetchImpl: never });
    assert.equal(got.status, 404, `character ${i}`);
    assert.equal(got.guest, undefined);
  }
  for (const bad of ['', 'B25000001', token.slice(0, -4), `${token}AAAA`, null, 5]) {
    const f = bad === 'B25000001' ? lodgify() : never;
    assert.equal((await call({ token: bad }, { auth: '', fetchImpl: f })).status, 404);
  }
  const other = await call({ token }, { auth: '', fetchImpl: never, env: { ...ENV, OVR_LINK_SECRET: 'other' } });
  assert.equal(other.status, 404);
});

test('a booking number is never enough: opening one returns nothing without a sealed code', async () => {
  const got = await call({ booking: 'B25000001', reservation: 'B25000001' }, { auth: '' });
  assert.equal(got.status, 404);
  assert.equal(got.guest, undefined);
});

test('a wrong booking from Lodgify is never shown to the guest', async () => {
  const { url } = await create({ kind: 'deposit', booking: 'B25000001' });
  const got = await open(url, { fetchImpl: lodgify({ ...BOOKING, id: 25000002, guest: { name: 'Someone Else' } }) });
  assert.equal(got.status, 503);
  assert.equal(got.guest, undefined);
});

test('only the link secret can make links, and nothing works while it is unset', async () => {
  for (const auth of ['', 'Bearer ', 'Bearer wrong', 'Bearer test-only-secre', 'Bearer test-only-secrett']) {
    assert.equal((await create({ kind: 'deposit', booking: 'B25000001' }, { auth })).status, 401, auth);
  }
  assert.equal((await create({ kind: 'deposit', booking: 'B25000001' }, { env: { LODGIFY_API_KEY: 'x' }, auth: 'Bearer ' })).status, 503);
});

test('expired, cancelled and unreachable bookings say so and share nothing', async () => {
  const { url, expiresAt } = await create({ kind: 'deposit', booking: 'B25000001' });
  assert.equal(expiresAt, '2027-02-03T05:00:00.000Z', 'midnight in Akron after the check-out day');
  assert.equal((await open(url, { now: new Date(expiresAt) })).status, 410);
  assert.equal((await open(url, { fetchImpl: lodgify({ ...BOOKING, status: 'Declined' }) })).status, 410);
  assert.equal((await open(url, { fetchImpl: lodgify({ ...BOOKING, canceled_at: '2027-01-19' }) })).status, 410);
  const down = await open(url, { fetchImpl: lodgify({}, 500) });
  assert.deepEqual([down.status, down.retryable, down.guest], [503, true, undefined]);
});

test('date changes in Lodgify show up in a link already sent', async () => {
  const { url } = await create({ kind: 'deposit', booking: 'B25000001' });
  const got = await open(url, { fetchImpl: lodgify({ ...BOOKING, departure: '2027-02-04' }) });
  assert.equal(got.stay.checkout, '2027-02-04');
});

test('missing or unusable details are reported and left blank, and given details win', async () => {
  const thin = lodgify({ ...BOOKING, guest: { name: 'Casey Example', email: '', phone: '123' } });
  const made = await create({ kind: 'deposit', booking: 'B25000001' }, { fetchImpl: thin });
  assert.deepEqual(made.missing, ['email', 'phone']);
  const better = await create({ kind: 'deposit', booking: 'B25000001', email: 'Casey@Example.com' }, { fetchImpl: thin });
  assert.deepEqual(better.missing, ['phone']);
  const got = await open(better.url, { fetchImpl: thin });
  assert.deepEqual(got.guest, { name: 'Casey Example', email: 'casey@example.com', phone: '' });
  assert.equal((await create({ kind: 'deposit', booking: 'B25000001', email: 'nope' })).status, 400);
});

test('quote links work from an open request and refuse a stay that is already booked', async () => {
  const request = lodgify({ ...BOOKING, status: 'Open', source: 'OH' });
  const { url } = await create({ kind: 'quote', booking: 'B25000001' }, { fetchImpl: request });
  const got = await open(url, { fetchImpl: request });
  assert.deepEqual([got.kind, got.reservation, got.channel, got.guest.name], ['quote', '', 'direct', 'Casey Example']);
  assert.equal((await open(url)).code, 'already_booked');
  assert.equal((await create({ kind: 'quote', booking: 'B25000001' })).status, 409);
});

test('quote links work for a guest who is not in Lodgify yet', async () => {
  const none = { fetchImpl: lodgify(null) };
  const quote = {
    kind: 'quote', stay: '603323', checkin: '2027-02-10', checkout: '2027-02-13', guests: 4,
    name: 'jordan sample', email: 'jordan@example.com', phone: '3305550101'
  };
  const { url } = await create(quote, none);
  assert.ok(!url.includes('jordan'));
  const got = await open(url, none);
  assert.deepEqual(got.stay, { propertyId: '603323', checkin: '2027-02-10', checkout: '2027-02-13', guests: 4 });
  assert.deepEqual(got.guest, { name: 'Jordan Sample', email: 'jordan@example.com', phone: '3305550101' });
  for (const bad of [{ stay: '1' }, { checkin: '2027-02-30' }, { checkout: '2027-02-10' }, { guests: 7 }, { guests: 0 }]) {
    assert.equal((await create({ ...quote, ...bad }, none)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await create({ ...quote, checkin: '2027-01-02', checkout: '2027-01-04' }, none)).status, 409);
  assert.equal((await create({ kind: 'deposit' }, none)).status, 400);
});

test('the page turns an opened link into the same settings a plain link gives', async () => {
  const { url } = await create({ kind: 'deposit', booking: 'B25000001' });
  const viaHandler = async (endpoint, init) => {
    assert.equal(endpoint, 'https://fn.example/guest-link');
    const got = await call(JSON.parse(init.body), { auth: '' });
    return { json: async () => got };
  };
  const link = await openGuestLink(`?g=${tokenOf(url)}`, 'https://fn.example/guest-link', viaHandler);
  const mode = parseCheckoutUrlMode(link.search, { now: NOW });
  assert.deepEqual(
    [mode.checkoutMode, mode.propertyId, mode.checkinDate, mode.checkoutDate, mode.guests, mode.lodgifyReservationId, mode.channelSource, mode.hasInvalidParams],
    ['security_deposit_only', '603326', '2027-02-01', '2027-02-02', 2, 'B25000001', 'booking_com', false]
  );
  assert.equal(link.guest.phone, '+1 330 555 0142');
  assert.ok(!/asey|555/.test(link.search));
});

test('pages opened without a guest link ask for nothing extra, and a failed one can be retried', async () => {
  const never = () => assert.fail('must not fetch');
  for (const hash of ['', '?mode=deposit&stay=603326', '?g=', undefined]) assert.equal(await openGuestLink(hash, 'x', never), null);
  const offline = await openGuestLink('?g=abc', 'x', async () => { throw new Error('offline'); });
  assert.deepEqual([offline.ok, offline.retryable], [false, true]);
  const gone = await openGuestLink('?g=abc', 'x', async () => ({ json: async () => ({ ok: false, error: 'This link has expired.' }) }));
  assert.deepEqual([gone.ok, gone.retryable, gone.error], [false, false, 'This link has expired.']);
});

test('a deposit already paid is never asked for again, even after a move or under an older number', async () => {
  const booking = { ...BOOKING, external_booking: '6000000001' };
  const { url } = await create({ kind: 'deposit', booking: 'B25000001' }, { fetchImpl: lodgify(booking) });
  for (const paidAs of ['B25000001', '25000001', '6000000001']) {
    const fetchImpl = lodgify({ ...booking, property_id: 603323 }, 200, { deposits: [paidAs] });
    const got = await open(url, { fetchImpl });
    assert.deepEqual([got.status, got.code, got.guest], [409, 'deposit_paid', undefined], paidAs);
    assert.equal((await create({ kind: 'deposit', booking: 'B25000001' }, { fetchImpl })).status, 409);
  }
  const noDb = await open(url, { env: { ...ENV, SUPABASE_URL: '' } });
  assert.deepEqual([noDb.status, noDb.retryable], [503, true]);
});

test('a quote is refused when its dates are taken or its guest count does not fit', async () => {
  const request = { ...BOOKING, status: 'Open' };
  assert.equal((await create({ kind: 'quote', booking: 'B25000001' }, { fetchImpl: lodgify(request, 200, { nights: 0 }) })).status, 409);
  const { url } = await create({ kind: 'quote', booking: 'B25000001' }, { fetchImpl: lodgify(request) });
  for (const rooms of [[{ people: 8 }], [{ people: 0 }], []]) {
    const fetchImpl = lodgify({ ...request, rooms });
    assert.equal((await create({ kind: 'quote', booking: 'B25000001' }, { fetchImpl })).status, 400);
    assert.equal((await open(url, { fetchImpl })).status, 404);
  }
  assert.equal((await create({ kind: 'deposit', booking: 'B25000001' }, { fetchImpl: lodgify({ ...BOOKING, rooms: [] }) })).status, 200);
});

test('a quote still works on the evening of check-in in Akron', async () => {
  const fetchImpl = lodgify({ ...BOOKING, status: 'Open' });
  assert.equal((await create({ kind: 'quote', booking: 'B25000001' }, { fetchImpl, now: new Date('2027-02-02T00:30:00Z') })).status, 200);
  assert.equal((await create({ kind: 'quote', booking: 'B25000001' }, { fetchImpl, now: new Date('2027-02-02T05:00:00Z') })).status, 409);
});

test('home, dates and guest count cannot be overridden on a booking', async () => {
  for (const extra of [{ stay: '603323' }, { checkin: '2027-02-03' }, { guests: '3' }]) {
    assert.equal((await create({ kind: 'deposit', booking: 'B25000001', ...extra })).status, 400);
  }
});

test('sealed custom quote with waiveDeposit returns stay_only mode and zero deposit', async () => {
  const quote = {
    kind: 'quote', stay: '603326', checkin: '2027-02-10', checkout: '2027-02-12', guests: 2,
    name: 'Extension Guest', email: 'ext@example.com', phone: '3305550199',
    waiveDeposit: true, customNightlyCents: 12000, cleaningFeeCents: 0, taxRateBps: 1325, label: 'Stay Extension'
  };
  const made = await create(quote);
  assert.equal(made.status, 200);
  assert.equal(made.mode, 'stay_only');
  assert.equal(made.waiveDeposit, true);
  assert.equal(made.customQuote, true);
  assert.equal(made.depositAmountCents, 0);
  assert.equal(made.label, 'Stay Extension');

  const got = await open(made.url);
  assert.equal(got.status, 200);
  assert.equal(got.mode, 'stay_only');
  assert.equal(got.waiveDeposit, true);
  assert.equal(got.customQuote, true);
  assert.equal(got.depositAmountCents, 0);
  assert.equal(got.label, 'Stay Extension');

  const viaHandler = async (_endpoint, init) => ({ json: async () => await call(JSON.parse(init.body), { auth: '' }) });
  const link = await openGuestLink(`?g=${tokenOf(made.url)}`, 'https://fn.example/guest-link', viaHandler);
  assert.equal(link.ok, true);
  assert.equal(link.mode, 'stay_only');
  assert.equal(link.waiveDeposit, true);
  assert.equal(link.label, 'Stay Extension');
  const parsed = parseCheckoutUrlMode(link.search, { now: NOW });
  assert.equal(parsed.checkoutMode, 'stay_only');
  assert.equal(parsed.propertyId, '603326');
});

test('stay-quote honors sealed custom nightly rate, zero cleaning fee, taxRateBps, and waiveDeposit without trusting client overrides', async () => {
  const quote = {
    kind: 'quote', stay: '603326', checkin: '2027-02-10', checkout: '2027-02-12', guests: 2,
    name: 'Extension Guest', email: 'ext@example.com', phone: '3305550199',
    waiveDeposit: true, customNightlyCents: 12000, cleaningFeeCents: 0, taxRateBps: 1325, label: 'Stay Extension'
  };
  const made = await create(quote);
  const tok = tokenOf(made.url);

  const availOnlyFetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'db.test' && u.pathname === '/rest/v1/ovr_guest_links') {
      const code = u.searchParams.get('code')?.replace(/^eq\./, '');
      return new Response(JSON.stringify(guestLinkRows.has(code) ? [guestLinkRows.get(code)] : []));
    }
    if (u.pathname.startsWith('/v2/availability/')) {
      return new Response(JSON.stringify([{
        property_id: 603326,
        periods: [{ start: '2027-02-10', end: '2027-02-12', available: 2 }]
      }]));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Even if caller passes mode=stay_with_deposit or spoofed price params, sealed token wins!
  const qs = new URLSearchParams({
    propertyId: '603326', arrival: '2027-02-10', departure: '2027-02-12', guests: '2',
    mode: 'stay_with_deposit', customNightlyCents: '100', guestLinkToken: tok
  });
  const res = await handleStayQuote(new Request(`http://localhost/stay-quote?${qs}`), {
    fetchImpl: availOnlyFetch, env: (k) => ENV[k], now: () => NOW, bypassRateLimit: true
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.source, 'custom_quote');
  assert.equal(body.checkoutMode, 'stay_only');
  assert.equal(body.waiveDeposit, true);
  assert.equal(body.customQuote, true);
  assert.equal(body.label, 'Stay Extension');
  assert.equal(body.roomRateCents, 24000); // 2 nights * $120
  assert.equal(body.cleaningFeeCents, 0);
  assert.equal(body.taxCents, 3180); // 13.25% of $240
  assert.equal(body.stayTotalCents, 27180);
  assert.equal(body.depositAmountCents, 0);
  assert.equal(body.totalCents, 27180);

  // Mismatched dates must be rejected (409)
  const badQs = new URLSearchParams({
    propertyId: '603326', arrival: '2027-02-10', departure: '2027-02-15', guests: '2', guestLinkToken: tok
  });
  const badRes = await handleStayQuote(new Request(`http://localhost/stay-quote?${badQs}`), {
    fetchImpl: availOnlyFetch, env: (k) => ENV[k], now: () => NOW, bypassRateLimit: true
  });
  assert.equal(badRes.status, 409);
});

test('stay-quote derives tax ratio from Lodgify when customRoomRateCents omits taxRateBps', async () => {
  const quote = {
    kind: 'quote', stay: '603326', checkin: '2027-02-10', checkout: '2027-02-12', guests: 2,
    waiveDeposit: true, customRoomRateCents: 20000, cleaningFeeCents: 0
  };
  const made = await create(quote);
  const tok = tokenOf(made.url);
  const mockFetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'db.test' && u.pathname === '/rest/v1/ovr_guest_links') {
      const code = u.searchParams.get('code')?.replace(/^eq\./, '');
      return new Response(JSON.stringify(guestLinkRows.has(code) ? [guestLinkRows.get(code)] : []));
    }
    if (u.pathname.startsWith('/v2/availability/')) {
      return new Response(JSON.stringify([{ property_id: 603326, periods: [{ start: '2027-02-10', end: '2027-02-12', available: 2 }] }]));
    }
    if (u.pathname.startsWith('/v2/quote/')) {
      return new Response(JSON.stringify([{
        property_id: 603326, date_arrival: '2027-02-10', date_departure: '2027-02-12',
        currency_code: 'USD', amount_gross: 330,
        room_types: [{
          room_type_id: LODGIFY_ROOM_TYPES['603326'].roomTypeId, people: 2,
          price_types: [
            { type: 0, subtotal: 250 },
            { type: 2, subtotal: 50 },
            { type: 4, subtotal: 30 } // 10% of 300
          ]
        }]
      }]));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const qs = new URLSearchParams({
    propertyId: '603326', arrival: '2027-02-10', departure: '2027-02-12', guests: '2', guestLinkToken: tok
  });
  const res = await handleStayQuote(new Request(`http://localhost/stay-quote?${qs}`), {
    fetchImpl: mockFetch, env: (k) => ENV[k], now: () => NOW, bypassRateLimit: true
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.roomRateCents, 20000);
  assert.equal(body.cleaningFeeCents, 0);
  assert.equal(body.taxCents, 2000); // 10% of 20000
  assert.equal(body.depositAmountCents, 0);
  assert.equal(body.totalCents, 22000);
});

test('custom quote validation rejects conflicting rates and deposit link overrides', async () => {
  const both = await create({
    kind: 'quote', stay: '603326', checkin: '2027-02-10', checkout: '2027-02-12', guests: 2,
    customRoomRateCents: 20000, customNightlyCents: 10000
  });
  assert.equal(both.status, 400);
  const depOverride = await create({ kind: 'deposit', booking: 'B25000001', waiveDeposit: true });
  assert.equal(depOverride.status, 400);
});

test('Cash App Pay is enabled for stay_only custom quotes and stripe-webhook syncs stay_only bookings to Lodgify', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('../payments/payments-config.json', import.meta.url), 'utf8'));
  assert.equal(cfg.wallets.cashAppPay, true);
  assert.equal(cfg.wallets.cashapp, true);
  const cpiSrc = fs.readFileSync(new URL('../supabase/functions/create-payment-intent/index.ts', import.meta.url), 'utf8');
  assert.match(cpiSrc, /for \(const method of \['card', 'link', 'cashapp', 'amazon_pay'\]\)/);
  assert.match(cpiSrc, /if \(saveCard && customerId\) formParams\.set\('setup_future_usage', 'off_session'\)/);
  const whSrc = fs.readFileSync(new URL('../supabase/functions/stripe-webhook/index.ts', import.meta.url), 'utf8');
  assert.match(whSrc, /modeMeta === 'stay_with_deposit' \|\| modeMeta === 'stay_only'/);
  assert.match(whSrc, /syncPaidBookingToLodgify\(/);
});

test('unauthenticated stay_only or includeDeposit=false cannot waive deposit without sealed token', async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('/v2/availability/')) {
      return new Response(JSON.stringify([{
        property_id: 603326,
        periods: [{ start: '2027-02-10', end: '2027-02-12', available: 1 }]
      }]), { status: 200 });
    }
    if (u.includes('/v2/quote/')) {
      return new Response(JSON.stringify([{
        property_id: 603326, date_arrival: '2027-02-10', date_departure: '2027-02-12',
        currency_code: 'USD', amount_gross: 330,
        room_types: [{
          room_type_id: LODGIFY_ROOM_TYPES['603326'].roomTypeId, people: 2,
          price_types: [
            { type: 0, subtotal: 250 },
            { type: 2, subtotal: 50 },
            { type: 4, subtotal: 30 }
          ]
        }]
      }]), { status: 200 });
    }
    if (u.includes('ovr_deposit_tiers')) return new Response('[]', { status: 200 });
    throw new Error('Unexpected fetch: ' + u);
  };
  const qs = new URLSearchParams({
    propertyId: '603326', arrival: '2027-02-10', departure: '2027-02-12', guests: '2',
    mode: 'stay_only', includeDeposit: 'false'
  });
  const res = await handleStayQuote(new Request(`http://localhost/stay-quote?${qs}`), {
    fetchImpl: mockFetch, env: (k) => ENV[k], now: () => NOW, bypassRateLimit: true
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.checkoutMode, 'stay_with_deposit');
  assert.equal(body.waiveDeposit, false);
  assert.ok(body.depositAmountCents > 0);
  assert.equal(body.totalCents, body.stayTotalCents + body.depositAmountCents);

  const cpiSrc = fs.readFileSync(new URL('../supabase/functions/create-payment-intent/index.ts', import.meta.url), 'utf8');
  assert.match(cpiSrc, /prepModeRaw === 'stay_only' \? 'stay_with_deposit' : prepModeRaw/);
  assert.match(cpiSrc, /requestedMode === 'stay_only' \? 'stay_with_deposit' : requestedMode/);
  assert.match(cpiSrc, /hasCustomQuote \? 'custom_quote' : 'lodgify'/);
  const pcoSrc = fs.readFileSync(new URL('../supabase/functions/paypal-create-order/index.ts', import.meta.url), 'utf8');
  assert.match(pcoSrc, /if \(checkoutMode === 'stay_only'\) checkoutMode = 'stay_with_deposit'/);
});
