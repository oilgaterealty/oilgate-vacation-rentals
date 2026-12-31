// Signing in with OG-ID from checkout: when the guest may leave, where they come back to, and what
// is put back. Runs the real checkout against a stand-in page; nothing goes to a live service.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFakeCheckoutEnv } from './fixtures/checkout-env.mjs';

const kept = await import('../assets/checkout-signin.js');
const KEY = kept.SIGNIN_DRAFT_KEY;
const STAY = '?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2';
const SECRET = 'payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded&booking_ref=BR7';
const QUOTE = {
  ok: true, source: 'lodgify', propertyId: '603326', arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2,
  currency: 'USD', roomRateCents: 37500, nightlyRateCents: 12500, discountCents: 0, feesCents: 0, taxCents: 4594,
  lodgingSubtotalCents: 37500, stayTotalCents: 42094, depositAmountCents: 10000, totalCents: 52094
};
const BASE = {
  enabled: true, mode: 'test', stripePublishableKey: 'pk_test_12345', paymentIntentEndpoint: 'https://fake.local/create-payment-intent',
  stayQuoteEndpoint: 'https://fake.local/stay-quote', diditSessionEndpoint: 'https://fake.local/didit',
  guestLinkEndpoint: 'https://fake.local/guest-link', checkoutInProgressRetryDelayMs: 1, paypalCaptureRetryDelayMs: 1,
  paypalCreateOrderEndpoint: 'https://fake.local/paypal-create', paypalCaptureEndpoint: 'https://fake.local/paypal-capture',
  securityDeposit: { enabled: true, defaultAmountCents: 10000, tiers: [] }, wallets: { cards: true, googlePay: true }
};
const PAYPAL = { ...BASE, stripePublishableKey: '', paymentIntentEndpoint: '', wallets: { cards: true, paypal: true }, paypalVenmo: { enabled: true, clientId: 'pp' } };

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

let mount;
async function loadMount() {
  if (mount) return mount;
  const { document } = globalThis;
  globalThis.document = { querySelector: () => null };
  try { return (mount = (await import('../payments/universal-payments.js?signin')).mountUniversalCheckout); } finally { globalThis.document = document; }
}

/** Opens checkout. `answers` maps a part of an address to its reply; `stripe` and `paypal` are the providers. */
async function open(run, { search = STAY, config = BASE, answers = {}, stripe = {}, draft, account, wait = true } = {}) {
  const mountCheckout = await loadMount();
  const wallet = {}; const paypal = {}; const sent = [];
  const env = createFakeCheckoutEnv({
    search,
    oilgateAccount: account,
    stripe: () => ({
      elements: () => ({ create: (type) => ({ mount() {}, unmount() {}, destroy() {}, on(event, fn) { if (type === 'expressCheckout') wallet[event] = fn; } }) }),
      confirmPayment: async () => ({ error: { type: 'card_error', message: 'Declined' } }),
      retrievePaymentIntent: async () => ({ paymentIntent: { id: 'pi_1', status: 'requires_payment_method' } }),
      ...stripe
    }),
    paypal: { FUNDING: { PAYPAL: 'paypal' }, Buttons: (options) => { Object.assign(paypal, options); return { isEligible: () => true, render: async () => {} }; } },
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      sent.push({ url: String(url), body });
      const name = body.action || String(url).split('/').pop().split('?')[0];
      if (answers[name]) return answers[name](body);
      if (name === 'stay-quote') return Response.json(QUOTE);
      if (name === 'create-payment-intent') return Response.json({ paymentIntentId: 'pi_1', clientSecret: 'pi_1_secret_x', bookingRef: 'BR7' });
      if (name === 'booking_status') return Response.json({ status: 'synced' });
      return Response.json({ ok: true });
    }
  });
  if (draft) env.session.set(KEY, JSON.stringify(draft));
  env.window.history = { state: null, replaceState() {} };
  env.window.setTimeout = (fn, ms) => (ms >= 4000 ? 0 : setTimeout(fn, ms)); // the next status check would outlive the test
  const el = (sel) => env.bySelector.get(sel);
  const page = {
    env, el, wallet, paypal, sent,
    fill() {
      Object.assign(el('#up-arrival'), { value: '2027-02-01' }); Object.assign(el('#up-departure'), { value: '2027-02-04' });
      el('#up-channel-source').value = 'direct';
      el('#up-guest-name').value = 'Pat Guest'; el('#up-guest-email').value = 'pat@example.com'; el('#up-guest-phone').value = '3305550111';
      el('#up-terms').checked = true;
    },
    pay: () => el('[data-up-form]').dispatchEvent('submit'),
    /** Presses Continue With OG-ID: the reason it is held, or where the guest comes back to. */
    leave() {
      let stopped = false;
      const ev = { type: 'ogid:leaving', detail: { returnPath: '/default', reason: '' }, preventDefault: () => { stopped = true; } };
      env.window.dispatchEvent(ev);
      return stopped ? { held: ev.detail.reason } : { to: ev.detail.returnPath };
    }
  };
  try {
    page.mounted = mountCheckout({ root: env.root, config, pricesData: {} });
    if (wait) await page.mounted;
    await run(page);
  } finally { env.restore(); }
}

