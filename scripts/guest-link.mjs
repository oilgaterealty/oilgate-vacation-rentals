#!/usr/bin/env node
// Makes the one link to send a guest. It opens checkout with their details already filled in.
//   node scripts/guest-link.mjs deposit B12345678
//   node scripts/guest-link.mjs quote B12345678
//   node scripts/guest-link.mjs quote --stay 603323 --checkin 2027-02-01 --checkout 2027-02-04 --guests 2 \
//     --name "Alex Jordan" --email alex@example.com --phone "330 555 0142"
// Add --name, --email or --phone to any of them to use a better detail than Lodgify has.
// Needs OVR_LINK_SECRET in the environment.
import fs from 'node:fs';
import { parseArgs } from 'node:util';

const text = { type: 'string' };
const { values, positionals: [kind, booking] } = parseArgs({
  allowPositionals: true,
  options: { stay: text, checkin: text, checkout: text, guests: text, name: text, email: text, phone: text }
});
const token = process.env.OVR_LINK_SECRET;
if (!kind || !token) {
  console.error(!token ? 'OVR_LINK_SECRET is not set.' : 'Say deposit or quote first.');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(new URL('../payments/payments-config.json', import.meta.url), 'utf8'));
const res = await fetch(process.env.GUEST_LINK_ENDPOINT || config.guestLinkEndpoint, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ action: 'create', kind, booking, ...values })
});
const out = await res.json().catch(() => ({}));
if (!out.ok) {
  console.error(out.error || `Failed with HTTP ${res.status}`);
  process.exit(1);
}
console.log(out.url);
console.log(`${out.guestName || 'No name'}, ${out.home}, ${out.checkin} to ${out.checkout}`);
if (out.missing.length) console.log(`Guest still types: ${out.missing.join(', ')}`);
