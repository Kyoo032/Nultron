#!/usr/bin/env node
/**
 * Plan and quota bundle guard (DFIND-229, DFIND-230, DFIND-231).
 *
 * The renderer bundles `@agentforge/core/plans` and the `plans`, `usage` and `chat` locale
 * catalogs, and `/pricing` is public. So "the page no longer paints a price" is not enough: a figure
 * left in the data still ships to every visitor. This guard builds the web app (or reads an existing
 * build with `--dist <dir>`) and fails when the shipped JavaScript contains:
 *
 * - a retired package name or per-user/seat billing copy (Personal, Enterprise, "Subscribe per user",
 *   "Seats and tokens are charged separately");
 * - any catalog price field or the placeholder figures 299 000 and 2 999 000, in any spelling;
 * - the token quota in money: `usedUsd`, `remainingUsd`;
 * - the retired "unmetered" ruling: "never refused", "metered against a token budget".
 *
 * It also fails when the customer-facing plan and quota copy (`plans.json`, `usage.json` and the
 * `chat.usage` block, en and id) names a currency: `$`, `USD`, `Rp` or `IDR`. A blanket "no `$`
 * anywhere in the bundle" is not a usable rule — minified identifiers and the finance-mode sample
 * figures contain it — so the currency rule is applied to the copy these surfaces render.
 *
 *   node scripts/plan-bundle-guard.mjs              # build to a temp dir, then scan
 *   node scripts/plan-bundle-guard.mjs --dist DIR   # scan an existing build
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Literal strings that must not appear anywhere in the shipped JavaScript. */
export const BANNED_BUNDLE_STRINGS = Object.freeze([
  "Personal",
  "Enterprise",
  "Subscribe per user",
  "Berlangganan per pengguna",
  "Seats and tokens are charged separately",
  "Kursi dan token ditagih secara terpisah",
  "Indicative pricing",
  "Harga indikatif",
  "priceMinor",
  "formatPlanPrice",
  "usedUsd",
  "remainingUsd",
  "never refused",
  "metered against a token budget",
]);

/** The placeholder prices as a minifier or a formatter may spell them. */
export const BANNED_BUNDLE_PATTERNS = Object.freeze([
  /\b2_?999_?000\b/,
  /\b2999e3\b/,
  /\b299_?000\b/,
  /\b299e3\b/,
  /\b2[.,]999[.,]000\b/,
  /\b299[.,]000\b/,
]);

/** A currency marker in customer copy: a dollar sign, or a currency code / rupiah prefix as a word. */
export const CURRENCY_IN_COPY = /\$|\bUSD\b|\bIDR\b|\bRp\b/;

/** Every violation in one JavaScript source, as `{ rule, match }`. Pure, for the unit test. */
export function scanBundleSource(source) {
  const found = [];
  for (const needle of BANNED_BUNDLE_STRINGS) {
    if (source.includes(needle)) found.push({ rule: "banned-string", match: needle });
  }
  for (const pattern of BANNED_BUNDLE_PATTERNS) {
    const hit = source.match(pattern);
    if (hit) found.push({ rule: "placeholder-price", match: hit[0] });
  }
  return found;
}

/** Every leaf string of a locale object with its dotted key, so a violation names the key. */
function leaves(value, prefix = "") {
  if (typeof value === "string") return [[prefix, value]];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));
}

/** Currency markers in one locale namespace (or one block of it), as `{ rule, match }`. Pure. */
export function scanCopy(namespace, catalog) {
  return leaves(catalog, namespace)
    .filter(([, text]) => CURRENCY_IN_COPY.test(text))
    .map(([key, text]) => ({ rule: "currency-in-copy", match: `${key}: ${text}` }));
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** The plan and quota copy every locale ships, scanned for a currency. */
export function scanLocales(localesDir = path.join(repoRoot, "apps/web/locales")) {
  const found = [];
  for (const locale of readdirSync(localesDir)) {
    const dir = path.join(localesDir, locale);
    if (!statSync(dir).isDirectory()) continue;
    found.push(...scanCopy(`${locale}/plans`, readJson(path.join(dir, "plans.json"))));
    found.push(...scanCopy(`${locale}/usage`, readJson(path.join(dir, "usage.json"))));
    found.push(...scanCopy(`${locale}/chat.usage`, readJson(path.join(dir, "chat.json")).usage ?? {}));
  }
  return found;
}

function jsFiles(dir) {
  return readdirSync(dir, { recursive: true })
    .map((entry) => path.join(dir, String(entry)))
    .filter((file) => file.endsWith(".js") && statSync(file).isFile());
}

/** Scan a built `dist` directory. Throws when it holds no JavaScript, so an empty build cannot pass. */
export function scanDist(distDir) {
  const files = jsFiles(distDir);
  if (files.length === 0) throw new Error(`no JavaScript under ${distDir}; did the build run?`);
  return files.flatMap((file) =>
    scanBundleSource(readFileSync(file, "utf8")).map((hit) => ({ ...hit, file: path.relative(distDir, file) })),
  );
}

function build(outDir) {
  const vite = path.join(repoRoot, "apps/web/node_modules/vite/bin/vite.js");
  const result = spawnSync(process.execPath, [vite, "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: path.join(repoRoot, "apps/web"),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.status !== 0) throw new Error(`vite build exited ${result.status}`);
}

function main(argv) {
  const at = argv.indexOf("--dist");
  const given = at >= 0 ? path.resolve(argv[at + 1] ?? "") : null;
  const outDir = given ?? mkdtempSync(path.join(tmpdir(), "nultron-plan-bundle-"));
  try {
    if (!given) build(outDir);
    const hits = [...scanDist(outDir), ...scanLocales()];
    for (const hit of hits) {
      console.error(`plan-bundle-guard: ${hit.rule}: ${hit.match}${hit.file ? ` (${hit.file})` : ""}`);
    }
    if (hits.length > 0) {
      console.error(`plan-bundle-guard: ${hits.length} violation(s).`);
      return 1;
    }
    console.log(`plan-bundle-guard: ${jsFiles(outDir).length} JavaScript file(s) and the plan/usage copy are clean.`);
    return 0;
  } finally {
    if (!given) rmSync(outDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
