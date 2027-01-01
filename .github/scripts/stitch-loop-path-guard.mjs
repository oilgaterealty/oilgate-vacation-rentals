#!/usr/bin/env node
// Shared Stitch Loop Protected Path Guard decision logic and CLI.
// Used identically by pull_request_target (fail the check, mark the PR, keep it open) and
// workflow_dispatch (compare main...head, report-only).
// Zero external dependencies; requires Node.js 24+ (native fetch).

import { pathToFileURL } from "node:url";

export const OVERRIDE_LABEL = "owner-approved-protected-path";
export const NEEDS_YES_LABEL = "needs-lavante-yes";
export const DEFAULT_ALLOWED_APPROVER = "oilgaterealty";
export const MAX_PR_FILES = 3000;
export const MAX_COMPARE_FILES = 300;
const MAX_PAGINATION_PAGES = 30;

export const PROTECTED_RULES = [
  {
    name: "ci_and_governance",
    re: /(^|\/)\.github(\/|$)|(^|\/)CODEOWNERS$|(^|\/)(STITCH_CONTEXT|AGENTS|CLAUDE|DESIGN)\.md$|(^|\/)factory\.yaml$|(^|\/)\.gitleaks(ignore|\.toml)$/i,
  },
  {
    name: "admin_and_ops",
    re: /(^|\/)(_?admin|oilgate-admin|ops|homelab)(\/|$|\.|[-_])|(^|\/)[^/]*admin[^/]*\.(ts|tsx|js|jsx|mjs|cjs|html|json|sql|webmanifest)$/i,
  },
  {
    name: "ops_camel_modules",
    re: /(^|\/)(Ops[A-Z][^/]*|[^/]*Ops[A-Z][^/]*)\.(ts|tsx|js|jsx|mjs|cjs)$/,
  },
  {
    name: "auth_login_session_identity",
    re: /(^|\/)(auth|login|sign[-_]?in|sign[-_]?up|sign[-_]?out|logout|session|sso|oauth|oilgate[-_]?id|og[-_]?id|account|didit)(\/|$|\.|[-_])|(^|\/)[^/]*(auth|login|sign[-_]?in|sign[-_]?up|sign[-_]?out|logout|session|sso|oauth|oilgate[-_]?id|og[-_]?id|account|didit|password|cookie)[^/]*\.(ts|tsx|js|jsx|mjs|cjs|css|html|json|sha256|sql)$/i,
  },
  {
    name: "money_payments_booking_finance",
    re: /(^|\/)(finance|financing|billing|stripe|paypal|venmo|plaid|payments?|payouts?|checkout|bookings?|deposits?|refunds?|invoices?|ledgers?|tax|taxes|reconciliation|direct)(\/|$)|(^|\/)[^/]*(finance|financing|billing|stripe|paypal|venmo|plaid|payment|payout|checkout|booking|deposit|refund|invoice|ledger|reconcil|lodgify|money|prices?|pricing|tax(es)?|mortgage|loan|cash[-_]?for[-_]?keys|quote\.respond|rent[-_]?(ledger|finance|lifecycle|permission|application|comparison|integrity|navigation))[^/]*\.(ts|tsx|js|jsx|mjs|cjs|html|json|css|sql|py|ps1|vbs)$/i,
  },
  {
    name: "secrets_keys_security_rls",
    re: /(^|\/)\.env($|\.)|\.env$|(^|\/)\.dev\.vars($|\.)|(^|\/)(secrets?|oilgate[-_]?keys|keys|rls|security|health)(\/|$)|(^|\/)[^/]*(secret|oilgate[-_]?keys|rls|security|permission|acl|anon[-_]?grant|webhook)[^/]*\.(ts|tsx|js|jsx|mjs|cjs|sql|json|toml|ya?ml)$/i,
  },
  {
    name: "supabase_database_migrations",
    re: /(^|\/)supabase(\/|$)|(^|\/)drizzle(\/|$)|(^|\/)drizzle\.config\.[^/]+$|\.sql$|(^|\/)migrations?(\/|$)|(^|\/)[^/]*supabase[^/]*\.(ts|tsx|js|jsx|mjs|cjs|sql|toml|json)$/i,
  },
  {
    name: "server_api_workers_backend",
    re: /(^|\/)(api|server|workers?)(\/|$)|(^|\/)src\/server\.ts$|(^|\/)node-server\.mjs$|(\.server|-server|\.functions)\.(ts|tsx|js|jsx|mjs|cjs)$|(^|\/)(api|[^/]*[-_.]api)(\.test)?\.(ts|tsx|js|jsx|mjs|cjs)$|(^|\/)oilgate-telemetry\.js$/i,
  },
  {
    name: "camel_api_modules",
    re: /(^|\/)[^/]+Api(\.test)?\.(ts|tsx|js|jsx|mjs|cjs)$/,
  },
  {
    name: "build_deploy_deps_config_shell",
    re: /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|bunfig\.toml|deno\.jsonc?|deno\.lock)$|(^|\/)(wrangler\.(toml|json|jsonc)|Dockerfile(\.[^/]+)?|\.dockerignore|docker-compose[^/]*\.ya?ml|CNAME|_headers|_redirects|sw\.js|netlify\.toml|vercel\.json)$|(^|\/)docker(\/|$)|(^|\/)(vite(\.[^/]+)?\.config\.(ts|js|mjs|cjs)|vitest\.config\.(ts|js|mjs|cjs)|tsconfig(\.[^/]+)?\.json|eslint\.config\.[^/]+|\.oxlintrc\.json|playwright(\.[^/]+)?\.config\.[^/]+)$|^index\.html$|^src\/routes\/__root\.tsx$|^src\/main\.tsx$|^src\/router\.tsx$|^(scripts|release-notes)\//i,
  },
];

