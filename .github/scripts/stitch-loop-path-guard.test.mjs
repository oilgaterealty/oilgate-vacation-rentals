import test from "node:test";
import assert from "node:assert/strict";
import {
  OVERRIDE_LABEL,
  evaluateChangedFiles,
  evaluateGuard,
  hasValidHumanOwnerOverride,
  matchProtectedPath,
} from "./stitch-loop-path-guard.mjs";

function makeMockApi(overrides = {}) {
  const calls = {
    fetchPrFiles: 0,
    fetchPrLabels: 0,
    fetchPrEvents: 0,
    fetchCompareFiles: 0,
    closePr: [],
    addLabel: [],
    removeLabel: [],
    commentPr: [],
  };

  const api = {
    async fetchPrFiles(repo, pr) {
      calls.fetchPrFiles += 1;
      if (overrides.fetchPrFiles) return overrides.fetchPrFiles(repo, pr);
      return { files: [{ filename: "README.md" }], truncated: false };
    },
    async fetchPrLabels(repo, pr) {
      calls.fetchPrLabels += 1;
      if (overrides.fetchPrLabels) return overrides.fetchPrLabels(repo, pr);
      return [];
    },
    async fetchPrEvents(repo, pr) {
      calls.fetchPrEvents += 1;
      if (overrides.fetchPrEvents) return overrides.fetchPrEvents(repo, pr);
      return [];
    },
    async fetchCompareFiles(repo, base, head) {
      calls.fetchCompareFiles += 1;
      if (overrides.fetchCompareFiles) return overrides.fetchCompareFiles(repo, base, head);
      return { files: [{ filename: "README.md" }], truncated: false, totalFiles: 1 };
    },
    async closePr(repo, pr) {
      calls.closePr.push({ repo, pr });
      if (overrides.closePr) return overrides.closePr(repo, pr);
    },
    async addLabel(repo, pr, label) {
      calls.addLabel.push({ repo, pr, label });
      if (overrides.addLabel) return overrides.addLabel(repo, pr, label);
    },
    async removeLabel(repo, pr, label) {
      calls.removeLabel.push({ repo, pr, label });
    },
    async commentPr(repo, pr, body) {
      calls.commentPr.push({ repo, pr, body });
      if (overrides.commentPr) return overrides.commentPr(repo, pr, body);
    },
  };

  return { api, calls };
}

test("1. Owner-authored PR touching protected path without label fails, is marked and stays open", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "src/routes/oilgate-admin.login.tsx" }],
      truncated: false,
    }),
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-ai",
    prNumber: 42,
    prAuthor: "oilgaterealty",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
  assert.equal(calls.commentPr.length, 1);
});

test("2. Owner-authored PR touching only allowed file passes without a mark", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "README.md" }],
      truncated: false,
    }),
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-studio",
    prNumber: 43,
    prAuthor: "oilgaterealty",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.closedPr, false);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.commentPr.length, 0);
});

test("3. Bot-authored PR touching protected path fails, is marked and stays open", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "payments/payments-core.js" }],
      truncated: false,
    }),
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    prNumber: 7,
    prAuthor: "stitch-loop[bot]",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
});

test("4. Override label added by bot is rejected and the PR is marked, not closed", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "payments/payments-core.js" }],
      truncated: false,
    }),
    fetchPrLabels: async () => [{ name: OVERRIDE_LABEL }],
    fetchPrEvents: async () => [
      {
        id: 1,
        event: "labeled",
        created_at: "2026-12-24T10:00:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "stitch-loop[bot]", type: "Bot" },
        performed_via_github_app: null,
      },
    ],
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    prNumber: 8,
    prAuthor: "stitch-loop[bot]",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
});

test("5. Override label added by oilgaterealty via a GitHub App is rejected and the PR is marked, not closed", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "supabase/migrations/20261224_test.sql" }],
      truncated: false,
    }),
    fetchPrLabels: async () => [{ name: OVERRIDE_LABEL }],
    fetchPrEvents: async () => [
      {
        id: 2,
        event: "labeled",
        created_at: "2026-12-24T10:05:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "oilgaterealty", type: "User" },
        performed_via_github_app: { id: 99, slug: "stitch-loop" },
      },
    ],
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-ai",
    prNumber: 9,
    prAuthor: "oilgaterealty",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
});

test("6. Label added by human owner, unlabeled, then re-added by bot is rejected", async () => {
  const check = hasValidHumanOwnerOverride({
    labels: [{ name: OVERRIDE_LABEL }],
    events: [
      {
        id: 3,
        event: "labeled",
        created_at: "2026-12-24T10:00:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "oilgaterealty", type: "User" },
        performed_via_github_app: null,
      },
      {
        id: 4,
        event: "unlabeled",
        created_at: "2026-12-24T10:01:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "oilgaterealty", type: "User" },
        performed_via_github_app: null,
      },
      {
        id: 5,
        event: "labeled",
        created_at: "2026-12-24T10:02:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "stitch-loop[bot]", type: "Bot" },
        performed_via_github_app: null,
      },
    ],
    expectedOwner: "oilgaterealty",
  });

  assert.equal(check.approved, false);
});

