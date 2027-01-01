import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_HTML_FILES = [
  'index.html',
  'unit-1-at-oilgate-at-oakdale.html',
  'unit-2-at-oilgate-at-oakdale.html',
  'oilgate-at-parkgate.html',
  '404.html',
  'direct/checkout.html',
  'account.html',
];

function walkHtmlFiles(dir) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const hits = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) hits.push(...walkHtmlFiles(rel));
    else if (entry.name.toLowerCase().endsWith('.html')) hits.push(rel);
  }
  return hits;
}

test('1. Zero old preview/test HTML pages allowed in legacy preview directories', () => {
  const forbiddenDirs = ['v3-preview', 'v4-preview', 'v5-preview', 'previews', 'samples'];
  const leftovers = forbiddenDirs.flatMap(walkHtmlFiles);
  assert.deepEqual(leftovers, [], `Found forbidden preview HTML files: ${leftovers.join(', ')}`);
});

test('2. Favicon ?v=6 locked across all 7 live HTML pages', () => {
  const requiredAssets = [
    'favicon.ico?v=6',
    'favicon-32.png?v=6',
    'favicon-48.png?v=6',
    'icon-192.png?v=6',
    'apple-touch-icon.png?v=6',
  ];
  for (const rel of LIVE_HTML_FILES) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const asset of requiredAssets) {
      assert.ok(html.includes(asset), `${rel} is missing ${asset}`);
    }
    assert.doesNotMatch(
      html,
      /(?:favicon\.ico|favicon-32\.png|favicon-48\.png|icon-192\.png|apple-touch-icon\.png)(?:\?v=[1-5]|["'])/,
      `${rel} has an unversioned or outdated favicon reference`
    );
  }
});

test('3. Unclipped 3D Pepper helmet locked in pepper.js and pepper.css', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  const pcss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');
  assert.ok(pjs.includes('chibi_armored_helmet_v2.glb'), 'pepper.js must load chibi_armored_helmet_v2.glb');
  assert.ok(pjs.includes("fab.setAttribute('data-helmet-3d', 'loaded')"), 'pepper.js must mark data-helmet-3d="loaded"');
  const fabBlock = pcss.match(/\.pepper-fab\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(fabBlock.includes('overflow: visible'), '.pepper-fab must keep overflow: visible');
  assert.ok(fabBlock.includes('background: transparent'), '.pepper-fab must keep background: transparent');
  assert.ok(fabBlock.includes('border: 0'), '.pepper-fab must keep border: 0');
});

test('4. Pepper Dictation mic button locked in pepper.js and pepper.css', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  const pcss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');
  assert.ok(pjs.includes('class="pepper-mic"'), 'pepper.js must render .pepper-mic button');
  assert.ok(pjs.includes('SpeechRecognition') && pjs.includes('webkitSpeechRecognition'), 'pepper.js must support SpeechRecognition / webkitSpeechRecognition');
  assert.ok(pcss.includes('.pepper-mic'), 'pepper.css must style .pepper-mic');
  assert.ok(pcss.includes('.pepper-mic.is-listening'), 'pepper.css must style .pepper-mic.is-listening');
});

test('5. Pepper 15-second emotion/talking video duration locked in pepper.js', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(pjs.includes('ACTIVE_VIDEO_MS = 15000'), 'pepper.js must define ACTIVE_VIDEO_MS = 15000');
  assert.doesNotMatch(
    pjs,
    /revertTimer\s*=\s*setTimeout\([^;]*(?:3200|4200)/,
    'pepper.js must not revert active video after 3200ms or 4200ms'
  );
});

test('6. Pepper date/availability queries return real guidance (never "ask the host")', async () => {
  const core = await import('../v5-preview/assets/pepper-core.js');
  const knowledge = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper-knowledge.json'), 'utf8')
  );
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(pjs.includes('isHostEscalationReply(data)'), 'pepper.js must unconditionally intercept worker host escalations via isHostEscalationReply(data)');

  const queries = [
    'Can you find me a stay for next Friday',
    'Do you have a stay available next Friday?',
  ];
  for (const q of queries) {
    const intent = core.detectIntentWithHistory(q, []);
    assert.equal(intent, 'availability', `Expected availability intent for: ${q}`);
    const reply = core.answer(knowledge, '603326', intent, { directAvg: '115.41', allowedAmounts: ['$115.41'] }, q);
    assert.doesNotMatch(reply, /double-check that with the host|ask the host/i, `Reply punted to host for: ${q}`);
    assert.match(reply, /Oakdale Unit 1/i, `Reply should mention homes for: ${q}`);
    assert.match(reply, /Reserve/i, `Reply should direct guest to Reserve for: ${q}`);
  }
});

test('7. Mobile-only hero shift & 2x translucent photo-backed modals locked in v5.css', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');
  assert.match(v5css, /@media\s*\(max-width:\s*768px\)[\s\S]*?\.hero\s*>\s*img\.hero-bg[\s\S]*?top:\s*-36%/, 'v5.css must keep mobile-only hero upward shift');
  assert.ok(v5css.includes('rgba(1, 28, 54, 0.14)'), '.glass-book must keep 0.14 alpha');
  assert.ok(v5css.includes('rgba(1, 29, 58, 0.16)'), '.slogan-chip must keep 0.16 alpha');
  assert.match(v5css, /\.broll-band::after\s*\{[^}]*rgba\(1,\s*35,\s*66,\s*0\.24\)/, '.broll-band::after must keep 0.24 alpha');
  assert.ok(v5css.includes('rgba(252, 250, 246, 0.22)'), '.squared-frame must keep 0.24 alpha');
  assert.ok(v5css.includes('rgba(1, 35, 66, 0.20)'), '.promise-square must keep 0.20 alpha');
});

test('8. Clean 27px Oilgate ID account circle wired (no clunky Sign-In pill) & no duplicate root pepper copies', () => {
  const ACCOUNT_PAGES = [
    'index.html',
    'unit-1-at-oilgate-at-oakdale.html',
    'unit-2-at-oilgate-at-oakdale.html',
    'oilgate-at-parkgate.html',
      'direct/checkout.html',
  'account.html',
  ];
  for (const rel of LIVE_HTML_FILES) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!html.includes('oilgate-id.js') && !html.includes('oilgate-id.css'), `${rel} must not inject old clunky oilgate-id pill`);
  }
  for (const rel of ACCOUNT_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(html.includes('og-account.js') && html.includes('og-account.css'), `${rel} must include clean Oilgate ID account circle assets`);
  }
  const ogCss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/og-account.css'), 'utf8');
  const sizeMatch = ogCss.match(/\.og-acct-btn[^{]*\{[^}]*width:\s*(\d+)px[^}]*height:\s*(\d+)px[^}]*border-radius:\s*50%/s);
  assert.ok(sizeMatch, '.og-acct-btn / .og-account-btn must define circular width/height');
  assert.equal(Number(sizeMatch[1]), 27, '.og-acct-btn width must be 27px (<= 28px)');
  assert.equal(Number(sizeMatch[2]), 27, '.og-acct-btn height must be 27px (<= 28px)');
  assert.match(ogCss, /\.og-acct-btn svg[^{]*\{[^}]*width:\s*15px[^}]*height:\s*15px/s, '.og-acct-btn svg must be 15px');
  for (const dup of ['pepper.js', 'pepper.css', 'pepper-core.js', 'pepper-knowledge.json']) {
    assert.equal(fs.existsSync(path.join(ROOT, dup)), false, `Duplicate root file must not exist: ${dup}`);
  }
});

