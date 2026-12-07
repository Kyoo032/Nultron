/**
 * Static invariant (DFIND-215 class): every AES-256-GCM `createDecipheriv("aes-256-gcm", ...)`
 * call in production code must explicitly pass `{ authTagLength: ... }` (16 bytes).
 *
 * Without `authTagLength`, Node's `node:crypto` accepts truncated 4..15-byte GCM tags, allowing
 * a 32-bit forgery attack if a caller ever omits a manual tag-length check.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_ROOTS = ["apps", "packages", "scripts", "webapp-deploy"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".turbo", ".ci-local", "coverage"]);
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEST_FILE = /\.test\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (SOURCE_EXT.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Extract each `createDecipheriv(...)` call argument slice by balanced parentheses. */
function findAesGcmDecipherCalls(source) {
  const matches = [];
  const re = /\bcreateDecipheriv\s*\(/g;
  let match = re.exec(source);
  while (match !== null) {
    const start = match.index;
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      i += 1;
    }
    const callText = source.slice(start, i);
    if (/["']aes-256-gcm["']/i.test(callText)) {
      const line = source.slice(0, start).split("\n").length;
      matches.push({ line, callText });
    }
    match = re.exec(source);
  }
  return matches;
}

test("every production createDecipheriv('aes-256-gcm', ...) pins authTagLength (DFIND-215)", () => {
  const offenders = [];
  let totalChecked = 0;

  for (const root of SCAN_ROOTS) {
    for (const file of walkFiles(path.join(REPO_ROOT, root))) {
      const source = fs.readFileSync(file, "utf8");
      if (!source.includes("createDecipheriv")) continue;
      for (const { line, callText } of findAesGcmDecipherCalls(source)) {
        totalChecked += 1;
        if (!/authTagLength\s*:/.test(callText)) {
          const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
          offenders.push(`${rel}:${line} -> ${callText.replace(/\s+/g, " ")}`);
        }
      }
    }
  }

  assert.ok(totalChecked >= 6, `expected at least 6 AES-256-GCM decipher call sites, found ${totalChecked}`);
  assert.deepEqual(
    offenders,
    [],
    `Found AES-256-GCM createDecipheriv call(s) missing explicit { authTagLength: 16 }:\n${offenders.join("\n")}\nFix: pass { authTagLength: 16 } (or TAG_BYTES / AUTH_TAG_BYTES) as the 4th argument.`,
  );
});