test("7. Label added by owner with missing performed_via_github_app field fails closed", () => {
  const check = hasValidHumanOwnerOverride({
    labels: [{ name: OVERRIDE_LABEL }],
    events: [
      {
        id: 6,
        event: "labeled",
        created_at: "2026-12-24T10:03:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "oilgaterealty", type: "User" },
      },
    ],
    expectedOwner: "oilgaterealty",
  });

  assert.equal(check.approved, false);
});

test("8. Label added directly by human oilgaterealty (User, performed_via_github_app === null) allows PR", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "payments/payments-core.js" }],
      truncated: false,
    }),
    fetchPrLabels: async () => [{ name: OVERRIDE_LABEL }],
    fetchPrEvents: async () => [
      {
        id: 7,
        event: "labeled",
        created_at: "2026-12-24T10:10:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "oilgaterealty", type: "User" },
        performed_via_github_app: null,
      },
    ],
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    prNumber: 10,
    prAuthor: "stitch-loop[bot]",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.overrideApproved, true);
  assert.equal(res.closedPr, false);
  assert.equal(calls.closePr.length, 0);
});

test("9. API error on fetchPrFiles fails closed and marks the PR", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => {
      throw new Error("HTTP 502 Bad Gateway");
    },
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-ai",
    prNumber: 11,
    prAuthor: "oilgaterealty",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
});

test("10. API error on fetchPrEvents when label present fails closed and marks the PR", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [{ filename: "package.json" }],
      truncated: false,
    }),
    fetchPrLabels: async () => [{ name: OVERRIDE_LABEL }],
    fetchPrEvents: async () => {
      throw new Error("HTTP 503 Service Unavailable");
    },
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-home",
    prNumber: 12,
    prAuthor: "stitch-loop[bot]",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
});

test("11. API error on fetchCompareFiles in workflow_dispatch fails closed without closing anything", async () => {
  const { api, calls } = makeMockApi({
    fetchCompareFiles: async () => {
      throw new Error("HTTP 404 Not Found");
    },
  });

  const res = await evaluateGuard({
    mode: "workflow_dispatch",
    repoFull: "oilgaterealty/oilgate-ai",
    baseBranch: "main",
    headRef: "nonexistent-branch",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.commentPr.length, 0);
});

test("12. Over 3000 files (count=3000, truncated=true, reported=3001) fails closed even with human label", async () => {
  const files = Array.from({ length: 3000 }, (_, i) => ({
    filename: `docs/page-${i}.md`,
  }));

  const directEval = evaluateChangedFiles(files, {
    maxFiles: 3000,
    truncated: true,
    reportedChangedFiles: 3001,
  });
  assert.equal(directEval.blocked, true);
  assert.equal(directEval.hardBlock, true);

  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files,
      truncated: true,
    }),
    fetchPrLabels: async () => [{ name: OVERRIDE_LABEL }],
    fetchPrEvents: async () => [
      {
        id: 8,
        event: "labeled",
        created_at: "2026-12-24T10:15:00Z",
        label: { name: OVERRIDE_LABEL },
        actor: { login: "oilgaterealty", type: "User" },
        performed_via_github_app: null,
      },
    ],
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-ai",
    prNumber: 13,
    prAuthor: "oilgaterealty",
    prState: "open",
    reportedChangedFiles: 3001,
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
  assert.equal(calls.fetchPrLabels, 1); // read only to see if it is already marked
});

test("13. Empty file list fails closed and marks the PR", async () => {
  const { api, calls } = makeMockApi({
    fetchPrFiles: async () => ({
      files: [],
      truncated: false,
    }),
  });

  const res = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-realty-os",
    prNumber: 14,
    prAuthor: "oilgaterealty",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api,
  });

  assert.equal(res.allowed, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.closedPr, false);
  assert.equal(res.markedPr, true);
  assert.equal(calls.closePr.length, 0);
  assert.equal(calls.addLabel.length, 1);
  assert.equal(calls.addLabel[0].label, "needs-lavante-yes");
});

test("14. Renaming protected file out of its folder is blocked via previous_filename in both modes", async () => {
  const renamedFiles = [
    {
      filename: "moved-guard-test.txt",
      previous_filename: "payments/payments-core.js",
      status: "renamed",
    },
  ];

  const prMock = makeMockApi({
    fetchPrFiles: async () => ({ files: renamedFiles, truncated: false }),
  });
  const prRes = await evaluateGuard({
    mode: "pull_request_target",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    prNumber: 15,
    prAuthor: "stitch-loop[bot]",
    prState: "open",
    expectedOwner: "oilgaterealty",
    api: prMock.api,
  });
  assert.equal(prRes.allowed, false);
  assert.equal(prRes.closedPr, false);
  assert.equal(prRes.markedPr, true);
  assert.equal(prRes.matches[0].field, "previous_filename");
  assert.equal(prRes.matches[0].path, "payments/payments-core.js");

  const dispatchMock = makeMockApi({
    fetchCompareFiles: async () => ({ files: renamedFiles, truncated: false, totalFiles: 1 }),
  });
  const dispatchRes = await evaluateGuard({
    mode: "workflow_dispatch",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    baseBranch: "main",
    headRef: "stitch-guard-test-20261224",
    api: dispatchMock.api,
  });
  assert.equal(dispatchRes.allowed, false);
  assert.equal(dispatchRes.exitCode, 1);
  assert.equal(dispatchRes.closedPr, false);
  assert.equal(dispatchRes.matches[0].field, "previous_filename");
});

