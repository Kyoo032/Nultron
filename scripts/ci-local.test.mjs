import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  affectedWorkspaces,
  applyAffectedCommands,
  checkVitestLog,
  computeAffectedSelection,
  exitCodeFor,
  filterAffectedSteps,
  formatDuration,
  formatSummary,
  isGlobalTrigger,
  isSandboxBuildInput,
  judgeStep,
  parseArgs,
  partitionStepsByPhase,
  runWithConcurrency,
  sandboxNeedForSelection,
  selectSteps,
  stripAnsi,
  tscBuildInfoPath,
  workspaceGlobs,
} from "./ci-local.mjs";
import { runMain as runFormalSync } from "./formal-sync-check.mjs";

const STEPS = [
  { group: "install", name: "install", required: true },
  { group: "lint", name: "lint", required: true },
  { group: "tsc", name: "tsc:packages/core", required: true },
  { group: "tsc", name: "tsc:apps/web", required: true },
  { group: "audit", name: "audit:workspace", required: false },
  { group: "e2e", name: "e2e:playwright", required: true },
];
const names = (steps) => steps.map((s) => s.name);

test("the formal profile adds proof runs without adding them to default CI", () => {
  const formal = [
    { group: "formal", name: "formal:sync-check", required: false },
    { group: "formal", name: "formal:settle", required: true },
    { group: "formal", name: "formal:settle:hazard", required: true },
    { group: "formal", name: "formal:paid-gate", required: true },
    { group: "formal", name: "formal:gateway-key", required: true },
  ];
  assert.deepEqual(names(selectSteps(formal, parseArgs([]))), ["formal:sync-check"]);
  assert.deepEqual(names(selectSteps(formal, parseArgs(["--formal"]))), names(formal));
  assert.deepEqual(names(selectSteps(formal, parseArgs(["--only", "formal"]))), names(formal));
  assert.deepEqual(names(selectSteps(formal, parseArgs(["--only", "formal:settle:hazard"]))), ["formal:settle:hazard"]);
  assert.deepEqual(names(selectSteps(formal, parseArgs(["--formal", "--skip", "formal"]))), []);
});

test("an explicitly requested formal proof fails when Java is unavailable", (t) => {
  const emptyPath = mkdtempSync(join(tmpdir(), "formal-no-java-"));
  t.after(() => rmSync(emptyPath, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
  const runner = fileURLToPath(new URL("./ci-local.mjs", import.meta.url));
  assert.throws(
    () =>
      execFileSync(process.execPath, [runner, "--formal", "--only", "formal:settle"], {
        encoding: "utf8",
        env: { ...env, PATH: emptyPath },
      }),
    (error) =>
      error.status === 1 &&
      /Java 11\+ is not available/.test(error.stdout) &&
      /formal:settle \| FAIL/.test(error.stdout),
  );
});

test("the formal profile fails when a sync skill has no usable record; the advisory run only reports it", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "formal-sync-empty-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const required of [false, true]) {
    const calls = [];
    const exit = runFormalSync(required ? ["--root", repo, "--require-history"] : ["--root", repo], {
      log: (line) => calls.push(line),
      error: (line) => calls.push(line),
      exit: () => undefined,
    });
    assert.equal(exit, required ? 1 : 0);
    assert.match(calls.join("\n"), /formal verification skills found/);
  }
});

test("parseArgs reads repeatable --only/--skip in both spellings and the opt-in flags", () => {
  const args = parseArgs(["--only", "lint", "--only=tsc", "--skip", "tsc:apps/web", "--e2e", "--install"]);
  assert.deepEqual(args.only, ["lint", "tsc"]);
  assert.deepEqual(args.skip, ["tsc:apps/web"]);
  assert.equal(args.e2e, true);
  assert.equal(args.install, true);
});

test("parseArgs refuses unknown flags and a missing step name", () => {
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
  assert.throws(() => parseArgs(["--only"]), /needs a step name/);
  assert.throws(() => parseArgs(["--only", "--e2e"]), /needs a step name/);
  assert.throws(() => parseArgs(["--skip="]), /needs a step name/);
});

