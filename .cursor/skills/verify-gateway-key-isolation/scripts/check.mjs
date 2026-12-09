#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const CHECKS = {
  core: {
    dir: "packages/core",
    files: [
      "src/gateway/key-isolation.property.test.ts",
      "src/secrets.test.ts",
      "src/gateway.test.ts",
    ],
  },
  host: {
    dir: "packages/host",
    files: [
      "src/gateway-key-isolation.property.test.ts",
      "src/endpoint-key-isolation.test.ts",
      "src/per-user-gateway-endpoint.test.ts",
      "src/handlers/settings.test.ts",
      "src/handlers/settings-key-roles.test.ts",
    ],
  },
};

const BREAKS = [
  {
    id: "core-org-key-leaks-to-assigned",
    proves: "an org's settings.openaiApiKey is never resolved onto an assigned endpoint in server mode",
    file: "packages/core/src/secrets.ts",
    find: "    : isolatedAssignedKey\n      ? assignedKey || undefined\n      : settings.openaiApiKey || fallback.OPENAI_API_KEY || undefined;",
    replace: "    : false\n      ? assignedKey || undefined\n      : settings.openaiApiKey || fallback.OPENAI_API_KEY || undefined;",
    catchers: ["core"],
  },
  {
    id: "core-has-live-provider-org-leak",
    proves: "a keyless assigned-endpoint session never looks live via the org's settings.openaiApiKey",
    file: "packages/core/src/secrets.ts",
    find: "    (!previewMisconfigured && !isolatedAssignedKey && settings.openaiApiKey) ||",
    replace: "    (!previewMisconfigured && settings.openaiApiKey) ||",
    catchers: ["core"],
  },
  {
    id: "core-assigned-key-borrowed-direct",
    proves: "an assigned-endpoint OpenAI key is never borrowed for Anthropic, Google, or Volcengine dialects",
    file: "packages/core/src/secrets.ts",
    find: "    !assignedEndpoint && openaiKeyDialect === dialect ? openai : undefined;",
    replace: "    openaiKeyDialect === dialect ? openai : undefined;",
    catchers: ["core"],
  },
  {
    id: "host-probe-reroutes-to-pinned",
    proves: "the key probe never reroutes an assigned endpoint to the pinned main gateway in server mode",
    file: "packages/host/src/handlers/settings.ts",
    find: "  if (isPreviewGatewayEndpointMisconfigured()) {\n    return null;\n  }\n  return gatewayEndpointFor(settings, tenant);",
    replace: "  if (isPreviewGatewayEndpointMisconfigured()) {\n    return null;\n  }\n  if (serverMode && assignedGatewayEndpoint()) {\n    return \"https://api.tokotokenai.com/v1\";\n  }\n  return gatewayEndpointFor(settings, tenant);",
    catchers: ["host"],
  },
  {
    id: "host-assigned-save-writes-org-key",
    proves: "saving a self-serve key on an assigned endpoint never pollutes org-shared settings.openaiApiKey",
    file: "packages/host/src/handlers/settings.ts",
    find: "      const otherPatch: SecretPatch = { ...patch, openaiApiKey: undefined };",
    replace: "      const otherPatch: SecretPatch = { ...patch };",
    catchers: ["host"],
  },
  {
    id: "host-router-ignores-self-serve-key",
    proves: "the router binds the user's stored endpoint key, not only the operator-issued portal key",
    file: "packages/host/src/router.ts",
    find: "    const gatewayEndpointKey = session.gatewayEndpoint\n      ? resolveStoredAssignedGatewayKey(\n          { tenantId: session.tenantId, userId: session.userId },\n          session.gatewayEndpoint,\n          portalGatewayKey,\n        )\n      : null;",
    replace: "    const gatewayEndpointKey = session.gatewayEndpoint ? portalGatewayKey : null;",
    catchers: ["host"],
  },
  {
    id: "host-superseded-portal-ignored",
    proves: "an operator re-issued portal key always supersedes a stale user-stored key",
    file: "packages/host/src/settings-store.ts",
    find: "  if (isUserEndpointRecordSuperseded(record, portalFp)) {\n    return trimmedPortal || null;\n  }",
    replace: "  if (false && isUserEndpointRecordSuperseded(record, portalFp)) {\n    return trimmedPortal || null;\n  }",
    catchers: ["host"],
  },
  {
    id: "host-cleared-portal-resurrects",
    proves: "a key the user cleared on an endpoint never revives on the next request",
    file: "packages/host/src/settings-store.ts",
    find: "  if (portalFp) {\n    record = { cleared: true, portalKeyFingerprint: portalFp, ...prev };\n  } else if",
    replace: "  if (portalFp) {\n    record = null;\n  } else if",
    catchers: ["host"],
  },
  {
    id: "host-first-key-race-unprotected",
    proves: "the first-key probe race on a hosted assigned endpoint fails closed with 403 reauth_required",
    file: "packages/host/src/handlers/settings.ts",
    find: "        if (sessionPortal.reassigned || Boolean(resolveStoredAssignedGatewayKey(tenant, assignedEndpoint, sessionPortal.found ? sessionPortal.portalKey : null))) {",
    replace: "        if (false) {",
    catchers: ["host"],
  },
  {
    id: "host-unkeyed-endpoint-scope-call",
    proves: "the AST scan catches a new withAssignedGatewayEndpoint call that binds no key",
    create: "packages/host/src/zz-scratch-endpoint-scope.ts",
    content: 'import { withAssignedGatewayEndpoint } from "./gateway-endpoint-scope";\n\nexport const scratch = () => withAssignedGatewayEndpoint("https://example.test/v1", () => 1);\n',
    catchers: ["host"],
  },
];

