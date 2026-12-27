import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SAFE,
  answer,
  buildStayReply,
  parseStayIntent,
  resolveInitialPropertyId,
  safeReply,
  seedPendingStayWithProperty,
} from '../v5-preview/assets/pepper-core.js';
import { matchProtectedPath } from '../.github/scripts/stitch-loop-path-guard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const knowledge = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper-knowledge.json'), 'utf8')
);

test('Stage 1 files stay strictly within editable Stitch Loop boundaries', () => {
  const stage1Files = [
    'v5-preview/assets/pepper.js',
    'v5-preview/assets/pepper-core.js',
    'tests/pepper-context-safety.test.mjs',
  ];
  for (const rel of stage1Files) {
    const res = matchProtectedPath(rel);
    assert.equal(res.protected, false, `${rel} must remain editable (matched: ${res.rules.join(', ')})`);
  }
});

test('resolveInitialPropertyId resolves homepage to "all" and listing pages to their concrete property ID', () => {
  assert.equal(resolveInitialPropertyId('', '/', knowledge.properties), 'all');
  assert.equal(resolveInitialPropertyId('', '/index.html', knowledge.properties), 'all');
  assert.equal(resolveInitialPropertyId(null, '/404.html', knowledge.properties), 'all');
  assert.equal(resolveInitialPropertyId('unknown', '/', knowledge.properties), 'all');

  assert.equal(resolveInitialPropertyId('603326', '/unit-1-at-oilgate-at-oakdale.html', knowledge.properties), '603326');
  assert.equal(resolveInitialPropertyId('603323', '/unit-2-at-oilgate-at-oakdale.html', knowledge.properties), '603323');
  assert.equal(resolveInitialPropertyId('728474', '/oilgate-at-parkgate.html', knowledge.properties), '728474');

  assert.equal(resolveInitialPropertyId('', '/unit-2-at-oilgate-at-oakdale.html', knowledge.properties), '603323');
  assert.equal(resolveInitialPropertyId('', '/oilgate-at-parkgate.html', knowledge.properties), '728474');
  assert.equal(resolveInitialPropertyId('', '/unit-1-at-oilgate-at-oakdale.html', knowledge.properties), '603326');
});

test('seedPendingStayWithProperty preserves Unit 2 and Parkgate context without defaulting homepage to Unit 1', () => {
  const now = new Date(2026, 11, 15, 10, 0, 0);
  const pricing = {
    directAvg: '115.41',
    byProperty: { '603326': 112.76, '603323': 116.74, '728474': 116.74 },
    allowedAmounts: ['$112.76', '$116.74', '$115.41'],
  };

  // Unit 2 listing page: guest asks for dates without repeating property name
  const unit2Seed = seedPendingStayWithProperty(null, '603323');
  const unit2Parsed = parseStayIntent('next Friday for 2 nights', unit2Seed, now);
  assert.equal(unit2Parsed.matched, true);
  assert.equal(unit2Parsed.stay.unitId, '603323');
  assert.equal(unit2Parsed.stay.unitSlug, 'unit-2-at-oilgate-at-oakdale');
  const unit2Reply = buildStayReply(unit2Parsed.stay, pricing);
  assert.ok(unit2Reply.cta.href.includes('unit=unit-2-at-oilgate-at-oakdale'));
  assert.match(unit2Reply.text, /Oakdale Unit 2/);

  // Parkgate listing page: guest asks for dates without repeating property name
  const parkgateSeed = seedPendingStayWithProperty(null, '728474');
  const parkgateParsed = parseStayIntent('next Friday for 2 nights', parkgateSeed, now);
  assert.equal(parkgateParsed.matched, true);
  assert.equal(parkgateParsed.stay.unitId, '728474');
  assert.equal(parkgateParsed.stay.unitSlug, 'oilgate-at-parkgate');
  const parkgateReply = buildStayReply(parkgateParsed.stay, pricing);
  assert.ok(parkgateReply.cta.href.includes('unit=oilgate-at-parkgate'));
  assert.match(parkgateReply.text, /Parkgate/);

  // Duration-only turn on Unit 2 preserves active unit after post-match seeding
  const durationOnly = parseStayIntent('3 nights', unit2Seed, now);
  assert.equal(durationOnly.matched, true);
  const preserved = seedPendingStayWithProperty(durationOnly.stay, durationOnly.stay?.unitId || '603323');
  assert.equal(preserved.unitId, '603323');
  assert.equal(preserved.unitSlug, 'unit-2-at-oilgate-at-oakdale');

  // Homepage ("all"): guest asks for dates without specifying a unit -> stays null (never 603326)
  const homeSeed = seedPendingStayWithProperty(null, 'all');
  assert.equal(homeSeed, null);
  const homeParsed = parseStayIntent('next Friday for 2 nights', homeSeed, now);
  assert.equal(homeParsed.matched, true);
  assert.equal(homeParsed.stay.unitId, null);
  assert.equal(homeParsed.stay.unitSlug, null);
});

