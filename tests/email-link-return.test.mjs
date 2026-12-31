import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../v5-preview/assets/og-account.js');
const body = source.match(/function emailReturnAddress[\s\S]*?\n}\r?\n/)[0];
const emailReturnAddress = new Function(`${body}; return emailReturnAddress;`)();
const page = (fields = {}, hidden = []) => ({
  getElementById: id => (id in fields ? { value: fields[id] } : null),
  querySelector: selector => ({ hidden: hidden.includes(selector) })
});
const site = 'https://vacationrentals.oilgaterealty.com';
const details = href => Object.fromEntries(new URL(href).searchParams);

test('a sign-in email brings a guest back to checkout with the stay on the form now', () => {
  const back = emailReturnAddress(
    `${site}/direct/checkout?stay=603326&checkin=2027-03-09&checkout=2027-03-12&guests=2&ref=OG-OLD#x`,
    page({ 'up-stay-select': '603325', 'up-arrival': '2027-03-10', 'up-departure': '2027-03-14', 'up-guests': '4', 'up-referral-code': ' og-new ' })
  );
  assert.ok(back.startsWith(`${site}/direct/checkout?`));
  assert.ok(!back.includes('#'));
  assert.deepEqual(details(back), { stay: '603325', checkin: '2027-03-10', checkout: '2027-03-14', guests: '4', ref: 'OG-NEW' });
});

test('a deposit guest comes back with the reservation and booking source on the form now', () => {
  const start = `${site}/direct/checkout?mode=security_deposit_only&stay=603326&lodgify_reservation_id=OLD&channel=airbnb`;
  assert.deepEqual(
    details(emailReturnAddress(start, page({ 'up-reservation-id': 'NEW-1', 'up-channel-source': 'vrbo' }))),
    { mode: 'security_deposit_only', stay: '603326', reservation: 'NEW-1', channel: 'vrbo' }
  );
  assert.equal(details(emailReturnAddress(start, page())).reservation, 'OLD');
});

test('a detail the guest cleared does not come back from the old address', () => {
  const back = details(emailReturnAddress(
    `${site}/direct/checkout?stay=603326&checkin=2027-03-09&arrival=2027-03-08&ref=OG-OLD`,
    page({ 'up-arrival': '', 'up-referral-code': '' })
  ));
  assert.deepEqual(back, { stay: '603326' });
});

test('only known booking details go into the email', () => {
  assert.equal(
    emailReturnAddress(`${site}/?unit=parkgate&token=t&setup_intent_client_secret=s&checkout=pilot&departure=2027-03-12&next=https://evil.example`, page()),
    `${site}/?stay=parkgate&checkout=2027-03-12`
  );
  assert.equal(emailReturnAddress(`${site}/direct/checkout?g=abc&token=t`, page({ 'up-guests': '3' })), `${site}/account`);
  assert.equal(emailReturnAddress(`${site}/account?token=t`, page()), `${site}/account`);
});

test('an empty g is not a guest link, and unit wins over stay as on the home page', () => {
  assert.equal(emailReturnAddress(`${site}/direct/checkout?g=&stay=603326`, page()), `${site}/direct/checkout?stay=603326`);
  assert.equal(emailReturnAddress(`${site}/?unit=parkgate&stay=603323`, page()), `${site}/?stay=parkgate`);
});

test('after a payment or photo ID the email opens the account, never a fresh payment form', () => {
  const account = `${site}/account`;
  for (const extra of ['payment_intent=pi_1&payment_intent_client_secret=s&redirect_status=succeeded', 'didit_return=1&booking_ref=OVR-1']) {
    assert.equal(emailReturnAddress(`${site}/direct/checkout?stay=603326&${extra}`, page()), account);
  }
  for (const part of ['[data-up-form]', '[data-up-method-grid]']) {
    assert.ok(read('../payments/universal-payments.js').includes(part.slice(1, -1)));
    assert.equal(emailReturnAddress(`${site}/direct/checkout?stay=603326`, page({}, [part])), account);
  }
});

test('email link and new account both send the return address where the server reads it', () => {
  assert.ok(source.includes('/auth/v1/otp?redirect_to=${returnTo}'));
  assert.ok(source.includes('/auth/v1/signup?redirect_to=${returnTo}'));
  assert.ok(source.includes("const redirectTo = encodeURIComponent(window.location.href.split('#')[0])"), 'Google keeps its own return');
  assert.ok(!source.includes('emailRedirectTo'));
});