#!/usr/bin/env node
// Publishes the public site to Cloudflare Pages, checks it, and undoes it.
// Runs the same way in GitHub Actions, on a PC, or from the GitLab copy when
// GitHub is unavailable. Needs git, Node 22+, npx and a Cloudflare key.
//
//   node scripts/publish-site.mjs publish
//   node scripts/publish-site.mjs undo <deployment id> (short or full)
//   node scripts/publish-site.mjs status
//   node scripts/publish-site.mjs functions   (payment functions in main that are not live yet)
//
// Env: CLOUDFLARE_API_TOKEN (Pages edit on the Oilgate Realty account only).

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAllowListedPublicFile } from '../release-notes/stage-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ACCOUNT_ID = 'd89433a4f23085ae180ad50e3ad20812'; // Oilgate Realty
export const PROJECT = 'oilgate-vacation-rentals';
export const LIVE_URL = 'https://vacationrentals.oilgaterealty.com';
const WRANGLER = 'wrangler@4.177.0';
const FUNCTIONS_LIVE_FILE = 'release-notes/functions-live.txt';
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/pages/projects/${PROJECT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Pages and scripts that talk to the payment and account functions. They must
// never go live ahead of a function change they depend on.
export const isPaymentPage = (file) =>
  /^(payments|direct)\//.test(file) ||
  /^(deposit|account)\.(html|js|css)$/.test(file) ||
  /(^|\/)(og-)?account\.js$/.test(file);

// Decides what a publish should do. Pure, so the tests can cover every case.
//   publicChanges    public files that differ between the live site and this commit
//   withdrawnChanges public files that an undo took off the site and that are still the same in this commit
export function decidePublish({ head, liveCommit, newestCommit = liveCommit, newestId = '', liveIsNewer = false, publicChanges, withdrawnChanges = [], functionChanges }) {
  if (head === liveCommit) return { action: 'skip', reason: 'This version is already live.' };
  if (head === newestCommit) {
    return { action: 'skip', reason: `This version was published and then undone, so it stays off. To bring it back, run undo with ${newestId}.` };
  }
  if (liveIsNewer) return { action: 'skip', reason: 'A newer version is already published.' };
  if (publicChanges.length === 0) return { action: 'skip', reason: 'Nothing guests can see has changed.' };
  if (withdrawnChanges.length > 0) {
    return {
      action: 'hold',
      reason:
        `An earlier change was undone but is still in main (${withdrawnChanges.join(', ')}), so publishing now would bring it back. ` +
        `Revert or fix it in main. If it was fine after all, run undo with ${newestId}, then publish again.`,
    };
  }
  const paymentPages = publicChanges.filter(isPaymentPage);
  if (functionChanges.length > 0 && paymentPages.length > 0) {
    return {
      action: 'hold',
      reason:
        `Payment pages (${paymentPages.join(', ')}) changed together with payment functions that are not live yet ` +
        `(${functionChanges.join(', ')}). Release the functions with release-notes/RELEASE.md steps 1 and 2, ` +
        `then put that commit in ${FUNCTIONS_LIVE_FILE}. Merging that line publishes the site.`,
    };
  }
  return { action: 'publish', reason: `${publicChanges.length} public file(s) changed.` };
}

// Which functions have to be deployed for a list of changed files, shared code included.
export function functionsToDeploy(changed, sources) {
  const uses = (file, seen = new Set()) => {
    if (seen.has(file)) return seen;
    seen.add(file);
    for (const [, target] of (sources[file] || '').matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      uses(path.posix.join(path.posix.dirname(file), target), seen);
    }
    return seen;
  };
  const names = new Set(Object.keys(sources).map((f) => f.match(/^supabase\/functions\/([^_/][^/]*)\//)?.[1]).filter(Boolean));
  return [...names].filter((name) => {
    const own = `supabase/functions/${name}/`;
    const all = Object.keys(sources).filter((f) => f.startsWith(own)).flatMap((f) => [...uses(f)]);
    return changed.some((f) => f.startsWith(own) || all.includes(f));
  }).sort();
}

export function findDeployment(deployments, id) {
  const wanted = String(id || '').trim().toLowerCase();
  if (!/^[0-9a-f-]{8,36}$/.test(wanted)) throw new Error('Give the deployment id, for example 40311612.');
  const hits = deployments.filter((d) => d.id === wanted || d.short_id === wanted);
  if (hits.length !== 1) throw new Error(`Deployment ${wanted} was not found among the published versions.`);
  return hits[0];
}

// Compares one fetched file with the staged copy.
// 'ok' | 'wrong' (bad or old content) | 'unknown' (blocked before we could see it)
export function judgeResponse({ status, mitigated, body, expected }) {
  if (mitigated || status === 403 || status === 429) return 'unknown';
  if (status !== 200) return 'wrong';
  if (expected && sha256(body) !== sha256(expected)) return 'wrong';
  return 'ok';
}

const git = (...args) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitOk = (...args) => spawnSync('git', args, { cwd: ROOT, stdio: 'ignore' }).status === 0;
const changedBetween = (from, to, ...paths) => [
  ...new Set(git('diff', '--name-only', '--no-renames', '-z', from, to, '--', ...paths).split('\0').filter(Boolean)),
];
const blob = (commit, file) => spawnSync('git', ['rev-parse', '--verify', '--quiet', `${commit}:${file}`], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
const commitOf = (d) => d?.deployment_trigger?.metadata?.commit_hash || '';

function say(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}

function token() {
  const value = process.env.CLOUDFLARE_API_TOKEN;
  if (!value) throw new Error('CLOUDFLARE_API_TOKEN is missing, so nothing can be published.');
  return value;
}

async function cf(pathname = '', init = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let res;
    try {
      res = await fetch(`${API}${pathname}`, { ...init, signal: AbortSignal.timeout(30000), headers: { Authorization: `Bearer ${token()}` } });
    } catch (err) {
      if (attempt >= 4) throw err;
    }
    if (res) {
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) return json.result;
      if (res.status < 500 || attempt >= 4) {
        const why = (json.errors || []).map((e) => `${e.code} ${e.message}`).join('; ');
        throw new Error(`Cloudflare answered ${res.status}. ${why}`);
      }
    }
    await sleep(attempt * 3000);
  }
}

async function productionDeployments(pages = 1) {
  const all = [];
  for (let page = 1; page <= pages; page += 1) {
    const batch = await cf(`/deployments?env=production&per_page=25&page=${page}`);
    all.push(...batch.filter((d) => d.latest_stage?.status === 'success'));
    if (batch.length < 25) break;
  }
  return all;
}
const liveDeployment = async () => (await cf()).canonical_deployment;

async function waitForLive(id) {
  for (let i = 0; i < 20; i += 1) {
    if ((await liveDeployment())?.id === id) return;
    await sleep(3000);
  }
  throw new Error(`Cloudflare did not make ${id.slice(0, 8)} live.`);
}

const pageUrl = (file) => file.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '');

async function look(url, expected) {
  let verdict = 'unknown';
  for (let i = 0; i < 8; i += 1) {
    if (i) await sleep(3000);
    try {
      const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(10000) });
      const body = Buffer.from(await res.arrayBuffer());
      verdict = judgeResponse({ status: res.status, mitigated: res.headers.get('cf-mitigated'), body, expected });
    } catch {
      verdict = 'unknown';
    }
    if (verdict === 'ok') break;
  }
  return verdict;
}