test('safeReply validates both bare numeric strings and $-prefixed tokens while blocking unapproved amounts', () => {
  const sample = 'Direct stays average $115.41/night with no cleaning fees, ever.';
  assert.equal(safeReply(sample, ['$115.41']), sample);
  assert.equal(safeReply(sample, ['115.41']), sample);
  assert.equal(safeReply('Direct stays average $ 115.41/night.', ['115.41']), 'Direct stays average $ 115.41/night.');
  assert.equal(safeReply('Deposit is $1,000 for monthly stays.', ['$1,000']), 'Deposit is $1,000 for monthly stays.');
  assert.equal(safeReply('Deposit is $1,000 for monthly stays.', ['1,000']), 'Deposit is $1,000 for monthly stays.');

  assert.equal(safeReply('Special rate $99.00/night.', ['$115.41']), SAFE);
  assert.equal(safeReply('Special rate $99.00/night.', []), SAFE);
  assert.equal(safeReply('Special rate $99.00/night.', ['']), SAFE);
});

test('availability fallback quotes 6-guest max for all three homes and passes safeReply with live pricing', () => {
  const liveBare = { directAvg: '115.41', allowedAmounts: ['112.76', '116.74', '115.41'] };
  const livePrefixed = { directAvg: '115.41', allowedAmounts: ['$112.76', '$116.74', '$115.41'] };

  for (const live of [liveBare, livePrefixed]) {
    const reply = answer(knowledge, 'all', 'availability', live, 'Do you have anything next Friday?');
    assert.notEqual(reply, SAFE, 'Live pricing availability reply must not be blocked by safeReply');
    assert.match(reply, /Oakdale Unit 1 \(up to 6 guests\)/);
    assert.match(reply, /Oakdale Unit 2 \(up to 6 guests\)/);
    assert.match(reply, /Parkgate \(up to 6 guests\)/);
    assert.doesNotMatch(reply, /up to 7 guests|up to 5 guests/i);
    assert.match(reply, /\$115\.41\/night/);
  }
});

test('pepper.js prefixes $ in allowedAmounts, defaults homepage to "all", and seeds pendingStay', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(pjs.includes('allowed.push(`$${pAvg.toFixed(2)}`)'), 'pepper.js must prefix $ for property averages');
  assert.ok(pjs.includes('allowed.push(`$${formatted}`)'), 'pepper.js must prefix $ for overall direct average');
  assert.ok(pjs.includes('nightlyPrices?.[0]?.baseRate'), 'pepper.js must read nightlyPrices[0].baseRate from data/prices.json');
  assert.ok(pjs.includes('baseByProperty'), 'pepper.js must populate baseByProperty in livePricing');
  assert.ok(pjs.includes('resolveInitialPropertyId('), 'pepper.js must delegate initial property detection to resolveInitialPropertyId');
  assert.ok(pjs.includes("const propId = currentPropertyId || 'all';"), 'pepper.js must default propId to "all" instead of "603326"');
  assert.ok(pjs.includes('seedPendingStayWithProperty(pendingStay, currentPropertyId)'), 'pepper.js must seed pendingStay with currentPropertyId before parseStayIntent');
});