function sanitizeForText(raw) {
  return String(raw ?? "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/`/g, "'")
    .slice(0, 500);
}

export function normalizePath(raw) {
  if (typeof raw !== "string") {
    return { ok: false, reason: "non_string_path" };
  }
  if (raw.length === 0) {
    return { ok: false, reason: "empty_path" };
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, reason: "control_char_in_path" };
  }

  let normalized = raw.replace(/\\/g, "/");
  normalized = normalized.replace(/\/+/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, "");

  if (normalized.length === 0) {
    return { ok: false, reason: "empty_path_after_normalize" };
  }

  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    return { ok: false, reason: "parent_traversal_segment" };
  }

  return { ok: true, value: normalized };
}

export function matchProtectedPath(raw) {
  const norm = normalizePath(raw);
  if (!norm.ok) {
    return {
      protected: true,
      normalized: sanitizeForText(raw),
      rules: ["unsafe_path"],
    };
  }

  const rules = PROTECTED_RULES.filter((rule) => rule.re.test(norm.value)).map(
    (rule) => rule.name,
  );
  return {
    protected: rules.length > 0,
    normalized: norm.value,
    rules,
  };
}

export function evaluateChangedFiles(
  files,
  { maxFiles = MAX_PR_FILES, truncated = false, reportedChangedFiles = null } = {},
) {
  if (!Array.isArray(files)) {
    return {
      blocked: true,
      hardBlock: true,
      reason: "Invalid file list from GitHub API (fail-closed)",
      matches: [],
    };
  }

  if (files.length === 0) {
    return {
      blocked: true,
      hardBlock: true,
      reason: "Changed file list is empty (fail-closed)",
      matches: [],
    };
  }

  if (
    truncated === true ||
    files.length >= maxFiles ||
    (Number.isFinite(reportedChangedFiles) && reportedChangedFiles >= MAX_PR_FILES)
  ) {
    return {
      blocked: true,
      hardBlock: true,
      reason: `Changed file list hit or exceeded GitHub API limit (count=${files.length}, max=${maxFiles}, truncated=${Boolean(truncated)}, reported=${reportedChangedFiles ?? "unknown"}; fail-closed)`,
      matches: [],
    };
  }

  const matches = [];
  for (const entry of files) {
    if (!entry || typeof entry !== "object") {
      matches.push({
        path: "(invalid entry)",
        field: "filename",
        rules: ["unsafe_path"],
      });
      continue;
    }

    const filenameCheck = matchProtectedPath(entry.filename);
    if (filenameCheck.protected) {
      matches.push({
        path: filenameCheck.normalized,
        field: "filename",
        rules: filenameCheck.rules,
      });
    }

    if (entry.previous_filename != null && entry.previous_filename !== "") {
      const prevCheck = matchProtectedPath(entry.previous_filename);
      if (prevCheck.protected) {
        matches.push({
          path: prevCheck.normalized,
          field: "previous_filename",
          rules: prevCheck.rules,
        });
      }
    }
  }

  if (matches.length > 0) {
    return {
      blocked: true,
      hardBlock: false,
      reason: "Protected paths touched",
      matches,
    };
  }

  return {
    blocked: false,
    hardBlock: false,
    reason: "All changed files are within allowed Stitch Loop boundaries",
    matches: [],
  };
}