test("selectSteps leaves install and e2e out unless asked for", () => {
  assert.deepEqual(names(selectSteps(STEPS, parseArgs([]))), [
    "lint",
    "tsc:packages/core",
    "tsc:apps/web",
    "audit:workspace",
  ]);
  assert.deepEqual(names(selectSteps(STEPS, parseArgs(["--e2e", "--install"]))), names(STEPS));
});

test("selectSteps matches --only by group or by full name, and --only enables an opt-in step", () => {
  assert.deepEqual(names(selectSteps(STEPS, parseArgs(["--only", "tsc"]))), ["tsc:packages/core", "tsc:apps/web"]);
  assert.deepEqual(names(selectSteps(STEPS, parseArgs(["--only", "tsc:apps/web", "--only", "e2e"]))), [
    "tsc:apps/web",
    "e2e:playwright",
  ]);
});

test("selectSteps applies --skip after --only", () => {
  assert.deepEqual(names(selectSteps(STEPS, parseArgs(["--only", "tsc", "--skip", "tsc:packages/core"]))), [
    "tsc:apps/web",
  ]);
  assert.deepEqual(names(selectSteps(STEPS, parseArgs(["--e2e", "--skip", "e2e"]))), [
    "lint",
    "tsc:packages/core",
    "tsc:apps/web",
    "audit:workspace",
  ]);
});

test("exitCodeFor fails only on a required step", () => {
  assert.equal(exitCodeFor([]), 0);
  assert.equal(
    exitCodeFor([
      { required: true, status: "pass" },
      { required: false, status: "fail" },
    ]),
    0,
  );
  assert.equal(
    exitCodeFor([
      { required: true, status: "fail" },
      { required: false, status: "pass" },
    ]),
    1,
  );
});

test("formatSummary is a markdown table with a verdict line", () => {
  const summary = formatSummary([
    { name: "lint", required: true, status: "pass", durationMs: 1500 },
    { name: "tsc:apps/web", required: true, status: "fail", durationMs: 61_000 },
    { name: "audit:workspace", required: false, status: "fail", durationMs: 200 },
  ]);
  const lines = summary.split("\n");
  assert.equal(lines[0], "| step | status | duration |");
  assert.equal(lines[2], "| lint | pass | 1.5 s |");
  assert.equal(lines[3], "| tsc:apps/web | FAIL | 1m 1s |");
  assert.equal(lines[4], "| audit:workspace | warn (advisory) | 200 ms |");
  assert.equal(lines.at(-1), "FAIL: 1 required step(s) failed, 1 advisory warning(s).");
  assert.match(
    formatSummary([{ name: "lint", required: true, status: "pass", durationMs: 1 }]),
    /OK: every required step passed\.$/,
  );
});

test("formatDuration picks a readable unit", () => {
  assert.equal(formatDuration(999), "999 ms");
  assert.equal(formatDuration(12_340), "12.3 s");
  assert.equal(formatDuration(125_000), "2m 5s");
});

test("workspaceGlobs reads pnpm-workspace.yaml entries, quoted or not", () => {
  assert.deepEqual(workspaceGlobs("packages:\n  - \"apps/*\"\n  - packages/*\n  - 'tools' # comment\n"), [
    "apps/*",
    "packages/*",
    "tools",
  ]);
});

// ---------------------------------------------------------------------------------------------
// A vitest step that ran nothing must not read as a pass
// ---------------------------------------------------------------------------------------------
//
// 2026-10-01: `apps/portal` run under an admin token could not start its embedded Postgres, vitest
// logged "No test files found ... Unhandled Error" and still exited 0, and ci-local printed `pass`.
// Exit code alone says "the process ended", not "tests ran", so a vitest step also needs the
// `Tests  N passed` summary line in its own log. The fixtures below are lines copied from real logs.

const ESC = String.fromCharCode(27);
const ansi = (code, text) => `${ESC}[${code}m${text}${ESC}[0m`;
/** The summary exactly as vitest 3 prints it when FORCE_COLOR is on (a real core log, 2026-10-01). */
const COLOURED_SUMMARY = `${ESC}[2m      Tests ${ESC}[22m ${ESC}[1m${ESC}[32m2795 passed${ESC}[39m${ESC}[22m${ESC}[2m | ${ESC}[22m${ESC}[33m1 skipped${ESC}[39m${ESC}[90m (2796)${ESC}[39m`;
const FILES_ONLY = " Test Files  1 passed (1)";

