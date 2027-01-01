#!/usr/bin/env node
// Makes one short clean link (https://vacationrentals.oilgaterealty.com/p/<code>) to send a guest.
//   node scripts/guest-link.mjs deposit B12345678
//   node scripts/guest-link.mjs quote B12345678
//   node scripts/guest-link.mjs quote --stay 603323 --checkin 2027-02-01 --checkout 2027-02-04 --guests 2 \
//     --name "Alex Jordan" --email alex@example.com --phone "330 555 0142"
// Custom quote / extension with no deposit:
//   node scripts/guest-link.mjs quote --stay 603326 --checkin 2027-02-05 --checkout 2027-02-07 --guests 2 \
//     --no-deposit --nightly 125 --cleaning-fee 0 --label "Stay Extension" \
//     --name "Guest Name" --email guest@example.com --phone "330 555 0142"
// Needs OVR_LINK_SECRET in the environment.
import fs from 'node:fs';
import { parseArgs } from 'node:util';

const text = { type: 'string' };
const { values, positionals: [kind, booking] } = parseArgs({
  allowPositionals: true,
  options: {
    stay: text, checkin: text, checkout: text, guests: text,
    name: text, email: text, phone: text,
    'no-deposit': { type: 'boolean' },
    nightly: text, 'nightly-cents': text,
    'room-rate': text, 'room-rate-cents': text,
    'cleaning-fee': text, 'cleaning-fee-cents': text,
    'tax-rate-bps': text, label: text
  }
});
const token = process.env.OVR_LINK_SECRET;
if (!kind || !token) {
  console.error(!token ? 'OVR_LINK_SECRET is not set.' : 'Say deposit or quote first.');
  process.exit(1);
}
const toCents = (dollars, cents, name) => {
  if (cents !== undefined) {
    const n = Number(cents);
    if (!Number.isInteger(n)) { console.error(`--${name}-cents must be an integer.`); process.exit(1); }
    return n;
  }
  if (dollars !== undefined) {
    const n = Number(dollars);
    if (!Number.isFinite(n) || n < 0) { console.error(`--${name} must be a non-negative dollar amount.`); process.exit(1); }
    return Math.round(n * 100);
  }
  return undefined;
};
const body = {
  action: 'create', kind, booking,
  ...(values.stay !== undefined ? { stay: values.stay } : {}),
  ...(values.checkin !== undefined ? { checkin: values.checkin } : {}),
  ...(values.checkout !== undefined ? { checkout: values.checkout } : {}),
  ...(values.guests !== undefined ? { guests: values.guests } : {}),
  ...(values.name !== undefined ? { name: values.name } : {}),
  ...(values.email !== undefined ? { email: values.email } : {}),
  ...(values.phone !== undefined ? { phone: values.phone } : {}),
  ...(values['no-deposit'] ? { waiveDeposit: true } : {}),
  ...(values.label !== undefined ? { label: values.label } : {})
};
const nr = toCents(values.nightly, values['nightly-cents'], 'nightly');
const rr = toCents(values['room-rate'], values['room-rate-cents'], 'room-rate');
const cf = toCents(values['cleaning-fee'], values['cleaning-fee-cents'], 'cleaning-fee');
if (nr !== undefined) body.customNightlyCents = nr;
if (rr !== undefined) body.customRoomRateCents = rr;
if (cf !== undefined) body.cleaningFeeCents = cf;
if (values['tax-rate-bps'] !== undefined) body.taxRateBps = Number(values['tax-rate-bps']);

const config = JSON.parse(fs.readFileSync(new URL('../payments/payments-config.json', import.meta.url), 'utf8'));
const res = await fetch(process.env.GUEST_LINK_ENDPOINT || config.guestLinkEndpoint, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify(body)
});
const out = await res.json().catch(() => ({}));
if (!out.ok) {
  console.error(out.error || `Failed with HTTP ${res.status}`);
  process.exit(1);
}
console.log(out.url);
console.log(`${out.guestName || 'No name'}, ${out.home}, ${out.checkin} to ${out.checkout} (${out.mode})`);
if (out.missing.length) console.log(`Guest still types: ${out.missing.join(', ')}`);
