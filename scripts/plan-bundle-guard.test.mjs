import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { scanBundleSource, scanCopy, scanDist, scanLocales } from "./plan-bundle-guard.mjs";

const rules = (hits) => hits.map((hit) => hit.rule);

test("flags the retired catalog exactly as DFIND-229 found it in the live bundle", () => {
  const live =
    'N3e=[{id:"personal",kind:"personal",priceMinor:299e3,currency:"IDR",placeholder:!0},' +
    '{id:"enterprise",kind:"enterprise",priceMinor:2999e3,placeholder:!0}];' +
    'const c={name:"Personal",b:"Enterprise",d:"Subscribe per user by contacting DPS"}';
  const hits = scanBundleSource(live);
  const matches = hits.map((hit) => hit.match);
  for (const expected of ["priceMinor", "Personal", "Enterprise", "Subscribe per user", "299e3", "2999e3"]) {
    assert.ok(matches.includes(expected), `missing ${expected} in ${JSON.stringify(matches)}`);
  }
});

test("flags the placeholder prices in every spelling a minifier or formatter produces", () => {
  for (const spelling of ["299000", "299_000", "2999000", "2_999_000", "Rp 299.000", "IDR 2,999,000"]) {
    assert.ok(rules(scanBundleSource(`x="${spelling}"`)).includes("placeholder-price"), spelling);
  }
});

test("flags the token quota in money and the retired 'never refused' ruling", () => {
  for (const needle of ["usedUsd", "remainingUsd", "never refused", "metered against a token budget"]) {
    assert.deepEqual(rules(scanBundleSource(`a.${needle}`)), ["banned-string"], needle);
  }
});

test("passes a bundle with Starter, Pro, a percentage and unrelated numbers", () => {
  const clean =
    'const t=[{id:"starter",kind:"personal"},{id:"pro",kind:"enterprise"}];' +
    'const m="Quota · 42% used";const n=2990001;function $1(e){return e}';
  assert.deepEqual(scanBundleSource(clean), []);
});

test("flags a currency in plan and quota copy, naming the key", () => {
  const hits = scanCopy("en/usage", { thisKey: { metered: "{used} used · $5 left", ok: "42% used" } });
  assert.deepEqual(hits, [{ rule: "currency-in-copy", match: "en/usage.thisKey.metered: {used} used · $5 left" }]);
  for (const text of ["IDR 10", "Rp 10", "10 USD"]) {
    assert.equal(scanCopy("id/plans", { a: text }).length, 1, text);
  }
  assert.deepEqual(scanCopy("en/plans", { price: { contact: "Contact us" } }), []);
});

test("the plan, usage and chat.usage copy that ships today names no currency", () => {
  assert.deepEqual(scanLocales(), []);
});

test("refuses an empty build rather than passing it", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "plan-guard-"));
  try {
    assert.throws(() => scanDist(dir), /no JavaScript/);
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "assets", "index.js"), "x={priceMinor:299e3}");
    assert.deepEqual(rules(scanDist(dir)).sort(), ["banned-string", "placeholder-price"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * DFIND-231: the retired 2026-09-21 ruling ("nothing is metered against a token budget", spend
 * "never refused") must not come back in the files that state the licence terms.
 */
test("the plan, entitlement and billing sources do not claim spend is unmetered or never refused", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const files = [
    "packages/core/src/plans/catalog.ts",
    "packages/core/src/entitlement/types.ts",
    "packages/host/src/handlers/billing.ts",
    "apps/web/lib/plans-api.ts",
    "apps/web/components/account-plan-panel.tsx",
    "apps/web/components/pricing-page.tsx",
    "apps/web/locales/en/plans.json",
    "apps/web/locales/id/plans.json",
  ];
  const retired = /never refused|metered against a (token )?budget|nobody is metered|nothing is metered|unmetered/i;
  for (const file of files) {
    const source = readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, retired, file);
  }
});
