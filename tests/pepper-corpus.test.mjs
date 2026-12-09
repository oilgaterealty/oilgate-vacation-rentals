// Back-test: every question in guest-questions.json must land on the expected topic.
// Add any question Pepper gets wrong to the corpus, then fix the matcher until this passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectIntentWithHistory, answer, SAFE } from '../v5-preview/assets/pepper-core.js';

const root = new URL('../', import.meta.url);
const corpus = JSON.parse(readFileSync(new URL('tests/guest-questions.json', root)));
const knowledge = JSON.parse(readFileSync(new URL('v5-preview/assets/pepper-knowledge.json', root)));

const misses = [];
for (const [topic, questions] of Object.entries(corpus.cases)) {
  for (const q of questions) {
    const intent = detectIntentWithHistory(q, []) || 'unknown';
    const ok = intent.split('+').includes(topic);
    if (!ok) misses.push(`${q}  ->  ${intent}  (expected ${topic})`);
    test(`[${topic}] ${q}`, () => {
      assert.ok(ok, `"${q}" matched ${intent}, expected ${topic}`);
      const reply = answer(knowledge, 'all', intent, null, q);
      assert.notEqual(reply, SAFE, 'reply was blocked by the safety filter');
      assert.ok(!knowledge.common.unknown.includes(reply), 'got an "I don\'t know" reply');
    });
  }
}
for (const q of corpus.unknown) {
  test(`[unknown] ${q}`, () => {
    assert.equal(detectIntentWithHistory(q, []), 'unknown');
  });
}
test('corpus score', () => {
  const total = Object.values(corpus.cases).flat().length;
  console.log(`Pepper corpus: ${total - misses.length}/${total} questions matched`);
  if (misses.length) console.log(misses.join('\n'));
});