export function hasValidHumanOwnerOverride({
  labels,
  events,
  expectedOwner = DEFAULT_ALLOWED_APPROVER,
  overrideLabel = OVERRIDE_LABEL,
}) {
  if (!Array.isArray(labels) || !labels.some((l) => l && l.name === overrideLabel)) {
    return { approved: false, reason: "Override label not present on PR" };
  }

  if (!Array.isArray(events)) {
    return { approved: false, reason: "Invalid issue events list from GitHub API" };
  }

  const labelEvents = events.filter(
    (e) =>
      e &&
      (e.event === "labeled" || e.event === "unlabeled") &&
      e.label &&
      e.label.name === overrideLabel,
  );

  if (labelEvents.length === 0) {
    return {
      approved: false,
      reason: "No label audit event found for override label",
    };
  }

  const allDated = labelEvents.every(
    (e) => typeof e.created_at === "string" && Number.isFinite(Date.parse(e.created_at)),
  );
  const ordered = allDated
    ? labelEvents
        .map((e, idx) => ({ e, idx, ts: Date.parse(e.created_at) }))
        .sort((a, b) => {
          if (a.ts !== b.ts) return a.ts - b.ts;
          if (typeof a.e.id === "number" && typeof b.e.id === "number" && a.e.id !== b.e.id) {
            return a.e.id - b.e.id;
          }
          return a.idx - b.idx;
        })
        .map((x) => x.e)
    : labelEvents;

  const last = ordered[ordered.length - 1];

  if (last.event !== "labeled") {
    return {
      approved: false,
      reason: `Latest override label event is '${sanitizeForText(last.event)}', not 'labeled'`,
    };
  }

  const actorLogin = last.actor && typeof last.actor.login === "string" ? last.actor.login : "";
  if (actorLogin.toLowerCase() !== String(expectedOwner).toLowerCase()) {
    return {
      approved: false,
      reason: `Override label added by '${sanitizeForText(actorLogin || "unknown")}', not '${sanitizeForText(expectedOwner)}'`,
    };
  }

  if (!last.actor || last.actor.type !== "User") {
    return {
      approved: false,
      reason: `Override label actor type is '${sanitizeForText(last.actor?.type || "unknown")}', not 'User'`,
    };
  }

  if (
    !Object.prototype.hasOwnProperty.call(last, "performed_via_github_app") ||
    last.performed_via_github_app !== null
  ) {
    return {
      approved: false,
      reason: "Override label was not confirmed as a direct human action (performed_via_github_app must be null)",
    };
  }

  return { approved: true, reason: "Human owner override verified" };
}

function isValidRepoFull(repoFull) {
  return typeof repoFull === "string" && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoFull);
}

function isValidRef(ref) {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 255) return false;
  if (/[\x00-\x20\x7f\\]/.test(ref)) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.startsWith("-")) return false;
  return true;
}