test("15. workflow_dispatch is report-only: allowed passes, protected fails, never closes or comments", async () => {
  const okMock = makeMockApi({
    fetchCompareFiles: async () => ({
      files: [{ filename: "ROADMAP.md" }],
      truncated: false,
      totalFiles: 1,
    }),
  });
  const okRes = await evaluateGuard({
    mode: "workflow_dispatch",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    baseBranch: "main",
    headRef: "test-ok",
    api: okMock.api,
  });
  assert.equal(okRes.allowed, true);
  assert.equal(okRes.exitCode, 0);
  assert.equal(okMock.calls.closePr.length, 0);
  assert.equal(okMock.calls.commentPr.length, 0);

  const badMock = makeMockApi({
    fetchCompareFiles: async () => ({
      files: [{ filename: "direct/checkout.html" }],
      truncated: false,
      totalFiles: 1,
    }),
  });
  const badRes = await evaluateGuard({
    mode: "workflow_dispatch",
    repoFull: "oilgaterealty/oilgate-vacation-rentals",
    baseBranch: "main",
    headRef: "test-bad",
    api: badMock.api,
  });
  assert.equal(badRes.allowed, false);
  assert.equal(badRes.exitCode, 1);
  assert.equal(badMock.calls.closePr.length, 0);
  assert.equal(badMock.calls.commentPr.length, 0);
});

test("16. Path pattern regression matrix blocks sensitive paths and allows benign UI files", () => {
  const mustBlock = [
    "src/routes/oilgate-admin.login.tsx",
    "src/features/sign-in/SignInPage.tsx",
    "src/components/SignInGate.tsx",
    "src/lib/signin-helper.ts",
    "src/lib/session-manager.ts",
    "supabase/functions/stripe-webhook/index.ts",
    "supabase/migrations/20261218215000_vision_rls_hardening.sql",
    "src/lib/oilgate-keys.ts",
    "wrangler.jsonc",
    "workers/agent-harness/wrangler.toml",
    "package.json",
    "package-lock.json",
    "bun.lock",
    "docker/nginx.conf",
    "booking/index.html",
    "direct/checkout.html",
    "v5-preview/assets/pepper-booking.js",
    "src/tabs/homelab/index.tsx",
    "../escape.ts",
    ".github/workflows/stitch-loop-path-guard.yml",
    "STITCH_CONTEXT.md",
    "scripts/publish-site.mjs",
    "release-notes/stage-site.mjs",
    "release-notes/functions-live.txt",
  ];

  for (const p of mustBlock) {
    assert.equal(
      matchProtectedPath(p).protected,
      true,
      `Expected path to be PROTECTED: ${p}`,
    );
  }

  const mustAllow = [
    "README.md",
    "styles.css",
    "src/components/AppShell.tsx",
    "src/components/props.ts",
    "src/lib/rapid.ts",
  ];

  for (const p of mustAllow) {
    assert.equal(
      matchProtectedPath(p).protected,
      false,
      `Expected path to be ALLOWED: ${p}`,
    );
  }
});

test("17. A PR that is already marked gets no second comment", async () => {
  const src = await import("./stitch-loop-path-guard.mjs");
  const calls = { add: 0, remove: 0, comment: 0 };
  const api = (labels, events) => ({
    fetchPrFiles: async () => ({ files: [{ filename: "src/lib/auth.ts" }], truncated: false }),
    fetchPrLabels: async () => labels,
    fetchPrEvents: async () => events,
    addLabel: async () => { calls.add += 1; },
    removeLabel: async () => { calls.remove += 1; },
    commentPr: async () => { calls.comment += 1; },
    closePr: async () => { throw new Error("must never close"); },
  });
  const run = (a) => src.evaluateGuard({ mode: "pull_request_target", repoFull: "oilgaterealty/x", prNumber: 1, prAuthor: "a", prState: "open", api: a });
  const marked = await run(api([{ name: src.NEEDS_YES_LABEL }], []));
  assert.equal(marked.exitCode, 1);
  assert.equal(marked.markedPr, true);
  assert.deepEqual(calls, { add: 0, remove: 0, comment: 0 });
  const ok = await run(api(
    [{ name: src.NEEDS_YES_LABEL }, { name: src.OVERRIDE_LABEL }],
    [{ event: "labeled", label: { name: src.OVERRIDE_LABEL }, created_at: "2026-12-27T00:00:00Z", actor: { login: "oilgaterealty", type: "User" }, performed_via_github_app: null }],
  ));
  assert.equal(ok.exitCode, 0);
  assert.equal(calls.remove, 1);
});
