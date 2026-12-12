import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  HUB_URL,
  HUB_ANON_KEY,
  ID_ME_URL,
  initialsFor,
  otherApps,
  returnUrl,
  hasAuthReturn,
  displayIdentity,
} from '../v5-preview/assets/oilgate-id.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_PAGES = [
  'index.html',
  'unit-1-at-oilgate-at-oakdale.html',
  'unit-2-at-oilgate-at-oakdale.html',
  'oilgate-at-parkgate.html',
  'direct/index.html',
  '404.html',
];

test('talks to the live Oilgate ID hub with only its public anon key', () => {
  assert.equal(HUB_URL, 'https://qapbcjvcslablonfpuyd.supabase.co');
  assert.equal(ID_ME_URL, 'https://qapbcjvcslablonfpuyd.supabase.co/functions/v1/oilgate-id/me');
  const payload = JSON.parse(Buffer.from(HUB_ANON_KEY.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(payload.role, 'anon');
  assert.equal(payload.ref, 'qapbcjvcslablonfpuyd');
  const source = readFileSync(path.join(root, 'v5-preview/assets/oilgate-id.js'), 'utf8');
  assert.doesNotMatch(source, /service_role/);
});

test('initials match oilgateai.com AccountCircle', () => {
  assert.equal(initialsFor('LaVante Lewis', 'x@y.com'), 'LL');
  assert.equal(initialsFor('Mary Ann Smith', 'x@y.com'), 'MS');
  assert.equal(initialsFor('Terry', 'x@y.com'), 'T');
  assert.equal(initialsFor(null, 'guest@example.com'), 'G');
  assert.equal(initialsFor('  ', '_9z@example.com'), '9');
  assert.equal(initialsFor(null, ''), '?');
});

test('app switcher hides this app and anything that is not an https link', () => {
  const apps = [
    { slug: 'vacation-rentals', name: 'Oilgate Vacation Rentals', url: 'https://vacationrentals.oilgaterealty.com' },
    { slug: 'oilgate-ai', name: 'Oilgate AI', url: 'https://oilgateai.com' },
    { slug: 'bad', name: 'Bad', url: 'javascript:alert(1)' },
    { slug: 'ops', name: 'Oilgate Realty Ops', url: 'https://ops.oilgaterealty.com' },
  ];
  assert.deepEqual(otherApps(apps).map((a) => a.slug), ['oilgate-ai', 'ops']);
  assert.deepEqual(otherApps(undefined), []);
});

test('sign-in returns to the same page without leftover auth parameters', () => {
  assert.equal(
    returnUrl('https://vacationrentals.oilgaterealty.com/oilgate-at-parkgate.html?code=abc&ref=x#gallery'),
    'https://vacationrentals.oilgaterealty.com/oilgate-at-parkgate.html?ref=x',
  );
  assert.equal(returnUrl('https://vacationrentals.oilgaterealty.com/'), 'https://vacationrentals.oilgaterealty.com/');
  assert.equal(hasAuthReturn('https://vacationrentals.oilgaterealty.com/?code=abc'), true);
  assert.equal(hasAuthReturn('https://vacationrentals.oilgaterealty.com/#access_token=t&type=magiclink'), true);
  assert.equal(hasAuthReturn('https://vacationrentals.oilgaterealty.com/#rentals'), false);
});

test('circle uses the Oilgate ID photo first, then Google, never a non-https photo', () => {
  const user = { email: 'g@example.com', user_metadata: { full_name: 'Google Name', avatar_url: 'https://lh3.googleusercontent.com/a' } };
  assert.deepEqual(displayIdentity(user, null), { name: 'Google Name', email: 'g@example.com', photo: 'https://lh3.googleusercontent.com/a' });
  const profile = { person: { name: 'Hub Name', avatar_url: 'https://qapbcjvcslablonfpuyd.supabase.co/storage/v1/object/public/oilgate-avatars/p.webp' } };
  assert.equal(displayIdentity(user, profile).name, 'Hub Name');
  assert.match(displayIdentity(user, profile).photo, /oilgate-avatars/);
  assert.equal(displayIdentity({ email: 'a@b.c', user_metadata: { avatar_url: 'http://insecure/x.png' } }, null).photo, null);
});

for (const page of LIVE_PAGES) {
  test(`${page} loads Oilgate ID (cache-busted) and has the header slot`, () => {
    const html = readFileSync(path.join(root, page), 'utf8');
    assert.match(html, /v5-preview\/assets\/v5\.css\?v=20261212id"/);
    assert.match(html, /v5-preview\/assets\/oilgate-id\.css\?v=20261212id"/);
    assert.match(html, /<script type="module" src="(\.\.\/)?v5-preview\/assets\/oilgate-id\.js\?v=20261212id"><\/script>/);
    const header = html.slice(html.indexOf('<header class="top">'), html.indexOf('</header>'));
    assert.match(header, /<div class="og-id-slot" data-oilgate-id><\/div>/);
    assert.ok(header.indexOf('og-id-slot') > header.indexOf('</nav>'), 'slot sits after the nav, top-right');
  });
}