function buildMarkComment({ reason, overrideReason, matches }) {
  const lines = [
    "### Needs LaVante's yes before it can merge",
    "",
    `This PR stays open. It is marked \`${NEEDS_YES_LABEL}\` and its check stays red until the owner approves it.`,
    "",
    `Reason: ${sanitizeForText(reason)}`,
  ];
  if (overrideReason) {
    lines.push(`Override check: ${sanitizeForText(overrideReason)}`);
  }
  if (Array.isArray(matches) && matches.length > 0) {
    lines.push("");
    lines.push("Matched protected paths:");
    lines.push("```text");
    for (const m of matches.slice(0, 100)) {
      lines.push(
        `[${sanitizeForText(m.field)}] ${sanitizeForText(m.path)} -> ${(m.rules || []).map(sanitizeForText).join(", ")}`,
      );
    }
    if (matches.length > 100) {
      lines.push(`... and ${matches.length - 100} more`);
    }
    lines.push("```");
  }
  lines.push("");
  lines.push(
    `To allow a reviewed protected-path change, the human owner (@${sanitizeForText(DEFAULT_ALLOWED_APPROVER)}) must directly add the label \`${OVERRIDE_LABEL}\` in GitHub (not via a GitHub App).`,
  );
  return lines.join("\n");
}

function formatErrorMessage(err) {
  if (!err) return "unknown error";
  return sanitizeForText(err instanceof Error ? err.message : String(err));
}

async function markAndComment({ api, repoFull, prNumber, reason, overrideReason, matches }) {
  let alreadyMarked = false;
  try {
    const labels = await api.fetchPrLabels(repoFull, prNumber);
    alreadyMarked = Array.isArray(labels) && labels.some((l) => l && l.name === NEEDS_YES_LABEL);
  } catch (err) {
    console.error(`WARN: Could not read labels on PR #${prNumber}: ${formatErrorMessage(err)}`);
  }
  let markedPr = alreadyMarked;
  if (!alreadyMarked) {
    try {
      await api.addLabel(repoFull, prNumber, NEEDS_YES_LABEL);
      markedPr = true;
    } catch (err) {
      console.error(`WARN: Failed to mark PR #${prNumber}: ${formatErrorMessage(err)}`);
    }
    try {
      await api.commentPr(repoFull, prNumber, buildMarkComment({ reason, overrideReason, matches }));
    } catch (err) {
      console.error(`WARN: Failed to post comment on PR #${prNumber}: ${formatErrorMessage(err)}`);
    }
  }
  return markedPr;
}

async function clearMark({ api, repoFull, prNumber, labels }) {
  if (!Array.isArray(labels) || !labels.some((l) => l && l.name === NEEDS_YES_LABEL)) return;
  try {
    await api.removeLabel(repoFull, prNumber, NEEDS_YES_LABEL);
  } catch (err) {
    console.error(`WARN: Failed to clear the mark on PR #${prNumber}: ${formatErrorMessage(err)}`);
  }
}

