// Get Help / Report Issue: in the account menu and on the account page, never as a floating button.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { OG_ID_HELP_LABEL, buildHelpReport, cleanHelpAddress, cleanHelpMessage, sendHelpReport } from '../assets/og-id-help.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r/g, '');

test('the menu shows it right under Install App, and above Sign Out when signed in', () => {
  const menu = read('v5-preview/assets/og-account.js');
  assert.equal(OG_ID_HELP_LABEL, 'Get Help / Report Issue');
  assert.equal([...menu.matchAll(/\$\{installMenuItem\(\)\}\n\s*\$\{helpMenuItem\(\)\}/g)].length, 3);
  assert.equal([...menu.matchAll(/\$\{helpMenuItem\(\)\}\n\s*<button[^\n]*data-og-action="signout"/g)].length, 2);
  const page = read('assets/account.js');
  assert.ok(page.indexOf('data-acct-help>') > 0 && page.indexOf('data-acct-help>') < page.indexOf('data-acct-signout>'));
});

test('the old floating button is off, the visit counter stays', () => {
  assert.match(read('index.html'), /oilgate-telemetry\.js"[^>]*data-feedback="off"/);
  assert.match(read('oilgate-telemetry.js'), /function mountFeedbackWidget\(\) \{\n\s*if \(FEEDBACK_OFF\) return;/);
});

test('a report never carries a guest link, code or token', () => {
  assert.equal(cleanHelpAddress('https://vacationrentals.oilgaterealty.com/unit-1-at-oilgate-at-oakdale.html?g=secret#x'), 'https://vacationrentals.oilgaterealty.com/unit-1-at-oilgate-at-oakdale.html');
  assert.equal(cleanHelpAddress('https://vacationrentals.oilgaterealty.com/stay/abcdefghijklmnopqrstuvwxyz012345'), 'https://vacationrentals.oilgaterealty.com/stay/:id');
  assert.equal(cleanHelpMessage(' see https://a.com/x?g=secret#t now '), 'see https://a.com/x now');
  const r = buildHelpReport({ id: 'x', kind: 'issue', message: 'm', email: '' }, { href: 'https://a.com/', hostname: 'a.com', width: 1, height: 2 });
  assert.deepEqual([r.category, r.fleet_slug, r.contact_email, r.status], ['bug', 'vacation-rentals', null, 'new']);
});

test('a refused sign-in is sent again without it; someone else\'s session is never used', async () => {
  const sent = [];
  const token = (email) => `a.${btoa(JSON.stringify({ iss: 'https://qapbcjvcslablonfpuyd.supabase.co/auth/v1', role: 'authenticated', email, sub: 'me', exp: Date.now() }))}.c`;
  const before = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { const auth = init.headers.Authorization; sent.push([Boolean(auth), JSON.parse(init.body).user_id]); return new Response(null, { status: auth ? 401 : 201 }); };
  try {
    assert.equal(await sendHelpReport({ id: '1' }, 'me@a.com', async () => token('me@a.com')), true);
    assert.equal(await sendHelpReport({ id: '2' }, 'me@a.com', async () => token('other@a.com')), true);
    assert.equal(await sendHelpReport({ id: '3' }, '', async () => token('me@a.com')), true);
  } finally { globalThis.fetch = before; }
  assert.deepEqual(sent, [[true, 'me'], [false, undefined], [false, undefined], [false, undefined]]);
});
