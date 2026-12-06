import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { translate } from "./i18n";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const EN_DIR = path.join(WEB_ROOT, "locales", "en");
const ID_DIR = path.join(WEB_ROOT, "locales", "id");

const FORBIDDEN_GATEWAY_BRAND = /\btoko\s+token\b/i;

function flattenStrings(node: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return out;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[full] = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(out, flattenStrings(value, full));
    }
  }
  return out;
}

function collectLocaleFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".json"))
    .sort();
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist", "__fixtures__", "locales", "tests"].includes(entry.name)) {
        continue;
      }
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("web locale catalog integrity", () => {
  const enFiles = collectLocaleFiles(EN_DIR);
  const idFiles = collectLocaleFiles(ID_DIR);

  it("keeps identical namespace JSON sets across en and id", () => {
    expect(enFiles.length).toBeGreaterThan(0);
    expect(idFiles).toEqual(enFiles);
  });

  it("registers every disk namespace in i18n.ts and keeps en/id leaf keys identical", () => {
    const missingInId: string[] = [];
    const missingInEn: string[] = [];
    const unregistered: string[] = [];

    for (const file of enFiles) {
      const ns = file.slice(0, -5);
      const enRaw = JSON.parse(readFileSync(path.join(EN_DIR, file), "utf8")) as Record<string, unknown>;
      const idRaw = JSON.parse(readFileSync(path.join(ID_DIR, file), "utf8")) as Record<string, unknown>;
      const enFlat = flattenStrings(enRaw);
      const idFlat = flattenStrings(idRaw);

      for (const key of Object.keys(enFlat)) {
        if (!(key in idFlat)) {
          missingInId.push(`${ns}.${key}`);
        }
      }
      for (const key of Object.keys(idFlat)) {
        if (!(key in enFlat)) {
          missingInEn.push(`${ns}.${key}`);
        }
      }

      const sampleKey = Object.keys(enFlat)[0];
      if (sampleKey) {
        const fullKey = `${ns}.${sampleKey}`;
        if (translate("en", fullKey) === fullKey || translate("id", fullKey) === fullKey) {
          unregistered.push(ns);
        }
      }
    }

    expect(missingInId).toEqual([]);
    expect(missingInEn).toEqual([]);
    expect(unregistered).toEqual([]);
  });

  it("forbids hardcoded gateway brand literals in all en and id catalogs", () => {
    const violations: string[] = [];
    for (const [locale, dir, files] of [
      ["en", EN_DIR, enFiles],
      ["id", ID_DIR, idFiles],
    ] as const) {
      for (const file of files) {
        const flat = flattenStrings(JSON.parse(readFileSync(path.join(dir, file), "utf8")));
        for (const [key, value] of Object.entries(flat)) {
          if (FORBIDDEN_GATEWAY_BRAND.test(value)) {
            violations.push(`${locale}/${file}:${key}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("resolves every static t(\"ns.key\") call in apps/web in both en and id", () => {
    const validEn = new Set<string>();
    const validId = new Set<string>();
    for (const file of enFiles) {
      const ns = file.slice(0, -5);
      const enRaw = JSON.parse(readFileSync(path.join(EN_DIR, file), "utf8")) as Record<string, unknown>;
      const idRaw = JSON.parse(readFileSync(path.join(ID_DIR, file), "utf8")) as Record<string, unknown>;
      for (const key of Object.keys(flattenStrings(enRaw))) {
        validEn.add(`${ns}.${key}`);
      }
      for (const [key, value] of Object.entries(enRaw)) {
        if (typeof value === "string") validEn.add(`${ns}.${key}`);
      }
      for (const key of Object.keys(flattenStrings(idRaw))) {
        validId.add(`${ns}.${key}`);
      }
      for (const [key, value] of Object.entries(idRaw)) {
        if (typeof value === "string") validId.add(`${ns}.${key}`);
      }
    }

    const sources = [
      ...collectSourceFiles(path.join(WEB_ROOT, "components")),
      ...collectSourceFiles(path.join(WEB_ROOT, "lib")),
      ...collectSourceFiles(path.join(WEB_ROOT, "src")),
    ];

    const missing: string[] = [];
    for (const file of sources) {
      const content = readFileSync(file, "utf8");
      if (!/from\s+["'][^"']*\/i18n["']/.test(content)) {
        continue;
      }
      for (const match of content.matchAll(/(?:^|[^.\w$])t\(\s*["']([a-z]+\.[a-zA-Z0-9_.-]+)["']\s*[,)]/g)) {
        const key = match[1];
        if (!validEn.has(key) || !validId.has(key)) {
          missing.push(`${path.relative(WEB_ROOT, file)}: ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
