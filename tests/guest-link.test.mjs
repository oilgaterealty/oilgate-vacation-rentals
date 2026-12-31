import test from 'node:test';
import assert from 'node:assert/strict';
import { handleGuestLink } from '../supabase/functions/guest-link/index.ts';
import { parseCheckoutUrlMode } from '../payments/payments-core.js';

globalThis.document ??= { querySelector: () => null };
const { openGuestLink } = await import('../payments/universal-payments.js');

const ENV = { OVR_LINK_SECRET: 'test-only-secret', LODGIFY_API_KEY: 'test-only-key' };
const NOW = new Date('2027-01-20T12:00:00Z');
const BOOKING = {
  id: 25000001, property_id: 603326, arrival: '2027-02-01', departure: '2027-02-02', status: 'Booked',
  source: 'BookingCom', rooms: [{ people: 2 }], is_deleted: false, canceled_at: null,
  guest: { name: 'casey example', email: 'casey.1@guest.booking.com', phone: '+1 330 555 0142' }
};
const lodgify = (booking = BOOKING, status = 200) => async (url, init) => {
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
const tokenOf = (url) => new URL(url).hash.slice(3);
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

test('the link shows no guest detail, keeps its code out of requests, and stays short', async () => {
  const { url } = await create({ kind: 'deposit', booking: '25000001' });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname + u.search, 'https://vacationrentals.oilgaterealty.com/direct/checkout');
  assert.ok(url.length < 150, `link is ${url.length} characters`);
  const decoded = Buffer.from(tokenOf(url), 'base64url').toString('latin1');
  for (const leak of ['asey', '555', 'booking', '25000001']) assert.ok(!url.includes(leak) && !decoded.includes(leak), leak);
});

test('no changed code opens anything, and codes from another secret are refused', async () => {
  const token = tokenOf((await create({ kind: 'deposit', booking: 'B25000001' })).url);
  const never = async () => assert.fail('Lodgify must not be asked');
  for (let i = 0; i < token.length - 1; i += 1) {
    const bad = token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);
    const got = await call({ token: bad }, { auth: '', fetchImpl: never });
    assert.equal(got.status, 404, `character ${i}`);
    assert.equal(got.guest, undefined);
  }
  for (const bad of ['', 'B25000001', token.slice(0, -4), `${token}AAAA`, null, 5]) {
    assert.equal((await call({ token: bad }, { auth: '', fetchImpl: never })).status, 404);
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
  assert.equal(expiresAt, '2027-02-05T00:00:00.000Z');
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
  const none = { fetchImpl: async () => assert.fail('no booking to read') };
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
  const link = await openGuestLink(new URL(url).hash, 'https://fn.example/guest-link', viaHandler);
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
  for (const hash of ['', '#main', '#g=', undefined]) assert.equal(await openGuestLink(hash, 'x', never), null);
  const offline = await openGuestLink('#g=abc', 'x', async () => { throw new Error('offline'); });
  assert.deepEqual([offline.ok, offline.retryable], [false, true]);
  const gone = await openGuestLink('#g=abc', 'x', async () => ({ json: async () => ({ ok: false, error: 'This link has expired.' }) }));
  assert.deepEqual([gone.ok, gone.retryable, gone.error], [false, false, 'This link has expired.']);
});