test("stripAnsi removes colour codes and leaves the text", () => {
  assert.equal(stripAnsi(`${ansi(31, "red")} and ${ansi("1;42", "bold")}`), "red and bold");
  assert.equal(stripAnsi("plain"), "plain");
});

test("checkVitestLog accepts the summary with one space or two, plain or coloured", () => {
  assert.deepEqual(checkVitestLog("      Tests  41 passed (41)\n"), { ok: true, passed: 41 });
  assert.deepEqual(checkVitestLog("Tests 7 passed (7)\n"), { ok: true, passed: 7 });
  assert.deepEqual(checkVitestLog(`${COLOURED_SUMMARY}\n`), { ok: true, passed: 2795 });
});

test("checkVitestLog reads the passed count out of a mixed summary", () => {
  assert.equal(checkVitestLog(" Tests  1 failed | 40 passed (41)\n").passed, 40);
  assert.equal(checkVitestLog(" Tests  1 failed | 2 skipped | 40 passed | 1 todo (44)\n").passed, 40);
  assert.equal(checkVitestLog(" Tests  40 passed | 1 skipped (41)\n").passed, 40);
});

test("checkVitestLog fails the portal log that found no tests and still exited 0", () => {
  const portal = [
    "$ node vitest.mjs run",
    `${ESC}[1m${ESC}[46m RUN ${ESC}[49m${ESC}[22m ${ESC}[36mv3.2.7 ${ESC}[39m`,
    "Execution of PostgreSQL by a user with administrative permissions is not",
    `${ESC}[31mNo test files found, exiting with code 1`,
    `${ESC}[31m${ESC}[1m Unhandled Error ${ESC}[22m`,
    "[ci-local] exit 0",
  ].join("\n");
  const verdict = checkVitestLog(portal);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.passed, 0);
  assert.match(verdict.reason, /no tests ran/i);
  assert.match(verdict.reason, /Tests N passed/);
});

test("checkVitestLog fails an empty log, a files-only line and an all-skipped run", () => {
  assert.equal(checkVitestLog("").ok, false);
  assert.equal(checkVitestLog(FILES_ONLY).ok, false);
  assert.equal(checkVitestLog(" Tests  3 skipped (3)\n").ok, false);
  assert.equal(checkVitestLog(" Tests  0 passed (0)\n").ok, false);
});

test("checkVitestLog does not take a test title that mentions the word for the summary", () => {
  const log = " ✓ src/a.test.ts (2 tests) 5ms\n  Tests the retry. 5 passed through\n[ci-local] exit 0\n";
  assert.equal(checkVitestLog(log).ok, false);
});

test("checkVitestLog tolerates CRLF line endings", () => {
  assert.equal(checkVitestLog(" Test Files  1 passed (1)\r\n      Tests  9 passed (9)\r\n").passed, 9);
});

test("judgeStep passes a clean vitest step with a summary, and fails it without one", () => {
  const withSummary = judgeStep({ exitCodes: [0], requireTestSummary: true, logText: COLOURED_SUMMARY });
  assert.deepEqual(withSummary, { status: "pass" });

  const portal = judgeStep({
    exitCodes: [0],
    requireTestSummary: true,
    logText: "No test files found\n[ci-local] exit 0\n",
  });
  assert.equal(portal.status, "fail");
  assert.match(portal.reason, /no tests ran/i);
});

test("judgeStep leaves every other kind of step to its exit code", () => {
  assert.deepEqual(judgeStep({ exitCodes: [0], logText: "no summary line here" }), { status: "pass" });
  assert.deepEqual(judgeStep({ exitCodes: [0, 0], requireTestSummary: false, logText: "" }), { status: "pass" });
});

test("judgeStep says why a step failed: the exit code, or a tool that was not installed", () => {
  assert.deepEqual(judgeStep({ exitCodes: [0, 2], logText: "" }), { status: "fail", reason: "exit code 2" });
  assert.deepEqual(judgeStep({ exitCodes: [], note: "vitest not installed", logText: "" }), {
    status: "fail",
    reason: "vitest not installed",
  });
  // A failing vitest run already failed on its exit code; the missing summary is not piled on top.
  assert.deepEqual(judgeStep({ exitCodes: [1], requireTestSummary: true, logText: "" }), {
    status: "fail",
    reason: "exit code 1",
  });
});

