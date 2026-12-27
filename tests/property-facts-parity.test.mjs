import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function decodeHtmlEntities(str) {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&middot;/g, '·')
    .replace(/&rsquo;/g, '’')
    .replace(/&lsquo;/g, '‘')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSection(html, sectionId, file) {
  const re = new RegExp(`<section\\b[^>]*id="${sectionId}"[^>]*>[\\s\\S]*?<\\/section>`, 'i');
  const match = html.match(re);
  assert.ok(match, `${file}: missing <section id="${sectionId}">`);
  return match[0];
}

function parseAmenityGroups(html, file) {
  const sec = extractSection(html, 'amenities', file);
  const groups = new Map();
  for (const m of sec.matchAll(/<div class="amenity-group"><h3>([^<]+)<\/h3><ul>([\s\S]*?)<\/ul><\/div>/g)) {
    const groupName = decodeHtmlEntities(m[1]);
    const items = [...m[2].matchAll(/<li>([\s\S]*?)<\/li>/g)].map(item => decodeHtmlEntities(item[1]));
    groups.set(groupName, items);
  }
  assert.ok(groups.size > 0, `${file} (#amenities): expected at least one .amenity-group`);
  return groups;
}

function parseNumberedRulesFromJson(houseRulesText, propId) {
  assert.equal(typeof houseRulesText, 'string', `data/properties.json properties.${propId}.houseRules must be a string`);
  const chunks = houseRulesText
    .split(/\n\s*\n+/)
    .map(s => s.trim())
    .filter(Boolean);
  return chunks.map((chunk, idx) => {
    const match = chunk.match(/^(\d+)\.\s+([\s\S]+)$/);
    assert.ok(match, `data/properties.json properties.${propId}.houseRules entry #${idx + 1} must be numbered`);
    assert.equal(
      Number(match[1]),
      idx + 1,
      `data/properties.json properties.${propId}.houseRules numbering mismatch at entry #${idx + 1}`
    );
    return match[2].replace(/\s+/g, ' ').trim();
  });
}