function loadLivePricingFromDisk() {
  const pd = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/prices.json'), 'utf8'));
  const byProperty = {};
  const baseByProperty = {};
  const allowed = [];
  for (const [id, prop] of Object.entries(pd.properties)) {
    const pAvg = prop?.channels?.direct?.averageNightly;
    if (typeof pAvg === 'number') {
      byProperty[id] = pAvg;
      allowed.push(`$${pAvg.toFixed(2)}`);
    }
    const pBase = prop?.channels?.direct?.nightlyPrices?.[0]?.baseRate;
    if (typeof pBase === 'number') {
      baseByProperty[id] = pBase;
      allowed.push(`$${pBase.toFixed(2)}`);
    }
  }
  const baseVals = Object.values(baseByProperty);
  const baseAvg = (baseVals.reduce((s, v) => s + v, 0) / baseVals.length).toFixed(2);
  const directAvg = pd.averages.direct.averageNightly.toFixed(2);
  allowed.push(`$${baseAvg}`, `$${directAvg}`);
  return { directAvg, baseAvg, byProperty, baseByProperty, allowedAmounts: [...new Set(allowed)] };
}

test('parseStayIntent accurately parses 1 to 90 night durations, 1 to 12 week durations, and ISO/month/slash ranges up to 90 nights', () => {
  const now = new Date(2026, 11, 27, 10, 0, 0); // Sun Dec 27, 2026
  const pricing = loadLivePricingFromDisk();

  // 45-night stay starting Jan 10
  const n45 = parseStayIntent('45 nights starting Jan 10 at Unit 1', null, now);
  assert.equal(n45.matched, true);
  assert.equal(n45.exceedsMaxNights, undefined);
  assert.equal(n45.stay.checkin, '2027-01-10');
  assert.equal(n45.stay.checkout, '2027-02-24');
  assert.equal(n45.stay.nights, 45);
  assert.equal(n45.stay.unitId, '603326');
  const r45 = buildStayReply(n45.stay, pricing);
  assert.ok(r45.cta.href.includes('checkin=2027-01-10&checkout=2027-02-24'));
  assert.notEqual(safeReply(r45.text, r45.allowedAmounts), SAFE);

  // Hyphenated 45-night stay and 6-week stay
  const h45 = parseStayIntent('Looking for a 45-night stay starting Jan 10', null, now);
  assert.equal(h45.matched, true);
  assert.equal(h45.stay.nights, 45);
  assert.equal(h45.stay.checkout, '2027-02-24');

  const w6 = parseStayIntent('6-week stay starting Jan 10', null, now);
  assert.equal(w6.matched, true);
  assert.equal(w6.stay.nights, 42);
  assert.equal(w6.stay.checkout, '2027-02-21');

  // 12 weeks (84 nights) and 90 nights boundary
  const w12 = parseStayIntent('12 weeks starting Jan 10', null, now);
  assert.equal(w12.matched, true);
  assert.equal(w12.stay.nights, 84);
  assert.equal(w12.stay.checkout, '2027-04-04');

  const n90 = parseStayIntent('90 nights starting Jan 10', null, now);
  assert.equal(n90.matched, true);
  assert.equal(n90.stay.nights, 90);
  assert.equal(n90.stay.checkout, '2027-04-10');

  // Month-name range: Jan 10 to Mar 15 (64 nights)
  const monRange = parseStayIntent('Jan 10 to Mar 15 at Parkgate', null, now);
  assert.equal(monRange.matched, true);
  assert.equal(monRange.stay.checkin, '2027-01-10');
  assert.equal(monRange.stay.checkout, '2027-03-15');
  assert.equal(monRange.stay.nights, 64);

  // ISO range: 2027-01-10 to 2027-04-10 (90 nights)
  const isoRange = parseStayIntent('2027-01-10 to 2027-04-10', null, now);
  assert.equal(isoRange.matched, true);
  assert.equal(isoRange.stay.checkin, '2027-01-10');
  assert.equal(isoRange.stay.checkout, '2027-04-10');
  assert.equal(isoRange.stay.nights, 90);

  // Slash range: 1/10 to 3/15 (64 nights) and explicit years 12/28/2026 to 03/28/2027 (90 nights)
  const slashRange = parseStayIntent('1/10 to 3/15', null, now);
  assert.equal(slashRange.matched, true);
  assert.equal(slashRange.stay.checkin, '2027-01-10');
  assert.equal(slashRange.stay.checkout, '2027-03-15');
  assert.equal(slashRange.stay.nights, 64);

  const slashYearRange = parseStayIntent('12/28/2026 to 03/28/2027', null, now);
  assert.equal(slashYearRange.matched, true);
  assert.equal(slashYearRange.stay.checkin, '2026-12-28');
  assert.equal(slashYearRange.stay.checkout, '2027-03-28');
  assert.equal(slashYearRange.stay.nights, 90);
});