test("formatSummary lists the reason a step failed under the table and keeps the verdict last", () => {
  const summary = formatSummary([
    { name: "lint", required: true, status: "pass", durationMs: 1 },
    {
      name: "test:apps/portal",
      required: true,
      status: "fail",
      durationMs: 25_600,
      reason: "vitest printed no `Tests N passed` summary line, so no tests ran",
    },
  ]);
  const lines = summary.split("\n");
  assert.equal(lines[3], "| test:apps/portal | FAIL | 25.6 s |");
  assert.ok(lines.includes("- test:apps/portal: vitest printed no `Tests N passed` summary line, so no tests ran"));
  assert.equal(lines.at(-1), "FAIL: 1 required step(s) failed.");
  // And a run with no failures carries no reasons block at all.
  assert.ok(!formatSummary([{ name: "lint", required: true, status: "pass", durationMs: 1 }]).includes("Reasons"));
});

test("--help lists sandbox:integration as a required step beside the advisory manifest check", () => {
  const help = execFileSync(process.execPath, [fileURLToPath(new URL("./ci-local.mjs", import.meta.url)), "--help"], {
    encoding: "utf8",
  });
  const rows = help.split("\n").filter((line) => line.trim().startsWith("sandbox"));
  const integration = rows.find((line) => line.includes("sandbox:integration"));
  assert.ok(integration, `no sandbox:integration row in:\n${help}`);
  assert.ok(!integration.includes("(advisory)"), "the engine run must be required");
  assert.ok(rows.some((line) => line.includes("sandbox:manifest") && line.includes("(advisory)")));
});

// ---------------------------------------------------------------------------------------------
// Affected selection & bounded parallel scheduling
// ---------------------------------------------------------------------------------------------

const MOCK_WORKSPACES = [
  { dir: "apps/portal", pkg: { name: "@agentforge/portal", dependencies: {} } },
  {
    dir: "apps/web",
    pkg: {
      name: "@agentforge/web",
      dependencies: { "@agentforge/core": "workspace:*", "@agentforge/host": "workspace:*" },
    },
  },
  { dir: "packages/core", pkg: { name: "@agentforge/core", dependencies: {} } },
  {
    dir: "packages/db",
    pkg: {
      name: "@agentforge/db",
      dependencies: { "@agentforge/core": "workspace:*", "@agentforge/university": "workspace:*" },
    },
  },
  {
    dir: "packages/host",
    pkg: {
      name: "@agentforge/host",
      dependencies: {
        "@agentforge/core": "workspace:*",
        "@agentforge/db": "workspace:*",
        "@agentforge/legal": "workspace:*",
      },
    },
  },
  { dir: "packages/legal", pkg: { name: "@agentforge/legal", dependencies: { "@agentforge/core": "workspace:*" } } },
  {
    dir: "packages/university",
    pkg: { name: "@agentforge/university", dependencies: { "@agentforge/core": "workspace:*" } },
  },
];

const MOCK_ALL_STEPS = [
  { group: "where", name: "where-am-i", required: true },
  { group: "lint", name: "lint", required: true },
  ...MOCK_WORKSPACES.map(({ dir }) => ({ group: "tsc", name: `tsc:${dir}`, required: true })),
  ...MOCK_WORKSPACES.map(({ dir }) => ({ group: "test", name: `test:${dir}`, required: true })),
  { group: "node-test", name: "node-test:scripts", required: true },
  { group: "bundle", name: "bundle:plan-guard", required: true },
  { group: "audit", name: "audit:deployed", required: true },
  { group: "audit", name: "audit:workspace", required: false },
  { group: "maps", name: "maps:check", required: false },
  { group: "formal", name: "formal:sync-check", required: false },
  { group: "lanes", name: "lane-guard", required: true },
  { group: "lanes", name: "lane-guard:map", required: false },
  { group: "sandbox", name: "sandbox:manifest", required: false },
  { group: "sandbox", name: "sandbox:integration", required: true },
];

