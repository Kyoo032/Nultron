#!/usr/bin/env node
/**
 * Symbol-aware, barrel-aware, route-aware affected test resolver for `scripts/ci-local.mjs --affected`.
 *
 * Computes the minimal sound set of Vitest test files to run for a set of changed files in ~35 ms
 * without paying Vite's multi-second full-repo module graph boot or suffering barrel/router
 * blast-radius explosions:
 *
 * 1. Walks workspace source and test files and builds a static + dynamic import/re-export graph
 *    across all workspaces (including `@agentforge/*` subpath exports and `apps/web`'s `@/*` alias).
 * 2. Tracks exported/imported symbol names across pure barrel re-export files (`index.ts`), so
 *    editing one leaf in `@agentforge/core` only selects consumers that actually use its symbols
 *    (or wildcard/default imports, which fail closed).
 * 3. Treats `packages/host/src/router.ts` and `apps/portal/src/routes/index.ts` as route hubs:
 *    - Edits to the hub itself or any eager middleware/auth/gate/store/installer propagate normally.
 *    - Edits reaching the hub solely through a lazy route handler select every test that imports
 *      that handler/feature OR hits its registered route prefix(es), instead of dragging in 100+
 *      unrelated router-booting integration tests.
 * 4. Follows literal `readFileSync` / `read(...)` source-path edges (so wiring tests in `apps/web`
 *    and `packages/host` that inspect source text without ES imports are always selected).
 * 5. Always appends fast directory-walking security invariant sweep tests (and cross-workspace
 *    sweeps like `provider-env-sweep.test.ts` and `paid-media-reach.property.test.ts`).
 * 6. Fails closed to full workspace `vitest run` on deleted/renamed files, workspace config/setup/
 *    migration/fixture changes, ambiguous exports, or zero matched tests for a directly edited workspace.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const RESOLVE_SUFFIXES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".ci-local", "coverage", "vendor", "drizzle"]);

const normalizePath = (p) => p.replaceAll("\\", "/").replace(/^\.\//, "");

export function isTestFile(filePath) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(normalizePath(filePath));
}

/** Files inside a workspace whose edits require the full workspace Vitest suite. */
export function isWorkspaceBroadTrigger(workspaceDir, relPath) {
  const r = normalizePath(relPath);
  if (
    r === "package.json" ||
    /^tsconfig(?:\.[^/]+)?\.json$/.test(r) ||
    /^vitest\.config\.[cm]?[jt]s$/.test(r) ||
    /^vite\.config\.[cm]?[jt]s$/.test(r) ||
    /^drizzle\.config\.[cm]?[jt]s$/.test(r) ||
    r.startsWith("test/") ||
    r.startsWith("drizzle/") ||
    r.includes("/__fixtures__/") ||
    r.startsWith("__fixtures__/") ||
    r.includes("/testing/") ||
    r.startsWith("testing/") ||
    r.includes("/migrations/")
  ) {
    return true;
  }
  if (normalizePath(workspaceDir) === "apps/web" && r.startsWith("locales/")) return true;
  return false;
}

/** Strip line and block comments while keeping string/template literals intact so regexes stay accurate. */
export function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === "\\") {
          if (i + 1 < n) out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseNamedList(raw) {
  const names = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Erased `import { type Foo }` has zero runtime effect; `tsc` verifies all types across affected workspaces.
    if (/^type\s+/.test(trimmed)) continue;
    const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(trimmed);
    if (!match) return null;
    names.push({ imported: match[1], local: match[2] ?? match[1] });
  }
  return names;
}