test('9. Pepper chat drawer omits removed clutter (no Home: selector, Message host button, or Quick questions bar)', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(!pjs.includes('pepper-top-bar'), 'pepper.js must not render .pepper-top-bar');
  assert.ok(!pjs.includes('pepper-unit-select'), 'pepper.js must not render Home: selector (.pepper-unit-select)');
  assert.ok(!pjs.includes('id="pepper-property"'), 'pepper.js must not render #pepper-property dropdown');
  assert.ok(!pjs.includes('pepper-host-toggle'), 'pepper.js must not render Message host button (.pepper-host-toggle)');
  assert.ok(!pjs.includes('>Message host<'), 'pepper.js must not render Message host button text');
  assert.ok(!pjs.includes('pepper-chips-box'), 'pepper.js must not render Quick questions bar (.pepper-chips-box)');
  assert.ok(!pjs.includes('>Quick questions<'), 'pepper.js must not render Quick questions bar text');
});

test('10. Pepper footer omits Email host & raw Safety details label, uses Safety icon button + popover', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  const pcss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');
  assert.ok(!pjs.includes('>Email host<'), 'pepper.js footer must not render Email host');
  assert.ok(!pjs.includes('class="pepper-contact"'), 'pepper.js footer must not render .pepper-contact link');
  assert.ok(!pjs.includes('<summary>Safety</summary>'), 'pepper.js footer must not render raw <summary>Safety</summary>');
  assert.ok(pjs.includes('class="pepper-safety-btn"'), 'pepper.js must render .pepper-safety-btn icon button');
  assert.ok(pjs.includes('id="pepper-safety-popover"'), 'pepper.js must render #pepper-safety-popover overlay');
  assert.ok(pcss.includes('.pepper-safety-btn') && pcss.includes('.pepper-safety-popover'), 'pepper.css must style safety icon button and floating popover');
});

test('11. Host-callback dead-ends ("Leave email or phone for host reply" / "tap Message host") are permanently locked out', async () => {
  const core = await import('../v5-preview/assets/pepper-core.js');
  const files = [
    'v5-preview/assets/pepper.js',
    'v5-preview/assets/pepper-core.js',
    'v5-preview/assets/pepper-booking.js',
    'v5-preview/assets/pepper.css',
  ];
  for (const rel of files) {
    const body = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!body.includes('Leave email or phone for host reply'), `${rel} must not contain "Leave email or phone for host reply"`);
    assert.ok(!body.includes('pepper-inline-host-btn'), `${rel} must not render or style .pepper-inline-host-btn`);
    assert.ok(!/tap Message host/i.test(body), `${rel} must not contain "tap Message host"`);
  }
  assert.equal(core.isHostEscalationReply({ needs_host: true, reply: 'Any reply' }), true);
  assert.equal(core.isHostEscalationReply({ queued: true, reply: 'Any reply' }), true);
  assert.equal(core.isHostEscalationReply({ intent: 'stuck_question', reply: 'Any reply' }), true);
  assert.equal(core.isHostEscalationReply({ reply: "I want to double-check that with the host so you get the exact right answer." }), true);
  assert.equal(core.isHostEscalationReply({ reply: 'Check-in is at 3:00 PM.' }), false);
});

test('12. Pepper multi-turn stay/date parsing & pre-filled one-click Reserve CTA + direct query-param hydration', async () => {
  const core = await import('../v5-preview/assets/pepper-core.js');
  const now = new Date(2026, 11, 15, 10, 0, 0); // Tue Dec 15, 2026
  const pricing = { directAvg: '115.41', byProperty: { '603326': 112.76, '603323': 116.74, '728474': 116.74 } };

  // Multi-turn: Turn 1 "Can I get a stay for next Friday?" -> Turn 2 "just 1 day"
  const t1 = core.parseStayIntent('Can I get a stay for next Friday?', null, now);
  assert.equal(t1.matched, true);
  assert.equal(t1.stay.checkin, '2026-12-18');
  assert.equal(t1.stay.checkout, '2026-12-19');
  assert.equal(t1.stay.nights, 1);
  const r1 = core.buildStayReply(t1.stay, pricing);
  assert.equal(r1.cta.label, 'Reserve Fri, Dec 18 – Sat, Dec 19 (1 night) →');
  assert.ok(r1.cta.href.startsWith('/?checkin=2026-12-18&checkout=2026-12-19&guests=2'), 'Pepper CTA href must be root-relative /');

  const t2 = core.parseStayIntent('just 1 day', t1.stay, now);
  assert.equal(t2.matched, true);
  assert.equal(t2.stay.checkin, '2026-12-18');
  assert.equal(t2.stay.checkout, '2026-12-19');
  assert.equal(t2.stay.nights, 1);
  const r2 = core.buildStayReply(t2.stay, pricing);
  assert.match(r2.text, /exact price shows at Reserve/i);
  assert.match(r2.text, /no cleaning fees, ever/i);
  assert.equal(r2.cta.label, 'Reserve Fri, Dec 18 – Sat, Dec 19 (1 night) →');

  // Turn 3 follow-up: "2 nights for 5 guests at Parkgate"
  const t3 = core.parseStayIntent('2 nights for 5 guests at Parkgate', t2.stay, now);
  assert.equal(t3.matched, true);
  assert.equal(t3.stay.checkin, '2026-12-18');
  assert.equal(t3.stay.checkout, '2026-12-20');
  assert.equal(t3.stay.nights, 2);
  assert.equal(t3.stay.guests, 5);
  assert.equal(t3.stay.unitSlug, 'oilgate-at-parkgate');
  const r3 = core.buildStayReply(t3.stay, pricing);
  assert.ok(r3.cta.href.includes('checkin=2026-12-18&checkout=2026-12-20&guests=5&unit=oilgate-at-parkgate'));

  // Single-turn: "stay for next Wednesday 1 night" -> Wed Dec 23 to Thu Dec 24
  const wed = core.parseStayIntent('stay for next Wednesday 1 night', null, now);
  assert.equal(wed.matched, true);
  assert.equal(wed.stay.checkin, '2026-12-23');
  assert.equal(wed.stay.checkout, '2026-12-24');

  // Explicit range: "January 2nd to 3rd" -> 2027-01-02 to 2027-01-03
  const jan = core.parseStayIntent('January 2nd to 3rd', null, now);
  assert.equal(jan.matched, true);
  assert.equal(jan.stay.checkin, '2027-01-02');
  assert.equal(jan.stay.checkout, '2027-01-03');
  assert.equal(jan.stay.nights, 1);

  // Non-booking guard: pet question with weekday must not hijack
  const petQ = core.parseStayIntent('Can I bring my dog next Friday?', null, now);
  assert.equal(petQ.matched, false);

  // Verify v5.js query param hydration and pepper.css CTA styling
  const v5js = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.js'), 'utf8');
  const pcss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');
  assert.ok(v5js.includes('applyBookingQueryParams'), 'v5.js must hydrate form[data-book] from URL query params');
  assert.ok(pcss.includes('.pepper-reserve-cta'), 'pepper.css must style .pepper-reserve-cta');
});