test("parseArgs parses --affected and --concurrency in both spellings and validates bounds", () => {
  assert.equal(parseArgs(["--affected"]).affected, "origin/dev");
  assert.equal(parseArgs(["--affected", "origin/main"]).affected, "origin/main");
  assert.equal(parseArgs(["--affected=abc123"]).affected, "abc123");
  assert.equal(parseArgs(["--affected", "--concurrency", "3"]).affected, "origin/dev");
  assert.equal(parseArgs(["--concurrency", "3"]).concurrency, 3);
  assert.equal(parseArgs(["--concurrency=1"]).concurrency, 1);
  assert.throws(() => parseArgs(["--affected="]), /--affected needs a git ref/);
  assert.throws(() => parseArgs(["--concurrency", "0"]), /--concurrency needs an integer/);
  assert.throws(() => parseArgs(["--concurrency=99"]), /--concurrency needs an integer/);
  assert.throws(() => parseArgs(["--concurrency=abc"]), /--concurrency needs an integer/);
});

test("affectedWorkspaces computes exact transitive closure and keeps test-only edits local", () => {
  assert.deepEqual([...affectedWorkspaces(["apps/portal/src/routes/mfa.ts"], MOCK_WORKSPACES)].sort(), ["apps/portal"]);
  assert.deepEqual([...affectedWorkspaces(["apps/web/components/a.tsx"], MOCK_WORKSPACES)].sort(), ["apps/web"]);
  assert.deepEqual([...affectedWorkspaces(["packages/host/src/router.ts"], MOCK_WORKSPACES)].sort(), [
    "apps/web",
    "packages/host",
  ]);
  assert.deepEqual([...affectedWorkspaces(["packages/core/src/errors.ts"], MOCK_WORKSPACES)].sort(), [
    "apps/web",
    "packages/core",
    "packages/db",
    "packages/host",
    "packages/legal",
    "packages/university",
  ]);
  // Test-only edits do not fan out into downstream workspaces that never import upstream test files.
  assert.deepEqual([...affectedWorkspaces(["packages/db/src/drizzle-journal.test.ts"], MOCK_WORKSPACES)].sort(), [
    "packages/db",
  ]);
  assert.deepEqual([...affectedWorkspaces(["packages/core/src/finance/x.property.test.ts"], MOCK_WORKSPACES)].sort(), [
    "packages/core",
  ]);
  assert.deepEqual([...affectedWorkspaces(["docs/internal/security-register.md"], MOCK_WORKSPACES)], []);
});

test("computeAffectedSelection fails closed to full suite on global triggers or unreadable git diff", () => {
  assert.equal(computeAffectedSelection(null, MOCK_WORKSPACES).full, true);
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "biome.json",
    "tsconfig.base.json",
    ".github/workflows/pr-validation.yml",
    "scripts/ci-local.mjs",
    "scripts/affected-tests.mjs",
  ]) {
    assert.equal(isGlobalTrigger(file), true, file);
    assert.equal(computeAffectedSelection([file], MOCK_WORKSPACES).full, true, file);
    assert.equal(computeAffectedSelection([], MOCK_WORKSPACES, [file]).full, true, `deleted:${file}`);
  }
  assert.equal(computeAffectedSelection(["apps/portal/src/config.ts"], MOCK_WORKSPACES).full, false);
});