const SAME_STAY = '/direct/checkout.html?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2&mode=stay_with_deposit&channel=direct';
const CONFIRMATION = '/direct/checkout.html?didit_return=1&booking_ref=BR7';
const assertHeld = (page, why) => assert.ok(page.leave().held, why);

test('nothing holds a guest who is not paying: they come back to the stay on the form now', async () => {
  await open(async (page) => {
    assert.deepEqual(page.leave(), { to: SAME_STAY });
    page.el('#up-guests').value = '4';
    await page.el('#up-guests').dispatchEvent('change');
    assert.equal(page.leave().to, SAME_STAY.replace('guests=2', 'guests=4'));
    await tick(350);
  });
});

test('card: held from the availability check to a definite answer', async () => {
  const check = deferred(); const answer = deferred();
  await open(async (page) => {
    page.fill();
    const paying = page.pay();
    await tick();
    assertHeld(page, 'availability check');
    check.resolve(Response.json({ ok: true }));
    await tick();
    assertHeld(page, 'Stripe is confirming');
    answer.resolve({ error: { type: 'card_error', message: 'Declined' } });
    await paying;
    assert.deepEqual(page.leave(), { to: SAME_STAY }, 'a declined card may sign in and try again at the same checkout');
  }, { answers: { prepare_confirm: () => check.promise }, stripe: { confirmPayment: () => answer.promise } });
});

test('card: a refused availability check lets go; processing or an unknown outcome does not', async () => {
  await open(async (page) => {
    page.fill(); await page.pay();
    assert.ok(page.leave().to);
  }, { answers: { prepare_confirm: () => Response.json({ ok: false, error: 'Taken' }, { status: 409 }) } });
  for (const confirmPayment of [
    async () => ({ paymentIntent: { status: 'processing' } }),
    async () => ({ error: { type: 'api_connection_error', message: 'Network' } }),
    async () => ({ error: { type: 'invalid_request_error', payment_intent: { status: 'succeeded' } } }),
    async () => { throw new Error('lost'); }
  ]) {
    await open(async (page) => { page.fill(); await page.pay(); assertHeld(page); }, { stripe: { confirmPayment } });
  }
});

test('wallet: held from its button to a definite answer, let go when the guest closes it', async () => {
  const answer = deferred();
  await open(async (page) => {
    page.fill();
    page.wallet.click({ resolve() {}, reject() {} });
    assertHeld(page, 'wallet window open');
    page.wallet.cancel();
    assert.ok(page.leave().to);
    const paying = page.wallet.confirm({ billingDetails: {} });
    assertHeld(page, 'confirming');
    await tick();
    assertHeld(page, 'still confirming');
    answer.resolve({ error: { type: 'card_error', message: 'Declined' } });
    await paying;
    assert.ok(page.leave().to);
  }, { stripe: { confirmPayment: () => answer.promise } });
});

test('PayPal: held from the order through capture and retries; a closed window lets go', async () => {
  const order = deferred(); const captures = [deferred(), deferred()]; let n = 0;
  await open(async (page) => {
    page.fill();
    const creating = page.paypal.createOrder({}, {});
    await tick();
    assertHeld(page, 'order being made');
    order.resolve(Response.json({ orderId: 'PP1' }));
    assert.equal(await creating, 'PP1');
    assertHeld(page, 'PayPal window open');
    page.paypal.onCancel();
    assert.deepEqual(page.leave(), { to: SAME_STAY });
    const paying = page.paypal.onApprove({ orderID: 'PP1' }, {});
    await tick();
    assertHeld(page, 'capture sent');
    captures[0].resolve(Response.json({ pending: true }, { status: 202 }));
    await tick(20);
    assertHeld(page, 'retrying');
    page.paypal.onError(new Error('window closed'));
    assertHeld(page, 'an error while the capture is open changes nothing');
    captures[1].resolve(Response.json({ ok: true, orderId: 'PP1', bookingRef: 'BR7' }));
    await paying; await tick();
    assert.deepEqual(page.leave(), { to: CONFIRMATION });
  }, { config: PAYPAL, answers: {
    'paypal-create': () => order.promise, 'paypal-capture': () => captures[n++].promise,
    didit: () => Response.json({ verificationUrl: 'https://id.example/x', sessionId: 's' })
  } });
});