test('13. Checkout payment method pills use real full-color official brand marks (no monochrome placeholders)', () => {
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const upCss = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.css'), 'utf8');
  const requiredColors = ['#00D632', '#008CFF', '#4285F4', '#34A853', '#FBBC05', '#EA4335', '#003087', '#0079C1', '#EB001B', '#F79E1B', '#1A1F71', '#2E77BC'];
  for (const hex of requiredColors) {
    assert.ok(upJs.includes(hex), `universal-payments.js must include official brand color ${hex}`);
  }
  const badgeFn = upJs.match(/function renderMethodButtons\(wallets\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(badgeFn.length > 0, 'renderMethodButtons must exist');
  assert.ok(!badgeFn.includes('currentColor'), 'renderMethodButtons must not use monochrome currentColor icons');
  assert.ok(upCss.includes('.up-method-btn') && upCss.includes('background: #ffffff'), '.up-method-btn must use crisp white surface so full-color brand logos pop');
});

test('14. Live PayPal + Venmo enabled, Stripe-ineligible Cash App Pay hidden + Save Card & Oilgate ID wired', async () => {
  const { validatePaymentsConfig } = await import('../payments/payments-core.js');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'payments/payments-config.json'), 'utf8'));
  assert.equal(cfg.paypalVenmo.enabled, true, 'Live PayPal/Venmo must be enabled');
  assert.ok(typeof cfg.paypalVenmo.clientId === 'string' && cfg.paypalVenmo.clientId.trim().length > 20, 'Live PayPal Client ID must be populated');
  assert.equal(cfg.wallets.cashapp, true, 'Stripe-approved Cash App Pay must be enabled');
  assert.equal(cfg.wallets.cashAppPay, true, 'Stripe-approved Cash App Pay must be enabled');
  assert.equal(cfg.wallets.paypal, true, 'PayPal wallet must be enabled');
  assert.equal(cfg.wallets.venmo, true, 'Venmo wallet must be enabled');

  const res = validatePaymentsConfig(cfg);
  assert.equal(res.valid, true);
  assert.equal(res.capabilities.paypalSdkReady, true, 'PayPal SDK capability must be ready');
  assert.equal(res.capabilities.wallets.cards, true);
  assert.equal(res.capabilities.wallets.applePay, true);
  assert.equal(res.capabilities.wallets.googlePay, true);
  assert.equal(res.capabilities.wallets.paypal, true, 'Live PayPal button must be enabled');
  assert.equal(res.capabilities.wallets.venmo, true, 'Live Venmo button must be enabled');
  assert.equal(res.capabilities.wallets.venmoReady, true, 'Live Venmo button must be enabled');
  assert.equal(res.capabilities.wallets.cashAppPay, true, 'Stripe-approved Cash App Pay must be live');

  const checkoutHtml = fs.readFileSync(path.join(ROOT, 'direct/checkout.html'), 'utf8');
  assert.ok(checkoutHtml.includes('universal-payments.css?v=20261227r8'), 'checkout.html must cache-bust universal-payments.css');
  assert.ok(checkoutHtml.includes('universal-payments.js?v=20261227r8'), 'checkout.html must cache-bust universal-payments.js');

  const cpi = fs.readFileSync(path.join(ROOT, 'supabase/functions/create-payment-intent/index.ts'), 'utf8');
  assert.ok(cpi.includes('setup_future_usage') && cpi.includes('customer_sessions'), 'create-payment-intent must support Save Card & CustomerSession');
  assert.ok(fs.existsSync(path.join(ROOT, 'supabase/migrations/20261215_guest_payment_profiles.sql')), 'guest_payment_profiles migration must exist');
  assert.ok(fs.existsSync(path.join(ROOT, 'supabase/functions/guest-profile/index.ts')), 'guest-profile Edge Function must exist');
});

test('15. Lock out "48 hours" deposit claim & "Enter ID" / "Direct booking" metadata box on checkout', () => {
  const filesToCheck48h = [
    'direct/checkout.html',
  'account.html',
    'payments/universal-payments.js',
    'payments/payments-core.js',
    'payments/payments-config.json',
  ];
  for (const rel of filesToCheck48h) {
    const body = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/48\s*hours/i.test(body), false, `${rel} must not contain "48 hours"`);
    assert.equal(/Automatic refund 48 hours after checkout/i.test(body), false, `${rel} must not contain old 48-hour claim`);
  }

  const checkoutHtml = fs.readFileSync(path.join(ROOT, 'direct/checkout.html'), 'utf8');
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.ok(
    upJs.includes('formatDepositPolicyNote') && upJs.includes('is released after checkout inspection (deposits come back in 7 to 10 days, depending on your card).'),
    'universal-payments.js must include the dynamic honest deposit policy note'
  );
  for (const [label, body] of [['direct/checkout.html', checkoutHtml], ['payments/universal-payments.js', upJs]]) {
    assert.equal(/Enter ID/i.test(body), false, `${label} must not contain "Enter ID" metadata box`);
    assert.equal(/up-reservation-meta/i.test(body), false, `${label} must not contain .up-reservation-meta box`);
    assert.equal(/Direct booking/i.test(body), false, `${label} must not contain "Direct booking" metadata row`);
  }
});

test('16. Checkout DOM order puts Stay Review FIRST, Guest Details second, Payment Method third, Confirm & Pay LAST', () => {
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const stayIdx = upJs.indexOf('data-up-stay-review');
  const guestIdx = upJs.indexOf('data-up-guest-section');
  const paymentIdx = upJs.indexOf('data-up-payment-section');
  const methodGridIdx = upJs.indexOf('data-up-method-grid');
  const payBtnIdx = upJs.indexOf('data-up-pay-btn');

  assert.ok(stayIdx > -1, 'Stay review section (data-up-stay-review) must exist');
  assert.ok(guestIdx > stayIdx, 'Stay review must appear BEFORE 1. Guest details in DOM order');
  assert.ok(paymentIdx > guestIdx, '2. Payment method must appear AFTER 1. Guest details in DOM order');
  assert.ok(methodGridIdx > paymentIdx, 'Payment method logo buttons must be INSIDE 2. Payment method (not above Guest details)');
  assert.ok(payBtnIdx > methodGridIdx, 'Confirm & Pay button must appear LAST after Payment method');
});

