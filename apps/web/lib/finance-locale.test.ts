import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const localesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../locales");

function load(locale: "en" | "id"): unknown {
  return JSON.parse(readFileSync(resolve(localesDir, locale, "finance.json"), "utf8"));
}

function keys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    keys(child, prefix ? `${prefix}.${key}` : key),
  );
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  return Object.values(value as Record<string, unknown>).flatMap((child) => stringValues(child));
}

describe("finance locale JSON", () => {
  it("keeps en and id key trees aligned", () => {
    expect(keys(load("id")).sort()).toEqual(keys(load("en")).sort());
  });

  it("interpolates gatewayName instead of hard-coding a gateway brand", () => {
    for (const locale of ["en", "id"] as const) {
      const raw = readFileSync(resolve(localesDir, locale, "finance.json"), "utf8");
      expect(raw).not.toContain("Toko Token");
      expect(raw).toContain("{gatewayName}");
    }
  });

  it("translates all preview literals out of id while keeping preview in en", () => {
    const idHits = stringValues(load("id")).filter((text) => /preview/i.test(text));
    const enHits = stringValues(load("en")).filter((text) => /preview/i.test(text));
    expect(idHits).toEqual([]);
    expect(enHits.length).toBeGreaterThan(0);
  });
});
