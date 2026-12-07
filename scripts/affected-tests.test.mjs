import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SANDBOX_INTEGRATION_TEST,
  computeAffectedTestPlans,
  isTestFile,
  isWorkspaceBroadTrigger,
  parseModuleSyntax,
} from "./affected-tests.mjs";

function makeFixtureRepo(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "nultron-affected-tests-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

test("parseModuleSyntax separates side-effect imports from subsequent named imports and skips erased type imports", () => {
  const parsed = parseModuleSyntax(`
    import "./install-side-effect";
    import type { ErasedType } from "./erased";
    import { type AlsoErased, realFn, renamed as localAlias } from "@agentforge/core";
    import * as ns from "./wildcard";
    export function exportedOne() {}
    export const exportedTwo = 1;
  `);
  assert.deepEqual(
    parsed.imports.map((i) => [i.specifier, i.names === "*" ? "*" : [...i.names]]),
    [
      ["@agentforge/core", ["realFn", "renamed"]],
      ["./wildcard", "*"],
      ["./install-side-effect", "*"],
    ],
  );
  assert.deepEqual([...parsed.ownExports].sort(), ["exportedOne", "exportedTwo"]);
});

test("computeAffectedTestPlans isolates barrel consumers by symbol, fails closed on wildcard/deletes/configs, and follows literal readFileSync edges", () => {
  const root = makeFixtureRepo({
    "packages/core/package.json": JSON.stringify({
      name: "@agentforge/core",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/core/src/alpha.ts": "export function alphaFn() { return 1; }\n",
    "packages/core/src/beta.ts": "export function betaFn() { return 2; }\n",
    "packages/core/src/index.ts": 'export { alphaFn } from "./alpha";\nexport { betaFn } from "./beta";\n',
    "packages/core/src/alpha.test.ts": 'import { alphaFn } from "./index";\nalphaFn();\n',
    "packages/core/src/beta.test.ts": 'import { betaFn } from "./index";\nbetaFn();\n',
    "packages/core/src/wildcard.test.ts": 'import * as core from "./index";\nvoid core;\n',
    "packages/core/src/provider-env-sweep.test.ts":
      'import { readFileSync, readdirSync } from "node:fs";\nvoid __dirname;\nvoid readFileSync;\nvoid readdirSync;\n',
    "packages/host/package.json": JSON.stringify({
      name: "@agentforge/host",
      dependencies: { "@agentforge/core": "workspace:*" },
      exports: { ".": "./src/index.ts" },
    }),
    "packages/host/src/index.ts": 'export { dispatch } from "./router";\n',
    "packages/host/src/handlers/data-sources.ts": "export async function handleGetDataSources() { return {}; }\n",
    "packages/host/src/handlers/other.ts": "export async function handleGetOther() { return {}; }\n",
    "packages/host/src/router.ts": [
      'const loadDs = () => import("./handlers/data-sources");',
      'const handleGetDataSources = lazy(loadDs, "handleGetDataSources");',
      'const loadOther = () => import("./handlers/other");',
      'const handleGetOther = lazy(loadOther, "handleGetOther");',
      'compile("GET", "/api/v1/data-sources", handleGetDataSources);',
      'compile("GET", "/api/v1/other", handleGetOther);',
      "export async function dispatch() {}",
    ].join("\n"),
    "packages/host/src/data-sources.test.ts":
      'import { dispatch } from "./router";\nvoid dispatch;\n"/api/v1/data-sources";\n',
    "packages/host/src/other.test.ts": 'import { dispatch } from "./router";\nvoid dispatch;\n"/api/v1/other";\n',
    "packages/host/src/uses-alpha.test.ts": 'import { alphaFn } from "@agentforge/core";\nvoid alphaFn;\n',
    "packages/host/src/uses-beta.test.ts": 'import { betaFn } from "@agentforge/core";\nvoid betaFn;\n',
    "packages/host/src/paid-media-reach.property.test.ts":
      'import { readFileSync, readdirSync } from "node:fs";\nvoid __dirname;\nvoid readFileSync;\nvoid readdirSync;\n',
    "apps/web/package.json": JSON.stringify({
      name: "@agentforge/web",
      dependencies: { "@agentforge/core": "workspace:*", "@agentforge/host": "workspace:*" },
    }),
    "apps/web/lib/router-wiring.test.ts":
      'import { readFileSync } from "node:fs";\nreadFileSync("packages/host/src/router.ts", "utf8");\n',
    "apps/web/lib/unrelated.test.ts": "export const ok = true;\n",
  });

  try {
    const wsList = [
      { dir: "packages/core", pkg: { name: "@agentforge/core", exports: { ".": "./src/index.ts" } } },
      {
        dir: "packages/host",
        pkg: {
          name: "@agentforge/host",
          dependencies: { "@agentforge/core": "workspace:*" },
          exports: { ".": "./src/index.ts" },
        },
      },
      {
        dir: "apps/web",
        pkg: {
          name: "@agentforge/web",
          dependencies: { "@agentforge/core": "workspace:*", "@agentforge/host": "workspace:*" },
        },
      },
    ];

    // 1. Editing core/src/alpha.ts selects alpha + wildcard + sweep in core, and ONLY uses-alpha + paid-media sweep in host (skips beta + web).
    const alphaPlans = computeAffectedTestPlans(root, wsList, ["packages/core/src/alpha.ts"]);
    assert.deepEqual(alphaPlans.get("packages/core").files, [
      "src/alpha.test.ts",
      "src/provider-env-sweep.test.ts",
      "src/wildcard.test.ts",
    ]);
    assert.deepEqual(alphaPlans.get("packages/host").files, [
      "src/paid-media-reach.property.test.ts",
      "src/uses-alpha.test.ts",
    ]);
    assert.equal(alphaPlans.get("apps/web").mode, "skip");

    // 2. Editing lazy host handler selects ONLY matching route test + host sweeps + cross-workspace core provider-env-sweep (not unrelated `/api/v1/other` test!).
    const dsPlans = computeAffectedTestPlans(root, wsList, ["packages/host/src/handlers/data-sources.ts"]);
    assert.deepEqual(dsPlans.get("packages/host").files, [
      "src/data-sources.test.ts",
      "src/paid-media-reach.property.test.ts",
    ]);
    assert.deepEqual(dsPlans.get("packages/core").files, ["src/provider-env-sweep.test.ts"]);
    assert.equal(dsPlans.get("apps/web").mode, "skip");

    // 3. Editing router.ts directly follows literal readFileSync wiring edge in apps/web AND runs router tests.
    const routerPlans = computeAffectedTestPlans(root, wsList, ["packages/host/src/router.ts"]);
    assert.ok(routerPlans.get("apps/web").files.includes("lib/router-wiring.test.ts"));
    assert.ok(!routerPlans.get("apps/web").files.includes("lib/unrelated.test.ts"));
    assert.ok(routerPlans.get("packages/host").files.includes("src/data-sources.test.ts"));
    assert.ok(routerPlans.get("packages/host").files.includes("src/other.test.ts"));

    // 4. Test-only edit runs strictly that test file and nothing else.
    const testOnlyPlans = computeAffectedTestPlans(root, wsList, ["packages/core/src/beta.test.ts"]);
    assert.deepEqual(testOnlyPlans.get("packages/core").files, ["src/beta.test.ts"]);
    assert.equal(testOnlyPlans.get("packages/host").mode, "skip");

    // 5. Deleting a file, touching a broad trigger, or editing an unreferenced non-source asset fails closed
    //    to full suite (and is never masked by unconditional security sweeps).
    const deletedPlans = computeAffectedTestPlans(root, wsList, [], ["packages/host/src/deleted.ts"]);
    assert.equal(deletedPlans.get("packages/host").mode, "full");
    const configPlans = computeAffectedTestPlans(root, wsList, ["packages/host/vitest.config.ts"]);
    assert.equal(configPlans.get("packages/host").mode, "full");
    const unreferencedAssetPlans = computeAffectedTestPlans(root, wsList, ["packages/core/src/unreferenced-fixture.bin"]);
    assert.equal(unreferencedAssetPlans.get("packages/core").mode, "full");
    assert.equal(unreferencedAssetPlans.get("packages/host").mode, "full");
    assert.equal(isWorkspaceBroadTrigger("apps/web", "locales/en/chat.json"), true);
    assert.equal(isTestFile("packages/db/src/drizzle-journal.test.ts"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real repository layout covers subprocess entries, portal step-up callers, deck chat integration, legal docx fixtures, and sandbox integration ownership", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const wsList = [
    "apps/portal",
    "apps/web",
    "packages/core",
    "packages/db",
    "packages/host",
    "packages/legal",
    "packages/marketing",
    "packages/university",
  ].map((dir) => ({
    dir,
    pkg: JSON.parse(readFileSync(path.join(repoRoot, dir, "package.json"), "utf8")),
  }));

  // 1. Sandbox integration test is owned exclusively by `sandbox:integration` (never run under ordinary `test:packages/host`).
  const sandboxOnly = computeAffectedTestPlans(repoRoot, wsList, [SANDBOX_INTEGRATION_TEST]);
  assert.equal(sandboxOnly.get("packages/host").mode, "skip");

  const covers = (plan, file) => plan.mode === "full" || (plan.mode === "files" && plan.files.includes(file));

  // 2. Subprocess entry edits select their child/boot suites (or promote to full when >60% of the workspace is affected).
  const parseWorker = computeAffectedTestPlans(repoRoot, wsList, ["packages/host/src/file-extract/parse-worker.ts"]);
  assert.ok(covers(parseWorker.get("packages/host"), "src/file-extract/child-parse.test.ts"));

  const webServer = computeAffectedTestPlans(repoRoot, wsList, ["apps/web/server.ts"]);
  assert.ok(covers(webServer.get("apps/web"), "server/boot-order.test.ts"));
  assert.ok(covers(webServer.get("apps/web"), "server/hosted-mode-guard.test.ts"));

  // 3. Portal step-up edits select every HTTP integration caller (step-up, mfa, totp, oidc).
  const stepUp = computeAffectedTestPlans(repoRoot, wsList, ["apps/portal/src/routes/step-up.ts"]);
  const portalPlan = stepUp.get("apps/portal");
  assert.ok(covers(portalPlan, "src/routes/step-up.test.ts"));
  assert.ok(covers(portalPlan, "src/routes/mfa.test.ts"));
  assert.ok(covers(portalPlan, "src/routes/totp.test.ts"));
  assert.ok(covers(portalPlan, "src/routes/oidc.test.ts"));

  // 4. Deck tool edits preserve Chat and web-download integration tests via tool-key matching.
  const deckTool = computeAffectedTestPlans(repoRoot, wsList, ["packages/host/src/deck/build-deck-tool.ts"]);
  assert.ok(covers(deckTool.get("packages/host"), "src/deck/build-deck-tool.test.ts"));
  assert.ok(covers(deckTool.get("packages/host"), "src/deck/build-deck-run.test.ts"));
  assert.ok(covers(deckTool.get("apps/web"), "server/deck-download.test.ts"));

  // 5. Tracked non-source Legal DOCX fixture selects the cross-workspace Legal upload suite.
  const docxFixture = computeAffectedTestPlans(repoRoot, wsList, [
    "packages/core/src/docx/fixtures/lender-initial-aca-draft.docx",
  ]);
  assert.ok(covers(docxFixture.get("packages/host"), "src/handlers/legal.test.ts"));
});
