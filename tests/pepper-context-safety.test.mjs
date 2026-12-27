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
    assert.match(reply, /exact price shows at Reserve/i);
    assert.doesNotMatch(reply, /\$115\.41/);
  }
});

test('pepper.js disables stale data/prices.json pricing, defaults homepage to "all", and seeds pendingStay', () => {
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  assert.ok(pjs.includes('const livePricing = null;'), 'pepper.js must keep livePricing = null (no stale data/prices.json quotes)');
  assert.ok(!pjs.includes('data/prices.json'), 'pepper.js must not fetch stale data/prices.json');
  assert.ok(pjs.includes('resolveInitialPropertyId('), 'pepper.js must delegate initial property detection to resolveInitialPropertyId');
  assert.ok(pjs.includes("const propId = currentPropertyId || 'all';"), 'pepper.js must default propId to "all" instead of "603326"');
  assert.ok(pjs.includes('seedPendingStayWithProperty(pendingStay, currentPropertyId)'), 'pepper.js must seed pendingStay with currentPropertyId before parseStayIntent');
});