export async function evaluateGuard({
  mode,
  repoFull,
  prNumber,
  prAuthor,
  prState,
  reportedChangedFiles = null,
  baseBranch = "main",
  headRef,
  expectedOwner = DEFAULT_ALLOWED_APPROVER,
  api,
}) {
  if (!isValidRepoFull(repoFull)) {
    return {
      exitCode: 1,
      allowed: false,
      closedPr: false,
      reason: "Invalid repository identifier (fail-closed)",
      matches: [],
    };
  }

  if (mode === "workflow_dispatch") {
    if (!isValidRef(baseBranch) || !isValidRef(headRef)) {
      return {
        exitCode: 1,
        allowed: false,
        closedPr: false,
        reason: "Invalid base or head ref input (fail-closed)",
        matches: [],
      };
    }

    let compareRes;
    try {
      compareRes = await api.fetchCompareFiles(repoFull, baseBranch, headRef);
    } catch (err) {
      return {
        exitCode: 1,
        allowed: false,
        closedPr: false,
        reason: `GitHub compare API error (fail-closed): ${formatErrorMessage(err)}`,
        matches: [],
      };
    }

    const evalRes = evaluateChangedFiles(compareRes?.files, {
      maxFiles: MAX_COMPARE_FILES,
      truncated: Boolean(compareRes?.truncated),
      reportedChangedFiles:
        Number.isFinite(compareRes?.totalFiles) && compareRes.totalFiles >= MAX_PR_FILES
          ? compareRes.totalFiles
          : null,
    });

    return {
      exitCode: evalRes.blocked ? 1 : 0,
      allowed: !evalRes.blocked,
      closedPr: false,
      reason: evalRes.reason,
      matches: evalRes.matches,
      fileCount: Array.isArray(compareRes?.files) ? compareRes.files.length : 0,
    };
  }

  if (mode === "pull_request_target") {
    // NEVER exempt PR author === repo owner; all PRs are evaluated identically.
    const num = Number(prNumber);
    if (!Number.isInteger(num) || num <= 0) {
      return {
        exitCode: 1,
        allowed: false,
        closedPr: false,
        reason: "Invalid PR number (fail-closed)",
        matches: [],
      };
    }

    let prFilesRes;
    try {
      prFilesRes = await api.fetchPrFiles(repoFull, num);
    } catch (err) {
      const reason = `GitHub PR files API error (fail-closed): ${formatErrorMessage(err)}`;
      const markedPr = await markAndComment({
        api,
        repoFull,
        prNumber: num,
        reason,
        overrideReason: null,
        matches: [],
      });
      return {
        exitCode: 1,
        allowed: false,
        closedPr: false,
        markedPr,
        prAuthor: sanitizeForText(prAuthor),
        reason,
        matches: [],
      };
    }

    const reported =
      reportedChangedFiles != null && Number.isFinite(Number(reportedChangedFiles))
        ? Number(reportedChangedFiles)
        : prFilesRes?.reportedChangedFiles != null &&
            Number.isFinite(Number(prFilesRes.reportedChangedFiles))
          ? Number(prFilesRes.reportedChangedFiles)
          : null;

    const evalRes = evaluateChangedFiles(prFilesRes?.files, {
      maxFiles: MAX_PR_FILES,
      truncated: Boolean(prFilesRes?.truncated),
      reportedChangedFiles: reported,
    });

    const fileCount = Array.isArray(prFilesRes?.files) ? prFilesRes.files.length : 0;

    if (!evalRes.blocked) {
      try {
        await clearMark({ api, repoFull, prNumber: num, labels: await api.fetchPrLabels(repoFull, num) });
      } catch (err) {
        console.error(`WARN: Could not check the mark on PR #${num}: ${formatErrorMessage(err)}`);
      }
      return {
        exitCode: 0,
        allowed: true,
        closedPr: false,
        prAuthor: sanitizeForText(prAuthor),
        reason: evalRes.reason,
        matches: [],
        fileCount,
      };
    }

    if (evalRes.hardBlock) {
      const markedPr = await markAndComment({
        api,
        repoFull,
        prNumber: num,
        reason: evalRes.reason,
        overrideReason: "Override labels cannot bypass empty or truncated/over-limit PR diffs",
        matches: evalRes.matches,
      });
      return {
        exitCode: 1,
        allowed: false,
        closedPr: false,
        markedPr,
        hardBlock: true,
        prAuthor: sanitizeForText(prAuthor),
        reason: evalRes.reason,
        matches: evalRes.matches,
        fileCount,
      };
    }

    let labels;
    let events;
    try {
      labels = await api.fetchPrLabels(repoFull, num);
      events = await api.fetchPrEvents(repoFull, num);
    } catch (err) {
      const reason = `GitHub label/event API error (fail-closed): ${formatErrorMessage(err)}`;
      const markedPr = await markAndComment({
        api,
        repoFull,
        prNumber: num,
        reason,
        overrideReason: null,
        matches: evalRes.matches,
      });
      return {
        exitCode: 1,
        allowed: false,
        closedPr: false,
        markedPr,
        prAuthor: sanitizeForText(prAuthor),
        reason,
        matches: evalRes.matches,
        fileCount,
      };
    }

    const override = hasValidHumanOwnerOverride({
      labels,
      events,
      expectedOwner,
      overrideLabel: OVERRIDE_LABEL,
    });

    if (override.approved) {
      await clearMark({ api, repoFull, prNumber: num, labels });
      return {
        exitCode: 0,
        allowed: true,
        closedPr: false,
        overrideApproved: true,
        prAuthor: sanitizeForText(prAuthor),
        reason: override.reason,
        matches: evalRes.matches,
        fileCount,
      };
    }

    const markedPr = await markAndComment({
      api,
      repoFull,
      prNumber: num,
      reason: evalRes.reason,
      overrideReason: override.reason,
      matches: evalRes.matches,
    });

    return {
      exitCode: 1,
      allowed: false,
      closedPr: false,
      markedPr,
      overrideApproved: false,
      overrideReason: override.reason,
      prAuthor: sanitizeForText(prAuthor),
      reason: evalRes.reason,
      matches: evalRes.matches,
      fileCount,
    };
  }

  return {
    exitCode: 1,
    allowed: false,
    closedPr: false,
    reason: `Unsupported trigger mode '${sanitizeForText(mode)}' (fail-closed)`,
    matches: [],
  };
}