const MUST_LOAD = ['index.html', 'direct/checkout.html', 'deposit.html', 'payments/universal-payments.js'];

// Exact match on the new deployment's own address, then on the real domain.
// The real domain may rewrite HTML (email protection), so pages there only
// have to load; scripts, styles and data must match exactly.
// Stops at the first bad group, so putting the old version back always has time.
async function checkSite(deployment, staged, changed) {
  const files = [...new Set([...MUST_LOAD, ...changed])].filter((f) => f !== 'CNAME' && f !== '404.html' && staged.has(f));
  const unseen = [];
  for (let i = 0; i < files.length; i += 10) {
    const bad = [];
    await Promise.all(files.slice(i, i + 10).map(async (file) => {
      const expected = staged.get(file);
      const [own, live] = await Promise.all([
        look(`${deployment.url}/${encodeURI(pageUrl(file))}`, expected),
        look(`${LIVE_URL}/${encodeURI(pageUrl(file))}?published=${deployment.short_id}`, file.endsWith('.html') ? null : expected),
      ]);
      if (own === 'wrong' || live === 'wrong') bad.push(file);
      else if (own !== 'ok' && live !== 'ok') bad.push(`${file} (could not be read at all)`);
      else if (live !== 'ok') unseen.push(file);
    }));
    if (bad.length) return { bad, unseen, checked: files.length };
  }
  return { bad: [], unseen, checked: files.length };
}