test("filterAffectedSteps targets only affected checks for docs, portal, host, web, and code-runner PRs while --formal stays full", () => {
  const docsSelection = computeAffectedSelection(["docs/internal/maps/portal-service.md"], MOCK_WORKSPACES);
  const docsSteps = names(filterAffectedSteps(MOCK_ALL_STEPS, docsSelection, parseArgs(["--affected"])));
  assert.deepEqual(docsSteps, [
    "where-am-i",
    "lint",
    "maps:check",
    "formal:sync-check",
    "lane-guard",
    "lane-guard:map",
  ]);

  const portalSelection = computeAffectedSelection(["apps/portal/src/routes/mfa.ts"], MOCK_WORKSPACES);
  const portalSteps = names(filterAffectedSteps(MOCK_ALL_STEPS, portalSelection, parseArgs(["--affected"])));
  assert.ok(portalSteps.includes("tsc:apps/portal"));
  assert.ok(portalSteps.includes("test:apps/portal"));
  assert.ok(!portalSteps.includes("test:packages/host"));
  assert.ok(!portalSteps.includes("sandbox:integration"));
  assert.ok(!portalSteps.includes("bundle:plan-guard"));

  const hostOnlySelection = computeAffectedSelection(["packages/host/src/router.ts"], MOCK_WORKSPACES);
  const hostOnlySteps = names(filterAffectedSteps(MOCK_ALL_STEPS, hostOnlySelection, parseArgs(["--affected"])));
  assert.ok(hostOnlySteps.includes("tsc:packages/host"));
  assert.ok(hostOnlySteps.includes("test:packages/host"));
  assert.ok(hostOnlySteps.includes("tsc:apps/web"));
  assert.ok(hostOnlySteps.includes("test:apps/web"));
  // Host code is strictly forbidden from entering the browser Vite bundle (`renderer-imports.test.ts`).
  assert.ok(!hostOnlySteps.includes("bundle:plan-guard"));
  assert.ok(!hostOnlySteps.includes("sandbox:integration"));
  assert.ok(!hostOnlySteps.includes("test:apps/portal"));

  const webSelection = computeAffectedSelection(["apps/web/components/pricing.tsx"], MOCK_WORKSPACES);
  const webSteps = names(filterAffectedSteps(MOCK_ALL_STEPS, webSelection, parseArgs(["--affected"])));
  assert.ok(webSteps.includes("bundle:plan-guard"));

  const sandboxSelection = computeAffectedSelection(["packages/host/src/code-runner/run-code.ts"], MOCK_WORKSPACES);
  const sandboxSteps = names(filterAffectedSteps(MOCK_ALL_STEPS, sandboxSelection, parseArgs(["--affected"])));
  assert.ok(sandboxSteps.includes("sandbox:integration"));
  assert.ok(sandboxSteps.includes("sandbox:manifest"));

  // Per-workspace testPlans can skip unaffected downstream test suites and add cross-workspace sweep steps.
  const plans = new Map([
    ["packages/host", { mode: "files", files: ["src/data-sources/s3.test.ts"], reason: "1/500" }],
    ["packages/core", { mode: "files", files: ["src/provider-env-sweep.test.ts"], reason: "1/300" }],
    ["apps/web", { mode: "skip", files: [], reason: "no tests depend on changed symbols" }],
  ]);
  const plannedSteps = names(filterAffectedSteps(MOCK_ALL_STEPS, hostOnlySelection, parseArgs(["--affected"]), plans));
  assert.ok(plannedSteps.includes("tsc:apps/web"), "tsc still verifies cross-workspace types");
  assert.ok(!plannedSteps.includes("test:apps/web"), "unaffected web test suite skipped when testPlans says skip");
  assert.ok(plannedSteps.includes("test:packages/core"), "cross-workspace sweep step included");

  // Formal promotion runs NEVER filter steps even if --affected was somehow passed.
  const formalSteps = names(
    filterAffectedSteps(MOCK_ALL_STEPS, docsSelection, parseArgs(["--affected", "--formal"]), plans),
  );
  assert.deepEqual(formalSteps, names(MOCK_ALL_STEPS));
});

test("tscBuildInfoPath keys caches by checkout root and respects CI_LOCAL_NO_TSC_CACHE", () => {
  const a = tscBuildInfoPath("apps/web", "/tmp/worktree-a", { CI_LOCAL_TSC_CACHE_DIR: "/tmp/tsc-cache" });
  const b = tscBuildInfoPath("apps/web", "/tmp/worktree-b", { CI_LOCAL_TSC_CACHE_DIR: "/tmp/tsc-cache" });
  assert.ok(a?.startsWith("/tmp/tsc-cache/"));
  assert.ok(a?.endsWith("-apps_web.tsbuildinfo"));
  assert.notEqual(a, b);
  assert.equal(tscBuildInfoPath("apps/web", "/tmp/worktree-a", { CI_LOCAL_NO_TSC_CACHE: "1" }), null);
});