test('PayPal: still pending after every retry stays held; closed or declined orders let go', async () => {
  const capture = (reply, run, actions = {}) => open(async (page) => {
    page.fill();
    await page.paypal.onApprove({ orderID: 'PP1' }, actions);
    await run(page);
    await tick(20);
  }, { config: PAYPAL, answers: { 'paypal-capture': reply } });
  await capture(() => Response.json({ pending: true }, { status: 202 }), (page) => assertHeld(page));
  await capture(async () => { throw new Error('offline'); }, (page) => assertHeld(page));
  let n = 0;
  await capture(() => ((n += 1) === 1 ? new Response('{}', { status: 502 }) : Response.json({ code: 'paypal_order_closed', error: 'Closed' }, { status: 409 })), (page) => assert.ok(page.leave().to));
  const declined = () => Response.json({ code: 'instrument_declined' }, { status: 422 });
  await capture(declined, (page) => assert.ok(page.leave().to));
  await capture(declined, (page) => {
    assertHeld(page, 'PayPal opened its window again');
    page.paypal.onCancel();
    assert.ok(page.leave().to);
  }, { restart() {} });
  await open(async (page) => {
    page.fill();
    await assert.rejects(page.paypal.createOrder({}, {}));
    assert.ok(page.leave().to, 'an order that was never made lets go');
  }, { config: PAYPAL, answers: { 'paypal-create': () => Response.json({ error: 'No' }, { status: 400 }) } });
});

test('PayPal: a paid deposit goes to the account, though its form is still on the page', async () => {
  await open(async (page) => {
    page.fill();
    page.el('#up-reservation-id').value = 'LDG-1';
    await page.paypal.onApprove({ orderID: 'PP1' }, {});
    assert.equal(page.el('[data-up-return-status]').className.includes('is-success'), true);
    assert.deepEqual(page.leave(), { to: '/account.html' });
  }, { search: `${STAY}&mode=security_deposit_only&reservation=LDG-1`, config: PAYPAL, answers: { 'paypal-capture': () => Response.json({ ok: true, orderId: 'PP1', bookingRef: 'DEP1' }) } });
});

test('Stripe return: held from the first moment until Stripe and the photo ID link have answered', async () => {
  const intent = deferred(); const link = deferred();
  await open(async (page) => {
    assertHeld(page, 'before anything has loaded');
    await tick();
    assertHeld(page, 'Stripe is being asked');
    intent.resolve({ paymentIntent: { id: 'pi_1', status: 'succeeded' } });
    await tick();
    assertHeld(page, 'photo ID link on its way');
    link.resolve(Response.json({ verificationUrl: 'https://id.example/x', sessionId: 's' }));
    await page.mounted;
    assert.deepEqual(page.leave(), { to: CONFIRMATION }, 'a clean address: no payment id, status or client secret');
    assert.equal(page.env.session.has(KEY), false, 'nothing typed is kept after paying');
  }, { search: `${STAY}&${SECRET}`, wait: false, stripe: { retrievePaymentIntent: () => intent.promise }, answers: { didit: () => link.promise } });
});

test('Stripe return: a failed payment comes back to the same checkout; an unknown or pending one stays held', async () => {
  await open(async (page) => {
    assert.match(page.el('[data-up-return-status]').textContent, /not completed/);
    assert.deepEqual(page.leave(), { to: SAME_STAY });
  }, { search: `${STAY}&${SECRET}` });
  for (const retrievePaymentIntent of [
    async () => { throw new Error('offline'); },
    async () => ({ error: { type: 'api_error' } }),
    ...['processing', 'requires_capture', 'requires_action', 'requires_confirmation', 'something_new', undefined]
      .map((status) => async () => ({ paymentIntent: { id: 'pi_1', status } }))
  ]) {
    await open(async (page) => { assertHeld(page); }, { search: `${STAY}&${SECRET}`, stripe: { retrievePaymentIntent } });
  }
});