test('parseStayIntent and buildStayReply return 90-night max notice and host contact for >90 nights instead of 1-night links', () => {
  const now = new Date(2026, 11, 27, 10, 0, 0);
  const pricing = loadLivePricingFromDisk();

  const overCases = [
    { msg: '100 nights starting Jan 10 at Unit 1', expectedNights: 100 },
    { msg: 'Can I book a 100-night stay?', expectedNights: 100 },
    { msg: 'I need a 4-month stay at Parkgate', expectedNights: 120 },
    { msg: '91 nights starting Jan 10', expectedNights: 91 },
    { msg: '13 weeks starting Jan 10', expectedNights: 91 },
    { msg: '2027-01-10 to 2027-05-01', expectedNights: 111 },
    { msg: 'Jan 10 to May 1', expectedNights: 111 },
    { msg: '1/10 to 5/1', expectedNights: 111 },
    { msg: '12/28/2026 to 04/01/2027', expectedNights: 94 },
  ];

  for (const { msg, expectedNights } of overCases) {
    const parsed = parseStayIntent(msg, null, now);
    assert.equal(parsed.matched, true, `Expected match for: ${msg}`);
    assert.equal(parsed.exceedsMaxNights, true, `Expected exceedsMaxNights for: ${msg}`);
    assert.equal(parsed.stay.nights, expectedNights, `Expected ${expectedNights} nights for: ${msg}`);

    const reply = buildStayReply(parsed.stay, pricing);
    assert.match(reply.text, /90 nights/i, `Reply must state 90-night limit for: ${msg}`);
    assert.match(reply.text, /host|oilgaterealty@gmail\.com/i, `Reply must offer host contact for: ${msg}`);
    assert.ok(!reply.cta.href.includes('checkin='), `Over-90-night CTA must never generate a Reserve link for: ${msg}`);
    assert.ok(reply.cta.href.startsWith('mailto:oilgaterealty@gmail.com'), `Over-90-night CTA must use host mailto fallback for: ${msg}`);
    assert.equal(reply.cta.action, 'host');
    assert.equal(safeReply(reply.text, reply.allowedAmounts), reply.text, `safeReply must preserve over-90-night reply for: ${msg}`);
  }
});