function parseNextLink(linkHeader) {
  if (!linkHeader || typeof linkHeader !== "string") return null;
  const parts = linkHeader.split(",");
  for (const part of parts) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim());
    if (m) return m[1];
  }
  return null;
}

export function createGitHubApi(token, fetchImpl = fetch) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "oilgate-stitch-loop-path-guard",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  async function requestJson(url, options = {}) {
    const res = await fetchImpl(url, {
      ...options,
      headers: {
        ...headers,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      let bodyText = "";
      try {
        bodyText = (await res.text()).slice(0, 300);
      } catch {
        // ignore body read error
      }
      throw new Error(`HTTP ${res.status} for ${options.method || "GET"} ${new URL(url).pathname}: ${sanitizeForText(bodyText)}`);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    return { data, nextUrl: parseNextLink(res.headers.get("link")) };
  }

  async function paginateArray(startUrl, maxPages, failOnTruncate) {
    const items = [];
    let url = startUrl;
    let page = 0;
    let truncated = false;

    while (url && page < maxPages) {
      const { data, nextUrl } = await requestJson(url);
      if (!Array.isArray(data)) {
        throw new Error(`Expected array response from ${new URL(url).pathname}`);
      }
      items.push(...data);
      url = nextUrl;
      page += 1;
    }

    if (url) {
      if (failOnTruncate) {
        throw new Error(`Pagination exceeded ${maxPages} pages (fail-closed)`);
      }
      truncated = true;
    }

    return { items, truncated };
  }

  return {
    async fetchPrFiles(repoFull, prNumber) {
      const url = `https://api.github.com/repos/${repoFull}/pulls/${prNumber}/files?per_page=100`;
      const { items, truncated } = await paginateArray(url, MAX_PAGINATION_PAGES, false);
      return {
        files: items,
        truncated: truncated || items.length >= MAX_PR_FILES,
      };
    },

    async fetchPrLabels(repoFull, prNumber) {
      const url = `https://api.github.com/repos/${repoFull}/issues/${prNumber}/labels?per_page=100`;
      const { items } = await paginateArray(url, MAX_PAGINATION_PAGES, true);
      return items;
    },

    async fetchPrEvents(repoFull, prNumber) {
      const url = `https://api.github.com/repos/${repoFull}/issues/${prNumber}/events?per_page=100`;
      const { items } = await paginateArray(url, MAX_PAGINATION_PAGES, true);
      return items;
    },

    async fetchCompareFiles(repoFull, baseBranch, headRef) {
      const spec = `${encodeURIComponent(baseBranch)}...${encodeURIComponent(headRef)}`;
      const url = `https://api.github.com/repos/${repoFull}/compare/${spec}`;
      const { data, nextUrl } = await requestJson(url);
      const files = Array.isArray(data?.files) ? data.files : null;
      return {
        files,
        truncated: Boolean(nextUrl) || (Array.isArray(files) && files.length >= MAX_COMPARE_FILES),
        totalFiles: Array.isArray(files) ? files.length : null,
      };
    },

    async addLabel(repoFull, prNumber, label) {
      const url = `https://api.github.com/repos/${repoFull}/issues/${prNumber}/labels`;
      await requestJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labels: [label] }),
      });
    },

    async removeLabel(repoFull, prNumber, label) {
      const url = `https://api.github.com/repos/${repoFull}/issues/${prNumber}/labels/${encodeURIComponent(label)}`;
      await requestJson(url, { method: "DELETE" });
    },

    async commentPr(repoFull, prNumber, body) {
      const url = `https://api.github.com/repos/${repoFull}/issues/${prNumber}/comments`;
      await requestJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
    },
  };
}