test('Stripe return: a cancelled payment lets the guest sign in for the same checkout', async () => {
  await open(async (page) => { assert.deepEqual(page.leave(), { to: SAME_STAY }); },
    { search: `${STAY}&${SECRET}`, stripe: { retrievePaymentIntent: async () => ({ paymentIntent: { id: 'pi_1', status: 'canceled' } }) } });
});

test('a detail the guest cleared does not come back from the old address', async () => {
  await open(async (page) => {
    page.el('#up-referral-code').value = '';
    await page.el('#up-referral-code').dispatchEvent('input');
    page.el('#up-arrival').value = '';
    await page.el('#up-arrival').dispatchEvent('change');
    const back = new URL(page.leave().to, 'https://x.example').searchParams;
    assert.deepEqual([back.get('ref'), back.get('checkin'), back.get('token')], [null, null, null]);
  }, { search: `${STAY}&ref=OG-OLD&token=t` });
});

test('photo ID return: held while it is checked, then back to that same booking with its own link', async () => {
  const status = deferred();
  await open(async (page) => {
    await page.mounted;
    assertHeld(page);
    status.resolve(Response.json({ status: 'approved', booking: { bookingRef: 'BR9', propertyId: '603326' } }));
    await tick(10);
    assert.deepEqual(page.leave(), { to: '/direct/checkout.html?didit_return=1&booking_ref=BR9' });
  }, { search: '?didit_return=1&booking_ref=BR9&verificationSessionId=sess&status=Approved', wait: false, answers: { didit: () => status.promise } });
  await open(async (page) => {
    await tick(10);
    assert.match(page.el('[data-up-didit-card]').innerHTML, /https:\/\/id\.example\/BR9/, 'after signing in, this booking can still be verified');
  }, { search: '?didit_return=1&booking_ref=BR9', answers: { didit: () => Response.json({ status: 'in_progress', verificationUrl: 'https://id.example/BR9', booking: { bookingRef: 'BR9' } }) } });
});

test('a guest link comes back as the same link; with changed dates, as those dates', async () => {
  const answers = { 'guest-link': () => Response.json({ ok: true, kind: 'stay', guest: { name: 'Lee Link', email: 'lee@example.com' }, stay: { propertyId: '603326', checkin: '2027-02-01', checkout: '2027-02-04', guests: 2 } }) };
  await open(async (page) => {
    assert.deepEqual(page.leave(), { to: '/direct/checkout.html?g=sealed.1' });
    page.el('#up-guests').value = '3';
    await page.el('#up-guests').dispatchEvent('change');
    assert.equal(page.leave().to, SAME_STAY.replace('guests=2', 'guests=3'));
    await tick(350);
  }, { search: '?g=sealed.1&token=t', answers });
  await open(async (page) => { assert.deepEqual(page.leave(), { to: '/default' }, 'a link that did not open holds nobody'); },
    { search: '?g=bad', answers: { 'guest-link': () => Response.json({ ok: false, error: 'Expired' }) } });
});

const STAY_SIG = 'stay_with_deposit|603326|2027-02-01|2027-02-04|2|';
const typed = { guestName: 'Ann A', guestEmail: 'ann@example.com', guestPhone: '3305550000', referralCode: 'OG-1', selectedMethod: 'card', cardNumber: '4242', termsAccepted: true };
const finished = { ...typed, at: Date.now(), stay: STAY_SIG, returnPath: SAME_STAY, signedIn: true };

test('typed details come back once after a finished sign-in for the same stay; the terms box never does', async () => {
  await open(async (page) => {
    assert.equal(page.el('#up-guest-name').value, 'Ann A');
    assert.equal(page.el('#up-guest-phone').value, '3305550000');
    assert.equal(page.el('#up-terms').checked, false);
    assert.equal((await page.mounted).state.termsAccepted, false);
    assert.equal(page.env.session.has(KEY), false);
  }, { draft: finished });
});

test('details are erased, not used, after a cancel or for another stay, guest count, mode, reservation or guest link', async () => {
  const guestLink = () => Response.json({ ok: true, kind: 'deposit', reservation: 'LDG-B', channel: 'vrbo', guest: { name: 'Guest B', email: 'b@example.com', phone: '1' }, stay: { propertyId: '603326', checkin: '2027-02-01', checkout: '2027-02-04' } });
  for (const [search, draft] of [
    [STAY, { ...finished, signedIn: undefined }],
    [STAY, { ...finished, at: Date.now() - 31 * 60 * 1000 }],
    [STAY.replace('603326', '728474'), finished],
    [STAY.replace('02-04', '02-05'), finished],
    [STAY.replace('guests=2', 'guests=3'), finished],
    [`${STAY}&mode=security_deposit_only&reservation=LDG-B`, finished],
    ['?g=link', finished]
  ]) {
    await open(async (page) => {
      assert.equal(page.el('#up-guest-name').value, search === '?g=link' ? 'Guest B' : '', search);
      assert.equal(page.env.session.has(KEY), false, search);
    }, { search, draft, answers: { 'guest-link': guestLink } });
  }
});

