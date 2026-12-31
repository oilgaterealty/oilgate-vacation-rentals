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

test('6. Unit 2 beds (2 queen in Penthouse Suite & Angel Room + 1 double), zero piano claims, and driveway parking stay aligned across HTML, JSON, and Pepper', () => {
  const u2Html = readText('unit-2-at-oilgate-at-oakdale.html');
  const u2Json = propertiesData.properties['603323'];
  const u2Pepper = pepperKnowledge.properties?.['603323'];
  assert.ok(u2Json, 'data/properties.json must contain Unit 2 (603323)');
  assert.ok(u2Pepper, 'pepper-knowledge.json must contain Unit 2 (603323)');

  // Unit 2 beds: 2 queen (Penthouse Suite and Angel Room) + 1 double
  assert.deepEqual(u2Json.bedTypes, ['2 Queen bed', '1 Double bed']);
  assert.deepEqual(u2Json.amenities.sleeping, ['Bed linen', '2 Queen bed', '1 Double bed']);
  assert.match(u2Html, /2\s+queen/i, 'Unit 2 HTML must list 2 queen beds');
  assert.match(u2Html, /1\s+double/i, 'Unit 2 HTML must list 1 double bed');
  assert.match(u2Html, /Penthouse Suite/i, 'Unit 2 HTML must name the Penthouse Suite');
  assert.match(u2Html, /Angel Room/i, 'Unit 2 HTML must name the Angel Room');
  assert.doesNotMatch(u2Html, /2\s+double,\s*1\s+queen|2\s+Double\s+bed/i, 'Unit 2 HTML must not list stale 2 double, 1 queen');
  assert.match(u2Pepper.beds, /2\s+queen/i, 'Pepper Unit 2 beds must list 2 queen beds');
  assert.match(u2Pepper.beds, /Penthouse Suite/i, 'Pepper Unit 2 beds must name Penthouse Suite');
  assert.match(u2Pepper.beds, /Angel Room/i, 'Pepper Unit 2 beds must name Angel Room');
  assert.match(u2Pepper.beds, /1\s+double/i, 'Pepper Unit 2 beds must list 1 double bed');

  // Zero Unit 2 piano claims (Unit 1 has the upright piano)
  assert.ok(!u2Json.amenities.entertainment.includes('Piano'), 'Unit 2 JSON entertainment must not list Piano');
  assert.doesNotMatch(u2Html, /\bpiano\b/i, 'Unit 2 HTML must not mention a piano');
  assert.doesNotMatch(u2Json.description, /\bpiano\b/i, 'Unit 2 JSON description must not mention a piano');
  assert.match(u2Pepper.piano, /no piano|does not have a piano|only Unit 1/i, 'Pepper Unit 2 piano answer must clarify Unit 2 does not have a piano');

  // Unit 2 driveway parking (replacing street parking)
  assert.ok(u2Json.amenities.parking.includes('Driveway parking'), 'Unit 2 JSON parking must include Driveway parking');
  assert.doesNotMatch(JSON.stringify(u2Json.amenities.parking), /Parking[- ]on[- ]street/i, 'Unit 2 JSON parking must not list street parking');
  assert.doesNotMatch(u2Html, /Parking[- ]on[- ]street/i, 'Unit 2 HTML must not list Parking-on-street');
  assert.match(u2Html, /Driveway parking/i, 'Unit 2 HTML must list Driveway parking');
  assert.match(u2Pepper.parking, /driveway/i, 'Pepper Unit 2 parking must state driveway parking');
  assert.doesNotMatch(u2Pepper.parking, /street parking/i, 'Pepper Unit 2 parking must not claim street parking');
});