test('17. Unified Card button + wallet selectors (Card, Apple Pay, Google Pay, PayPal, Venmo - Cash App hidden) + cache-busters', () => {
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const fn = upJs.match(/function renderMethodButtons\(wallets\) \{[\s\S]*?\n\}/)?.[0] || '';
  for (const id of ['card', 'apple-pay', 'google-pay', 'amazon-pay', 'paypal', 'venmo']) {
    assert.ok(fn.includes(`id: '${id}'`), `renderMethodButtons must include separate ${id} button`);
  }
  assert.ok(fn.includes('if (wallets.cashAppPay)'), 'Cash App button must remain gated behind wallets.cashAppPay');
  assert.ok(fn.includes('<button type="button" class="up-method-btn"'), 'Payment methods must render interactive <button> elements');
  assert.equal(fn.includes('>Cards<'), false, 'Logo-only buttons must not render redundant "Cards" text');
  assert.equal(fn.includes('>Cash App Pay<'), false, 'Logo-only buttons must not render redundant "Cash App Pay" text');
  assert.ok(upJs.includes('selectPaymentMethod'), 'universal-payments.js must wire interactive selectPaymentMethod handler');
  assert.ok(upJs.includes('enable-funding=venmo'), 'universal-payments.js must load PayPal SDK with enable-funding=venmo');

  for (const rel of [
    'index.html',
    'unit-1-at-oilgate-at-oakdale.html',
    'unit-2-at-oilgate-at-oakdale.html',
    'oilgate-at-parkgate.html',
      'direct/checkout.html',
  'account.html',
  ]) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(html.includes('og-account.css?v=20261231phones1'), `${rel} must cache-bust og-account.css?v=20261231phones1`);
    assert.ok(html.includes('og-account.js?v=20261231phones1'), `${rel} must cache-bust og-account.js?v=20261231phones1`);
  }
});

test('18. Permanent guards: zero mojibake, zero Encrypted Checkout pill, single unified Card button, 2 policy bullets, root-relative Pepper & 404', () => {
  const mojibakeFiles = [
    'direct/checkout.html',
  'account.html',
    'payments/universal-payments.js',
    'payments/payments-core.js',
    'payments/universal-payments.css',
    'v5-preview/assets/pepper.js',
    'v5-preview/assets/pepper-booking.js',
    'v5-preview/assets/pepper-core.js',
  ];
  const badPatterns = [
    /\uFFFD/,
    /\$\d[\d.,]*\s*\?\s*\d|nightlyRate\}\s*\?\s*\$|PM\s*\?\s*\d+\s*AM|Bedrooms\s*\?/i,
    /selected\s*\?/i,
    /years old\s*\?/i,
    /Check-in[^\n]*\?/i,
    /Akron,\s*Ohio\s*\?/i,
  ];
  for (const rel of mojibakeFiles) {
    const body = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const re of badPatterns) {
      assert.equal(re.test(body), false, `${rel} failed mojibake guard (${re})`);
    }
  }

  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.equal(/Encrypted\s+Checkout/i.test(upJs), false, 'universal-payments.js must not render Encrypted Checkout pill');
  const fn = upJs.match(/function renderMethodButtons\(wallets\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(fn.includes("id: 'card'"), 'renderMethodButtons must render a single unified card button');
  assert.equal(fn.includes("id: 'visa'"), false, 'renderMethodButtons must not render separate visa button');
  assert.equal(fn.includes("id: 'mastercard'"), false, 'renderMethodButtons must not render separate mastercard button');
  assert.equal(fn.includes("id: 'amex'"), false, 'renderMethodButtons must not render separate amex button');
  assert.ok(upJs.includes('class="up-policy-bullets"'), 'universal-payments.js must render two clean policy bullet points');

  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(pjs.includes("getBookingBasePath = () => '/'"), 'pepper.js must always use root-relative /');
  const html404 = fs.readFileSync(path.join(ROOT, '404.html'), 'utf8');
  assert.ok(html404.includes('href="/v5-preview/assets/v5.css'), '404.html must use root-relative /v5-preview/assets/v5.css');
  assert.ok(html404.includes('src="/previews/img/ovr-primary.webp"'), '404.html must use root-relative /previews/img/ovr-primary.webp');
});