test('leaving keeps the listed fields only; staying, or the browser bringing the page back, erases them and unticks the terms', async () => {
  await open(async (page) => {
    page.fill();
    const { to } = page.leave();
    const saved = JSON.parse(page.env.session.get(KEY));
    assert.deepEqual([saved.guestName, saved.stay, saved.returnPath, saved.signedIn], ['Pat Guest', STAY_SIG, to, undefined]);
    assert.doesNotMatch(JSON.stringify(saved), /terms|secret|points|total/i);
    page.env.window.dispatchEvent({ type: 'ogid:stayed' });
    assert.equal(page.env.session.has(KEY), false);
    page.leave();
    page.env.window.dispatchEvent({ type: 'pageshow', persisted: true });
    assert.equal(page.env.session.has(KEY), false);
    assert.equal(page.el('#up-terms').checked, false);
    assert.equal(page.el('#up-guest-name').value, 'Pat Guest', 'what is on the page stays');
  });
});

test('the callback keeps the details only for a finished sign-in that goes to that same page', () => {
  const map = new Map();
  const store = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
  const save = () => kept.saveSignInDraft(typed, { stay: STAY_SIG, returnPath: SAME_STAY }, store);
  save();
  assert.doesNotMatch(map.get(KEY), /4242|terms/i);
  kept.settleSignInDraft(true, SAME_STAY, store);
  assert.equal(kept.takeSignInDraft(STAY_SIG, store).guestName, 'Ann A');
  assert.equal(kept.takeSignInDraft(STAY_SIG, store), null, 'one use');
  for (const [ok, dest] of [[false, SAME_STAY], [true, '/account.html']]) {
    save();
    kept.settleSignInDraft(ok, dest, store);
    assert.equal(map.size, 0);
  }
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  kept.saveSignInDraft(typed, { stay: '', returnPath: '/' }, blocked);
  assert.equal(kept.takeSignInDraft('', blocked), null, 'blocked storage never breaks checkout');
  const callback = fs.readFileSync(new URL('../assets/og-id-callback.js', import.meta.url), 'utf8');
  assert.ok(callback.indexOf("'restarting'") < callback.indexOf('settleSignInDraft(result'), 'a second trip to OG-ID keeps them for its own end');
});

test('checkout shows and fills in no account detail until the check succeeds, and stays open meanwhile', async () => {
  const session = { signedIn: true, user: { id: 'u1' }, profile: null, checkFailed: false };
  let retried = 0;
  const account = { getState: () => session, getToken: async () => null, refreshProfile: () => { retried += 1; } };
  await open(async (page) => {
    const status = page.el('[data-up-ogid-status]'); const button = page.el('[data-up-ogid-signin]');
    const change = (detail) => page.env.window.dispatchEvent({ type: 'og-account:changed', detail: { ...session, ...detail } });
    assert.equal(status.textContent, 'Loading your OG-ID');
    assert.equal(page.el('#up-guest-name').value, '');
    change({ checkFailed: true });
    assert.deepEqual([button.hidden, button.textContent], [false, 'Try Again']);
    await button.dispatchEvent('click');
    assert.equal(retried, 1);
    page.fill();
    assert.equal(page.el('[data-up-pay-btn]').disabled, false, 'the guest can still book');
    page.el('#up-guest-name').value = '';
    change({ profile: { fullName: 'Ann A', email: 'ann@example.com' } });
    assert.equal(page.el('#up-guest-name').value, 'Ann A');
    assert.equal(page.el('#up-guest-email').value, 'pat@example.com', 'what the guest typed wins');
    change({ user: { id: 'u2' }, profile: null });
    assert.equal(page.el('#up-guest-name').value, '', 'another account: the first one\u2019s name goes');
    assert.equal(page.el('#up-guest-email').value, 'pat@example.com');
    assert.equal(page.sent.filter((s) => s.url.endsWith('create-payment-intent') && !s.body.action).length, 1, 'none of this starts another payment');
  }, { account });
});
