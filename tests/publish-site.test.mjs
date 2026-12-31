import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAllowListedPublicFile } from '../release-notes/stage-site.mjs';
import { ACCOUNT_ID, PROJECT, decidePublish, findDeployment, functionsToDeploy, isPaymentPage, judgeResponse } from '../scripts/publish-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const base = { head: 'new', liveCommit: 'old', publicChanges: ['styles.css'], functionChanges: [] };

test('publish: a changed public file goes live', () => {
  assert.equal(decidePublish(base).action, 'publish');
});

test('publish: a version that is live, undone, older or invisible to guests is left alone', () => {
  assert.equal(decidePublish({ ...base, liveCommit: 'new' }).action, 'skip');
  assert.equal(decidePublish({ ...base, liveIsNewer: true }).action, 'skip');
  assert.equal(decidePublish({ ...base, publicChanges: [] }).action, 'skip');
});

test('publish: after an undo, only a full revert or a person brings publishing back', () => {
  const undone = { ...base, undoneChanges: ['index.html'] };
  const held = decidePublish(undone);
  assert.equal(held.action, 'hold');
  assert.match(held.reason, /index\.html.*Run workflow/s);
  assert.equal(decidePublish({ ...undone, resume: true }).action, 'publish');
  assert.equal(decidePublish({ ...base, undoneChanges: [] }).action, 'publish');
  // Saying "main is fine" never skips the payment hold.
  assert.equal(decidePublish({ ...undone, resume: true, publicChanges: ['deposit.html'], functionChanges: ['supabase/functions/x/index.ts'] }).action, 'hold');
});

test('publish: payment pages wait for payment functions, other pages do not', () => {
  const functionChanges = ['supabase/functions/create-payment-intent/index.ts'];
  const held = decidePublish({ ...base, publicChanges: ['direct/checkout.html'], functionChanges });
  assert.equal(held.action, 'hold');
  assert.match(held.reason, /functions-live\.txt/);
  assert.equal(decidePublish({ ...base, functionChanges }).action, 'publish');
  assert.equal(decidePublish({ ...base, publicChanges: ['direct/checkout.html'] }).action, 'publish');
  for (const f of ['payments/payments-core.js', 'direct/checkout.html', 'deposit.html', 'deposit.js', 'deposit.css', 'account.html']) assert.ok(isPaymentPage(f), f);
  for (const f of ['index.html', 'v5-preview/assets/pepper.js']) assert.ok(!isPaymentPage(f), f);
  // Anything public that calls a function has to be on the guarded list.
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter((f) => /\.(js|html)$/.test(f) && isAllowListedPublicFile(f));
  const callers = files.filter((f) => read(f).includes('functions/v1'));
  assert.ok(callers.length >= 3);
  for (const f of callers) assert.ok(isPaymentPage(f), `${f} calls a payment function but is not guarded`);
});

test('functions: a shared file names every function that uses it', () => {
  const sources = {
    'supabase/functions/_shared/a.ts': '',
    'supabase/functions/_shared/b.ts': "import { x } from './a.ts';",
    'supabase/functions/one/index.ts': "import { y } from '../_shared/b.ts';",
    'supabase/functions/two/index.ts': '',
  };
  assert.deepEqual(functionsToDeploy(['supabase/functions/_shared/a.ts'], sources), ['one']);
  assert.deepEqual(functionsToDeploy(['supabase/functions/two/index.ts'], sources), ['two']);
  assert.deepEqual(functionsToDeploy(['README.md'], sources), []);
});

test('publish: only a page we really saw go wrong counts as wrong', () => {
  const body = Buffer.from('a');
  assert.equal(judgeResponse({ status: 200, body, expected: Buffer.from('a') }), 'ok');
  assert.equal(judgeResponse({ status: 200, body, expected: null }), 'ok');
  assert.equal(judgeResponse({ status: 200, body, expected: Buffer.from('b') }), 'wrong');
  assert.equal(judgeResponse({ status: 404, body, expected: null }), 'wrong');
  assert.equal(judgeResponse({ status: 503, body, expected: null }), 'wrong');
  assert.equal(judgeResponse({ status: 403, body, expected: null }), 'wrong');
  assert.equal(judgeResponse({ status: 403, mitigated: 'challenge', body, expected: null }), 'unknown');
  assert.equal(judgeResponse({ status: 429, body, expected: null }), 'unknown');
  assert.equal(judgeResponse({ status: 503, mitigated: 'challenge', body, expected: null }), 'unknown');
});

test('undo: finds one exact deployment and refuses anything else', () => {
  const list = [
    { id: '40311612-aaaa-4bbb-8ccc-000000000001', short_id: '40311612' },
    { id: '5a581570-aaaa-4bbb-8ccc-000000000002', short_id: '5a581570' },
  ];
  assert.equal(findDeployment(list, ' 40311612 ').id, list[0].id);
  assert.equal(findDeployment(list, list[1].id).short_id, '5a581570');
  for (const bad of ['', 'latest', '4031', '../x', 'ffffffff']) assert.throws(() => findDeployment(list, bad));
});

test('publish: only the Oilgate Realty project, and the functions-live commit is in main', () => {
  assert.equal(ACCOUNT_ID, 'd89433a4f23085ae180ad50e3ad20812');
  assert.equal(PROJECT, 'oilgate-vacation-rentals');
  const live = read('release-notes/functions-live.txt').trim();
  assert.match(live, /^[0-9a-f]{40}$/);
  execFileSync('git', ['merge-base', '--is-ancestor', live, 'HEAD'], { cwd: ROOT });
});

test('workflow: tests gate publishing, and only main can reach the key', () => {
  const wf = read('.github/workflows/publish-site.yml');
  assert.match(wf, /push:\s+branches: \[main\]/);
  assert.match(wf, /needs: \[security, tests\]/);
  assert.match(wf, /needs\.security\.result == 'success' && needs\.tests\.result == 'success'/);
  assert.match(wf, /github\.ref == 'refs\/heads\/main'/);
  assert.match(wf, /name: live-site/);
  assert.match(wf, /cancel-in-progress: false/);
  assert.ok(!/pull_request/.test(wf), 'pull requests must never reach the publishing key');
  assert.ok(!/run:.*\$\{\{/.test(wf), 'inputs must reach scripts through env, never inline');
  for (const file of ['oilgate-security-gate.yml', 'payments-tests.yml']) {
    const text = read(`.github/workflows/${file}`);
    assert.match(text, /workflow_call:/);
    assert.match(text, /pull_request:/);
  }
});