test('19. RESERVE button root-relative checkout, Pepper Reserve dates link, hero backgrounds locked, separate Google/Amazon/Apple Pay express filtering', async () => {
  const { buildExpressCheckoutOptions } = await import('../payments/payments-core.js');

  const v5js = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.js'), 'utf8');
  assert.ok(v5js.includes("const directCheckoutPath = '/direct/checkout.html'"), 'v5.js must use root-relative /direct/checkout.html');
  assert.ok(v5js.includes("location.assign(checkoutUrl.toString())"), 'v5.js must navigate synchronously via location.assign');
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(pjs.includes('class="pepper-book" href="/#availability"'), 'pepper.js Reserve dates footer link must point to /#availability');
  assert.ok(pjs.includes('pepperBookLink'), 'pepper.js must bind click handler to close drawer and scroll/navigate cleanly');

  const checkoutHtml = fs.readFileSync(path.join(ROOT, 'direct/checkout.html'), 'utf8');
  const directHtml = fs.readFileSync(path.join(ROOT, 'direct/index.html'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(checkoutHtml.includes('src="../v3-preview/img/akron-evening-skyline.webp"'), 'direct/checkout.html must keep approved hero background');
  assert.ok(directHtml.includes('window.location.replace(target)'), 'direct/index.html must redirect to canonical /');
  assert.ok(indexHtml.includes('src="samples/img/akron-lock3-canal.webp"'), 'index.html must use sharp akron-lock3-canal.webp hero background');
  assert.ok(fs.existsSync(path.join(ROOT, 'v3-preview/img/akron-evening-skyline.webp')), 'akron-evening-skyline.webp must exist on disk');
  assert.ok(fs.existsSync(path.join(ROOT, 'samples/img/akron-lock3-canal.webp')), 'akron-lock3-canal.webp must exist on disk');

  const gpayOpts = buildExpressCheckoutOptions({ targetWallet: 'google-pay' });
  assert.deepEqual(gpayOpts.paymentMethods, { googlePay: 'always', amazonPay: 'never', applePay: 'never', link: 'never' });
  const amznOpts = buildExpressCheckoutOptions({ targetWallet: 'amazon-pay' });
  assert.deepEqual(amznOpts.paymentMethods, { amazonPay: 'auto', googlePay: 'never', applePay: 'never', link: 'never' });
  const appleOpts = buildExpressCheckoutOptions({ targetWallet: 'apple-pay' });
  assert.deepEqual(appleOpts.paymentMethods, { applePay: 'always', googlePay: 'never', amazonPay: 'never', link: 'never' });

  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.ok(upJs.includes('function isApplePayBrowserSupported()'), 'universal-payments.js must check ApplePaySession.canMakePayments()');
  assert.ok(upJs.includes('if (wallets.applePay && isApplePayBrowserSupported())'), 'Apple Pay button must be hidden on unsupported browsers');
  assert.ok(upJs.includes('data-up-express-slot="google-pay"'), 'Google Pay must have its own dedicated express slot');
  assert.ok(upJs.includes('data-up-express-slot="amazon-pay"'), 'Amazon Pay must have its own dedicated express slot');
  assert.ok(upJs.includes('data-up-express-slot="apple-pay"'), 'Apple Pay must have its own dedicated express slot');
});

test('20. Dedicated Stripe Elements per express wallet (Amazon Pay live), zero redundant payment subtext boxes, and explicit Venmo button + 1-line fallback', () => {
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.ok(upJs.includes('state.expressElements[targetWallet] = walletElements;'), 'Each targeted Express wallet must mount on its own stripe.elements() instance');
  assert.ok(upJs.includes("walletElements.create('expressCheckout', opts)"), 'Express wallet must create expressCheckout on its dedicated walletElements');
  assert.ok(upJs.includes('elements: walletElements,'), 'confirmPayment must pass the wallet-specific walletElements instance');
  assert.equal(upJs.includes('selected \\u2014 tap the'), false, 'universal-payments.js must not show redundant "selected — tap the ... button below" subtext');
  assert.ok(upJs.includes('fundingSource: paypal.FUNDING.VENMO'), 'universal-payments.js must explicitly try paypal.FUNDING.VENMO');
  assert.ok(upJs.includes('venmoButtons.isEligible'), 'universal-payments.js must check venmoButtons.isEligible()');
  assert.ok(upJs.includes('Venmo checkout completes through PayPal below.'), 'universal-payments.js must keep clean 1-line Venmo fallback note');
});

test('21. Moving wave-band backgrounds use two distinct Akron photos (Lock 3 floral mural & Akron Art Museum) while keeping /direct/ hero untouched', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const directHtml = fs.readFileSync(path.join(ROOT, 'direct/index.html'), 'utf8');
  const checkoutHtml = fs.readFileSync(path.join(ROOT, 'direct/checkout.html'), 'utf8');
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  const waveImgs = [...indexHtml.matchAll(/<img class="wave-bg" src="([^"]+)"/g)].map(m => m[1]);
  assert.equal(waveImgs.length, 2, 'index.html must have exactly 2 moving wave-band background photos');
  assert.equal(waveImgs[0], 'v3-preview/img/akron-stan-hywet.webp', 'Moving background #1 (#rentals) must use Stan Hywet (not duplicating hero)');
  assert.equal(waveImgs[1], 'v3-preview/img/akron-art-museum.webp', 'Moving background #2 (#pricing) must use Akron Art Museum');
  assert.notEqual(waveImgs[0], waveImgs[1], 'Moving background #1 and #2 must be two distinct photos');
  assert.ok(fs.existsSync(path.join(ROOT, waveImgs[0])), 'Moving background #1 image must exist on disk');
  assert.ok(fs.existsSync(path.join(ROOT, waveImgs[1])), 'Moving background #2 image must exist on disk');

  assert.ok(directHtml.includes('window.location.replace(target)'), 'direct/index.html must redirect to canonical /');
  assert.ok(checkoutHtml.includes('<img class="hero-bg" src="../v3-preview/img/akron-evening-skyline.webp"'), 'direct/checkout.html hero must remain akron-evening-skyline.webp');
  assert.ok(v5css.includes('.wave-band > img.wave-bg'), 'v5.css must style .wave-band > img.wave-bg');
  assert.ok(v5css.includes('@keyframes ovrWaveBgDrift'), 'v5.css must animate moving wave-band photo backgrounds');
});

test('22. Public Pepper supports continuous dictation and arrow Send button', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  const pcss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');
  assert.ok(pjs.includes('rec.continuous = true'), 'pepper.js must enable continuous SpeechRecognition');
  assert.ok(pjs.includes('class="pepper-send-btn"'), 'pepper.js must render arrow Send button (.pepper-send-btn)');
  assert.ok(pcss.includes('.pepper-send-btn'), 'pepper.css must style .pepper-send-btn');
});

