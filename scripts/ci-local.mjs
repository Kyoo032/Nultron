#!/usr/bin/env node
/**
 * Local CI. Since 2026-09-24 this is the only CI the repo has: Rizky dropped GitHub Actions, so
 * nothing checks a change unless someone runs this. Run it before any PR, merge or pack, and paste
 * the summary table it prints into the PR.
 *
 * Usage (repo root):
 *   node scripts/ci-local.mjs                 lint, tsc, unit tests, tooling tests, audit, doc checks
 *   node scripts/ci-local.mjs --install       also check `pnpm install --frozen-lockfile` first
 *   node scripts/ci-local.mjs --e2e           also run the Playwright stub suite (slow; off by default)
 *   node scripts/ci-local.mjs --formal        also require the formal checks (Java + pinned TLC)
 *   node scripts/ci-local.mjs --only tsc --only lint     run only these steps (group or full name)
 *   node scripts/ci-local.mjs --skip audit              run everything but these
 *
 * Every step runs even when an earlier one failed, so one run shows the whole picture. Exit code is
 * 1 when any REQUIRED step failed; ADVISORY steps are reported and never fail the run. Full output
 * of each step lands in `.ci-local/<timestamp>/<step>.log`, plus `summary.md` for the PR.
 *
 * A vitest step passes only when its log carries the `Tests  N passed` summary (N > 0), not merely
 * exit code 0: vitest exits 0 after "No test files found" when a global setup dies, and an empty run
 * is not a green one. `summary.md` lists the reason under every step that did not pass.
 *
 * Children are spawned with shell:false through `process.execPath` and each tool's JS entry, because
 * the extensionless `node_modules/.bin` shims cannot be exec'd on Windows. pnpm is resolved to its
 * `pnpm.cjs` (npm_execpath, CI_LOCAL_PNPM, or the npx cache); only when none is found does the
 * script fall back to `npx --yes pnpm@<version>` through a shell, with fixed arguments.
 *
 * What moved here from the deleted workflows: ci.yml (install, lint, unit tests, `node --test
 * scripts/*.test.mjs`, the deployed-closure audit gate, the advisory workspace audit) and e2e.yml
 * (Playwright with AGENTFORGE_RUNTIME=stub). desktop-mac.yml was a release build, not a check; the
 * mac build is `pnpm desktop:build:mac:docker` (apps/desktop/platform/macos/AGENTS.md).
 *
 * Required steps added for the lane rules: `where-am-i` (scripts/where-am-i.mjs, first; the folder must match its branch)
 * and `lane-guard` (scripts/lane-guard.mjs without --strict; never-promote paths, protected files without a `Lanes:` line,
 * brand literals in shared code). `--only where` or `--only lanes` runs them; `pnpm where` and `pnpm lane-guard` print
 * the lines on their own.
 *
 * Advisory steps (reported as `warn`, never fail the run): audit:workspace, maps:check, lane-guard:map (the map page rule,
 * `--strict`), edit:starters:check, videos:examples:check, sandbox:manifest.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeAffectedTestPlans, isTestFile } from "./affected-tests.mjs";
import { runMain as runFormalSync } from "./formal-sync-check.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STEP_TIMEOUT_MS = 30 * 60 * 1000;
/** Groups or individual steps that run only when requested. */
const OPT_IN = {
  install: "install",
  e2e: "e2e",
  "formal:settle": "formal",
  "formal:settle:hazard": "formal",
  "formal:paid-gate": "formal",
  "formal:gateway-key": "formal",
};
const optInFor = (step) => OPT_IN[step.name] ?? OPT_IN[step.group];
const SANDBOX_NOT_BUILT = "sandbox runtime not built; run pnpm sandbox:build";
const FORMAL_TOOLS_MISSING = "Java 11+ is not available; run pnpm ci:local --formal where it is installed";

/**
 * TLC needs a Java runtime. `--formal` installs nothing, so probe the same `java` the check spawns:
 * a missing binary, or one too old to report a version >= 11, means the shell has no runtime.
 */
export function javaSupportsTlc(probe = spawnSync("java", ["-version"], { encoding: "utf8", windowsHide: true })) {
  if (probe.error || probe.status !== 0) return false;
  const output = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`;
  const match = /version "(?:1\.)?(\d+)/.exec(output);
  return match !== null && Number(match[1]) >= 11;
}

// ---------------------------------------------------------------------------------------------
// Pure helpers (tested in ci-local.test.mjs)
// ---------------------------------------------------------------------------------------------

export function defaultConcurrency(cpus = os.cpus().length) {
  return Math.min(4, Math.max(2, Math.floor(Math.max(1, cpus) / 2)));
}

export function parseArgs(argv) {
  const args = {
    only: [],
    skip: [],
    e2e: false,
    install: false,
    formal: false,
    affected: null,
    needsSandbox: null,
    concurrency: defaultConcurrency(),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--e2e") args.e2e = true;
    else if (flag === "--install") args.install = true;
    else if (flag === "--formal") args.formal = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag === "--needs-sandbox") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args.needsSandbox = next;
        i += 1;
      } else {
        args.needsSandbox = "origin/dev";
      }
    } else if (flag.startsWith("--needs-sandbox=")) {
      const value = flag.slice("--needs-sandbox=".length);
      if (!value) throw new Error("--needs-sandbox needs a git ref");
      args.needsSandbox = value;
    } else if (flag === "--affected") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args.affected = next;
        i += 1;
      } else {
        args.affected = "origin/dev";
      }
    } else if (flag.startsWith("--affected=")) {
      const value = flag.slice("--affected=".length);
      if (!value) throw new Error("--affected needs a git ref");
      args.affected = value;
    } else if (flag === "--concurrency" || flag.startsWith("--concurrency=")) {
      const raw = flag === "--concurrency" ? argv[i + 1] : flag.slice("--concurrency=".length);
      if (flag === "--concurrency") i += 1;
      const n = Number(raw);
      if (!raw || !Number.isInteger(n) || n < 1 || n > 16) {
        throw new Error("--concurrency needs an integer between 1 and 16");
      }
      args.concurrency = n;
    } else if (flag === "--only" || flag === "--skip") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${flag} needs a step name`);
      args[flag.slice(2)].push(value);
      i += 1;
    } else if (flag.startsWith("--only=") || flag.startsWith("--skip=")) {
      const [key, value] = flag.slice(2).split("=");
      if (!value) throw new Error(`--${key} needs a step name`);
      args[key].push(value);
    } else throw new Error(`unknown argument: ${flag}`);
  }
  return args;
}