async function makeLive(id) {
  await cf(`/deployments/${id}/rollback`, { method: 'POST' });
  await waitForLive(id);
}

// Puts the previous version back after a bad publish, and says exactly where that ended.
async function putBack(made, before, problem) {
  const now = await liveDeployment();
  if (now.id !== made.id) throw new Error(`${problem} The live version is ${now.short_id}, not this one, so nothing was changed.`);
  try {
    await makeLive(before.id);
  } catch (err) {
    throw new Error(`${problem} Putting ${before.short_id} back also failed (${err.message}). ${made.short_id} is still live. Run undo with ${before.short_id} now, or press Rollback on it in Cloudflare.`);
  }
  throw new Error(`${problem} The site was put back to ${before.short_id}.`);
}

const publicFiles = () => git('ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0').filter(Boolean).filter(isAllowListedPublicFile);

function stage() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-site-'));
  execFileSync(process.execPath, ['release-notes/stage-site.mjs', '--out', out], { cwd: ROOT, stdio: 'ignore' });
  const staged = new Map();
  for (const file of publicFiles()) {
    staged.set(file, fs.readFileSync(path.join(out, file)));
  }
  if (staged.size < 100) throw new Error(`Only ${staged.size} public files were staged. Refusing to publish.`);
  const missing = MUST_LOAD.filter((f) => !staged.has(f));
  if (missing.length) throw new Error(`These pages must exist and do not: ${missing.join(', ')}. Refusing to publish.`);
  return { out, staged };
}