test("sandboxNeedForSelection shares one source of truth for resolver fallbacks, lockfiles, and sandbox tests", () => {
  // Resolver-only edit triggers full CI via isGlobalTrigger -> sandbox must be prepared (`verify`), never `none`.
  const resolverSel = computeAffectedSelection(["scripts/affected-tests.mjs"], MOCK_WORKSPACES);
  assert.equal(resolverSel.full, true);
  assert.equal(sandboxNeedForSelection(resolverSel), "verify");

  // Lockfile / builder helper / license changes force a fresh `rebuild` and include `sandbox:integration`.
  for (const file of [
    "scripts/sandbox-runtime.lock.json",
    "scripts/sandbox-runtime-lock.mjs",
    "scripts/sandbox-licenses/cpython.txt",
    "scripts/build-sandbox-runtime.mjs",
    "packages/host/src/code-runner/child/pyodide-child.mjs",
  ]) {
    assert.equal(isSandboxBuildInput(file), true, file);
    const sel = computeAffectedSelection([file], MOCK_WORKSPACES);
    assert.equal(sandboxNeedForSelection(sel), "rebuild", file);
    const selected = names(filterAffectedSteps(MOCK_ALL_STEPS, sel, parseArgs(["--affected"])));
    assert.ok(selected.includes("sandbox:integration"), `sandbox:integration for ${file}`);
    assert.ok(selected.includes("sandbox:manifest"), `sandbox:manifest for ${file}`);
  }

  // Sandbox integration test edit alone requires `sandbox:integration` and `verify`, while host skips it when plan says skip.
  const sandboxTestSel = computeAffectedSelection(
    ["packages/host/src/code-runner/sandbox.integration.test.ts"],
    MOCK_WORKSPACES,
  );
  assert.equal(sandboxNeedForSelection(sandboxTestSel), "verify");
  const plans = new Map([["packages/host", { mode: "skip", files: [], reason: "owned by sandbox:integration" }]]);
  const selected = names(filterAffectedSteps(MOCK_ALL_STEPS, sandboxTestSel, parseArgs(["--affected"]), plans));
  assert.ok(selected.includes("sandbox:integration"));
  assert.ok(!selected.includes("test:packages/host"));

  // Unrelated docs PR skips sandbox completely.
  const docsSel = computeAffectedSelection(["docs/internal/unreleased.md"], MOCK_WORKSPACES);
  assert.equal(sandboxNeedForSelection(docsSel), "none");
  assert.equal(parseArgs(["--needs-sandbox", "abc123"]).needsSandbox, "abc123");
});

test("applyAffectedCommands narrows lint while preserving root lint flags, script tests, and targeted vitest steps", () => {
  const repoDir = fileURLToPath(new URL("..", import.meta.url));
  const selection = computeAffectedSelection(["scripts/ci-local.test.mjs"], MOCK_WORKSPACES);
  const steps = [
    {
      group: "lint",
      name: "lint",
      required: true,
      commands: [{ cmd: "node", args: ["biome", "check", "--formatter-enabled=false", "--assist-enabled=false", "."] }],
    },
    {
      group: "node-test",
      name: "node-test:scripts",
      required: true,
      commands: [{ cmd: "node", args: ["--test", "scripts/a.test.mjs", "scripts/ci-local.test.mjs"] }],
    },
    { group: "test", name: "test:packages/host", required: true, commands: [{ cmd: "node", args: ["vitest", "run"] }] },
  ];
  const plans = new Map([
    ["packages/host", { mode: "files", files: ["src/data-sources/s3.test.ts"], reason: "1/526" }],
  ]);
  const narrowed = applyAffectedCommands(steps, selection, plans, repoDir);
  assert.deepEqual(narrowed[0].commands[0].args, [
    "biome",
    "check",
    "--formatter-enabled=false",
    "--assist-enabled=false",
    "--no-errors-on-unmatched",
    "scripts/ci-local.test.mjs",
  ]);
  assert.deepEqual(narrowed[1].commands[0].args, ["--test", "scripts/ci-local.test.mjs"]);
  assert.deepEqual(narrowed[2].commands[0].args, ["vitest", "run", "src/data-sources/s3.test.ts"]);
});

test("partitionStepsByPhase separates preflight, static, and heaviest-first test phases and runWithConcurrency bounds workers", async () => {
  const { phase0, phase1, phase2 } = partitionStepsByPhase(MOCK_ALL_STEPS);
  assert.deepEqual(names(phase0), ["where-am-i"]);
  assert.ok(names(phase1).includes("lint"));
  assert.ok(names(phase1).includes("tsc:apps/web"));
  assert.ok(names(phase1).includes("bundle:plan-guard"));
  assert.equal(names(phase2)[0], "test:packages/host");
  assert.equal(names(phase2)[1], "sandbox:integration");

  let active = 0;
  let peak = 0;
  const output = await runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return item * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(output, [10, 20, 30, 40, 50, 60]);
});