test('23. Venmo/PayPal buttons guard onClick validation and sanitizeUserError (no raw stack traces)', () => {
  const up = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.ok(up.includes('sanitizeUserError'), 'universal-payments.js must define sanitizeUserError');
  assert.ok(up.includes('onClick: (_data, actions)'), 'PayPal/Venmo Buttons must validate in onClick before createOrder');
  assert.ok(!up.includes('msgEl.textContent = err?.message'), 'must never assign unsanitized err?.message to msgEl');
});
test('checkout strictly requires full name, email, and 10-digit phone before Stripe or Express Checkout', () => {
  const up = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.match(up, /id="up-guest-phone"[^>]*required/);
  assert.match(up, /id="up-err-phone"/);
  assert.doesNotMatch(up, /Mobile phone \(optional/);
  assert.match(up, /phoneDigits\.length < 10/);
  assert.match(up, /expressEl\.on\('click',[\s\S]*validateGuestInputs\(\)[\s\S]*event\?\.reject\?\.\(\)/);
  assert.match(up, /expressEl\.on\('confirm',[\s\S]*validateGuestInputs\(\)/);
});

test('24. Didit post-payment photo ID verification (pre-payment disclosure, SMS label, post-payment card, Edge Functions)', () => {
  const up = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.css'), 'utf8');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'payments/payments-config.json'), 'utf8'));
  const migration = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261218_didit_id_verifications.sql'), 'utf8');
  const fnCreate = fs.readFileSync(path.join(ROOT, 'supabase/functions/didit-create-session/index.ts'), 'utf8');
  const fnWebhook = fs.readFileSync(path.join(ROOT, 'supabase/functions/didit-webhook/index.ts'), 'utf8');

  assert.ok(up.includes('Quick photo ID + selfie check required after booking before your door code activates'), 'pre-payment ID bullet must be rendered');
  assert.ok(up.includes('ID verification &amp; door code texts'), 'mobile phone label must disclose ID verification & door code texts');
  assert.ok(up.includes('data-up-didit-card'), 'post-payment Didit card container must exist');
  assert.ok(up.includes('1 quick step before check-in: Verify your photo ID (30 sec)'), 'post-payment Didit title must exist');
  assert.ok(up.includes('Photo ID already verified on your OG-ID'), 'repeat Oilgate ID verified badge must exist');
  assert.ok(up.includes('Verify Photo ID Now'), 'Didit CTA button must exist');
  assert.ok(up.includes("didit_return"), 'didit_return=1 polling flow must exist');
  assert.ok(css.includes('.up-didit-card'), 'universal-payments.css must style .up-didit-card');
  assert.equal(cfg.diditSessionEndpoint, 'https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/didit-create-session');

  assert.ok(migration.includes('public.guest_id_verifications'), 'migration must create guest_id_verifications');
  assert.ok(migration.includes('id_verified'), 'migration must add id_verified to guest_payment_profiles');
  assert.ok(migration.includes('sms_sent_at') && migration.includes('sms_status'), 'migration must track SMS delivery fields');
  assert.ok(fnCreate.includes('verification.didit.me/v3/session/') && fnCreate.includes('sms_status'), 'didit-create-session must call Didit v3 API and track SMS');
  assert.ok(fnWebhook.includes('x-signature-v2') && fnWebhook.includes('id_verified'), 'didit-webhook must verify X-Signature-V2 and update id_verified');
});


test('25. Post-checkout confirmed screen hides checkout form, handles status=Approved + preview_confirmed, and uses lead-first SMS copy', () => {
  const up = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.css'), 'utf8');
  const fnCreate = fs.readFileSync(path.join(ROOT, 'supabase/functions/didit-create-session/index.ts'), 'utf8');
  assert.ok(up.includes('is-confirmed-view'), 'universal-payments.js must toggle is-confirmed-view to hide checkout form');
  assert.ok(up.includes('preview_confirmed'), 'universal-payments.js must support ?preview_confirmed=pending|verified');
  assert.ok(up.includes("normUrlStatus === 'approved'"), 'didit_return=1 must immediately honor status=Approved');
  assert.ok(up.includes('verificationSessionId'), 'didit_return=1 must forward verificationSessionId when polling');
  assert.ok(up.includes('You&#39;re all set!'), 'verified post-checkout screen must show You are all set confirmation');
  assert.ok(up.includes('Booking confirmed &middot; Photo ID Verified'), 'verified badge must appear in State B');
  assert.ok(css.includes('.up-shell.is-confirmed-view .up-form'), 'CSS must hide checkout form in confirmed view');
  assert.ok(fnCreate.includes('Action required: Complete your 30-second photo ID check now to activate your smart-lock door code:'), 'didit-create-session SMS copy must lead with 30-second photo ID check');
  assert.ok(fnCreate.includes('formatDepositAmountText') && fnCreate.includes('your ${depositPhrase} releases after checkout inspection.'), 'didit-create-session SMS copy must use dynamic deposit amount');
});


test('26. DB-backed Guest Account page, Loyalty & Affiliate schema + Edge Function, og-account menu link, and Cash App zero-subtext', () => {
  const acctHtml = fs.readFileSync(path.join(ROOT, 'account.html'), 'utf8');
  const acctJs = fs.readFileSync(path.join(ROOT, 'assets/account.js'), 'utf8');
  const acctCss = fs.readFileSync(path.join(ROOT, 'assets/account.css'), 'utf8');
  const ogJs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/og-account.js'), 'utf8');
  const mig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261218_ovr_loyalty_and_account.sql'), 'utf8');
  const fn = fs.readFileSync(path.join(ROOT, 'supabase/functions/guest-account/index.ts'), 'utf8');
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');

  assert.ok(acctHtml.includes('data-acct-root'), 'account.html must render [data-acct-root]');
  assert.ok(acctHtml.includes('assets/account.js?v=20261231phones1'), 'account.html must load assets/account.js');
  assert.ok(acctJs.includes('https://ylvgptemlfdjcnjmhgta.supabase.co/functions/v1/guest-account'), 'account.js must call live guest-account Edge Function');
  assert.ok(!/preview_signed_in|Jordan Taylor|example\.com/.test(acctJs), 'account.js must carry no sample guest');
  assert.ok(acctJs.includes('100 pts/$1 earned') && acctJs.includes('2,000 pts = $1 redeemed'), 'account.js must display exact loyalty rules');
  assert.ok(acctJs.includes('$25 Welcome Bonus') && acctJs.includes('Copy Link'), 'account.js must display $25 Welcome Bonus and Copy Link');
  assert.ok(acctCss.includes('.acct-stay-card') && acctCss.includes('.acct-loyalty-hero'), 'account.css must style stay cards and loyalty hero');
  assert.ok(ogJs.includes('href="/account.html"') && ogJs.includes('Account Settings'), 'og-account.js menu must link to /account.html');

  assert.ok(mig.includes('public.ovr_loyalty_accounts') && mig.includes('public.ovr_loyalty_ledger') && mig.includes('public.ovr_referrals'), 'migration must create loyalty & referral tables');
  assert.ok(fn.includes('ovr_loyalty_accounts') && fn.includes('ovr_loyalty_ledger') && fn.includes('ovr_referrals') && fn.includes('guest_id_verifications'), 'guest-account Edge Function must query loyalty, referrals, bookings, and ID verifications');
  assert.equal(upJs.includes('Cash App selected'), false, 'universal-payments.js must not show redundant Cash App subtext');
  assert.ok(upJs.includes("id: 'bank'"), 'universal-payments.js must render Bank / ACH selector button');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'payments/payments-config.json'), 'utf8'));
  assert.equal(cfg.wallets.usBankAccount, false, 'Delayed ACH must stay disabled for checkout');
  assert.equal(cfg.wallets.bankTransfer, false, 'Delayed bank transfers must stay disabled for checkout');
  assert.match(upJs, /if \(wallets\.usBankAccount \|\| wallets\.bankTransfer\) \{\s*\w+\.push\(\{\s*id: 'bank'/);
});
test('27. Real Oilgate ID Rewards redemption, referral link capture, verified-only street addresses, dynamic deposit status & no Tier: Member', () => {
  const mig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261218_ovr_redemption_referral_deposit.sql'), 'utf8');
  const cpi = fs.readFileSync(path.join(ROOT, 'supabase/functions/create-payment-intent/index.ts'), 'utf8');
  const ga = fs.readFileSync(path.join(ROOT, 'supabase/functions/guest-account/index.ts'), 'utf8');
  const core = fs.readFileSync(path.join(ROOT, 'payments/payments-core.js'), 'utf8');
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const diHtml = fs.readFileSync(path.join(ROOT, 'direct/index.html'), 'utf8');
  const v5Js = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.js'), 'utf8');
  const acctJs = fs.readFileSync(path.join(ROOT, 'assets/account.js'), 'utf8');

  for (const col of ['property_address', 'referral_code', 'points_redeemed', 'points_discount_cents', 'deposit_released_at', 'deposit_refund_id']) {
    assert.ok(mig.includes(col), 'migration must add ' + col);
  }
  for (const addr of ['205 Oakdale Ave, Unit 1, Akron, OH 44302', '205 Oakdale Ave, Unit 2, Akron, OH 44302', '1535 Parkgate Ave, Akron, OH 44313']) {
    assert.ok(core.includes(addr), 'payments-core.js must contain verified street address: ' + addr);
    assert.ok(ga.includes(addr), 'guest-account must contain verified street address: ' + addr);
  }
  assert.ok(upJs.includes('data-up-verified-address') && upJs.includes('showStreetAddress: true') && upJs.includes('showStreetAddress: false'), 'street address must show ONLY on verified post-checkout screen');
  assert.ok(upJs.includes('id="up-redeem-rewards"') && upJs.includes('id="up-referral-code"') && upJs.includes('reqHeaders.Authorization'), 'checkout must wire rewards toggle, referral input, and Bearer auth');
  assert.ok(diHtml.includes('ovr_referral_code') && v5Js.includes('ovr_referral_code'), 'direct/index.html and v5.js must persist ?ref= into ovr_referral_code');
  const sw = fs.readFileSync(path.join(ROOT, 'supabase/functions/stripe-webhook/index.ts'), 'utf8'); const lr = fs.readFileSync(path.join(ROOT, 'supabase/functions/_shared/loyalty-redemption.ts'), 'utf8'); assert.ok(cpi.includes('ovr_loyalty_accounts') && cpi.includes('reservePoints') && sw.includes('finalizePointsRedemption') && lr.includes('ovr_loyalty_ledger') && sw.includes('ovr_referrals'), 'create-payment-intent reserves balance and stripe-webhook finalizes redemption/referral atomically');
  assert.equal(acctJs.includes('Tier:'), false, 'account.js must not show unapproved Tier: Member pill');
  assert.equal(acctJs.includes('depositCents || 10000'), false, 'account.js must not hardcode $100 deposit fallback');
  assert.ok(acctJs.includes('OG-ID Rewards') && acctJs.includes('Friends Booked') && acctJs.includes('Completed &amp; Awarded'), 'account.js must unify Oilgate ID Rewards branding and real referral stat labels');
});

test('28. Canonical 3-tier security deposit matrix ($100 / $500 / $1,000) backed by ovr_deposit_policy_tiers wired end-to-end', () => {
  const mig = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261218_ovr_deposit_policy_tiers.sql'), 'utf8');
  const core = fs.readFileSync(path.join(ROOT, 'payments/payments-core.js'), 'utf8');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'payments/payments-config.json'), 'utf8'));
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  const cpi = fs.readFileSync(path.join(ROOT, 'supabase/functions/create-payment-intent/index.ts'), 'utf8');
  const didit = fs.readFileSync(path.join(ROOT, 'supabase/functions/didit-create-session/index.ts'), 'utf8');
  const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const chkHtml = fs.readFileSync(path.join(ROOT, 'direct/checkout.html'), 'utf8');

  assert.ok(mig.includes('ovr_deposit_policy_tiers') && mig.includes('short_stay') && mig.includes('weekly_stay') && mig.includes('monthly_stay'), 'migration must define and seed ovr_deposit_policy_tiers');
  assert.ok(core.includes('export const DEFAULT_DEPOSIT_POLICY_TIERS') && core.includes('export function calculateSecurityDepositCents'), 'payments-core must export canonical 3-tier deposit matrix');
  assert.equal(Array.isArray(cfg.securityDeposit.tiers) && cfg.securityDeposit.tiers.length, 3, 'payments-config.json must declare 3 deposit tiers');
  assert.deepEqual(cfg.securityDeposit.tiers.map((t) => t.deposit_cents), [10000, 50000, 100000], 'payments-config.json tiers must be $100 / $500 / $1,000');
  assert.ok(upJs.includes('data-up-deposit-label') && upJs.includes('formatDepositRowLabel') && upJs.includes('formatDepositPolicyNote') && upJs.includes('policyTiersEndpoint'), 'universal-payments.js must hydrate and render dynamic 3-tier deposit label and policy note');
  assert.ok(cpi.includes('ovr_deposit_policy_tiers') && cpi.includes('loadActiveDepositTiers') && cpi.includes('calculateSecurityDepositCents'), 'create-payment-intent must read ovr_deposit_policy_tiers with 3-tier fallback');
  assert.match(didit, /select: '[^']*deposit_cents,deposit_amount_cents/);
  assert.match(didit, /resolvedDepositCents = bookingDeposit\(b\)/);
  assert.match(didit, /sendVerificationSms\(phoneE164, verificationUrl, resolvedDepositCents\)/);
  assert.match(didit, /sendVerificationEmail\(guestEmail, guestName, verificationUrl, bookingRef, resolvedDepositCents\)/);
  assert.ok(idxHtml.includes('1&ndash;6 nights: $100') && idxHtml.includes('7&ndash;27 nights: $500') && idxHtml.includes('28+ nights: $1,000'), 'index.html must display the exact 3-tier deposit schedule in Rules & Terms and FAQ');
  assert.equal(chkHtml.includes('$100 refundable deposit'), false, 'checkout.html meta tags must not hardcode flat $100 deposit');
});

