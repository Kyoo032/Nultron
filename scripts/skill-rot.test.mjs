/**
 * Skill-rot guard: verifies every top-level agent skill entry point (`.cursor/skills/<skill>/SKILL.md`,
 * `preamble.md`, and `evidence/README.md`) contains no broken repo paths, no broken relative links,
 * and none of the pruned stale/contradictory claims (5-mode fresh desk, deleted GitHub Actions,
 * retired `--desktop` / `desktop-app-url.mjs` paths).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_ROOT = path.join(REPO_ROOT, ".cursor", "skills");

const BACKTICK_PATH_RE =
  /`((?:apps|packages|scripts|docs|\.cursor|\.github|webapp-deploy)\/[A-Za-z0-9._/-]+\.(?:ts|tsx|js|mjs|cjs|json|md|yml|yaml|sql|sh))`/g;
const RELATIVE_MD_LINK_RE = /\[[^\]]+\]\(([^)#\s]+\.md)(?:#[^)]+)?\)/g;

const FORBIDDEN_STALE_PATTERNS = [
  { label: "retired desktop-app-url.mjs helper", re: /desktop-app-url\.mjs/ },
  { label: "retired doctor --desktop invocation", re: /doctor\.mjs\s+--desktop/ },
  { label: "stale 'no GitHub Actions job' claim", re: /no GitHub Actions job/i },
  { label: "stale 5-mode fresh desk claim", re: /five rail tabs|fresh Personal first desk has only/i },
];

function topLevelSkillDocs() {
  const docs = [];
  if (!fs.existsSync(SKILLS_ROOT)) return docs;
  for (const entry of fs.readdirSync(SKILLS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(SKILLS_ROOT, entry.name);
    for (const candidate of ["SKILL.md", "preamble.md", path.join("evidence", "README.md")]) {
      const full = path.join(dir, candidate);
      if (fs.existsSync(full)) docs.push(full);
    }
  }
  return docs.sort();
}

test("top-level .cursor/skills docs have no dead repo paths, broken links, or pruned stale claims", () => {
  const docs = topLevelSkillDocs();
  assert.ok(docs.length >= 4, `expected at least 4 top-level skill docs, found ${docs.length}`);

  const issues = [];

  for (const file of docs) {
    const relFile = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
    const text = fs.readFileSync(file, "utf8");

    for (const match of text.matchAll(BACKTICK_PATH_RE)) {
      const target = match[1];
      if (!target || target.includes("*") || target.includes("<") || target.includes("00XX")) continue;
      if (!fs.existsSync(path.join(REPO_ROOT, target))) {
        const line = text.slice(0, match.index ?? 0).split("\n").length;
        issues.push(`${relFile}:${line} references missing repo path \`${target}\``);
      }
    }

    for (const match of text.matchAll(RELATIVE_MD_LINK_RE)) {
      const target = match[1];
      if (!target || /^https?:\/\//i.test(target) || target.includes("<")) continue;
      const resolved = path.resolve(path.dirname(file), target);
      if (!fs.existsSync(resolved)) {
        const line = text.slice(0, match.index ?? 0).split("\n").length;
        issues.push(`${relFile}:${line} has broken markdown link (${target})`);
      }
    }

    for (const { label, re } of FORBIDDEN_STALE_PATTERNS) {
      const found = re.exec(text);
      if (found) {
        const line = text.slice(0, found.index).split("\n").length;
        issues.push(`${relFile}:${line} contains ${label}`);
      }
    }
  }

  assert.deepEqual(issues, [], `Skill doc rot detected:\n${issues.join("\n")}`);
});
