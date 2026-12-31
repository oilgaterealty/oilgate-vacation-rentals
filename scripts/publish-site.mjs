#!/usr/bin/env node
// Publishes the public site to Cloudflare Pages, checks it, and undoes it.
// Runs the same way in GitHub Actions, on a PC, or from the GitLab copy when
// GitHub is unavailable. Needs git, Node 22+, npx and a Cloudflare key.
//
//   node scripts/publish-site.mjs publish [--allow-older]
//   node scripts/publish-site.mjs undo <deployment id> (short or full)
//   node scripts/publish-site.mjs status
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

// Pages that talk to the payment functions. They must never go live ahead of
// a function change they depend on.
export const isPaymentPage = (file) =>
  /^(payments|direct)\//.test(file) || /^deposit\.(html|js|css)$/.test(file);

// Decides what a publish should do. Pure, so the tests can cover every case.
export function decidePublish({
  head,
  deployedCommits,
  liveCommit = head,
  liveIsNewer = false,
  allowOlder = false,
  publicChanges,
  functionChanges,
}) {
  if (deployedCommits.includes(head)) {
    return liveCommit === head
      ? { action: 'skip', reason: 'This version is already live.' }
      : { action: 'skip', reason: 'This version was published before and then undone, so it stays off. Run undo with its id to bring it back.' };
  }
  if (liveIsNewer && !allowOlder) {
    return { action: 'skip', reason: 'A newer version is already published.' };
  }
  if (publicChanges.length === 0) {
    return { action: 'skip', reason: 'Nothing guests can see has changed.' };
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

export function findDeployment(deployments, id) {
  const wanted = String(id || '').trim().toLowerCase();
  if (!/^[0-9a-f-]{8,36}$/.test(wanted)) throw new Error('Give the deployment id, for example 40311612.');
  const hits = deployments.filter((d) => d.id === wanted || d.short_id === wanted);
  if (hits.length !== 1) throw new Error(`Deployment ${wanted} was not found among the recent live versions.`);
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
const lines = (text) => text.split(/\r?\n/).filter(Boolean);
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
      res = await fetch(`${API}${pathname}`, { ...init, headers: { Authorization: `Bearer ${token()}` } });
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

const productionDeployments = async () =>
  (await cf('/deployments?env=production&per_page=25')).filter((d) => d.latest_stage?.status === 'success');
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
  for (let i = 0; i < 10; i += 1) {
    try {
      const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } });
      const body = Buffer.from(await res.arrayBuffer());
      verdict = judgeResponse({ status: res.status, mitigated: res.headers.get('cf-mitigated'), body, expected });
    } catch {
      verdict = 'unknown';
    }
    if (verdict === 'ok') return verdict;
    await sleep(3000);
  }
  return verdict;
}

// Exact match on the new deployment's own address, then on the real domain.
// The real domain may rewrite HTML (email protection), so pages there only
// have to load; scripts, styles and data must match exactly.
async function checkSite(deployment, staged, changed) {
  const must = ['index.html', 'direct/checkout.html', 'deposit.html', 'payments/universal-payments.js'];
  const files = [...new Set([...must, ...changed])].filter((f) => f !== 'CNAME' && f !== '404.html' && staged.has(f));
  const bad = [];
  const unseen = [];
  for (const file of files) {
    const expected = staged.get(file);
    const own = await look(`${deployment.url}/${encodeURI(pageUrl(file))}`, expected);
    if (own !== 'ok') bad.push(`${file} on the new version`);
    const isPage = file.endsWith('.html');
    const live = await look(
      `${LIVE_URL}/${encodeURI(pageUrl(file))}?published=${deployment.short_id}`,
      isPage ? null : expected,
    );
    if (live === 'wrong') bad.push(`${file} on the live address`);
    if (live === 'unknown') unseen.push(file);
  }
  return { bad, unseen, checked: files.length };
}

async function makeLive(id) {
  await cf(`/deployments/${id}/rollback`, { method: 'POST' });
  await waitForLive(id);
}

function stage() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-site-'));
  execFileSync(process.execPath, ['release-notes/stage-site.mjs', '--out', out], { cwd: ROOT, stdio: 'ignore' });
  const staged = new Map();
  for (const file of lines(git('ls-tree', '-r', '--name-only', 'HEAD')).filter(isAllowListedPublicFile)) {
    staged.set(file, fs.readFileSync(path.join(out, file)));
  }
  if (staged.size < 100) throw new Error(`Only ${staged.size} public files were staged. Refusing to publish.`);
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
  if (run.status !== 0) throw new Error('The upload to Cloudflare failed. The live site was not changed.');
}

