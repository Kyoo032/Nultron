import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIOME_BIN = path.join(
  REPO,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "biome.cmd" : "biome",
);

function lintFixture(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "biome-boundary-"));
  try {
    copyFileSync(path.join(REPO, "biome.json"), path.join(root, "biome.json"));
    const relPaths = [];
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
      relPaths.push(rel);
    }
    const result = spawnSync(
      BIOME_BIN,
      ["check", "--vcs-enabled=false", "--formatter-enabled=false", "--assist-enabled=false", ...relPaths],
      { cwd: root, encoding: "utf8", shell: process.platform === "win32" },
    );
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("biome.json rejects product imports inside apps/portal", () => {
  const cases = [
    ["apps/portal/src/probe.ts", 'import { parseAppLocale } from "@agentforge/core";\nexport const x = parseAppLocale;\n'],
    ["apps/portal/src/probe.ts", 'import { parseAppLocale } from "@agentforge/core/locale";\nexport const x = parseAppLocale;\n'],
    ["apps/portal/src/probe.ts", 'import { openDb } from "@agentforge/db";\nexport const x = openDb;\n'],
    ["apps/portal/src/probe.ts", 'import { createHost } from "@agentforge/host";\nexport const x = createHost;\n'],
    ["apps/portal/src/probe.ts", 'import { x } from "../../../packages/core/src/index";\nexport const y = x;\n'],
    ["apps/portal/src/probe.ts", 'import { x } from "../../web/server/preview-gate";\nexport const y = x;\n'],
    ["apps/portal/probe.ts", 'import { x } from "../web/server";\nexport const y = x;\n'],
  ];
  for (const [relPath, source] of cases) {
    const res = lintFixture({ [relPath]: source });
    assert.notEqual(res.status, 0, `expected lint failure for ${relPath}:\n${source}\noutput:\n${res.output}`);
    assert.match(res.output, /noRestrictedImports/);
    assert.match(res.output, /apps\/portal must never import product/);
  }
});

test("biome.json rejects portal imports inside product packages and web app", () => {
  const cases = [
    ["packages/host/src/probe.ts", 'import { createPortalServer } from "@agentforge/portal";\nexport const x = createPortalServer;\n'],
    ["packages/core/src/probe.ts", 'import { x } from "@agentforge/portal/config";\nexport const y = x;\n'],
    ["apps/web/lib/probe.ts", 'import { x } from "../../../apps/portal/src/config";\nexport const y = x;\n'],
    ["apps/web/server.ts", 'import { x } from "../portal/src/config";\nexport const y = x;\n'],
    ["apps/web/lib/probe.ts", 'import { x } from "../../portal/src/config";\nexport const y = x;\n'],
  ];
  for (const [relPath, source] of cases) {
    const res = lintFixture({ [relPath]: source });
    assert.notEqual(res.status, 0, `expected lint failure for ${relPath}:\n${source}\noutput:\n${res.output}`);
    assert.match(res.output, /noRestrictedImports/);
    assert.match(res.output, /AGENTFORGE_PORTAL_URL/);
  }
});

test("biome.json allows valid imports on both sides of the boundary", () => {
  const res = lintFixture({
    "apps/portal/src/ok.ts": 'import { randomBytes } from "node:crypto";\nexport const id = randomBytes(4);\n',
    "apps/portal/src/routes/ok.ts": 'import { webSession } from "../flows/web-session";\nexport const s = webSession;\n',
    "packages/host/src/ok.ts": 'import { parseAppLocale } from "@agentforge/core/locale";\nexport const loc = parseAppLocale("en");\n',
    "packages/host/src/handlers/ok.ts": 'import { hostPortalCheck } from "../auth/portal-check";\nexport const c = hostPortalCheck;\n',
  });
  assert.equal(res.status, 0, res.output);
});