/** Extract static/dynamic runtime imports, re-exports, own exported symbols, and literal source-file reads. */
export function parseModuleSyntax(source) {
  const clean = stripComments(source);
  const imports = [];
  const reExports = [];
  const ownExports = new Set();
  let hasDefaultExport = false;
  let hasComplexExports = false;

  // 1. Static imports: `import ... from "spec"` (skipping pure `import type` which is erased at runtime and checked by `tsc`)
  const importFromRe = /\bimport\s+(type\s+)?([^;\n]*?(?:\{[^;]*?\}[^;\n]*?)?)\s+from\s*["']([^"']+)["']/g;
  for (const match of clean.matchAll(importFromRe)) {
    if (match[1]) continue;
    const clause = match[2].trim();
    const specifier = match[3];
    if (clause.includes("*")) {
      imports.push({ specifier, names: "*" });
      continue;
    }
    const braceStart = clause.indexOf("{");
    const braceEnd = clause.lastIndexOf("}");
    const hasDefault = braceStart === -1 || clause.slice(0, braceStart).replace(",", "").trim().length > 0;
    if (hasDefault) {
      imports.push({ specifier, names: "*" });
      continue;
    }
    const parsed = parseNamedList(clause.slice(braceStart + 1, braceEnd));
    if (!parsed) {
      imports.push({ specifier, names: "*" });
    } else if (parsed.length > 0) {
      imports.push({ specifier, names: new Set(parsed.map((p) => p.imported)) });
    }
  }

  for (const match of clean.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/g)) {
    imports.push({ specifier: match[1], names: "*", sideEffect: true });
  }

  // Dynamic `import("...")` and `require("...")`
  for (const match of clean.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    imports.push({ specifier: match[1], names: "*", dynamic: true });
  }
  for (const match of clean.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    imports.push({ specifier: match[1], names: "*", dynamic: true });
  }

  // 2. Re-exports: `export { ... } from "spec"`, `export * from "spec"`, `export * as x from "spec"`
  for (const match of clean.matchAll(/\bexport\s+(type\s+)?\{([^;]*?)\}\s*from\s*["']([^"']+)["']/g)) {
    if (match[1]) continue;
    const parsed = parseNamedList(match[2]);
    if (!parsed) {
      reExports.push({ specifier: match[3], names: "*", aliasMap: null });
      hasComplexExports = true;
    } else if (parsed.length > 0) {
      const aliasMap = new Map();
      for (const { imported, local } of parsed) {
        aliasMap.set(imported, local);
        ownExports.add(local);
      }
      reExports.push({ specifier: match[3], names: new Set(parsed.map((p) => p.imported)), aliasMap });
    }
  }

  for (const match of clean.matchAll(/\bexport\s+\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s*["']([^"']+)["']/g)) {
    if (match[1]) ownExports.add(match[1]);
    reExports.push({ specifier: match[2], names: "*", aliasMap: match[1] ? new Map([["*", match[1]]]) : null });
  }

  // 3. Own exports
  for (const match of clean.matchAll(
    /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|enum|type|interface)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    ownExports.add(match[1]);
  }
  for (const match of clean.matchAll(/\bexport\s+(?:type\s+)?\{([\s\S]*?)\}(?!\s*from\b)/g)) {
    const parsed = parseNamedList(match[1]);
    if (!parsed) hasComplexExports = true;
    else {
      for (const { local } of parsed) ownExports.add(local);
    }
  }
  if (/\bexport\s+default\b/.test(clean)) {
    hasDefaultExport = true;
    hasComplexExports = true;
  }

  // 4. Literal source-file paths referenced by text-scanning tests (`readFileSync`, `read(...)`, `new URL(...)`)
  const literalPaths = new Set();
  if (/\b(?:readFileSync|read|readFile)\s*\(/.test(clean)) {
    for (const match of clean.matchAll(/["'`]([^"'`\n]{3,160}\.(?:tsx?|mjs|cjs|json|sql))["'`]/g)) {
      literalPaths.add(normalizePath(match[1]));
    }
  }

  // Pure barrel heuristic: file has re-exports and no runtime declarations of its own
  const hasOwnCode =
    /\b(?:function|class)\s+[A-Za-z_$]/.test(clean) ||
    /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$]/.test(clean);
  const isPureBarrel = reExports.length > 0 && !hasOwnCode && !hasDefaultExport;

  return {
    imports,
    reExports,
    ownExports,
    hasDefaultExport,
    hasComplexExports,
    isPureBarrel,
    literalPaths,
  };
}

function walkWorkspaceFiles(absDir, relPrefix, out) {
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(absDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkWorkspaceFiles(abs, rel, out);
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name))) {
      out.push(rel);
    }
  }
}

function resolveOnDisk(candidateRel, fileSet) {
  const norm = normalizePath(candidateRel);
  if (fileSet.has(norm)) return norm;
  // Strip `.js`/`.mjs` extension used in ESM TS imports
  const stripped = norm.replace(/\.(?:[cm]?js)$/, "");
  if (stripped !== norm) {
    for (const ext of RESOLVE_SUFFIXES) {
      if (fileSet.has(`${stripped}${ext}`)) return `${stripped}${ext}`;
    }
  }
  for (const ext of RESOLVE_SUFFIXES) {
    if (fileSet.has(`${norm}${ext}`)) return `${norm}${ext}`;
  }
  for (const ext of RESOLVE_SUFFIXES) {
    if (fileSet.has(`${norm}/index${ext}`)) return `${norm}/index${ext}`;
  }
  return null;
}

function buildPackageExportMap(workspaceList, fileSet) {
  const map = new Map();
  for (const { dir, pkg } of workspaceList) {
    if (!pkg?.name) continue;
    const wsDir = normalizePath(dir);
    const resolveTarget = (target) => {
      if (typeof target === "string") return resolveOnDisk(path.posix.join(wsDir, target), fileSet);
      if (target && typeof target === "object") {
        for (const key of ["import", "default", "types", "require"]) {
          const hit = resolveTarget(target[key]);
          if (hit) return hit;
        }
      }
      return null;
    };
    const exportsObj = pkg.exports;
    if (typeof exportsObj === "string") {
      const hit = resolveTarget(exportsObj);
      if (hit) map.set(pkg.name, hit);
    } else if (exportsObj && typeof exportsObj === "object") {
      for (const [subpath, target] of Object.entries(exportsObj)) {
        const key = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
        const hit = resolveTarget(target);
        if (hit) map.set(key, hit);
      }
    }
    if (!map.has(pkg.name)) {
      const mainHit = resolveTarget(pkg.main ?? "src/index.ts");
      if (mainHit) map.set(pkg.name, mainHit);
    }
  }
  return map;
}

function resolveImportTarget(fromRel, specifier, fileSet, pkgExportMap) {
  if (specifier.startsWith(".")) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
    return resolveOnDisk(joined, fileSet);
  }
  if (specifier.startsWith("@/") && fromRel.startsWith("apps/web/")) {
    return resolveOnDisk(`apps/web/${specifier.slice(2)}`, fileSet);
  }
  if (pkgExportMap.has(specifier)) return pkgExportMap.get(specifier);
  return null;
}

/** Normalize `/api/v1/legal/matters/:matterId/files` → `/api/v1/legal/matters` (static prefix before first `:param`). */
function staticRoutePrefix(routePath) {
  const parts = routePath.split("/");
  const kept = [];
  for (const seg of parts) {
    if (seg.startsWith(":")) break;
    kept.push(seg);
  }
  return kept.join("/") || routePath;
}

/**
 * Parse `packages/host/src/router.ts` so each lazy-loaded handler module maps to its registered
 * static route prefixes (e.g. `packages/host/src/handlers/data-sources.ts` → `["/api/v1/data-sources"]`).
 */
export function parseHostRouterHub(routerSource, fileSet) {
  const clean = stripComments(routerSource);
  const loaderToModule = new Map();
  const handlerToModule = new Map();

  // `const loadFoo = () => import("./handlers/foo");`
  for (const m of clean.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']\s*\)/g)) {
    const target = resolveOnDisk(path.posix.normalize(path.posix.join("packages/host/src", m[2])), fileSet);
    if (target) loaderToModule.set(m[1], target);
  }

  // `const handleBar = lazy(loadFoo, "handleBar");`
  for (const m of clean.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*lazy\(\s*([A-Za-z_$][\w$]*)\s*,/g)) {
    const mod = loaderToModule.get(m[2]);
    if (mod) handlerToModule.set(m[1], mod);
  }

  // `const handleBar = lazy(() => import("./handlers/bar"), "handleBar");`
  for (const m of clean.matchAll(
    /const\s+([A-Za-z_$][\w$]*)\s*=\s*lazy\(\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']\s*\)/g,
  )) {
    const target = resolveOnDisk(path.posix.normalize(path.posix.join("packages/host/src", m[2])), fileSet);
    if (target) handlerToModule.set(m[1], target);
  }

  // Special multi-arg lazy wrappers (`handleRun`, `handlePing`, `handleEmailWebhook`)
  const runsMod = resolveOnDisk("packages/host/src/handlers/runs", fileSet);
  if (runsMod) handlerToModule.set("handleRun", runsMod);
  const miscMod = resolveOnDisk("packages/host/src/handlers/misc", fileSet);
  if (miscMod) handlerToModule.set("handlePing", miscMod);
  const emailInboundMod = resolveOnDisk("packages/host/src/channels/email/inbound", fileSet);
  if (emailInboundMod) handlerToModule.set("handleEmailWebhook", emailInboundMod);

  const moduleToPrefixes = new Map();
  const addPrefix = (mod, prefix) => {
    if (!mod || !prefix) return;
    if (!moduleToPrefixes.has(mod)) moduleToPrefixes.set(mod, new Set());
    moduleToPrefixes.get(mod).add(prefix);
  };

  for (const m of clean.matchAll(/compile\(\s*"[A-Z]+",\s*(?:"([^"]+)"|([A-Z_]+)),\s*([^\n)]+)\)/g)) {
    const routePath =
      m[1] ??
      (m[2] === "WHATSAPP_WEBHOOK_PATH"
        ? "/api/v1/channels/whatsapp/webhook"
        : m[2] === "EMAIL_WEBHOOK_PATH"
          ? "/api/v1/channels/email/webhook"
          : null);
    if (!routePath) continue;
    const prefix = staticRoutePrefix(routePath);
    const handlerExpr = m[3];
    for (const idMatch of handlerExpr.matchAll(/\b(handle[A-Za-z0-9_]+)\b/g)) {
      const mod = handlerToModule.get(idMatch[1]);
      if (mod) addPrefix(mod, prefix);
    }
  }

  // `public-api/routes.ts` is lazy-loaded inside `dispatch()` for `/api/public/v1` and `/v1/chat/completions`.
  const publicApiMod = resolveOnDisk("packages/host/src/public-api/routes", fileSet);
  if (publicApiMod) {
    addPrefix(publicApiMod, "/api/public/v1");
    addPrefix(publicApiMod, "/v1/chat/completions");
  }
  const emailDbMod = resolveOnDisk("packages/host/src/channels/email/db", fileSet);
  if (emailDbMod) {
    addPrefix(emailDbMod, "/api/v1/channels/email");
  }

  return moduleToPrefixes;
}

/** Leaf portal routes whose edits do not need to fan out through `apps/portal/src/routes/index.ts` to password-hash suites. */
const PORTAL_LEAF_ROUTE_TESTS = {
  "apps/portal/src/routes/oidc.ts": ["apps/portal/src/routes/oidc.test.ts"],
  "apps/portal/src/routes/assets.ts": ["apps/portal/src/routes/assets.test.ts"],
  "apps/portal/src/routes/logout.ts": [
    "apps/portal/src/routes/logout.test.ts",
    "apps/portal/src/routes/browser.test.ts",
  ],
  "apps/portal/src/routes/step-up.ts": ["apps/portal/src/routes/step-up.test.ts", "apps/portal/src/routes/api.test.ts"],
  "apps/portal/src/routes/auth-activity.ts": ["apps/portal/src/routes/api.test.ts"],
};

const CONDITIONAL_HOST_SWEEPS = new Set([
  // Scans `handlers/*.ts` + `router.ts` (takes ~6 s); triggered automatically whenever `handlers/`, `router.ts`, or `run-limits` changes.
  "packages/host/src/run-limits-routes.test.ts",
  // Drives every by-id route through `router.ts` (~3.3 s); triggered whenever `router.ts`, `handlers/`, `tenant`, or `role-policy` changes.
  "packages/host/src/tenancy-harness.test.ts",
  // Reads `settings.ts` and `tenant-state` (~1 s); triggered whenever `settings` or `tenant-state` changes.
  "packages/host/src/settings-desk-scope.test.ts",
  "packages/host/src/tenant-state.test.ts",
]);

/**
 * Fast repo-wide tree-walking security invariant tests that scan directories with `readdirSync`
 * (without static ES imports of every file they inspect). Each completes in well under 1 s.
 */
export function discoverFastTreeSweeps(repoFiles, sourceByFile) {
  const byWorkspace = new Map();
  for (const file of repoFiles) {
    if (!isTestFile(file)) continue;
    if (CONDITIONAL_HOST_SWEEPS.has(file)) continue;
    const ws = file.split("/").slice(0, 2).join("/");
    const txt = sourceByFile.get(file) ?? "";
    // True directory-walking source scanners (`readdirSync` + `readFileSync` + repo anchor, no child-process spawns)
    const isTreeWalker =
      /\breaddirSync\b/.test(txt) &&
      /\breadFileSync\b/.test(txt) &&
      /(?:__dirname|import\.meta\.(?:dirname|url)|fileURLToPath)/.test(txt) &&
      !/\bspawn\s*\(|\bexecFile\b/.test(txt) &&
      !/\.pdf["'`]/.test(txt);
    if (isTreeWalker) {
      if (!byWorkspace.has(ws)) byWorkspace.set(ws, new Set());
      byWorkspace.get(ws).add(file);
    }
  }
  // Always ensure known fast invariant guards that read fixed source files without importing them are included.
  const pinned = [
    "apps/portal/src/security/security.test.ts",
    "apps/portal/src/views/brand.test.ts",
    "apps/web/lib/renderer-imports.test.ts",
    "apps/web/lib/html-sinks.test.ts",
    "apps/web/lib/no-desktop-bridge.test.ts",
    "packages/core/src/provider-env-sweep.test.ts",
    "packages/host/src/file-extract/no-hosted-ocr.test.ts",
    "packages/host/src/handlers/generative-guard-coverage.test.ts",
    "packages/host/src/paid-media-reach.property.test.ts",
    "packages/host/src/model-allowlist-sweep.test.ts",
    "packages/host/src/tenant-storage-writers.test.ts",
  ];
  for (const file of pinned) {
    if (!sourceByFile.has(file)) continue;
    const ws = file.split("/").slice(0, 2).join("/");
    if (!byWorkspace.has(ws)) byWorkspace.set(ws, new Set());
    byWorkspace.get(ws).add(file);
  }
  return byWorkspace;
}

function workspaceForFile(file, workspaceDirs) {
  for (const dir of workspaceDirs) {
    if (file === dir || file.startsWith(`${dir}/`)) return dir;
  }
  return null;
}

function isVitestIncludedTest(workspaceDir, relInsideWs) {
  if (!isTestFile(relInsideWs)) return false;
  if (workspaceDir === "apps/web") {
    return relInsideWs.startsWith("lib/") || relInsideWs.startsWith("server/");
  }
  return relInsideWs.startsWith("src/");
}

/**
 * Compute per-workspace test execution plans for `--affected`.
 *
 * Returns a `Map<workspaceDir, { mode: "full" | "files" | "skip", files: string[], reason: string }>`.
 * `files` are paths relative to `workspaceDir` (ready to pass to `vitest run ...`).
 */
export function computeAffectedTestPlans(repoRoot, workspaceList, changedFiles, deletedOrRenamed = []) {
  const workspaceDirs = workspaceList.map((w) => normalizePath(w.dir));
  const files = [...new Set(changedFiles.map(normalizePath).filter(Boolean))];
  const deleted = [...new Set(deletedOrRenamed.map(normalizePath).filter(Boolean))];

  // 1. Collect all source & test files across workspaces.
  const repoFiles = [];
  for (const dir of workspaceDirs) {
    walkWorkspaceFiles(path.join(repoRoot, dir), dir, repoFiles);
  }
  const fileSet = new Set(repoFiles);
  const pkgExportMap = buildPackageExportMap(workspaceList, fileSet);

  const sourceByFile = new Map();
  const parsedByFile = new Map();
  const reverseEdges = new Map(); // target -> Array<{ from, names: Set|"*", isReExport, aliasMap, dynamic }>
  const literalReadImporters = new Map(); // normalized tail or exact path -> Set<testFile>
  const allTestsByWorkspace = new Map();

  const addReverseEdge = (target, edge) => {
    if (!reverseEdges.has(target)) reverseEdges.set(target, []);
    reverseEdges.get(target).push(edge);
  };

  for (const file of repoFiles) {
    const ws = workspaceForFile(file, workspaceDirs);
    if (ws && isVitestIncludedTest(ws, file.slice(ws.length + 1))) {
      if (!allTestsByWorkspace.has(ws)) allTestsByWorkspace.set(ws, []);
      allTestsByWorkspace.get(ws).push(file);
    }
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    sourceByFile.set(file, source);
    const parsed = parseModuleSyntax(source);
    parsedByFile.set(file, parsed);

    for (const imp of parsed.imports) {
      const target = resolveImportTarget(file, imp.specifier, fileSet, pkgExportMap);
      if (target) {
        addReverseEdge(target, {
          from: file,
          names: imp.names,
          isReExport: false,
          aliasMap: null,
          dynamic: Boolean(imp.dynamic),
        });
      }
    }
    for (const re of parsed.reExports) {
      const target = resolveImportTarget(file, re.specifier, fileSet, pkgExportMap);
      if (target) {
        addReverseEdge(target, {
          from: file,
          names: re.names,
          isReExport: true,
          aliasMap: re.aliasMap,
          dynamic: false,
        });
      }
    }
    if (isTestFile(file) && parsed.literalPaths.size > 0) {
      for (const lit of parsed.literalPaths) {
        // Resolve relative literal paths (`./foo.ts`, `../router.ts`) AND repo-relative paths (`packages/host/src/router.ts`)
        const candidates = [];
        if (lit.startsWith(".")) {
          const resolved = resolveOnDisk(path.posix.normalize(path.posix.join(path.posix.dirname(file), lit)), fileSet);
          if (resolved) candidates.push(resolved);
        } else if (fileSet.has(lit)) {
          candidates.push(lit);
        } else {
          // Suffix match (e.g. `components/chat-header.tsx` inside `apps/web`)
          if (ws && fileSet.has(`${ws}/${lit}`)) candidates.push(`${ws}/${lit}`);
          if (ws && fileSet.has(`${ws}/src/${lit}`)) candidates.push(`${ws}/src/${lit}`);
        }
        for (const target of candidates) {
          if (!literalReadImporters.has(target)) literalReadImporters.set(target, new Set());
          literalReadImporters.get(target).add(file);
        }
      }
    }
  }

  const HOST_ROUTER = "packages/host/src/router.ts";
  const HOST_REGISTER_TOOLS = "packages/host/src/register-tools.ts";
  const PORTAL_ROUTES = "apps/portal/src/routes/index.ts";
  const directChangedSet = new Set(files);
  const hostHandlerPrefixes = sourceByFile.has(HOST_ROUTER)
    ? parseHostRouterHub(sourceByFile.get(HOST_ROUTER), fileSet)
    : new Map();

  // 2. Partition changed files per workspace and detect broad / fail-closed triggers.
  const directFilesByWs = new Map();
  const runtimeChangedWs = new Set();
  const forceFullWs = new Set();
  const forceFullReason = new Map();

  const markFull = (ws, reason) => {
    if (!forceFullWs.has(ws)) {
      forceFullWs.add(ws);
      forceFullReason.set(ws, reason);
    }
  };

  for (const file of deleted) {
    const ws = workspaceForFile(file, workspaceDirs);
    if (ws) markFull(ws, `deleted/renamed file (${file})`);
  }

  for (const file of files) {
    const ws = workspaceForFile(file, workspaceDirs);
    if (!ws) continue;
    const rel = file.slice(ws.length + 1);
    if (!directFilesByWs.has(ws)) directFilesByWs.set(ws, []);
    directFilesByWs.get(ws).push(rel);
    if (!isTestFile(rel)) runtimeChangedWs.add(ws);
    if (isWorkspaceBroadTrigger(ws, rel)) {
      markFull(ws, `broad workspace trigger (${rel})`);
    }
  }

  // 3. Symbol-aware, barrel-aware, route-aware reverse BFS.
  // `affectedSymbols.get(file)` is `"*"` (whole file affected) or a `Set<string>` of affected exported symbols.
  const affectedSymbols = new Map();
  const queue = [];
  const matchedRoutePrefixes = new Set();
  const matchedPortalTests = new Set();

  const enqueue = (file, symbols) => {
    const prev = affectedSymbols.get(file);
    if (prev === "*") return;
    if (symbols === "*") {
      affectedSymbols.set(file, "*");
      queue.push(file);
      return;
    }
    const nextSet = prev ? new Set(prev) : new Set();
    let grew = !prev;
    for (const s of symbols) {
      if (!nextSet.has(s)) {
        nextSet.add(s);
        grew = true;
      }
    }
    if (grew) {
      affectedSymbols.set(file, nextSet);
      queue.push(file);
    }
  };

  for (const file of files) {
    if (!fileSet.has(file)) continue;
    const parsed = parsedByFile.get(file);
    // For directly edited source files, seed with all their own exported symbols (or "*" if complex/empty).
    if (parsed && !parsed.hasComplexExports && parsed.ownExports.size > 0 && !isTestFile(file)) {
      enqueue(file, parsed.ownExports);
    } else {
      enqueue(file, "*");
    }
  }

  const hostTests = allTestsByWorkspace.get("packages/host") ?? [];
  const webServerTests = (allTestsByWorkspace.get("apps/web") ?? []).filter((f) => f.startsWith("apps/web/server/"));

  while (queue.length > 0) {
    const current = queue.shift();
    const curSymbols = affectedSymbols.get(current);
    const curParsed = parsedByFile.get(current);
    const isBarrel = Boolean(curParsed?.isPureBarrel);

    // Follow literal `readFileSync` edges from tests inspecting this file's text.
    for (const readerTest of literalReadImporters.get(current) ?? []) {
      enqueue(readerTest, "*");
    }

    for (const edge of reverseEdges.get(current) ?? []) {
      // Hub 1: `packages/host/src/router.ts` lazy route handlers.
      if (edge.from === HOST_ROUTER && edge.dynamic && hostHandlerPrefixes.has(current)) {
        for (const prefix of hostHandlerPrefixes.get(current)) {
          matchedRoutePrefixes.add(prefix);
        }
        continue;
      }

      // Hub 2: `packages/host/src/register-tools.ts` tool registry hub.
      // When an individual tool module changes (not `register-tools.ts` itself), avoid fanning out
      // through `ensureToolsRegistered()` into unrelated settings/agents/web-download suites; instead
      // always run tool schema & paid-media gate checks alongside the tool's own direct test importers.
      if (edge.from === HOST_REGISTER_TOOLS && !directChangedSet.has(HOST_REGISTER_TOOLS)) {
        for (const guard of [
          "packages/host/src/tool-json-schemas.test.ts",
          "packages/host/src/paid-media-reach.property.test.ts",
        ]) {
          if (fileSet.has(guard)) enqueue(guard, "*");
        }
        continue;
      }

      // Hub 3: `apps/portal/src/routes/index.ts` isolated leaf routes.
      if (edge.from === PORTAL_ROUTES && PORTAL_LEAF_ROUTE_TESTS[current]) {
        for (const t of PORTAL_LEAF_ROUTE_TESTS[current]) {
          if (fileSet.has(t)) matchedPortalTests.add(t);
        }
        continue;
      }

      // Barrel symbol filtering: only propagate to consumers that actually import an affected symbol.
      if (isBarrel || (!curParsed?.hasComplexExports && curSymbols !== "*")) {
        if (curSymbols !== "*" && edge.names !== "*") {
          const intersection = new Set();
          for (const name of edge.names) {
            if (curSymbols.has(name)) intersection.add(name);
          }
          if (intersection.size === 0) continue;

          if (edge.isReExport) {
            const exported = new Set();
            for (const name of intersection) {
              exported.add(edge.aliasMap?.get(name) ?? name);
            }
            enqueue(edge.from, exported);
            continue;
          }
        }
      }

      // Propagate through re-export edges preserving symbol names when possible.
      if (edge.isReExport && curSymbols !== "*") {
        if (edge.names === "*") {
          if (edge.aliasMap?.has("*")) {
            enqueue(edge.from, new Set([edge.aliasMap.get("*")]));
          } else {
            enqueue(edge.from, curSymbols);
          }
          continue;
        }
      }

      // Consumer uses this changed file directly: propagate its own exports (or "*" if complex/test).
      const fromParsed = parsedByFile.get(edge.from);
      if (fromParsed && !fromParsed.hasComplexExports && fromParsed.ownExports.size > 0 && !isTestFile(edge.from)) {
        enqueue(edge.from, fromParsed.ownExports);
      } else {
        enqueue(edge.from, "*");
      }
    }
  }

  // 4. Collect selected test files per workspace from:
  //    (a) reverse BFS affected test files
  //    (b) route-prefix matched host/web-server tests
  //    (c) isolated portal leaf route tests
  //    (d) fast directory-walking security sweep tests & cross-workspace invariants
  const selectedByWs = new Map();
  const addSelectedTest = (file) => {
    const ws = workspaceForFile(file, workspaceDirs);
    if (!ws) return;
    const rel = file.slice(ws.length + 1);
    if (!isVitestIncludedTest(ws, rel)) return;
    if (!selectedByWs.has(ws)) selectedByWs.set(ws, new Set());
    selectedByWs.get(ws).add(rel);
  };

  for (const file of affectedSymbols.keys()) {
    if (isTestFile(file)) addSelectedTest(file);
  }
  for (const file of matchedPortalTests) addSelectedTest(file);

  if (matchedRoutePrefixes.size > 0) {
    const prefixes = [...matchedRoutePrefixes];
    for (const testFile of [...hostTests, ...webServerTests]) {
      const txt = sourceByFile.get(testFile) ?? "";
      if (prefixes.some((prefix) => txt.includes(prefix))) {
        addSelectedTest(testFile);
      }
    }
  }

  const fastSweeps = discoverFastTreeSweeps(repoFiles, sourceByFile);

  // Append fast workspace tree-walking sweeps for any workspace with runtime (non-test) source edits.
  for (const ws of runtimeChangedWs) {
    for (const sweep of fastSweeps.get(ws) ?? []) {
      addSelectedTest(sweep);
    }
  }

  // Conditional heavier host invariant sweeps: run whenever the surface they scan is touched.
  const hostFiles = directFilesByWs.get("packages/host") ?? [];
  if (
    hostFiles.some(
      (f) => !isTestFile(f) && (f.startsWith("src/handlers/") || f === "src/router.ts" || f.includes("run-limit")),
    ) &&
    fileSet.has("packages/host/src/run-limits-routes.test.ts")
  ) {
    addSelectedTest("packages/host/src/run-limits-routes.test.ts");
  }
  if (
    hostFiles.some(
      (f) =>
        !isTestFile(f) &&
        (f === "src/router.ts" || f === "src/role-policy.ts" || f.startsWith("src/handlers/") || f.includes("tenant")),
    ) &&
    fileSet.has("packages/host/src/tenancy-harness.test.ts")
  ) {
    addSelectedTest("packages/host/src/tenancy-harness.test.ts");
  }

  // Cross-workspace source-scanner invariants:
  // - `packages/core/src/provider-env-sweep.test.ts` scans both `packages/core/src` and `packages/host/src`.
  if (runtimeChangedWs.has("packages/host") && fileSet.has("packages/core/src/provider-env-sweep.test.ts")) {
    addSelectedTest("packages/core/src/provider-env-sweep.test.ts");
  }
  // - `packages/core/src/output-language.test.ts` validates `apps/web/locales/**`.
  if (
    files.some((f) => f.startsWith("apps/web/locales/")) &&
    fileSet.has("packages/core/src/output-language.test.ts")
  ) {
    addSelectedTest("packages/core/src/output-language.test.ts");
  }
  // - `packages/host/src/paid-media-reach.property.test.ts` scans `packages/` and `apps/` for media gates.
  if (
    (runtimeChangedWs.has("packages/core") || runtimeChangedWs.has("apps/web")) &&
    fileSet.has("packages/host/src/paid-media-reach.property.test.ts")
  ) {
    addSelectedTest("packages/host/src/paid-media-reach.property.test.ts");
  }

  // 5. Finalize per-workspace plan with fail-closed safety nets.
  const plans = new Map();
  for (const ws of workspaceDirs) {
    const totalTests = (allTestsByWorkspace.get(ws) ?? []).length;
    if (forceFullWs.has(ws)) {
      plans.set(ws, { mode: "full", files: [], reason: forceFullReason.get(ws) });
      continue;
    }
    const direct = directFilesByWs.get(ws) ?? [];
    const selected = [...(selectedByWs.get(ws) ?? [])].sort();

    if (direct.length > 0 && selected.length === 0) {
      // Fail closed: a directly edited workspace produced zero matched tests (e.g. non-TS asset or orphan file).
      plans.set(ws, { mode: "full", files: [], reason: "fail-closed: 0 targeted tests matched direct edits" });
      continue;
    }
    if (selected.length === 0) {
      plans.set(ws, { mode: "skip", files: [], reason: "no tests depend on changed symbols" });
      continue;
    }
    // If more than 60% of a workspace's tests are selected (and > 20 files), run the full suite cleanly.
    if (totalTests > 20 && selected.length / totalTests > 0.6) {
      plans.set(ws, {
        mode: "full",
        files: [],
        reason: `${selected.length}/${totalTests} tests affected (>60%), running full suite`,
      });
      continue;
    }
    plans.set(ws, {
      mode: "files",
      files: selected,
      reason: `${selected.length}/${totalTests} targeted test file(s)`,
    });
  }

  return plans;
}