test('buildStayReply computes accurate short (1-6n), weekly (7-27n), and monthly (28-90n) quotes across all three homes and passes safeReply', () => {
  const pricing = loadLivePricingFromDisk();

  // Short 3-night stays: baseRate before tax + 12.25% estimated tax
  const shortExpectations = [
    { unitId: '603326', slug: 'unit-1-at-oilgate-at-oakdale', rate: '$125.00', subtotal: '$375.00', tax: '$45.94', total: '$420.94' },
    { unitId: '603323', slug: 'unit-2-at-oilgate-at-oakdale', rate: '$130.00', subtotal: '$390.00', tax: '$47.78', total: '$437.78' },
    { unitId: '728474', slug: 'oilgate-at-parkgate', rate: '$130.00', subtotal: '$390.00', tax: '$47.78', total: '$437.78' },
  ];

  for (const exp of shortExpectations) {
    const stay = {
      checkin: '2027-01-10',
      checkout: '2027-01-13',
      nights: 3,
      guests: 2,
      unitId: exp.unitId,
      unitSlug: exp.slug,
      explicitDuration: true,
    };
    const reply = buildStayReply(stay, pricing);
    assert.ok(reply.text.includes(`${exp.rate}/night`), `Expected ${exp.rate}/night for ${exp.unitId}: ${reply.text}`);
    assert.ok(reply.text.includes(`${exp.subtotal}`), `Expected ${exp.subtotal} subtotal for ${exp.unitId}: ${reply.text}`);
    assert.ok(reply.text.includes(exp.tax), `Expected ${exp.tax} tax for ${exp.unitId}: ${reply.text}`);
    assert.ok(reply.text.includes(exp.total), `Expected ${exp.total} total for ${exp.unitId}: ${reply.text}`);
    assert.match(reply.text, /12\.25%/);
    assert.match(reply.text, /before tax/i);
    assert.match(reply.text, /no cleaning fees, ever/i);
    assert.equal(safeReply(reply.text, reply.allowedAmounts), reply.text, `safeReply must preserve 3-night quote for ${exp.unitId}`);
  }

  // Weekly 10-night stays (7-27 nights): weekly-discounted tax-inclusive rate
  const weeklyExpectations = [
    { unitId: '603326', slug: 'unit-1-at-oilgate-at-oakdale', rate: '$112.76', total: '$1,127.60' },
    { unitId: '603323', slug: 'unit-2-at-oilgate-at-oakdale', rate: '$116.74', total: '$1,167.40' },
    { unitId: '728474', slug: 'oilgate-at-parkgate', rate: '$116.74', total: '$1,167.40' },
  ];

  for (const exp of weeklyExpectations) {
    const stay = {
      checkin: '2027-01-10',
      checkout: '2027-01-20',
      nights: 10,
      guests: 2,
      unitId: exp.unitId,
      unitSlug: exp.slug,
      explicitDuration: true,
    };
    const reply = buildStayReply(stay, pricing);
    assert.ok(reply.text.includes(`${exp.rate}/night`), `Expected weekly rate ${exp.rate} for ${exp.unitId}: ${reply.text}`);
    assert.ok(reply.text.includes(exp.total), `Expected weekly total ${exp.total} for ${exp.unitId}: ${reply.text}`);
    assert.match(reply.text, /weekly-discounted/i);
    assert.match(reply.text, /12\.25% lodging tax.*included/i);
    assert.doesNotMatch(reply.text, /before tax/i);
    assert.equal(safeReply(reply.text, reply.allowedAmounts), reply.text, `safeReply must preserve weekly quote for ${exp.unitId}`);
  }

  // Monthly 28-90 night stays: note monthly discounts apply at live checkout
  for (const nights of [28, 45, 90]) {
    const stay = {
      checkin: '2027-01-10',
      checkout: nights === 28 ? '2027-02-07' : nights === 45 ? '2027-02-24' : '2027-04-10',
      nights,
      guests: 2,
      unitId: '603326',
      unitSlug: 'unit-1-at-oilgate-at-oakdale',
      explicitDuration: true,
    };
    const reply = buildStayReply(stay, pricing);
    assert.match(reply.text, /monthly discounts apply at live checkout/i);
    assert.match(reply.text, /final monthly rate calculates at live checkout/i);
    assert.match(reply.text, /12\.25%/);
    assert.match(reply.text, /no cleaning fees, ever/i);
    assert.ok(reply.cta.href.includes(`checkin=${stay.checkin}&checkout=${stay.checkout}`));
    assert.equal(safeReply(reply.text, reply.allowedAmounts), reply.text, `safeReply must preserve ${nights}-night monthly quote`);
  }
});
