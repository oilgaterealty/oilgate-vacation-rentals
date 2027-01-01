import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const { buildDepositModel, validateStripeUrl, parseAmount } = require(path.join(ROOT, 'deposit.js'));

test('deposit.html includes all accepted methods, Zelle ban, refund policy, lock-gate reminder, and no decorative eyebrow', () => {
  const html = fs.readFileSync(path.join(ROOT, 'deposit.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'deposit.css'), 'utf8');
  assert.ok(html.includes('oilgaterealty@gmail.com'), 'must display PayPal email oilgaterealty@gmail.com');
  assert.equal(html.toLowerCase().includes('paypal.me/'), false, 'must NOT invent an unverified paypal.me handle');
  assert.ok(html.includes('$oilgaterealty'), 'must display Cash App $oilgaterealty');
  assert.ok(html.includes('@oilgaterealty'), 'must display Venmo @oilgaterealty');
  assert.ok(html.includes('Zelle is NOT accepted'), 'must clearly state Zelle is NOT accepted');
  assert.ok(
    html.toLowerCase().includes('deposits come back in 7 to 10 days, depending on your card or bank.'),
    'must preserve complete 7 to 10 days card or bank refund timing copy'
  );
  assert.ok(
    html.toLowerCase().includes('charge that gets refunded') && html.toLowerCase().includes('not a hold'),
    'must state the deposit is a charge that gets refunded, not a hold'
  );
  assert.equal(
    html.toLowerCase().includes('for funds to post back to your account.'),
    false,
    'must not contain dangling refund clause fragment'
  );
  assert.equal(html.toLowerCase().includes('up to 7 days'), false, 'must not contain stale up to 7 days copy');
  assert.equal(html.includes('dep-eyebrow'), false, 'deposit.html must not render a decorative .dep-eyebrow kicker');
  assert.equal(css.includes('.dep-eyebrow'), false, 'deposit.css must not keep an unused .dep-eyebrow rule');
  assert.ok(html.includes('exterior keypad door code stays inactive'), 'must include door-code lock-gate reminder');
  assert.ok(html.includes('previews/img/ovr-primary.webp'), 'must reuse official OVR brand header plate');
  assert.equal(html.includes('Ã'), false, 'must not contain UTF-8 mojibake');
});

test('buildDepositModel parses query params accurately and generates safe payment URLs', () => {
  const qs = '?guest=Ankit+Kafle&unit=Oakdale+Unit+2&dates=Jan+2-3,+2027&amount=100&booking=5490022635&stripe=https://buy.stripe.com/bJe14n0ID7yc52SfFvbwk07';
  const m = buildDepositModel(qs);
  assert.equal(m.guest, 'Ankit Kafle');
  assert.equal(m.unit, 'Oakdale Unit 2');
  assert.equal(m.dates, 'Jan 2-3, 2027');
  assert.equal(m.booking, '5490022635');
  assert.equal(m.amount, 100);
  assert.equal(m.amountFormatted, '$100.00');
  assert.equal(m.stripeUrl, 'https://buy.stripe.com/bJe14n0ID7yc52SfFvbwk07');
  assert.equal(m.cashAppUrl, 'https://cash.app/$oilgaterealty/100');
  assert.ok(m.venmoUrl.startsWith('https://venmo.com/oilgaterealty?txn=pay&amount=100&note='));
  assert.equal(m.paypalEmail, 'oilgaterealty@gmail.com');
  assert.ok(m.memo.includes('#5490022635'));
  assert.equal(m.hasReservationContext, true);
});

test('buildDepositModel strips leading # characters from booking refs', () => {
  const singleHash = buildDepositModel('?booking=%235490022635');
  assert.equal(singleHash.booking, '5490022635');
  assert.equal(singleHash.memo, 'Security Deposit · #5490022635');
  assert.equal(singleHash.memo.includes('##'), false);
  assert.ok(singleHash.venmoUrl.includes(encodeURIComponent('#5490022635')));
  assert.equal(singleHash.hasReservationContext, true);

  const doubleHashSpaced = buildDepositModel('?booking=%23%23+5490022635');
  assert.equal(doubleHashSpaced.booking, '5490022635');
  assert.equal(doubleHashSpaced.memo, 'Security Deposit · #5490022635');
  assert.equal(doubleHashSpaced.memo.includes('##'), false);
  assert.equal(doubleHashSpaced.hasReservationContext, true);

  const hashesOnly = buildDepositModel('?booking=%23%23');
  assert.equal(hashesOnly.booking, '');
  assert.equal(hashesOnly.memo, 'Security Deposit');
  assert.equal(hashesOnly.hasReservationContext, false);
});

test('validateStripeUrl strictly allowlists Stripe Checkout/Payment Link HTTPS hosts only', () => {
  assert.equal(validateStripeUrl('https://buy.stripe.com/bJe14n0ID7yc52SfFvbwk07'), 'https://buy.stripe.com/bJe14n0ID7yc52SfFvbwk07');
  assert.equal(validateStripeUrl('https://checkout.stripe.com/c/pay/cs_test_123'), 'https://checkout.stripe.com/c/pay/cs_test_123');
  assert.equal(validateStripeUrl('javascript:alert(1)'), '');
  assert.equal(validateStripeUrl('https://evil.example.com/pay'), '');
  assert.equal(validateStripeUrl('http://buy.stripe.com/bJe14n0ID7yc52SfFvbwk07'), '');
  assert.equal(validateStripeUrl(''), '');
});

test('parseAmount handles decimals, currency symbols, negative, zero, and over-cap inputs safely', () => {
  assert.equal(parseAmount('100'), 100);
  assert.equal(parseAmount('$500.00'), 500);
  assert.equal(parseAmount('1000'), 1000);
  assert.equal(parseAmount('125.5'), 125.5);
  assert.equal(parseAmount('-50'), 100);
  assert.equal(parseAmount('0'), 100);
  assert.equal(parseAmount('99999'), 100);
  assert.equal(parseAmount('abc'), 100);
});