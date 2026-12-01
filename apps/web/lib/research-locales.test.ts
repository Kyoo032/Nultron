import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const localesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../locales");

function load(locale: "en" | "id"): unknown {
  return JSON.parse(readFileSync(resolve(localesDir, locale, "research.json"), "utf8"));
}

function keys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    keys(child, prefix ? `${prefix}.${key}` : key),
  );
}

describe("research locale JSON", () => {
  it("keeps en and id key trees aligned", () => {
    expect(keys(load("id")).sort()).toEqual(keys(load("en")).sort());
  });

  it("interpolates gatewayName and keeps product brand parity across en and id", () => {
    const read = (locale: string) => readFileSync(resolve(localesDir, locale, "research.json"), "utf8");
    const count = (text: string, name: string) => text.split(name).length - 1;
    expect(count(read("id"), "Nultron")).toBe(count(read("en"), "Nultron"));
    for (const locale of ["en", "id"] as const) {
      expect(read(locale)).not.toContain("Toko Token");
      expect(read(locale)).toContain("{gatewayName}");
    }
  });
});