const ANSI = /\u001b\[[0-9;]*m/g;

function vitestEntry(dir) {
  const entry = path.join(repoRoot, dir, "node_modules", "vitest", "vitest.mjs");
  return existsSync(entry) ? entry : null;
}

const propertyOnly = process.argv.includes("--property-only");

function runCheck(name) {
  const check = CHECKS[name];
  const entry = vitestEntry(check.dir);
  if (!entry) {
    return { name, ok: false, reason: `vitest is not installed in ${check.dir}; run pnpm install`, failed: [], passed: 0 };
  }
  const files = propertyOnly ? check.files.slice(0, 1) : check.files;
  const result = spawnSync(process.execPath, [entry, "run", ...files], {
    cwd: path.join(repoRoot, check.dir),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: "0" },
  });
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.replace(ANSI, "");
  const summary = /Tests\s+(?:(\d+) failed \| )?(\d+) passed/.exec(text);
  const failedCount = Number(/Tests\s+(\d+) failed/.exec(text)?.[1] ?? 0);
  const passed = summary ? Number(summary[2]) : 0;
  const failed = [...text.matchAll(/^\s*(?:×|✗|FAIL)\s+(.+)$/gm)].map((match) => (match[1] ?? "").trim()).slice(0, 4);
  const failedFiles = [...new Set([...text.matchAll(/^\s*FAIL\s+(\S+\.test\.ts)/gm)].map((match) => path.basename(match[1] ?? "")))];
  const ok = result.status === 0 && passed > 0 && failedCount === 0;
  let reason = "";
  if (!ok) {
    reason =
      passed === 0 && failedCount === 0
        ? "no test ran (vitest crashed or found nothing)"
        : failedCount > 0
          ? `${failedCount} test(s) failed`
          : `exit code ${result.status}`;
  }
  return { name, ok, reason, failed, failedFiles, failedCount, passed, text };
}

function show(result) {
  const mark = result.ok ? "pass" : "FAIL";
  console.log(`${mark}  ${result.name}: ${result.ok ? `${result.passed} tests` : result.reason}`);
  if (!result.ok) {
    for (const line of result.failed) console.log(`        ${line}`);
  }
}

function applyBreak(item) {
  if (item.create) {
    const target = path.join(repoRoot, item.create);
    if (existsSync(target)) throw new Error(`${item.create} already exists`);
    writeFileSync(target, item.content);
    return () => rmSync(target, { force: true });
  }
  const target = path.join(repoRoot, item.file);
  const original = readFileSync(target, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const fitLineEndings = (text) => text.replace(/\r?\n/g, eol);
  const find = fitLineEndings(item.find);
  const replacement = fitLineEndings(item.replace);
  const count = original.split(find).length - 1;
  if (count !== 1) {
    throw new Error(
      `${item.file}: the text for break "${item.id}" occurs ${count} times, not once. The code changed shape: update BREAKS in this script, then run again.`,
    );
  }
  writeFileSync(target, original.replace(find, () => replacement));
  return () => writeFileSync(target, original);
}

function teeth() {
  const restores = [];
  const restoreAll = () => {
    while (restores.length > 0) restores.pop()();
  };
  process.on("exit", restoreAll);
  process.on("SIGINT", () => {
    restoreAll();
    process.exit(130);
  });
  const rows = [];
  for (const item of BREAKS) {
    let restore;
    try {
      restore = applyBreak(item);
    } catch (error) {
      rows.push({ item, verdict: "NOT RUN", detail: error.message });
      continue;
    }
    restores.push(restore);
    const outcomes = item.catchers.map(runCheck);
    restoreAll();
    const caught = outcomes.every((outcome) => !outcome.ok && outcome.failedCount > 0);
    const detail = outcomes
      .map((outcome) =>
        outcome.failedCount > 0
          ? `${outcome.name} went red in ${outcome.failedFiles.join(", ") || "a test file"}: ${outcome.failed[0] ?? "a test failed"}`
          : `${outcome.name} did NOT fail (${outcome.ok ? "still green" : outcome.reason})`,
      )
      .join("; ");
    rows.push({ item, verdict: caught ? "caught" : "MISSED", detail });
  }
  console.log("\nScratch breaks (each applied to the real code, then put back):");
  for (const { item, verdict, detail } of rows) {
    console.log(`${verdict.padEnd(8)} ${item.id}: ${item.proves}\n         ${detail}`);
  }
  const caughtCount = rows.filter((row) => row.verdict === "caught").length;
  const missed = rows.filter((row) => row.verdict === "MISSED").map((row) => row.item.id);
  const notRun = rows.filter((row) => row.verdict === "NOT RUN").map((row) => row.item.id);
  console.log(`\nTeeth: ${caughtCount}/${rows.length} caught` + (missed.length ? ` | missed: ${missed.join(", ")}` : "") + (notRun.length ? ` | not run: ${notRun.join(", ")}` : ""));
  return rows.every((row) => row.verdict === "caught");
}

const wantTeeth = process.argv.includes("--teeth");
const only = process.argv.filter((arg, index, all) => all[index - 1] === "--only");
const names = only.length > 0 ? only : Object.keys(CHECKS);

console.log(`Gateway key isolation (SR-216 / SR-290 / SR-297), checks: ${names.join(", ")}`);
const results = names.map(runCheck);
for (const result of results) show(result);
let ok = results.every((result) => result.ok);

if (wantTeeth) {
  if (!ok) {
    console.log("\nThe checks are red before any break, so --teeth would prove nothing. Read the failure above first.");
  } else {
    const allCaught = teeth();
    const after = Object.keys(CHECKS).map(runCheck);
    console.log("\nAfter putting every file back:");
    for (const result of after) show(result);
    ok = allCaught && after.every((result) => result.ok);
  }
}

process.exit(ok ? 0 : 1);
