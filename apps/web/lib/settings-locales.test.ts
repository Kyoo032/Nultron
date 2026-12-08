import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const localesDir = join(dirname(fileURLToPath(import.meta.url)), "../locales");
const NAMESPACES = ["settings", "onboarding"] as const;

function leafKeys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) =>
    leafKeys(nested, prefix ? `${prefix}.${key}` : key),
  );
}

function load(locale: "en" | "id", namespace: (typeof NAMESPACES)[number]): unknown {
  return JSON.parse(readFileSync(join(localesDir, locale, `${namespace}.json`), "utf8"));
}

describe("settings surface locales", () => {
  for (const namespace of NAMESPACES) {
    it(`id/${namespace}.json has the same keys as en`, () => {
      const en = leafKeys(load("en", namespace)).sort();
      const id = leafKeys(load("id", namespace)).sort();
      expect(id).toEqual(en);
    });
  }

  it("ships every Start over key in both locales", () => {
    const expected = [
      "reset.cancel",
      "reset.failed",
      "reset.freshInstall",
      "reset.freshInstallHelp",
      "reset.freshInstallSubmit",
      "reset.freshInstallTypeToConfirm",
      "reset.freshInstallWarning",
      "reset.heading",
      "reset.help",
      "reset.restartNeeded",
      "reset.restarting",
      "reset.signOut",
      "reset.signOutConfirm",
      "reset.signOutHelp",
      "reset.signOutSubmit",
    ];
    for (const locale of ["en", "id"] as const) {
      const keys = leafKeys(load(locale, "settings"));
      for (const key of expected) {
        expect(keys).toContain(key);
      }
    }
  });

  it("ships every Security & Privacy and password-change key in both locales", () => {
    const expected = [
      "securityPrivacy.heading",
      "securityPrivacy.help",
      "password.title",
      "password.help",
      "password.open",
      "password.currentLabel",
      "password.newLabel",
      "password.confirmLabel",
      "password.hint",
      "password.submit",
      "password.cancel",
      "password.changing",
      "password.success",
      "password.errorTooShort",
      "password.errorTooLong",
      "password.errorControlCharacters",
      "password.errorMismatch",
      "password.errorSameAsUsername",
      "password.errorSameAsEmail",
      "password.errorSameAsCurrent",
      "password.errorWrongCurrent",
      "password.errorModeOnly",
      "password.errorSessionRequired",
      "password.errorRateLimited",
      "password.errorBusy",
      "password.errorInvalid",
      "password.errorFailed",
    ];
    for (const locale of ["en", "id"] as const) {
      const catalog = load(locale, "settings") as Record<string, string>;
      for (const key of expected) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
    }
  });

  it("ships every Erase company account key in both locales (owner decision 2026-10-01, SR-65)", () => {
    const expected = [
      "reset.eraseAccount",
      "reset.eraseAccountContract",
      "reset.eraseAccountDone",
      "reset.eraseAccountForbidden",
      "reset.eraseAccountHelp",
      "reset.eraseAccountInputLabel",
      "reset.eraseAccountOpen",
      "reset.eraseAccountPanelTitle",
      "reset.eraseAccountShared",
      "reset.eraseAccountSubmit",
      "reset.eraseAccountTypeToConfirm",
      "reset.eraseAccountWarning",
      "reset.eraseAccountWarningFinal",
      "reset.eraseAccountWarningPeople",
      "reset.eraseAccountWorking",
    ];
    for (const locale of ["en", "id"] as const) {
      const catalog = load(locale, "settings") as Record<string, string>;
      for (const key of expected) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
    }
  });

  it("takes the erase phrase as a variable in both locales, so the copy can never drift from the check", () => {
    for (const locale of ["en", "id"] as const) {
      const catalog = load(locale, "settings") as Record<string, string>;
      expect(catalog["reset.eraseAccountInputLabel"]).toContain("{phrase}");
      expect(catalog["reset.eraseAccountTypeToConfirm"]).toContain("{phrase}");
      // And neither language bakes the old desk word into the company erase.
      for (const key of Object.keys(catalog).filter((name) => name.startsWith("reset.eraseAccount"))) {
        expect(catalog[key], `${locale} ${key}`).not.toContain("RESET");
      }
    }
  });

  it("keeps the literal RESET word untranslated", () => {
    for (const locale of ["en", "id"] as const) {
      const catalog = load(locale, "settings") as Record<string, string>;
      expect(catalog["reset.freshInstallTypeToConfirm"]).toContain("RESET");
    }
  });

  it("instructs a host/server restart (not a browser page reload) to apply a queued data reset", () => {
    const en = load("en", "settings") as Record<string, string>;
    expect(en["reset.restartNeeded"]).toMatch(/restart.*server|host process/i);
    expect(en["reset.restartNeeded"]).not.toMatch(/reload|refresh the page/i);
    expect(en["reset.restartRefused"]).toMatch(/restart.*host|host server/i);
    expect(en["reset.restartRefused"]).not.toMatch(/refresh the page/i);
    expect(en["reset.restarting"]).toMatch(/host server/i);

    const id = load("id", "settings") as Record<string, string>;
    expect(id["reset.restartNeeded"]).toMatch(/mulai ulang server|proses host/i);
    expect(id["reset.restartNeeded"]).not.toMatch(/muat ulang|segarkan halaman/i);
    expect(id["reset.restartRefused"]).toMatch(/mulai ulang server host/i);
    expect(id["reset.restartRefused"]).not.toMatch(/segarkan halaman/i);
    expect(id["reset.restarting"]).toMatch(/server host/i);
  });
});