function parseHouseRulesFromHtml(html, file) {
  const sec = extractSection(html, 'house-rules', file);
  const olMatch = sec.match(/<ol class="rules-bullets">([\s\S]*?)<\/ol>/);
  assert.ok(olMatch, `${file} (#house-rules): missing <ol class="rules-bullets">`);
  return [...olMatch[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map(m => decodeHtmlEntities(m[1]));
}

function assertThreeTierDepositDisclosure(rawText, label) {
  const text = decodeHtmlEntities(rawText);
  assert.match(text, /\$100\b/, `${label}: missing $100 short-stay security deposit tier`);
  assert.match(text, /\$500\b/, `${label}: missing $500 mid-stay security deposit tier`);
  assert.match(text, /\$1,000\b/, `${label}: missing $1,000 monthly-stay security deposit tier`);
  assert.match(text, /1[–-]6\s*nights/i, `${label}: missing 1-6 nights deposit tier label`);
  assert.match(text, /7[–-]27\s*nights/i, `${label}: missing 7-27 nights deposit tier label`);
  assert.match(text, /28\+\s*nights/i, `${label}: missing 28+ nights deposit tier label`);
}

const propertiesData = readJson('data/properties.json');
const pepperKnowledge = readJson('v5-preview/assets/pepper-knowledge.json');
const propertiesList = Object.values(propertiesData.properties);

test('1. Property HTML #amenities match data/properties.json and forbid Hot Tub everywhere', () => {
  const rawPropsJson = readText('data/properties.json');
  assert.doesNotMatch(
    rawPropsJson,
    /\bhot\s+tub\b/i,
    'data/properties.json must not list "Hot Tub" in any property field'
  );

  for (const prop of propertiesList) {
    const file = prop.page;
    const html = readText(file);
    assert.doesNotMatch(html, /\bhot\s+tub\b/i, `${file}: must not list "Hot Tub"`);

    const htmlGroups = parseAmenityGroups(html, file);
    const jsonNonEmptyGroups = Object.entries(prop.amenities).filter(([, items]) => Array.isArray(items) && items.length > 0);

    assert.deepEqual(
      [...htmlGroups.keys()].sort(),
      jsonNonEmptyGroups.map(([k]) => k).sort(),
      `${file} (#amenities): amenity group headings must match non-empty groups in data/properties.json (${prop.id})`
    );

    for (const [groupName, jsonItems] of jsonNonEmptyGroups) {
      const htmlItems = htmlGroups.get(groupName) || [];
      if (groupName === 'entertainment') {
        const htmlWithoutOwnerHighlight = htmlItems.filter(
          item => item !== 'Free cable TV including pay-per-view'
        );
        const jsonWithoutOwnerHighlight = jsonItems.filter(
          item => item !== 'Free cable TV including pay-per-view'
        );
        assert.deepEqual(
          htmlWithoutOwnerHighlight,
          jsonWithoutOwnerHighlight,
          `${file} (#amenities.${groupName}): rendered items drifted from data/properties.json (${prop.id})`
        );
      } else {
        assert.deepEqual(
          htmlItems,
          jsonItems,
          `${file} (#amenities.${groupName}): rendered items must match data/properties.json (${prop.id})`
        );
      }
    }
  }
});

test('2. Every numbered house rule in data/properties.json appears in the matching property HTML #house-rules list', () => {
  for (const prop of propertiesList) {
    const file = prop.page;
    const html = readText(file);
    const expectedRules = parseNumberedRulesFromJson(prop.houseRules, prop.id);
    const renderedRules = parseHouseRulesFromHtml(html, file);

    assert.equal(
      renderedRules.length,
      expectedRules.length,
      `${file} (#house-rules): expected ${expectedRules.length} rules from data/properties.json (${prop.id}), found ${renderedRules.length}`
    );

    for (let i = 0; i < expectedRules.length; i += 1) {
      assert.equal(
        renderedRules[i],
        expectedRules[i],
        `${file} (#house-rules rule #${i + 1}): text drifted from data/properties.json (${prop.id})`
      );
    }

    if (prop.id === '603326' || prop.id === '603323') {
      assert.match(
        renderedRules[3],
        /Quiet hours are between 10 pm and 10 am/i,
        `${file} (#house-rules rule #4): Oakdale quiet hours rule must be present`
      );
      assert.match(
        renderedRules[4],
        /basement laundry room is used by both units/i,
        `${file} (#house-rules rule #5): Oakdale shared basement laundry room rule must be present`
      );
    }
  }
});

test('3. Canonical 3-tier security deposit ($100 / $500 / $1,000) appears in all property pages, 404.html, data/properties.json, and Pepper knowledge', () => {
  for (const prop of propertiesList) {
    const file = prop.page;
    const html = readText(file);

    assertThreeTierDepositDisclosure(
      prop.policies?.['Security deposit'] || '',
      `data/properties.json properties.${prop.id}.policies["Security deposit"]`
    );
    assertThreeTierDepositDisclosure(
      extractSection(html, 'rental-terms', file),
      `${file} (#rental-terms)`
    );
    assertThreeTierDepositDisclosure(
      extractSection(html, 'policies', file),
      `${file} (#policies)`
    );
    assertThreeTierDepositDisclosure(
      extractSection(html, 'faq', file),
      `${file} (#faq)`
    );
  }

  const html404 = readText('404.html');
  assertThreeTierDepositDisclosure(
    extractSection(html404, 'rental-terms', '404.html'),
    '404.html (#rental-terms)'
  );

  const pepperDeposit = pepperKnowledge.common?.deposit || '';
  assertThreeTierDepositDisclosure(
    pepperDeposit,
    'v5-preview/assets/pepper-knowledge.json common.deposit'
  );
  assert.doesNotMatch(
    pepperDeposit,
    /USD\s*100|pre-authorization/i,
    'v5-preview/assets/pepper-knowledge.json common.deposit must not contain stale flat USD 100 pre-authorization copy'
  );
});

test('4. Payment Schedule matches across data/properties.json and property HTML #policies without contradictory "Remaining balance: Due later" copy', () => {
  const rawPropsJson = readText('data/properties.json');
  assert.doesNotMatch(
    rawPropsJson,
    /Remaining balance:\s*Due later/i,
    'data/properties.json must not contain contradictory "Remaining balance: Due later" copy'
  );

  for (const prop of propertiesList) {
    const file = prop.page;
    const html = readText(file);
    const policiesSec = extractSection(html, 'policies', file);

    assert.doesNotMatch(
      html,
      /Remaining balance:\s*Due later/i,
      `${file}: must not contain contradictory "Remaining balance: Due later" copy`
    );

    const paymentCardMatch = policiesSec.match(
      /<div class="policy-card"><h3>Payment Schedule<\/h3><p>([\s\S]*?)<\/p><\/div>/
    );
    assert.ok(paymentCardMatch, `${file} (#policies): missing Payment Schedule policy card`);

    const renderedPaymentSchedule = decodeHtmlEntities(paymentCardMatch[1]);
    const expectedPaymentSchedule = String(prop.policies?.['Payment Schedule'] || '').trim();
    assert.equal(
      renderedPaymentSchedule,
      expectedPaymentSchedule,
      `${file} (#policies Payment Schedule): text must match data/properties.json (${prop.id})`
    );
  }
});

test('5. Unverified Parkgate wheelchair accessibility claims and known copy typos do not reappear', () => {
  const parkgate = propertiesData.properties['728474'];
  assert.ok(parkgate, 'data/properties.json must contain Parkgate (728474)');

  const parkgateFactsText = JSON.stringify(parkgate.publicFacts || []);
  assert.doesNotMatch(
    parkgateFactsText,
    /\bwheelchair accessible\b/i,
    'data/properties.json properties.728474.publicFacts must not assert unverified "Wheelchair accessible"'
  );

  const accessibilityEntries = [
    ['properties.603326.accessibility', pepperKnowledge.properties?.['603326']?.accessibility || ''],
    ['properties.603323.accessibility', pepperKnowledge.properties?.['603323']?.accessibility || ''],
    ['properties.728474.accessibility', pepperKnowledge.properties?.['728474']?.accessibility || ''],
    ['allHomes.accessibility', pepperKnowledge.allHomes?.accessibility || ''],
  ];

  for (const [field, text] of accessibilityEntries) {
    assert.match(
      text,
      /oilgaterealty@gmail\.com/i,
      `v5-preview/assets/pepper-knowledge.json ${field}: must instruct guests to email oilgaterealty@gmail.com to confirm access needs`
    );
    assert.doesNotMatch(
      text,
      /parkgate[^.\n]*\b(?:is|listed as)\b[^.\n]*\bwheelchair accessible\b/i,
      `v5-preview/assets/pepper-knowledge.json ${field}: must not assert Parkgate is wheelchair accessible`
    );
  }

  assert.doesNotMatch(
    pepperKnowledge.properties?.['728474']?.accessibility || '',
    /\bwheelchair accessible\b/i,
    'v5-preview/assets/pepper-knowledge.json properties.728474.accessibility must not contain positive "wheelchair accessible" claim'
  );

  const rawPropsJson = readText('data/properties.json');
  const parkgateHtml = readText('oilgate-at-parkgate.html');

  assert.doesNotMatch(
    rawPropsJson,
    /Be respectful the space/i,
    'data/properties.json must fix "Be respectful the space" to "Be respectful of the space"'
  );
  assert.doesNotMatch(
    parkgateHtml,
    /Be respectful the space/i,
    'oilgate-at-parkgate.html must fix "Be respectful the space" to "Be respectful of the space"'
  );
  assert.match(
    parkgate.houseRules,
    /Be respectful of the space/i,
    'data/properties.json properties.728474.houseRules must contain "Be respectful of the space"'
  );
  assert.match(
    parkgateHtml,
    /Be respectful of the space/i,
    'oilgate-at-parkgate.html must contain "Be respectful of the space"'
  );

  assert.doesNotMatch(
    parkgate.description,
    /\bSwensons\b/,
    'data/properties.json properties.728474.description must spell "Swenson\'s" with an apostrophe'
  );
  assert.match(
    parkgate.description,
    /\bSwenson's\b/,
    'data/properties.json properties.728474.description must contain "Swenson\'s"'
  );
});