test('29. Real-guest Apple Pay billing hydration & backend confirmation dates hydration (never fallback to defaultDates)', () => {
  const webhookSrc = fs.readFileSync('supabase/functions/stripe-webhook/index.ts', 'utf8');
  const diditSrc = fs.readFileSync('supabase/functions/didit-create-session/index.ts', 'utf8');
  const upSrc = fs.readFileSync('payments/universal-payments.js', 'utf8');

  // stripe-webhook hydrates real Stripe billing details BEFORE syncPaidBookingToLodgify
  assert.ok(webhookSrc.includes('fetchStripeBillingDetails'), 'stripe-webhook must fetch Stripe billing details');
  assert.ok(webhookSrc.includes('isPlaceholderGuestName'), 'stripe-webhook must detect placeholder Guest Checkout name');
  assert.ok(webhookSrc.includes('isPlaceholderGuestEmail'), 'stripe-webhook must detect placeholder pending@example.invalid email');
  assert.ok(webhookSrc.includes('isMissingGuestPhone'), 'stripe-webhook must detect missing guest phone');
  assert.ok(
    webhookSrc.indexOf('fetchStripeBillingDetails(') < webhookSrc.indexOf('syncPaidBookingToLodgify('),
    'stripe-webhook must hydrate billing details BEFORE calling syncPaidBookingToLodgify'
  );

  // didit-create-session GET returns authoritative ovr_bookings summary
  assert.ok(diditSrc.includes('fetchBookingSummary'), 'didit-create-session GET must fetch ovr_bookings summary');
  assert.ok(diditSrc.includes('lodgify_booking_id'), 'didit-create-session GET must include lodgify_booking_id');
  assert.ok(diditSrc.includes('deposit_cents'), 'didit-create-session GET must include deposit_cents');

  // universal-payments.js captures ev.billingDetails and never falls back to defaultDates on confirmation return
  assert.ok(upSrc.includes("expressEl.on('confirm', async (ev) =>"), 'express checkout confirm handler must receive ev');
  assert.ok(upSrc.includes('ev?.billingDetails'), 'express checkout confirm handler must read ev.billingDetails');
  assert.ok(upSrc.includes('const allowDefault = Boolean(model.allowDefaultDates);'), 'formatStaySummaryData must gate default dates');
  assert.ok(upSrc.includes("const b = data.booking && typeof data.booking === 'object' ? data.booking : null;"), 'pollDiditStatus must hydrate from data.booking');
  assert.ok(upSrc.includes('Loading confirmed dates'), 'confirmation screen must show loading state instead of defaultDates');
});