async function runCli() {
  const token = process.env.GH_TOKEN || "";
  const mode = process.env.GITHUB_EVENT_NAME || "";
  const repoFull = process.env.REPO_FULL || "";
  const expectedOwner = process.env.REPO_OWNER || DEFAULT_ALLOWED_APPROVER;
  const baseBranch = process.env.DEFAULT_BRANCH || "main";
  const headRef = process.env.DISPATCH_HEAD || "";
  const prNumber = process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : null;
  const prAuthor = process.env.PR_AUTHOR || "";
  const prState = process.env.PR_STATE || "";
  const reportedChangedFiles =
    process.env.PR_CHANGED_FILES !== undefined && process.env.PR_CHANGED_FILES !== ""
      ? Number(process.env.PR_CHANGED_FILES)
      : null;

  if (!token) {
    console.error("ERROR: GH_TOKEN is missing (fail-closed).");
    process.exitCode = 1;
    return;
  }

  const api = createGitHubApi(token);
  const result = await evaluateGuard({
    mode,
    repoFull,
    prNumber,
    prAuthor,
    prState,
    reportedChangedFiles,
    baseBranch,
    headRef,
    expectedOwner,
    api,
  });

  console.log(`Stitch Loop Path Guard — mode=${sanitizeForText(mode)} repo=${sanitizeForText(repoFull)}`);
  if (mode === "pull_request_target") {
    console.log(`PR #${sanitizeForText(prNumber)} author=${sanitizeForText(prAuthor)} state=${sanitizeForText(prState)}`);
  } else if (mode === "workflow_dispatch") {
    console.log(`Compare ${sanitizeForText(baseBranch)}...${sanitizeForText(headRef)} (report-only; nothing closed)`);
  }
  console.log(`Files checked: ${result.fileCount ?? 0}`);
  console.log(`Decision: ${result.allowed ? "PASS" : "BLOCK"} — ${sanitizeForText(result.reason)}`);
  if (result.overrideReason) {
    console.log(`Override check: ${sanitizeForText(result.overrideReason)}`);
  }
  if (result.markedPr) {
    console.log(`Action: PR marked ${NEEDS_YES_LABEL} and left open.`);
  }
  if (Array.isArray(result.matches) && result.matches.length > 0) {
    console.log("Protected path matches:");
    for (const m of result.matches) {
      console.log(
        `  - [${sanitizeForText(m.field)}] ${sanitizeForText(m.path)} (${(m.rules || []).map(sanitizeForText).join(", ")})`,
      );
    }
  }

  if (!result.allowed) {
    console.error(`::error::Stitch Loop Path Guard blocked: ${sanitizeForText(result.reason)}`);
  }
  process.exitCode = result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    console.error(`::error::Stitch Loop Path Guard unexpected failure (fail-closed): ${formatErrorMessage(err)}`);
    process.exitCode = 1;
  });
}
