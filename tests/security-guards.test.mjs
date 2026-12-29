import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

test('og-account.js and account.js validate avatar_color with hex regex falling back to #012342', () => {
  for (const rel of ['v5-preview/assets/og-account.js', 'assets/account.js']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(src, /\/\^#\[0-9a-fA-F\]\{3,8\}\$\//, `${rel} must validate hex colors`);
    const fnMatch = src.match(/function safeHexColor[\s\S]*?\n\}/);
    assert.ok(fnMatch, `${rel} must define safeHexColor`);
    const safeHexColor = new Function(`${fnMatch[0]}; return safeHexColor;`)();
    assert.equal(safeHexColor('#012342'), '#012342');
    assert.equal(safeHexColor('#abc'), '#abc');
    assert.equal(safeHexColor('#012342;background-image:url(https://example.invalid/marker)'), '#012342');
    assert.equal(safeHexColor('red'), '#012342');
  }
});

test('account.js and universal-payments.js restrict Didit URLs to https://verification.didit.me', () => {
  const acctSrc = fs.readFileSync(path.join(root, 'assets/account.js'), 'utf8');
  const diditMatch = acctSrc.match(/function safeDiditUrl[\s\S]*?\n\}/);
  assert.ok(diditMatch, 'account.js must define safeDiditUrl');
  const safeDiditUrl = new Function(`${diditMatch[0]}; return safeDiditUrl;`)();
  assert.equal(safeDiditUrl('https://verification.didit.me/session/123'), 'https://verification.didit.me/session/123');
  assert.equal(safeDiditUrl('javascript:void(0)'), null);
  assert.equal(safeDiditUrl('https://evil.example/session/123'), null);

  const paySrc = fs.readFileSync(path.join(root, 'payments/universal-payments.js'), 'utf8');
  assert.match(paySrc, /parsedDidit\.origin === 'https:\/\/verification\.didit\.me'/);
});

test('static HTML pages include Content-Security-Policy and SRI integrity on external scripts', () => {
  const htmlFiles = [
    'index.html',
    'account.html',
    '404.html',
    'oilgate-at-parkgate.html',
    'unit-1-at-oilgate-at-oakdale.html',
    'unit-2-at-oilgate-at-oakdale.html',
    'deposit.html',
  ];
  for (const rel of htmlFiles) {
    const html = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(html, /http-equiv="Content-Security-Policy"/, `${rel} must include CSP meta tag`);
    const externalScripts = html.match(/<script\b[^>]*src="https:\/\/[^"]+"[^>]*>/g) ?? [];
    for (const tag of externalScripts) {
      assert.match(tag, /integrity="sha384-[A-Za-z0-9+/=]+"/, `${rel} external script must include SHA-384 SRI integrity`);
      assert.match(tag, /crossorigin="anonymous"/, `${rel} external script must include crossorigin="anonymous"`);
    }
  }
});
