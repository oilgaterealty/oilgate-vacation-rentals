#!/usr/bin/env node
// Static security checks for this public repository.
// Fails on tracked env files, hardcoded secrets, client-side service-role keys,
// HTTP stack-trace leaks, unverified webhook handlers, and high+ npm audit issues
// when a package-lock.json is present.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const errors = [];

const tracked = execFileSync("git", ["ls-files", "-z"], {
  cwd,
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);

// 1. No tracked .env* or .dev.vars* files (allow example/sample/template)
for (const file of tracked) {
  const base = path.basename(file);
  const isEnv =
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".env") ||
    base === ".dev.vars" ||
    base.startsWith(".dev.vars.");
  if (isEnv && !/^\.env\.(example|sample|template)$/i.test(base)) {
    errors.push(`Tracked env file forbidden: ${file}`);
  }
}

const secretPatterns = [
  { name: "Stripe live key", re: /\bsk_live_[0-9a-zA-Z]{16,}\b/ },
  {
    name: "GitHub PAT",
    re: /\b(?:ghp_[0-9a-zA-Z]{30,}|github_pat_[0-9a-zA-Z_]{30,})\b/,
  },
  { name: "Google API key", re: /\bAIzaSy[0-9A-Za-z_-]{30,}\b/ },
  {
    name: "Private key block",
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
  { name: "Supabase access token", re: /\bsbp_[0-9a-f]{32,}\b/ },
];

const stackLeakRe =
  /(?:Response(?:\.json)?|res\.(?:json|send|status))\([\s\S]{0,160}\b(?:err|error)\.stack\b/;
const webhookSigRe =
  /(?:stripe-signature|verifySignature|verifyStripeSignature|hmac|constructEvent|processStripeWebhook|requireWebhookSignature|x-hub-signature|x-signature|svix-signature)/i;

for (const file of tracked) {
  if (!/\.(ts|tsx|js|jsx|mjs|cjs|html|json|yaml|yml)$/.test(file)) continue;
  if (file.includes("package-lock.json")) continue;
  if (file === ".github/scripts/oilgate-security-gate-check.mjs") continue;
  if (file.endsWith(".test.mjs") || file.endsWith(".spec.ts")) continue;

  const full = path.join(cwd, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, "utf8");
  const isServerOnly =
    file.startsWith("supabase/functions/") || file.startsWith("tests/");

  if (!isServerOnly && /\bSUPABASE_SERVICE_ROLE_KEY\b/.test(text)) {
    errors.push(
      `Client-side SUPABASE_SERVICE_ROLE_KEY reference forbidden: ${file}`,
    );
  }

  for (const pat of secretPatterns) {
    if (pat.re.test(text)) {
      errors.push(`Hardcoded secret literal (${pat.name}) detected in: ${file}`);
    }
  }

  if (/\.(ts|tsx|js|mjs|cjs)$/.test(file) && stackLeakRe.test(text)) {
    errors.push(`Unsafe HTTP error stack leak (err.stack) in: ${file}`);
  }

  if (
    /(^|\/)[^/]*webhook[^/]*\.(ts|tsx|js|mjs)$/.test(file) &&
    !webhookSigRe.test(text)
  ) {
    errors.push(`Webhook handler missing signature verification check: ${file}`);
  }

  if (file.startsWith("supabase/functions/") && file.endsWith(".ts")) {
    if (/['"]Access-Control-Allow-Origin['"]\s*:\s*['"]\*['"]/.test(text)) {
      errors.push(`Wildcard CORS Access-Control-Allow-Origin: * forbidden in: ${file}`);
    }
    if (
      file !== "supabase/functions/_shared/security-headers.ts" &&
      /['"]http:\/\/(?:localhost|127\.0\.0\.1):\d+['"]/.test(text)
    ) {
      errors.push(
        `Hardcoded localhost CORS origin outside _shared/security-headers.ts in: ${file}`,
      );
    }
  }
}

// 1b. Enforce 6/6 HTTP security headers in Cloudflare worker, _headers, and shared Edge helper
const REQUIRED_SECURITY_HEADERS = [
  "Content-Security-Policy",
  "Strict-Transport-Security",
  "X-Content-Type-Options",
  "X-Frame-Options",
  "Referrer-Policy",
  "Permissions-Policy",
];

for (const rel of [
  "cloudflare/security-headers/worker.mjs",
  "_headers",
  "supabase/functions/_shared/security-headers.ts",
]) {
  const full = path.join(cwd, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required security header artifact: ${rel}`);
    continue;
  }
  const content = fs.readFileSync(full, "utf8");
  for (const headerName of REQUIRED_SECURITY_HEADERS) {
    if (!content.includes(headerName)) {
      errors.push(`${rel} is missing required security header: ${headerName}`);
    }
  }
  if (!content.includes("frame-ancestors 'none'")) {
    errors.push(`${rel} CSP must include frame-ancestors 'none'`);
  }
}

// 2. Run npm audit if a package-lock.json exists
const lockPath = path.join(cwd, "package-lock.json");
if (fs.existsSync(lockPath)) {
  try {
    execFileSync("npm", ["audit", "--audit-level=high"], {
      cwd,
      stdio: "inherit",
    });
  } catch {
    errors.push("npm audit --audit-level=high failed.");
  }
} else {
  console.log(
    "No package-lock.json present; zero npm dependencies to audit.",
  );
}

if (errors.length > 0) {
  console.error("Security gate checks FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `oilgate-security-gate-check: OK (${tracked.length} tracked files checked)`,
);