function upload(dir, head) {
  const args = [
    '--yes', WRANGLER, 'pages', 'deploy', dir,
    '--project-name', PROJECT, '--branch', 'main',
    '--commit-hash', head, '--commit-message', git('log', '-1', '--format=%s').replace(/[^\w .,:;()#/'-]/g, ' ').slice(0, 200),
    '--commit-dirty=false',
  ];
  // Run outside the repository so nothing in it can change how the uploader behaves.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-upload-'));
  const win = process.platform === 'win32';
  const run = spawnSync(win ? 'npx.cmd' : 'npx', win ? args.map((a) => `"${a}"`) : args, {
    cwd,
    shell: win,
    stdio: 'inherit',
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, CLOUDFLARE_API_TOKEN: token(), WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  return run.status === 0;
}

// Payment function code in main that is newer than what was last released.
function unreleasedFunctionFiles() {
  const released = fs.readFileSync(path.join(ROOT, FUNCTIONS_LIVE_FILE), 'utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(released) || !gitOk('merge-base', '--is-ancestor', released, 'HEAD')) {
    throw new Error(`${FUNCTIONS_LIVE_FILE} must hold the full id of a commit that is already in main.`);
  }
  return changedBetween(released, 'HEAD', 'supabase');
}

async function findUpload(head, knownIds) {
  for (let i = 0; i < 20; i += 1) {
    const made = (await productionDeployments()).find((d) => commitOf(d) === head && !knownIds.has(d.id));
    if (made) return made;
    await sleep(3000);
  }
  return null;
}

async function publish() {
  if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('This copy has unsaved edits. Commit or discard them first.');
  const head = git('rev-parse', 'HEAD');
  const deployments = await productionDeployments();
  const before = await liveDeployment();
  const newest = deployments[0];
  const live = commitOf(before);
  // A live version that this copy cannot place in main's history counts as "everything changed",
  // so a version uploaded by hand can never block a release.
  const known = Boolean(live) && gitOk('cat-file', '-e', `${live}^{commit}`);
  const placed = known && gitOk('merge-base', '--is-ancestor', live, 'HEAD');
  const undone = newest.id !== before.id && gitOk('cat-file', '-e', `${commitOf(newest)}^{commit}`);
  const publicChanges = placed ? changedBetween(live, 'HEAD').filter(isAllowListedPublicFile) : publicFiles();
  const withdrawnChanges = undone && known
    ? changedBetween(live, commitOf(newest)).filter(isAllowListedPublicFile).filter((f) => blob('HEAD', f) === blob(commitOf(newest), f))
    : [];
  const functionChanges = unreleasedFunctionFiles();
  const decision = decidePublish({
    head,
    liveCommit: live,
    newestCommit: commitOf(newest),
    newestId: newest.short_id,
    liveIsNewer: known && gitOk('merge-base', '--is-ancestor', 'HEAD', live),
    publicChanges,
    withdrawnChanges,
    functionChanges,
  });
  if (functionChanges.length) console.log(`::warning::Payment functions changed in main but are not live: ${functionChanges.join(', ')}`);
  if (decision.action === 'skip') return say(`Not published. ${decision.reason}`);
  if (decision.action === 'hold') {
    // The merge that caused it already failed and told the owner. The 6-hour look stays quiet.
    if (process.env.GITHUB_EVENT_NAME === 'schedule') return say(`Still on hold. ${decision.reason}`);
    throw new Error(`On hold. ${decision.reason}`);
  }

  const { out, staged } = stage();
  console.log(`Publishing ${head.slice(0, 7)}: ${publicChanges.length > 40 ? `${publicChanges.length} files` : publicChanges.join(', ')}`);
  const uploaded = upload(out, head);
  const made = await findUpload(head, new Set(deployments.map((d) => d.id)));
  if (!made) {
    const now = await liveDeployment();
    throw new Error(`The upload ${uploaded ? 'finished, but Cloudflare does not list the new version' : 'failed'}. Live now: ${now.short_id}${now.id === before.id ? ', the same as before' : ', check the site'}.`);
  }
  let problem = '';
  let result = { bad: [], unseen: [], checked: 0 };
  try {
    await waitForLive(made.id);
    result = await checkSite(made, staged, publicChanges);
    if (result.bad.length) problem = `These did not come out right: ${result.bad.join(', ')}.`;
  } catch (err) {
    problem = err.message;
  }
  if (problem) await putBack(made, before, problem);
  if (result.unseen.length) console.log(`::warning::Only checked on Cloudflare's own address, not the live one: ${result.unseen.join(', ')}`);
  say(
    `Published ${head.slice(0, 7)} as ${made.short_id}. ${result.checked} files checked at ${LIVE_URL}. ` +
      `To undo it, run "Publish site" with undo set to ${before.short_id}.`,
  );
}

async function undo(id) {
  const target = findDeployment(await productionDeployments(20), id);
  const now = await liveDeployment();
  if (now.id === target.id) return say(`${target.short_id} is already live.`);
  await makeLive(target.id);
  const seen = await look(`${LIVE_URL}/?undo=${target.short_id}`);
  if (seen === 'wrong') throw new Error(`${target.short_id} is live, but the home page does not load.`);
  say(`Undone. ${target.short_id} (${commitOf(target).slice(0, 7)}) is live again. It was ${now.short_id}. Publishing waits until the undone change is reverted or fixed in main.`);
}

async function status() {
  const live = await liveDeployment();
  say(`Live: ${live.short_id}, commit ${commitOf(live).slice(0, 7)}, ${live.created_on}. This copy: ${git('rev-parse', '--short', 'HEAD')}.`);
  for (const d of (await productionDeployments()).slice(0, 8)) console.log(`  ${d.short_id}  ${commitOf(d).slice(0, 7)}  ${d.created_on}`);
}

function functions() {
  const files = git('ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', 'supabase/functions').split('\0').filter(Boolean);
  const sources = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));
  const names = functionsToDeploy(unreleasedFunctionFiles(), sources);
  say(names.length ? `Deploy these: ${names.join(', ')}` : 'Every payment function in main is already live.');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'publish') return publish();
  if (command === 'undo') return undo(rest[0]);
  if (command === 'status') return status();
  if (command === 'functions') return functions();
  throw new Error('Use: publish | undo <deployment id> | status | functions');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${err.message}` : err.message);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${err.message}\n`);
    process.exitCode = 1;
  });
}