test('30. No public file lists a hot tub as an amenity (Pepper denial and intent regex only)', async () => {
  const { isAllowListedPublicFile } = await import('../release-notes/stage-site.mjs');
  const TEXT_EXT = new Set(['.html', '.json', '.js', '.mjs', '.css', '.txt', '.xml', '.svg']);
  const HOT_TUB_RE = /hot[\s_-]*tub/i;

  const files = [];
  const walkAll = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkAll(full);
      else files.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  };
  walkAll(ROOT);

  const publicTextFiles = files.filter(
    (rel) => isAllowListedPublicFile(rel) && TEXT_EXT.has(path.extname(rel).toLowerCase())
  );
  assert.ok(publicTextFiles.length >= 10, `Expected public text files to scan, got ${publicTextFiles.length}`);

  const offenders = [];
  for (const rel of publicTextFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (rel === 'v5-preview/assets/pepper-knowledge.json') {
      const kb = JSON.parse(content);
      assert.match(kb?.common?.bath || '', /hot tub isn't|no hot tub/i, 'Pepper bath answer must explicitly deny having a hot tub');
      const walkKb = (val, keyPath) => {
        if (typeof val === 'string') {
          if (keyPath !== 'common.bath' && HOT_TUB_RE.test(val)) {
            offenders.push(`${rel}:${keyPath}`);
          }
        } else if (Array.isArray(val)) {
          val.forEach((v, i) => walkKb(v, `${keyPath}[${i}]`));
        } else if (val && typeof val === 'object') {
          for (const [k, v] of Object.entries(val)) {
            walkKb(v, keyPath ? `${keyPath}.${k}` : k);
          }
        }
      };
      walkKb(kb, '');
      continue;
    }
    if (rel === 'v5-preview/assets/pepper-core.js') {
      content.split(/\r?\n/).forEach((line, i) => {
        if (HOT_TUB_RE.test(line)) {
          // Must only appear inside a regex literal for intent routing, never as listed copy
          if (!/\/[^/]*hot[\s\\_*+-]*tub[^/]*\//i.test(line) && !/\(?!\\s\*tub\)/.test(line) && !/\\s\*tub/.test(line)) {
            offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
          }
        }
      });
      continue;
    }
    if (HOT_TUB_RE.test(content)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `Found public files listing a hot tub: ${offenders.join(', ')}`);

  // Explicit check on data/properties.json amenities
  const propsData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/properties.json'), 'utf8'));
  const propList = Array.isArray(propsData) ? propsData : Object.values(propsData.properties || propsData);
  const badAmenities = [];
  const checkAmenities = (val, loc) => {
    if (typeof val === 'string' && HOT_TUB_RE.test(val)) badAmenities.push(`${loc}=${val}`);
    else if (Array.isArray(val)) val.forEach((v, i) => checkAmenities(v, `${loc}[${i}]`));
    else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) checkAmenities(v, `${loc}.${k}`);
    }
  };
  checkAmenities(propList, 'properties');
  assert.deepEqual(badAmenities, [], `data/properties.json still lists hot tub: ${badAmenities.join(', ')}`);
});

test('Guests never see a preview label, and no page shows a scroll bar track', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const rel of ['account.html', 'assets/account.js', 'assets/account.css']) {
    assert.ok(!/preview-pill|Preview Mode/i.test(read(rel)), `${rel} must not carry the preview label`);
  }
  const css = read('v5-preview/assets/v5.css');
  assert.ok(/\*\s*\{\s*scrollbar-width:\s*none;/.test(css), 'v5.css must hide the scroll bar in every scrolling area');
  assert.ok(/\*::-webkit-scrollbar\s*\{\s*display:\s*none;/.test(css), 'v5.css must hide the scroll bar in Safari and older Chrome');
});

test('Account page: settings live on the page, every home has a book link, and nothing opens a duplicate My Stays', () => {
  const acctJs = fs.readFileSync(path.join(ROOT, 'assets/account.js'), 'utf8');
  const ogJs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/og-account.js'), 'utf8');
  for (const id of ['id="stays"', 'id="profile"', 'id="cards"', 'id="rewards"', 'id="refer"']) assert.ok(acctJs.includes(id), id);
  assert.ok(!/data-og-action="(profile|cards|stays)"|openPanelModal/.test(ogJs), 'the account button must not hold its own copies of page sections');
  for (const [, href, photo] of acctJs.matchAll(/href: '\/([^'#]+)#availability', photo: '\/([^']+)'/g)) {
    assert.ok(fs.readFileSync(path.join(ROOT, href), 'utf8').includes('id="availability"'), href);
    assert.ok(fs.existsSync(path.join(ROOT, photo)), photo);
  }
  assert.equal([...acctJs.matchAll(/#availability', photo:/g)].length, 3);
});

test('Account page: Verify Photo ID speaks the same field names as didit-create-session', () => {
  const acctJs = fs.readFileSync(path.join(ROOT, 'assets/account.js'), 'utf8');
  const didit = fs.readFileSync(path.join(ROOT, 'supabase/functions/didit-create-session/index.ts'), 'utf8');
  for (const field of ['guestEmail', 'guestName', 'oilgateUserId', 'returnUrl']) {
    assert.ok(acctJs.includes(`${field}:`) && didit.includes(`body.${field}`), field);
  }
  for (const field of ['verificationUrl', 'alreadyVerified']) assert.ok(acctJs.includes(`out.${field}`) && didit.includes(field), field);
  assert.ok(!/guest_email:|didit_url;|out\.didit_url/.test(acctJs), 'the old names never opened the check');
});

test('31. Editable guest pages and Pepper drawer omit .label eyebrows, inline .glass-card border-top strips, and .pepper-head-sub subtext', () => {
  const propertyPages = [
    'unit-1-at-oilgate-at-oakdale.html',
    'unit-2-at-oilgate-at-oakdale.html',
    'oilgate-at-parkgate.html',
  ];
  const editablePages = [...propertyPages, '404.html'];

  const labelEyebrowRe = /<p\b[^>]*\bclass="(?:[^"]*\s)?label(?:\s[^"]*)?"[^>]*>/i;
  for (const rel of editablePages) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      labelEyebrowRe.test(html),
      false,
      `${rel} must have zero <p class="label"> eyebrows`
    );
  }

  for (const rel of propertyPages) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const cardTags = html.match(/<div\b[^>]*\bclass="[^"]*\bglass-card\b[^"]*"[^>]*>/gi) || [];
    assert.ok(cardTags.length >= 3, `${rel} must render .glass-card containers`);
    for (const tag of cardTags) {
      assert.equal(
        /\bborder-top\s*:/i.test(tag),
        false,
        `${rel} must not use inline border-top on .glass-card: ${tag}`
      );
    }
    const padded = cardTags.filter((tag) => /style="padding:clamp\(22px,3\.2vw,38px\)"/i.test(tag));
    assert.equal(padded.length, 3, `${rel} must keep padding:clamp(22px,3.2vw,38px) on all 3 padded .glass-card sections`);
  }

  const pepperJs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  const pepperCss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');
  assert.equal(pepperJs.includes('pepper-head-sub'), false, 'v5-preview/assets/pepper.js must not render .pepper-head-sub');
  assert.equal(pepperCss.includes('.pepper-head-sub'), false, 'v5-preview/assets/pepper.css must not define .pepper-head-sub rules');
});