async function publish({ allowOlder }) {
  if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('This copy has unsaved edits. Commit or discard them first.');
  const head = git('rev-parse', 'HEAD');
  const deployments = await productionDeployments();
  const before = await liveDeployment();
  const newest = deployments[0];
  const base = commitOf(newest);
  if (!gitOk('cat-file', '-e', `${base}^{commit}`)) throw new Error(`The last published commit (${base || 'none'}) is not in this copy of the code.`);
  const functionsLive = fs.readFileSync(path.join(ROOT, FUNCTIONS_LIVE_FILE), 'utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(functionsLive) || !gitOk('merge-base', '--is-ancestor', functionsLive, 'HEAD')) {
    throw new Error(`${FUNCTIONS_LIVE_FILE} must hold the full id of a commit that is already in main.`);
  }
  const publicChanges = lines(git('diff', '--name-only', base, 'HEAD')).filter(isAllowListedPublicFile);
  const functionChanges = lines(git('diff', '--name-only', functionsLive, 'HEAD', '--', 'supabase'));
  const decision = decidePublish({
    head,
    deployedCommits: deployments.map(commitOf),
    liveCommit: commitOf(before),
    liveIsNewer: gitOk('merge-base', '--is-ancestor', 'HEAD', base),
    allowOlder,
    publicChanges,
    functionChanges,
  });
  if (functionChanges.length) console.log(`::warning::Payment functions changed in main but are not live: ${functionChanges.join(', ')}`);
  if (decision.action === 'skip') return say(`Not published. ${decision.reason}`);
  if (decision.action === 'hold') throw new Error(`On hold. ${decision.reason}`);

  const { out, staged } = stage();
  console.log(`Publishing ${head.slice(0, 7)}: ${publicChanges.join(', ')}`);
  upload(out, head);

  const made = (await productionDeployments()).find((d) => commitOf(d) === head);
  if (!made) throw new Error('The upload finished, but Cloudflare does not list the new version. Check the site.');
  let problem = '';
  let result = { bad: [], unseen: [], checked: 0 };
  try {
    await waitForLive(made.id);
    result = await checkSite(made, staged, publicChanges);
    if (result.bad.length) problem = `These did not come out right: ${result.bad.join(', ')}.`;
  } catch (err) {
    problem = err.message;
  }
  if (problem) {
    await makeLive(before.id);
    throw new Error(`${problem} The site was put back to ${before.short_id}.`);
  }
  if (result.unseen.length) console.log(`::warning::Could not read these on the live address: ${result.unseen.join(', ')}`);
  say(
    `Published ${head.slice(0, 7)} as ${made.short_id}. ${result.checked} files checked at ${LIVE_URL}. ` +
      `To undo it, run "Publish site" with undo set to ${before.short_id}.`,
  );
}

async function undo(id) {
  const target = findDeployment(await productionDeployments(), id);
  const now = await liveDeployment();
  if (now.id === target.id) return say(`${target.short_id} is already live.`);
  await makeLive(target.id);
  const seen = await look(`${LIVE_URL}/?undo=${target.short_id}`);
  if (seen === 'wrong') throw new Error(`${target.short_id} is live, but the home page does not load.`);
  say(`Undone. ${target.short_id} (${commitOf(target).slice(0, 7)}) is live again. It was ${now.short_id}. The next approved change publishes main again, so take the bad change out of main first.`);
}

async function status() {
  const live = await liveDeployment();
  say(`Live: ${live.short_id}, commit ${commitOf(live).slice(0, 7)}, ${live.created_on}. This copy: ${git('rev-parse', '--short', 'HEAD')}.`);
  for (const d of (await productionDeployments()).slice(0, 8)) console.log(`  ${d.short_id}  ${commitOf(d).slice(0, 7)}  ${d.created_on}`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'publish') return publish({ allowOlder: rest.includes('--allow-older') });
  if (command === 'undo') return undo(rest[0]);
  if (command === 'status') return status();
  throw new Error('Use: publish | undo <deployment id> | status');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${err.message}` : err.message);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${err.message}\n`);
    process.exitCode = 1;
  });
}
