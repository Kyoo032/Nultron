import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
const here = dirname(fileURLToPath(import.meta.url));
const locales = join(here, "..", "locales");
const i18nSource = readFileSync(join(here, "i18n.ts"), "utf8");

describe("retired team namespace", () => {
  it("removes the team catalogs and registration", () => {
    expect(existsSync(join(locales, "en", "team.json"))).toBe(false);
    expect(existsSync(join(locales, "id", "team.json"))).toBe(false);
    expect(i18nSource).not.toContain("team.json");
  });
});