const normalizePath = (p) => p.replaceAll("\\", "/").replace(/^\.\//, "");

/** Files whose edits can affect every workspace or CI itself — always fall back to the full suite. */
export function isGlobalTrigger(filePath) {
  const f = normalizePath(filePath);
  return (
    f === "package.json" ||
    f === "pnpm-lock.yaml" ||
    f === "pnpm-workspace.yaml" ||
    f === "biome.json" ||
    f === "turbo.json" ||
    /^tsconfig(?:\.[^/]+)?\.json$/.test(f) ||
    f.startsWith(".github/workflows/") ||
    f === "scripts/ci-local.mjs" ||
    f === "scripts/affected-tests.mjs"
  );
}

/** Persistent per-checkout incremental TypeScript cache path (disabled on `--formal` promotions). */
export function tscBuildInfoPath(dir, rootDir = repoRoot, env = process.env) {
  if (env.CI_LOCAL_NO_TSC_CACHE === "1") return null;
  const cacheRoot = env.CI_LOCAL_TSC_CACHE_DIR?.trim() || path.join(os.tmpdir(), "nultron-tsc-cache");
  const repoHash = createHash("sha256").update(path.resolve(rootDir)).digest("hex").slice(0, 12);
  const slug = normalizePath(dir).replace(/[/:\\]/g, "_");
  return path.join(cacheRoot, `${repoHash}-${slug}.tsbuildinfo`);
}

/**
 * Transitive closure of workspaces affected by `changedFiles`.
 * Reads workspace `package.json` dependency edges dynamically so new internal deps are never missed.
 * Test-only changes inside a workspace keep that workspace selected without propagating into
 * downstream packages that never import upstream test files.
 */
export function affectedWorkspaces(changedFiles, workspaceList) {
  const nameToDir = new Map();
  for (const { dir, pkg } of workspaceList) {
    if (pkg?.name) nameToDir.set(pkg.name, normalizePath(dir));
  }
  const reverseDeps = new Map();
  for (const { dir, pkg } of workspaceList) {
    const d = normalizePath(dir);
    const deps = {
      ...(pkg?.dependencies ?? {}),
      ...(pkg?.devDependencies ?? {}),
      ...(pkg?.peerDependencies ?? {}),
      ...(pkg?.optionalDependencies ?? {}),
    };
    for (const depName of Object.keys(deps)) {
      const depDir = nameToDir.get(depName);
      if (!depDir || depDir === d) continue;
      if (!reverseDeps.has(depDir)) reverseDeps.set(depDir, new Set());
      reverseDeps.get(depDir).add(d);
    }
  }
  const affected = new Set();
  const queue = [];
  const queued = new Set();
  for (const raw of changedFiles) {
    const file = normalizePath(raw);
    for (const { dir } of workspaceList) {
      const d = normalizePath(dir);
      if (file === d || file.startsWith(`${d}/`)) {
        affected.add(d);
        if (!isTestFile(file) && !queued.has(d)) {
          queued.add(d);
          queue.push(d);
        }
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    for (const dependent of reverseDeps.get(current) ?? []) {
      affected.add(dependent);
      if (!queued.has(dependent)) {
        queued.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return affected;
}

export function computeAffectedSelection(changedFiles, workspaceList, deletedOrRenamed = []) {
  if (!Array.isArray(changedFiles)) {
    return {
      full: true,
      reason: "could not determine changed files from git",
      files: [],
      deletedOrRenamed: [],
      workspaces: new Set(),
    };
  }
  const files = changedFiles.map(normalizePath).filter(Boolean);
  const deleted = (Array.isArray(deletedOrRenamed) ? deletedOrRenamed : []).map(normalizePath).filter(Boolean);
  const globalHit = [...files, ...deleted].find(isGlobalTrigger);
  if (globalHit) {
    return {
      full: true,
      reason: `global config changed (${globalHit})`,
      files,
      deletedOrRenamed: deleted,
      workspaces: new Set(),
    };
  }
  return {
    full: false,
    reason: null,
    files,
    deletedOrRenamed: deleted,
    workspaces: affectedWorkspaces([...files, ...deleted], workspaceList),
  };
}

const ALWAYS_RUN_STEPS = new Set(["where-am-i", "lint", "lane-guard", "lane-guard:map", "formal:sync-check"]);

function anyFile(files, predicate) {
  return files.some(predicate);
}

/** Files that define or build the sandbox runtime artifact itself — require a fresh rebuild, not manifest reuse. */
export function isSandboxBuildInput(filePath) {
  const f = normalizePath(filePath);
  return (
    f === "scripts/build-sandbox-runtime.mjs" ||
    f === "scripts/sandbox-runtime-lock.mjs" ||
    f === "scripts/sandbox-runtime.lock.json" ||
    f.startsWith("scripts/sandbox-licenses/") ||
    f.startsWith("packages/host/src/code-runner/child/")
  );
}

/** True when `sandbox:manifest` and `sandbox:integration` must run for the touched files. */
export function hasSandboxChange(allTouched) {
  return anyFile(
    allTouched,
    (f) =>
      isSandboxBuildInput(f) ||
      f.startsWith("packages/host/src/code-runner/") ||
      (f.startsWith("packages/core/") && !isTestFile(f)) ||
      f.startsWith("vendor/sandbox-runtime/"),
  );
}

/**
 * Single source of truth shared between `.github/workflows/pr-validation.yml` (`--needs-sandbox`)
 * and `filterAffectedSteps`:
 * - `"rebuild"`: build inputs, lockfile, or global/lock triggers changed (must run `pnpm sandbox:build`).
 * - `"verify"`: sandbox tests/runtime or full fallback needs engines present (reuse verified manifest if valid, else build).
 * - `"none"`: sandbox is unaffected on this topic PR.
 */
export function sandboxNeedForSelection(selection) {
  const allTouched = [...(selection.files ?? []), ...(selection.deletedOrRenamed ?? [])];
  if (anyFile(allTouched, isSandboxBuildInput)) return "rebuild";
  if (selection.full) {
    // Package/lockfile/workflow changes can shift pinned sandbox npm/wheel inputs; rebuild cleanly.
    const depsOrWorkflow = anyFile(
      allTouched,
      (f) => f === "package.json" || f === "pnpm-lock.yaml" || f.startsWith(".github/workflows/"),
    );
    return depsOrWorkflow || allTouched.length === 0 ? "rebuild" : "verify";
  }
  return hasSandboxChange(allTouched) ? "verify" : "none";
}

export function filterAffectedSteps(steps, selection, args, testPlans = null) {
  if (selection.full || args.formal) return steps;
  const { files, workspaces } = selection;
  const deleted = selection.deletedOrRenamed ?? [];
  const allTouched = [...files, ...deleted];
  const hasWebBrowserChange = anyFile(
    allTouched,
    (f) =>
      f === "scripts/plan-bundle-guard.mjs" ||
      (f.startsWith("apps/web/") && !isTestFile(f)) ||
      (f.startsWith("packages/core/") && !isTestFile(f)),
  );
  const hasDepsChange = anyFile(
    allTouched,
    (f) => f === "pnpm-lock.yaml" || /(?:^|\/)package\.json$/.test(f) || f === "scripts/audit-deployed.mjs",
  );
  const hasScriptsOrDeploy =
    hasDepsChange ||
    anyFile(
      allTouched,
      (f) =>
        f.startsWith("scripts/") ||
        f.startsWith("webapp-deploy/") ||
        f === "lanes.json" ||
        f.startsWith("docs/public/"),
    );
  const sandboxNeeded = sandboxNeedForSelection(selection) !== "none";
  const hasMapsChange = anyFile(allTouched, (f) => f.startsWith("docs/internal/maps/") || f === "scripts/map-rot.mjs");
  const hasEditStarters = anyFile(
    allTouched,
    (f) => f === "scripts/edit-starters.mjs" || f.startsWith("apps/web/") || f.startsWith("packages/core/"),
  );
  const hasVideoExamples = anyFile(
    allTouched,
    (f) => f === "scripts/video-examples.mjs" || f.startsWith("apps/web/") || f.startsWith("packages/core/"),
  );

  return steps.filter((step) => {
    if (args.only.length > 0 && matches(step, args.only)) return true;
    if (optInFor(step)) return true;
    if (ALWAYS_RUN_STEPS.has(step.name)) return true;
    if (step.name.startsWith("tsc:")) {
      const dir = step.name.slice(step.name.indexOf(":") + 1);
      return workspaces.has(dir);
    }
    if (step.name.startsWith("test:")) {
      const dir = step.name.slice(step.name.indexOf(":") + 1);
      if (testPlans instanceof Map) {
        const plan = testPlans.get(dir);
        if (plan) return plan.mode !== "skip";
      }
      return workspaces.has(dir);
    }
    if (step.name === "node-test:scripts") return hasScriptsOrDeploy;
    if (step.name === "bundle:plan-guard") return hasWebBrowserChange;
    if (step.name === "audit:deployed" || step.name === "audit:workspace") return hasDepsChange;
    if (step.name === "sandbox:manifest" || step.name === "sandbox:integration") return sandboxNeeded;
    if (step.name === "maps:check") return hasMapsChange;
    if (step.name === "edit:starters:check") return hasEditStarters;
    if (step.name === "videos:examples:check") return hasVideoExamples;
    return true;
  });
}

const BIOME_EXT = /\.(?:[cm]?[jt]sx?|jsonc?|css)$/;

/**
 * Narrow individual step commands for `--affected` (never called on `--formal` or global triggers):
 * - `lint` checks only changed Biome-handled files (`--no-errors-on-unmatched`) instead of all 2,000+ files.
 * - `test:<dir>` passes the exact targeted test file list computed by `scripts/affected-tests.mjs`.
 * - `node-test:scripts` runs only changed `scripts/*.test.mjs` files when no runtime script/deploy file changed.
 */
export function applyAffectedCommands(steps, selection, testPlans, rootDir = repoRoot) {
  if (selection.full) return steps;
  const existingLintFiles = selection.files.filter((f) => BIOME_EXT.test(f) && existsSync(path.join(rootDir, f)));
  const allTouched = [...selection.files, ...(selection.deletedOrRenamed ?? [])];
  const scriptTestsOnly =
    allTouched.some((f) => /^scripts\/[^/]+\.test\.mjs$/.test(f)) &&
    !allTouched.some(
      (f) =>
        (f.startsWith("scripts/") && !/^scripts\/[^/]+\.test\.mjs$/.test(f)) ||
        f.startsWith("webapp-deploy/") ||
        f === "lanes.json" ||
        f.startsWith("docs/public/") ||
        /(?:^|\/)package\.json$/.test(f) ||
        f === "pnpm-lock.yaml",
    );
  const changedScriptTests = selection.files.filter(
    (f) => /^scripts\/[^/]+\.test\.mjs$/.test(f) && existsSync(path.join(rootDir, f)),
  );

  return steps.map((step) => {
    if (step.name === "lint" && step.commands.length === 1) {
      const cmd = step.commands[0];
      // Preserve every configured flag from `package.json`'s `lint` script (e.g.
      // `--formatter-enabled=false --assist-enabled=false`) and replace only the trailing `.` path.
      const baseArgs = cmd.args.at(-1) === "." ? cmd.args.slice(0, -1) : cmd.args;
      if (existingLintFiles.length > 0) {
        return {
          ...step,
          note: `targeted lint (${existingLintFiles.length} changed file(s))`,
          commands: [{ ...cmd, args: [...baseArgs, "--no-errors-on-unmatched", ...existingLintFiles] }],
        };
      }
      // Docs / non-Biome PR: verify Biome boots cleanly without scanning untouched source files.
      return {
        ...step,
        note: "targeted lint (0 Biome-checked files changed)",
        commands: [{ ...cmd, args: [...baseArgs, "--no-errors-on-unmatched", "README.md"] }],
      };
    }

    if (
      step.name === "node-test:scripts" &&
      scriptTestsOnly &&
      changedScriptTests.length > 0 &&
      step.commands.length === 1
    ) {
      const cmd = step.commands[0];
      return {
        ...step,
        note: `targeted script tests (${changedScriptTests.length} file(s))`,
        commands: [{ ...cmd, args: ["--test", ...changedScriptTests] }],
      };
    }

    if (step.name.startsWith("test:") && testPlans instanceof Map && step.commands.length === 1) {
      const dir = step.name.slice(step.name.indexOf(":") + 1);
      const plan = testPlans.get(dir);
      if (plan?.mode === "files" && plan.files.length > 0) {
        const cmd = step.commands[0];
        return {
          ...step,
          note: plan.reason,
          commands: [{ ...cmd, args: [...cmd.args, ...plan.files] }],
        };
      }
    }

    return step;
  });
}

const PHASE1_WEIGHT = {
  "tsc:apps/web": 100,
  "tsc:packages/host": 90,
  "tsc:packages/core": 70,
  "bundle:plan-guard": 60,
  "tsc:packages/db": 50,
  "node-test:scripts": 45,
  "tsc:apps/portal": 40,
  "tsc:packages/legal": 35,
  "tsc:packages/marketing": 35,
  "tsc:packages/university": 35,
  lint: 30,
  "audit:deployed": 25,
  "audit:workspace": 20,
};

const HEAVY_STEP_WEIGHT = {
  "test:packages/host": 100,
  "sandbox:integration": 90,
  "test:apps/web": 80,
  "test:apps/portal": 75,
  "test:packages/core": 60,
  "formal:settle": 55,
  "formal:settle:hazard": 55,
  "formal:paid-gate": 50,
  "formal:gateway-key": 50,
  "test:packages/db": 40,
};

/**
 * Split steps into 3 safe phases:
 * - phase0 (serial): preflight (`where-am-i`, `install`)
 * - phase1 (parallel, heaviest-first): single-threaded / read-only static & tooling checks (`tsc:*`, `lint`, `audit:*`, `lane-guard*`, `bundle:*`, `node-test:*`)
 * - phase2 (serial, heaviest-first): multi-threaded Vitest / sandbox / TLC suites that already saturate all CPU cores internally
 */
export function partitionStepsByPhase(steps) {
  const phase0 = [];
  const phase1 = [];
  const phase2 = [];
  for (const step of steps) {
    if (step.group === "where" || step.group === "install") {
      phase0.push(step);
    } else if (
      step.group === "test" ||
      step.group === "e2e" ||
      step.name === "sandbox:integration" ||
      (step.group === "formal" && step.name !== "formal:sync-check")
    ) {
      phase2.push(step);
    } else {
      phase1.push(step);
    }
  }
  phase1.sort((a, b) => (PHASE1_WEIGHT[b.name] ?? 10) - (PHASE1_WEIGHT[a.name] ?? 10));
  phase2.sort((a, b) => (HEAVY_STEP_WEIGHT[b.name] ?? 10) - (HEAVY_STEP_WEIGHT[a.name] ?? 10));
  return { phase0, phase1, phase2 };
}

export async function runWithConcurrency(items, limit, worker) {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: cap }, () => next()));
  return results;
}

const matches = (step, names) => names.some((n) => n === step.group || n === step.name);

/** Opt-in steps run when their flag is set or `--only` names the step or its group. */
export function selectSteps(steps, args) {
  return steps.filter((step) => {
    if (matches(step, args.skip)) return false;
    if (args.only.length > 0 && !matches(step, args.only)) return false;
    const optIn = optInFor(step);
    return !optIn || args[optIn] || matches(step, args.only);
  });
}

export function exitCodeFor(results) {
  return results.some((r) => r.required && r.status !== "pass" && r.status !== "skip") ? 1 : 0;
}

export function formatDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

/**
 * A markdown table, so the same text reads in a terminal and pastes into a PR. A step that did not
 * pass says why in a short list under the table, so the paste is enough to tell "a test failed" from
 * "no test ran".
 */
export function formatSummary(results) {
  const rows = results.map((r) => {
    const status =
      r.status === "pass" ? "pass" : r.status === "skip" ? "skip" : r.required ? `FAIL` : `warn (advisory)`;
    return `| ${r.name} | ${status} | ${formatDuration(r.durationMs)} |`;
  });
  const reasons = results.filter((r) => r.status !== "pass" && r.reason).map((r) => `- ${r.name}: ${r.reason}`);
  const failed = results.filter((r) => r.required && r.status !== "pass" && r.status !== "skip").length;
  const warned = results.filter((r) => !r.required && r.status !== "pass").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  const verdict =
    failed > 0
      ? `FAIL: ${failed} required step(s) failed`
      : skipped > 0
        ? `OK: every required step that ran passed, ${skipped} skipped for missing tools`
        : "OK: every required step passed";
  return [
    "| step | status | duration |",
    "| --- | --- | --- |",
    ...rows,
    "",
    ...(reasons.length > 0 ? ["Reasons:", ...reasons, ""] : []),
    `${verdict}${warned > 0 ? `, ${warned} advisory warning(s)` : ""}.`,
  ].join("\n");
}

/**
 * ANSI CSI sequences (colour, cursor). The ESC byte comes from `String.fromCharCode`: a raw control
 * byte in the source would make git treat this file as binary, and biome refuses one in a regex literal.
 */
const ANSI_CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export function stripAnsi(text) {
  return text.replace(ANSI_CSI, "");
}

/**
 * vitest's closing line, e.g. `Tests  2795 passed | 1 skipped (2796)` or `Tests  1 failed | 40 passed (41)`.
 * Anchored to the start of a line so a test title that merely begins with the word cannot match, and
 * `Test Files` (which prints even when every file was empty) is not it.
 */
const VITEST_SUMMARY = /^[ \t]*Tests[ \t]+(?:\d+[ \t]+[a-z]+[ \t]*\|[ \t]*)*(\d+)[ \t]+passed\b/m;

const NO_TESTS_REASON =
  "vitest printed no `Tests N passed` summary line, so no tests ran (it can exit 0 after finding no test files or dying in global setup)";

/**
 * Did this vitest log run a test? Exit code 0 only says the process ended: on 2026-10-01 the portal
 * suite, run under an admin token, could not start its embedded Postgres, logged "No test files found"
 * and "Unhandled Error", exited 0, and was reported as a pass. A passing run has to say so.
 */
export function checkVitestLog(logText) {
  const match = VITEST_SUMMARY.exec(stripAnsi(logText ?? ""));
  const passed = match ? Number(match[1]) : 0;
  return passed > 0 ? { ok: true, passed } : { ok: false, passed: 0, reason: NO_TESTS_REASON };
}

/**
 * The verdict for one step: `exitCodes` are its commands' exit codes in order, `logText` is its log.
 * A step with no commands fails (its `note` says why, e.g. "vitest not installed"); a non-zero exit
 * fails; and a `requireTestSummary` step that exited 0 still fails without a vitest summary line.
 */
export function judgeStep({ exitCodes, note, requireTestSummary = false, logText = "", missingTools = false }) {
  if (missingTools) return { status: "skip", reason: note };
  if (exitCodes.length === 0) return { status: "fail", reason: note ?? "no command to run" };
  const bad = exitCodes.find((code) => code !== 0);
  if (bad !== undefined) return { status: "fail", reason: `exit code ${bad}` };
  if (requireTestSummary) {
    const verdict = checkVitestLog(logText);
    if (!verdict.ok) return { status: "fail", reason: verdict.reason };
  }
  return { status: "pass" };
}

/** `packages: ["apps/*", "packages/*"]` → the directories under them that hold a package.json. */
export function workspaceGlobs(yamlText) {
  return [...yamlText.matchAll(/^\s*-\s*["']?([^"'\s#]+)["']?/gm)].map((m) => m[1]);
}

// ---------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function workspaces() {
  const globs = workspaceGlobs(readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8"));
  const dirs = [];
  for (const glob of globs) {
    if (!glob.endsWith("/*")) {
      if (existsSync(path.join(repoRoot, glob, "package.json"))) dirs.push(glob);
      continue;
    }
    const base = glob.slice(0, -2);
    for (const entry of readdirSync(path.join(repoRoot, base), { withFileTypes: true })) {
      const rel = `${base}/${entry.name}`;
      if (entry.isDirectory() && existsSync(path.join(repoRoot, rel, "package.json"))) dirs.push(rel);
    }
  }
  return dirs.sort().map((dir) => ({ dir, pkg: readJson(path.join(repoRoot, dir, "package.json")) }));
}

/** A package's own copy of a tool's JS entry, else the root's. */
function toolEntry(dir, relative) {
  for (const base of [path.join(repoRoot, dir), repoRoot]) {
    const file = path.join(base, "node_modules", relative);
    if (existsSync(file)) return file;
  }
  return null;
}

function npxCacheDirs(env) {
  const roots = [env.npm_config_cache, path.join(env.LOCALAPPDATA ?? "", "npm-cache"), path.join(os.homedir(), ".npm")];
  return roots
    .filter(Boolean)
    .map((r) => path.join(r, "_npx"))
    .filter((d) => existsSync(d));
}

/** The pnpm.cjs to run with process.execPath, or null. */
function findPnpmEntry(version, env = process.env) {
  if (env.CI_LOCAL_PNPM && existsSync(env.CI_LOCAL_PNPM)) return env.CI_LOCAL_PNPM;
  if (env.npm_execpath && /pnpm\.c?js$/.test(env.npm_execpath) && existsSync(env.npm_execpath)) return env.npm_execpath;
  for (const cache of npxCacheDirs(env)) {
    for (const hash of readdirSync(cache)) {
      const pkgDir = path.join(cache, hash, "node_modules", "pnpm");
      try {
        if (readJson(path.join(pkgDir, "package.json")).version === version) {
          const entry = path.join(pkgDir, "bin", "pnpm.cjs");
          if (existsSync(entry)) return entry;
        }
      } catch {
        // not a pnpm install; keep looking
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

function buildSteps(ctx) {
  const node = (args, opts = {}) => ({ cmd: process.execPath, args, cwd: opts.cwd ?? repoRoot, ...opts });
  const pnpm = (args, opts = {}) =>
    ctx.pnpmEntry
      ? node([ctx.pnpmEntry, ...args], opts)
      : {
          cmd: "npx",
          args: ["--yes", `pnpm@${ctx.pnpmVersion}`, ...args],
          shell: process.platform === "win32",
          cwd: repoRoot,
          ...opts,
        };
  const steps = [];
  const add = (group, name, required, commands, note, requireTestSummary = false, missingTools = false) =>
    steps.push({ group, name, required, commands, note, requireTestSummary, missingTools });

  // First, so a tester folder on the wrong branch (or main checked out in the tester folder) fails before anything runs.
  // It only reads git and prints the row; it refuses on mismatch and skips when lanes.json or docs/internal is absent.
  add("where", "where-am-i", true, [node(["scripts/where-am-i.mjs"])]);
  add("install", "install", true, [pnpm(["install", "--frozen-lockfile"])]);

  const lint = (ctx.rootPkg.scripts?.lint ?? "biome check .").split(/\s+/);
  const biome = toolEntry(".", "@biomejs/biome/bin/biome");
  add("lint", "lint", true, biome ? [node([biome, ...lint.slice(1)])] : [], biome ? undefined : "biome not installed");

  for (const { dir } of ctx.workspaces) {
    if (!existsSync(path.join(repoRoot, dir, "tsconfig.json"))) continue;
    const tsc = toolEntry(dir, "typescript/bin/tsc");
    const buildInfo = ctx.args.formal ? null : tscBuildInfoPath(dir, repoRoot);
    const tscArgs = buildInfo
      ? [tsc, "--noEmit", "--incremental", "--tsBuildInfoFile", buildInfo, "-p", "tsconfig.json"]
      : [tsc, "--noEmit", "-p", "tsconfig.json"];
    add(
      "tsc",
      `tsc:${dir}`,
      true,
      tsc
        ? [
            node(tscArgs, {
              cwd: path.join(repoRoot, dir),
              ensureDirs: buildInfo ? [path.dirname(buildInfo)] : undefined,
            }),
          ]
        : [],
      tsc ? undefined : "typescript not installed",
    );
  }

  // One package at a time, each with its own data dir: packages in parallel race one SQLite file.
  for (const { dir, pkg } of ctx.workspaces) {
    if (!/^vitest\b/.test(pkg.scripts?.test ?? "")) continue;
    const vitest = toolEntry(dir, "vitest/vitest.mjs");
    // `requireTestSummary`: exit 0 is not enough, the log must show `Tests N passed` (see `checkVitestLog`).
    add(
      "test",
      `test:${dir}`,
      true,
      vitest ? [node([vitest, "run"], { cwd: path.join(repoRoot, dir), freshDataDir: true })] : [],
      vitest ? undefined : "vitest not installed",
      true,
    );
  }

  const scriptTests = readdirSync(path.join(repoRoot, "scripts"))
    .filter((f) => f.endsWith(".test.mjs"))
    .sort();
  add("node-test", "node-test:scripts", true, [
    node(["--test", ...scriptTests.map((f) => path.join("scripts", f))], { freshDataDir: true }),
  ]);

  // DFIND-229/230/231: build the web bundle and fail on a shipped price, a retired package name, or
  // the token quota in money. `/pricing` is public, so what the bundle contains is what ships.
  add("bundle", "bundle:plan-guard", true, [node(["scripts/plan-bundle-guard.mjs"])]);

  // ci.yml's audit job: the hosted-image closure gates, the whole workspace is advisory.
  const closure = path.join(ctx.logDir, "audit-closure.json");
  const audit = path.join(ctx.logDir, "audit.json");
  add("audit", "audit:deployed", true, [
    // Same flags as LIST_ARGS in scripts/audit-deployed.mjs: the Dockerfile's `prod` stage closure.
    pnpm(["list", "--filter", "@agentforge/web...", "--prod", "--depth", "Infinity", "--json"], {
      stdoutFile: closure,
    }),
    pnpm(["audit", "--json"], { stdoutFile: audit, ignoreExit: true }),
    node(["scripts/audit-deployed.mjs", "--level", "high", "--audit", audit, "--closure", closure]),
  ]);
  add("audit", "audit:workspace", false, [pnpm(["audit", "--audit-level", "moderate"])]);

  // Doc and media checks. Never in the old CI; advisory because the media they check is gitignored.
  add("maps", "maps:check", false, [node(["scripts/map-rot.mjs"])]);
  // The default run warns about committed drift without requiring Java. The formal profile also
  // requires usable sync records, alongside the actual model and paid-media checks.
  // Explicitly requested proofs must fail if their required tools are absent.
  const formalTools = javaSupportsTlc();
  const addFormal = (name, command, needsJava = true) => {
    if (needsJava && !formalTools) add("formal", name, true, [], FORMAL_TOOLS_MISSING);
    else add("formal", name, true, [command]);
  };
  addFormal("formal:settle", node(["scripts/formal/chat-run-settle.mjs"]));
  addFormal("formal:settle:hazard", node(["scripts/formal/chat-run-settle.mjs", "--hazard"]));
  // The paid-gate check runs its tests with Vitest, without TLC.
  addFormal("formal:paid-gate", node([".cursor/skills/verify-paid-media-gate/scripts/check.mjs"]), false);
  // The gateway-key isolation check also runs its tests with Vitest, without TLC.
  addFormal("formal:gateway-key", node([".cursor/skills/verify-gateway-key-isolation/scripts/check.mjs"]), false);
  steps.push({
    group: "formal",
    name: "formal:sync-check",
    required: ctx.strictFormal,
    commands: [],
    note: undefined,
    run: (log) => {
      const exit = runFormalSync(ctx.strictFormal ? ["--require-history"] : [], {
        log: (line) => log.write(`${line}\n`),
        error: (line) => log.write(`${line}\n`),
        exit: () => undefined,
      });
      return [exit];
    },
  });
  // Change guard (lanes.json). Required: a path that never reaches main, a protected file without a `Lanes:` line, a new
  // brand literal in shared code. Those exit 1 without `--strict`. It skips itself when lanes.json or docs/internal is
  // absent or the range origin/main...HEAD cannot be resolved.
  add("lanes", "lane-guard", true, [node(["scripts/lane-guard.mjs"])]);
  // Advisory: a code change without its map page. `--strict` makes that warning show as `warn` in the table (the step is
  // advisory, so it never fails the run).
  add("lanes", "lane-guard:map", false, [node(["scripts/lane-guard.mjs", "--strict"])]);
  add("media", "edit:starters:check", false, [node(["scripts/edit-starters.mjs", "--check"])]);
  add("media", "videos:examples:check", false, [node(["scripts/video-examples.mjs", "--check"])]);

  // The built code-sandbox folder (`pnpm sandbox:build`, gitignored): when it exists, every file in it must still
  // hash to its MANIFEST.json. Advisory because the folder is built, never committed; absent means nothing to check.
  add("sandbox", "sandbox:manifest", false, [node(["scripts/build-sandbox-runtime.mjs", "--verify", "--if-present"])]);

  // The real engines. `sandbox:manifest` only proves the built folder is intact; `test:packages/host` skips
  // sandbox.integration.test.ts without AGENTFORGE_SANDBOX_DIR, so on their own CI stays green while Pyodide and
  // QuickJS never run. When the folder is built this step runs that file against it (Python, JavaScript, the escape
  // battery, the memory cap and the wall-clock kill) and is REQUIRED; vitest must report passed tests, so an all-skipped
  // file fails. A fresh checkout without built engines also fails and says how to build them.
  const sandboxDir = path.join(repoRoot, "vendor", "sandbox-runtime");
  if (existsSync(path.join(sandboxDir, "MANIFEST.json"))) {
    const hostVitest = toolEntry("packages/host", "vitest/vitest.mjs");
    add(
      "sandbox",
      "sandbox:integration",
      true,
      hostVitest
        ? [
            node([hostVitest, "run", "src/code-runner/sandbox.integration.test.ts"], {
              cwd: path.join(repoRoot, "packages/host"),
              env: { AGENTFORGE_SANDBOX_DIR: sandboxDir },
              freshDataDir: true,
            }),
          ]
        : [],
      hostVitest ? undefined : "vitest not installed",
      true,
    );
  } else {
    add("sandbox", "sandbox:integration", true, [], SANDBOX_NOT_BUILT);
  }

  // e2e.yml. CI=1 turns off reuseExistingServer, so the suite never drives whatever answers on :3000
  // (on this desk that is Rizky's live webdev). A pnpm shim on PATH lets its `pnpm dev` resolve.
  const playwright = toolEntry("apps/web", "@playwright/test/cli.js");
  add(
    "e2e",
    "e2e:playwright",
    true,
    playwright
      ? [
          node([playwright, "test"], {
            cwd: path.join(repoRoot, "apps/web"),
            env: { AGENTFORGE_RUNTIME: "stub", CI: "1" },
            pnpmShim: true,
          }),
        ]
      : [],
    playwright ? undefined : "@playwright/test not installed",
  );
  return steps;
}

// ---------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------

function writePnpmShim(ctx) {
  const bin = path.join(ctx.logDir, "bin");
  mkdirSync(bin, { recursive: true });
  const target = ctx.pnpmEntry ? `"${process.execPath}" "${ctx.pnpmEntry}"` : `npx --yes pnpm@${ctx.pnpmVersion}`;
  writeFileSync(path.join(bin, "pnpm.cmd"), `@echo off\r\n${target} %*\r\n`);
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\nexec ${target} "$@"\n`, { mode: 0o755 });
  return bin;
}

function runCommand(command, log, ctx) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...(command.env ?? {}) };
    for (const dir of command.ensureDirs ?? []) {
      mkdirSync(dir, { recursive: true });
    }
    let dataDir = null;
    if (command.freshDataDir) {
      dataDir = mkdtempSync(path.join(os.tmpdir(), "agentforge-ci-"));
      env.AGENTFORGE_DATA_DIR = dataDir;
    }
    if (command.pnpmShim) {
      const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
      env[key] = `${writePnpmShim(ctx)}${path.delimiter}${env[key] ?? ""}`;
    }
    log.write(
      `\n$ ${[command.cmd, ...command.args].join(" ")}\n  cwd: ${command.cwd}${dataDir ? `\n  AGENTFORGE_DATA_DIR: ${dataDir}` : ""}\n\n`,
    );
    const out = command.stdoutFile ? createWriteStream(command.stdoutFile) : null;
    const child = spawn(command.cmd, command.args, {
      cwd: command.cwd,
      env,
      shell: command.shell ?? false,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      log.write(`\n[ci-local] timed out after ${formatDuration(STEP_TIMEOUT_MS)}, killing\n`);
      child.kill();
    }, STEP_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (out ? out.write(chunk) : log.write(chunk)));
    child.stderr.on("data", (chunk) => log.write(chunk));
    const finish = (code) => {
      clearTimeout(timer);
      out?.end();
      if (dataDir) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
        } catch (error) {
          log.write(`\n[ci-local] could not remove ${dataDir}: ${error.message}\n`);
        }
      }
      log.write(`\n[ci-local] exit ${code}\n`);
      resolve(command.ignoreExit ? 0 : code);
    };
    child.on("error", (error) => {
      log.write(`\n[ci-local] spawn failed: ${error.message}\n`);
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

async function runStep(step, ctx) {
  const logFile = path.join(ctx.logDir, `${step.name.replace(/[/:\\]/g, "_")}.log`);
  const log = createWriteStream(logFile);
  const started = Date.now();
  const exitCodes = [];
  if (step.note) log.write(`[ci-local] ${step.note}\n`);
  if (step.run) exitCodes.push(...step.run(log));
  for (const command of step.commands) {
    exitCodes.push(await runCommand(command, log, ctx));
  }
  await new Promise((resolve) => log.end(resolve));
  const verdict = judgeStep({
    exitCodes,
    note: step.note,
    missingTools: step.missingTools,
    requireTestSummary: step.requireTestSummary,
    logText: step.requireTestSummary ? readFileSync(logFile, "utf8") : "",
  });
  return {
    name: step.name,
    required: step.required,
    status: verdict.status,
    reason: verdict.reason,
    durationMs: Date.now() - started,
    logFile,
  };
}

function collectNameStatus(output, files, deletedOrRenamed) {
  for (const rawLine of (output ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    if (status.startsWith("D")) {
      if (parts[1]) deletedOrRenamed.add(parts[1]);
    } else if (status.startsWith("R") || status.startsWith("C")) {
      if (parts[1]) deletedOrRenamed.add(parts[1]);
      if (parts[2]) {
        deletedOrRenamed.add(parts[2]);
        files.add(parts[2]);
      }
    } else if (parts[1]) {
      files.add(parts[1]);
    }
  }
}

function readChangedFilesFromGit(baseRef) {
  const mergeBase = spawnSync("git", ["merge-base", baseRef, "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (mergeBase.error || mergeBase.status !== 0) return null;
  const baseSha = mergeBase.stdout.trim();
  if (!baseSha) return null;
  const committed = spawnSync("git", ["diff", "--name-status", `${baseSha}..HEAD`], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (committed.error || committed.status !== 0) return null;
  const working = spawnSync("git", ["diff", "--name-status"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  const staged = spawnSync("git", ["diff", "--cached", "--name-status"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  const files = new Set();
  const deletedOrRenamed = new Set();
  for (const out of [committed.stdout, working.stdout, staged.stdout]) {
    collectNameStatus(out, files, deletedOrRenamed);
  }
  for (const line of (untracked.stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) files.add(trimmed);
  }
  return { files: [...files].sort(), deletedOrRenamed: [...deletedOrRenamed].sort() };
}

async function main() {
  const runStarted = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const rootPkg = readJson(path.join(repoRoot, "package.json"));
  const pnpmVersion = (rootPkg.packageManager ?? "pnpm@9.15.9").split("@")[1];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logDir = path.join(repoRoot, ".ci-local", stamp);
  const requested = args.formal ? ["formal"] : args.only;
  const strictFormal = requested.some((name) => name === "formal" || name === "formal:sync-check");
  const ctx = {
    args,
    strictFormal,
    rootPkg,
    pnpmVersion,
    pnpmEntry: findPnpmEntry(pnpmVersion),
    logDir,
    workspaces: workspaces(),
  };
  const all = buildSteps(ctx);

  if (args.needsSandbox) {
    const changed = readChangedFilesFromGit(args.needsSandbox);
    const selection = computeAffectedSelection(
      changed ? changed.files : null,
      ctx.workspaces,
      changed ? changed.deletedOrRenamed : [],
    );
    console.log(sandboxNeedForSelection(selection));
    return 0;
  }

  if (args.help) {
    console.log(
      `Steps (group → name):\n${all.map((s) => `  ${s.group.padEnd(10)} ${s.name}${s.required ? "" : "  (advisory)"}${optInFor(s) ? `  (opt in with --${optInFor(s)} or --only)` : ""}`).join("\n")}\n\nFlags:\n  --affected [baseRef]        run only steps affected since baseRef (default origin/dev; full suite on global edits or --formal)\n  --needs-sandbox [baseRef]   print sandbox requirement (rebuild|verify|none) for baseRef..HEAD and exit\n  --concurrency <N>           parallel step limit (default ${defaultConcurrency()}, 1 for serial)`,
    );
    return 0;
  }
  let selected = selectSteps(all, args);
  let affectedNote = null;
  if (args.affected && !args.formal) {
    const changed = readChangedFilesFromGit(args.affected);
    const selection = computeAffectedSelection(
      changed ? changed.files : null,
      ctx.workspaces,
      changed ? changed.deletedOrRenamed : [],
    );
    const beforeCount = selected.length;
    const testPlans = selection.full
      ? null
      : computeAffectedTestPlans(repoRoot, ctx.workspaces, selection.files, selection.deletedOrRenamed);
    selected = filterAffectedSteps(selected, selection, args, testPlans);
    if (!selection.full) {
      selected = applyAffectedCommands(selected, selection, testPlans, repoRoot);
    }
    const targetedSummary = testPlans
      ? [...testPlans.entries()]
          .filter(([, plan]) => plan.mode !== "skip")
          .map(([ws, plan]) => `${ws}:${plan.mode === "files" ? plan.files.length : "full"}`)
          .join(", ")
      : "";
    affectedNote = selection.full
      ? `Mode: full (${selection.reason}; base=${args.affected})`
      : `Mode: affected (base=${args.affected}, ${selection.files.length} changed file(s), workspaces=[${[...selection.workspaces].sort().join(", ") || "none"}], tests=[${targetedSummary || "none"}], ran ${selected.length}/${beforeCount} step(s))`;
  }
  if (selected.length === 0) {
    console.error(`No step matches. Groups: ${[...new Set(all.map((s) => s.group))].join(", ")}`);
    return 1;
  }
  mkdirSync(logDir, { recursive: true });
  console.log(
    `ci-local: ${selected.length} step(s), concurrency=${args.concurrency}, logs in ${path.relative(repoRoot, logDir)}`,
  );
  if (affectedNote) console.log(affectedNote);
  console.log(`pnpm: ${ctx.pnpmEntry ?? `npx pnpm@${pnpmVersion} (fallback)`}\n`);

  const byName = new Map();
  const printResult = (step, result) => {
    byName.set(step.name, result);
    const mark = result.status === "pass" ? "pass" : result.required ? "FAIL" : "warn";
    console.log(
      `${mark.padEnd(4)}  ${step.name.padEnd(34)} ${formatDuration(result.durationMs).padStart(9)}${result.status === "pass" ? "" : `  → ${path.relative(repoRoot, result.logFile)}${result.reason ? ` (${result.reason})` : ""}`}`,
    );
    return result;
  };

  const { phase0, phase1, phase2 } = partitionStepsByPhase(selected);
  for (const step of phase0) {
    printResult(step, await runStep(step, ctx));
  }
  await runWithConcurrency(phase1, args.concurrency, async (step) => printResult(step, await runStep(step, ctx)));
  // Multi-threaded suites (Vitest, sandbox integration, TLC) already saturate every CPU core on
  // their own; running multiple Vitest pools concurrently oversubscribes workers and slows total time.
  for (const step of phase2) {
    printResult(step, await runStep(step, ctx));
  }

  const results = selected.map((step) => byName.get(step.name));
  const wallMs = Date.now() - runStarted;
  const summaryBody = formatSummary(results);
  const summary = [
    ...(affectedNote ? [affectedNote, ""] : []),
    summaryBody,
    `Wall-clock: ${formatDuration(wallMs)} (concurrency=${args.concurrency}).`,
  ].join("\n");
  writeFileSync(path.join(logDir, "summary.md"), `${summary}\n`);
  console.log(`\n${summary}`);
  return exitCodeFor(
    results.map((result) => ({ ...result, required: selected.find((step) => step.name === result.name)?.required })),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`ci-local: ${error.message}`);
      process.exit(1);
    },
  );
}
