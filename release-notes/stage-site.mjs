// Pure Node.js allow-list static site staging helper (Finding #22).
// Never deploys or uploads anything. Copies or previews ONLY public site assets.
// Usage:
//   node release-notes/stage-site.mjs --dry-run
//   node release-notes/stage-site.mjs --out ./staged-site

import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const BASE_COMMIT = '373e5f2';

// Explicit public top-level files
export const PUBLIC_ROOT_FILES = new Set([
  '404.html',
  'CNAME',
  '_redirects',
  'account.html',
  'deposit.css',
  'deposit.html',
  'deposit.js',
  'favicon.ico',
  'index.html',
  'lodgify-widget.html',
  'lodgify-widget.js',
  'ogid-callback.html',
  'p-go.html',
  'oilgate-at-parkgate.html',
  'oilgate-telemetry.js',
  'property-ui.js',
  'styles.css',
  'tokens.css',
  'unit-1-at-oilgate-at-oakdale.html',
  'unit-2-at-oilgate-at-oakdale.html'
]);

// Explicit public subdirectories
export const PUBLIC_DIRS = new Set([
  'assets',
  'data',
  'direct',
  'p',
  'payments',
  'previews',
  'samples',
  'v3-preview',
  'v4-preview',
  'v5-preview'
]);

// Explicitly excluded path prefixes / segments / extensions
const BLOCKED_TOP_DIRS = new Set([
  'tests',
  'supabase',
  'release-notes',
  'scripts',
  'node_modules',
  '.git',
  '.github',
  '.agents',
  '.codex',
  '.gemini',
  '.claude'
]);

const PAYMENTS_ALLOWED_EXT = new Set(['.js', '.css', '.json']);

export function isAllowListedPublicFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.startsWith('/')) return false;
  const parts = norm.split('/');

  // Reject any hidden dotfile or dotdir anywhere in path
  if (parts.some((p) => p.startsWith('.'))) return false;
  // Reject any markdown docs anywhere in public output
  if (/\.md$/i.test(norm)) return false;

  const top = parts[0];
  if (BLOCKED_TOP_DIRS.has(top)) return false;

  if (parts.length === 1) {
    return PUBLIC_ROOT_FILES.has(top);
  }

  if (!PUBLIC_DIRS.has(top)) return false;
  if (top === 'payments') {
    const ext = path.extname(norm).toLowerCase();
    return PAYMENTS_ALLOWED_EXT.has(ext);
  }
  return true;
}

export function listTrackedFiles(ref = 'HEAD', cwd = REPO_ROOT) {
  const out = execSync(`git ls-tree -r --name-only ${ref}`, { cwd, encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

export function computeStagingPlan(cwd = REPO_ROOT) {
  const headFiles = listTrackedFiles('HEAD', cwd);
  const baseline = spawnSync('git', ['rev-parse', '--verify', '--quiet', BASE_COMMIT + '^{commit}'], { cwd });
  if (baseline.error) throw baseline.error;
  if (baseline.status !== 0) {
    throw new Error(`Missing staging baseline commit ${BASE_COMMIT}. Fetch full Git history (actions/checkout fetch-depth: 0) before staging.`);
  }
  const baseFiles = listTrackedFiles(BASE_COMMIT, cwd);

  const staged = [];
  const excluded = [];
  for (const f of headFiles) {
    if (isAllowListedPublicFile(f)) staged.push(f);
    else excluded.push(f);
  }

  const basePublic = new Set(baseFiles.filter(isAllowListedPublicFile));
  const stagedSet = new Set(staged);

  const addedPublic = staged.filter((f) => !basePublic.has(f));
  const removedPublic = [...basePublic].filter((f) => !stagedSet.has(f)).sort();

  let modifiedPublic = [];
  try {
    const diffOut = execSync(`git diff --name-only ${BASE_COMMIT} HEAD`, { cwd, encoding: 'utf8' });
    modifiedPublic = diffOut
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((f) => f && stagedSet.has(f) && basePublic.has(f))
      .sort();
  } catch {
    modifiedPublic = [];
  }

  return {
    baseCommit: BASE_COMMIT,
    totalTracked: headFiles.length,
    staged,
    excluded,
    addedPublic,
    removedPublic,
    modifiedPublic
  };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : null;

  if (!dryRun && !outDir) {
    console.error('Usage: node release-notes/stage-site.mjs --dry-run | --out <dir>');
    process.exit(1);
  }

  const plan = computeStagingPlan(REPO_ROOT);
  const checkoutAssets = [
    ['direct/checkout.html', 'universal-payments.css'],
    ['direct/checkout.html', 'universal-payments.js'],
    ['payments/universal-payments.js', 'payments-core.js'],
    ['deposit.html', 'deposit.css']
  ];
  const versions = checkoutAssets.map(([file, asset]) => {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const version = source.split(asset + '?v=')[1]?.match(/^[\w-]+/)?.[0];
    if (!version) throw new Error('Missing version for ' + asset);
    return version;
  });
  if (new Set(versions).size !== 1) throw new Error('Mixed checkout asset versions');
  const changes = execSync(`git diff --name-only ${BASE_COMMIT} HEAD -- supabase/functions .github/workflows/ovr-auto-refund-deposits.yml`,
    { cwd: REPO_ROOT, encoding: 'utf8' }).trim().split(/\r?\n/);
  const functions = changes.flatMap(file => file.match(/^supabase\/functions\/([^/]+)\/index\.ts$/)?.slice(1) || []);
  console.log('Checkout asset version: ' + versions[0]);
  console.log(`Functions changed (${functions.length}): ${functions.join(', ')}`);
  for (const file of changes.filter(f => f.endsWith('.yml'))) console.log('Separate workflow change: ' + file);

  console.log(`Stage plan (base ${plan.baseCommit}):`);
  console.log(`  Tracked files in HEAD: ${plan.totalTracked}`);
  console.log(`  Staged public files:   ${plan.staged.length}`);
  console.log(`  Excluded non-public:   ${plan.excluded.length}`);
  console.log(`  Public ADDED vs ${plan.baseCommit}:    ${plan.addedPublic.length}`);
  for (const f of plan.addedPublic) console.log(`    + ${f}`);
  console.log(`  Public REMOVED vs ${plan.baseCommit}:  ${plan.removedPublic.length}`);
  for (const f of plan.removedPublic) console.log(`    - ${f}`);
  console.log(`  Public MODIFIED vs ${plan.baseCommit}: ${plan.modifiedPublic.length}`);
  for (const f of plan.modifiedPublic) console.log(`    ~ ${f}`);

  console.log('\nExcluded files:');
  for (const f of plan.excluded) console.log(`  x ${f}`);

  if (dryRun) {
    console.log('\nDRY RUN ONLY — no files copied, nothing uploaded.');
    return;
  }

  const absOut = path.resolve(process.cwd(), outDir);
  if (absOut === REPO_ROOT) {
    console.error('Refusing to stage directly into repository root.');
    process.exit(1);
  }
  fs.mkdirSync(absOut, { recursive: true });
  if (fs.readdirSync(absOut).length) {
    console.error('The output folder is not empty. Use a new folder so no old file is uploaded.');
    process.exit(1);
  }
  for (const rel of plan.staged) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(absOut, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  console.log(`\nCopied ${plan.staged.length} allow-listed public files to ${absOut}. Nothing uploaded.`);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isEntry) main();