test('7. Outdoor security cameras are disclosed across all 3 property pages, 404.html, data/properties.json, and Pepper knowledge', () => {
  for (const prop of propertiesList) {
    const file = prop.page;
    const html = readText(file);
    assert.ok(
      (prop.amenities.miscellaneous || []).includes('Outdoor security cameras'),
      `data/properties.json properties.${prop.id}.amenities.miscellaneous must include "Outdoor security cameras"`
    );
    assert.match(html, /outdoor security camera/i, `${file}: must disclose outdoor security cameras`);
    assert.match(
      extractSection(html, 'rental-terms', file),
      /outdoor security camera/i,
      `${file} (#rental-terms): must disclose outdoor security cameras`
    );
    const pepperProp = pepperKnowledge.properties?.[prop.id];
    assert.match(pepperProp?.cameras || '', /outdoor security camera/i, `Pepper properties.${prop.id}.cameras must confirm outdoor security cameras`);
    assert.doesNotMatch(pepperProp?.cameras || '', /doesn['’]t mention/i, `Pepper properties.${prop.id}.cameras must not deny cameras`);
  }

  const html404 = readText('404.html');
  assert.match(extractSection(html404, 'rental-terms', '404.html'), /outdoor security camera/i, '404.html (#rental-terms) must disclose outdoor security cameras');
  assert.match(pepperKnowledge.allHomes?.cameras || '', /every home|all three|all 3/i, 'Pepper allHomes.cameras must confirm outdoor cameras at every home');
  assert.doesNotMatch(pepperKnowledge.allHomes?.cameras || '', /doesn['’]t mention/i, 'Pepper allHomes.cameras must not deny Oakdale cameras');
});

test('8. Lockbox key entry disclosures (Unit 2 required, Unit 1 optional, Parkgate smart lock) appear across property pages, 404.html, and Pepper', () => {
  const u1Html = readText('unit-1-at-oilgate-at-oakdale.html');
  const u2Html = readText('unit-2-at-oilgate-at-oakdale.html');
  const pgHtml = readText('oilgate-at-parkgate.html');
  const html404 = readText('404.html');

  for (const [file, html] of [
    ['unit-1-at-oilgate-at-oakdale.html', u1Html],
    ['unit-2-at-oilgate-at-oakdale.html', u2Html],
    ['oilgate-at-parkgate.html', pgHtml],
    ['404.html', html404],
  ]) {
    assert.doesNotMatch(html, /Keyless smart lock access at every home/i, `${file}: must not claim keyless smart lock access at every home`);
    assert.match(extractSection(html, 'rental-terms', file), /lockbox/i, `${file} (#rental-terms): must disclose lockbox key entry`);
  }

  assert.match(u2Html, /lockbox key/i, 'Unit 2 HTML must disclose required lockbox key after door code');
  assert.match(u1Html, /optional.*lockbox|lockbox.*optional/i, 'Unit 1 HTML must disclose optional lockbox key');

  const checkin = pepperKnowledge.common?.checkin || '';
  assert.doesNotMatch(checkin, /Entry is keyless at every home/i, 'Pepper common.checkin must not claim entry is keyless at every home');
  assert.match(checkin, /Unit 2[\s\S]*lockbox/i, 'Pepper common.checkin must disclose Unit 2 required lockbox key');
  assert.match(checkin, /Unit 1[\s\S]*optional[\s\S]*lockbox|Unit 1[\s\S]*lockbox[\s\S]*optional/i, 'Pepper common.checkin must disclose Unit 1 optional lockbox key');
});

test('9. Prominent shared basement laundry disclosures appear in Overview, Arrival card, Laundry tour, and Amenities on both Oakdale pages', () => {
  const oakdalePages = [
    ['unit-1-at-oilgate-at-oakdale.html', '603326', 'Unit 2'],
    ['unit-2-at-oilgate-at-oakdale.html', '603323', 'Unit 1'],
  ];

  for (const [file, propId, otherUnit] of oakdalePages) {
    const html = readText(file);
    const overview = extractSection(html, 'overview', file);
    const amenities = extractSection(html, 'amenities', file);
    const laundryTourMatch = html.match(/id="tour-laundry-area"[\s\S]*?<\/div>\s*<\/section>|id="tour-laundry-area"[\s\S]*?(?=<div class="tour-room"|<\/section>)/i);

    assert.match(overview, /basement laundry room[^.]*shared/i, `${file} (#overview): must prominently disclose shared basement laundry`);
    assert.match(overview, new RegExp(`shared with ${otherUnit}`, 'i'), `${file} (#overview): must note laundry is shared with ${otherUnit}`);
    assert.ok(laundryTourMatch, `${file}: missing #tour-laundry-area block`);
    assert.match(laundryTourMatch[0], /shared basement/i, `${file} (#tour-laundry-area): must disclose shared basement laundry`);
    assert.match(amenities, /Shared basement laundry room/i, `${file} (#amenities): must list Shared basement laundry room`);
    assert.ok(
      (propertiesData.properties[propId].amenities.laundry || []).some(item => /Shared basement laundry room/i.test(item)),
      `data/properties.json properties.${propId}.amenities.laundry must include Shared basement laundry room`
    );
  }
});

test('10. Parkgate discloses front entrance ramp and one-bedroom wheelchair limitation without claiming full wheelchair accessibility', () => {
  const pgHtml = readText('oilgate-at-parkgate.html');
  const pgJson = propertiesData.properties['728474'];
  const pgPepper = pepperKnowledge.properties?.['728474'];

  assert.doesNotMatch(pgHtml, /Accessible 24\/7/i, 'Parkgate HTML must not contain stale "Accessible 24/7"');
  assert.doesNotMatch(JSON.stringify(pgJson.amenities.miscellaneous || []), /Accessible 24\/7/i, 'Parkgate JSON amenities must not contain stale "Accessible 24/7"');
  assert.match(pgHtml, /ramp/i, 'Parkgate HTML must mention the front entrance ramp');
  assert.match(pgHtml, /one bedroom[\s\S]{0,40}wheelchair/i, 'Parkgate HTML must disclose that one bedroom cannot be reached by wheelchair');
  assert.match(JSON.stringify(pgJson), /ramp/i, 'Parkgate JSON must mention the front entrance ramp');
  assert.match(JSON.stringify(pgJson), /one bedroom[\s\S]{0,40}wheelchair/i, 'Parkgate JSON must disclose the one-bedroom wheelchair limitation');
  assert.match(pgPepper?.accessibility || '', /ramp/i, 'Pepper Parkgate accessibility must mention the front entrance ramp');
  assert.match(pgPepper?.accessibility || '', /one bedroom[\s\S]{0,40}wheelchair/i, 'Pepper Parkgate accessibility must disclose the one-bedroom wheelchair limitation');
});

test('11. All 7 properties.json deposit entries, property pages, 404.html, and Pepper state 7 to 10 days and refunded charge (not a hold)', () => {
  const assertDepositWording = (rawText, label) => {
    const text = decodeHtmlEntities(rawText);
    assert.match(text, /7\s+to\s+10\s+days/i, `${label}: must state "7 to 10 days"`);
    assert.match(text, /card\s+or\s+bank/i, `${label}: must mention "card or bank"`);
    assert.match(text, /charge\s+that\s+gets\s+refunded,\s*not\s+a\s+hold/i, `${label}: must state "charge that gets refunded, not a hold"`);
    assert.doesNotMatch(text, /5[–-]7\s*days/i, `${label}: must not contain stale "5-7 days"`);
    assert.doesNotMatch(text, /deposit[^.\n]*\breleased\b|\breleased\b[^.\n]*checkout inspection/i, `${label}: must not use stale "released" deposit wording`);
  };

  const jsonDepositEntries = [
    ['properties.603326.policies["Security deposit"]', propertiesData.properties['603326'].policies['Security deposit']],
    ['properties.603326.publicFacts[6].answer', propertiesData.properties['603326'].publicFacts[6].answer],
    ['properties.603323.policies["Security deposit"]', propertiesData.properties['603323'].policies['Security deposit']],
    ['properties.603323.publicFacts[6].answer', propertiesData.properties['603323'].publicFacts[6].answer],
    ['properties.728474.description', propertiesData.properties['728474'].description],
    ['properties.728474.policies["Security deposit"]', propertiesData.properties['728474'].policies['Security deposit']],
    ['properties.728474.publicFacts[6].answer', propertiesData.properties['728474'].publicFacts[6].answer],
  ];
  assert.equal(jsonDepositEntries.length, 7);
  for (const [label, text] of jsonDepositEntries) {
    assertDepositWording(text, `data/properties.json ${label}`);
  }

  for (const prop of propertiesList) {
    const file = prop.page;
    const html = readText(file);
    assertDepositWording(extractSection(html, 'rental-terms', file), `${file} (#rental-terms)`);
    assertDepositWording(extractSection(html, 'policies', file), `${file} (#policies)`);
    assertDepositWording(extractSection(html, 'faq', file), `${file} (#faq)`);
  }

  const html404 = readText('404.html');
  assertDepositWording(extractSection(html404, 'rental-terms', '404.html'), '404.html (#rental-terms)');
  assertDepositWording(pepperKnowledge.common?.deposit || '', 'v5-preview/assets/pepper-knowledge.json common.deposit');
});

test('12. Homepage index.html stays aligned with Unit 2 beds, per-home lockbox/smart-lock entry, outdoor cameras, and 7-10 day refunded-charge deposit copy', () => {
  const idxHtml = readText('index.html');
  assert.match(idxHtml, /id="home-opt-603323"[^>]*data-summary="[^"]*3 Beds \(2 queen, 1 double\)/i);
  assert.doesNotMatch(idxHtml, /id="home-opt-603323"[^>]*data-summary="[^"]*2 double, 1 queen/i);
  assert.doesNotMatch(idxHtml, /Keyless smart lock access at every home/i);
  assert.doesNotMatch(idxHtml, /keyless,\s*seamless,\s*ready/i);
  assert.match(idxHtml, /Unit 2 requires a lockbox key after the door code,\s*Unit 1 offers an optional lockbox key,\s*and Parkgate uses smart lock entry\./i);
  assert.match(idxHtml, /<dt>Security cameras<\/dt><dd>Outdoor security cameras are installed at every home \(none inside\)\.<\/dd>/i);
  const rulesMatch = idxHtml.match(/<dl class="rules-dl">[\s\S]*?<\/dl>/i);
  assert.ok(rulesMatch, 'index.html must contain rules-dl');
  assert.match(rulesMatch[0], /charge that gets refunded,\s*not a hold[\s\S]*7 to 10 days,\s*depending on your card or bank/i);
  const faqMatch = idxHtml.match(/<div class="faq">[\s\S]*?<\/div>/i);
  assert.ok(faqMatch, 'index.html must contain faq');
  assert.match(faqMatch[0], /charge that gets refunded,\s*not a hold[\s\S]*7 to 10 days,\s*depending on your card or bank/i);
});