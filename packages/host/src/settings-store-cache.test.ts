import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { ensureSchema } from "@agentforge/db/ensure-schema";
import { loadSettings, resetSettingsCacheForTests, saveSettings, tenantFingerprintKey } from "./settings-store";
import {
  dbTenantStateBackend,
  fileTenantStateBackend,
  registerTenantStateSql,
  resetTenantStateAdoptionForTests,
  resetTenantStateSqlForTests,
} from "./tenant-state-store";
import { getLocalVaultKey } from "@agentforge/db/vault-key";

const ENV_KEYS = ["AGENTFORGE_SETTINGS_PATH", "AGENTFORGE_SECRETS_KEY", "AGENTFORGE_SERVER"] as const;

describe("settings-store stamp-first cache", () => {
  let dir: string;
  const previous: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const name of ENV_KEYS) {
      previous[name] = process.env[name];
    }
    dir = mkdtempSync(join(tmpdir(), "af-settings-cache-"));
    process.env.AGENTFORGE_SETTINGS_PATH = dir;
    process.env.AGENTFORGE_SECRETS_KEY = randomBytes(32).toString("hex");
    delete process.env.AGENTFORGE_SERVER;
    resetSettingsCacheForTests();
  });

  afterEach(() => {
    for (const name of ENV_KEYS) {
      const value = previous[name];
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.restoreAllMocks();
    resetSettingsCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves a hot desk read from the stamp alone, without reading settings.enc", () => {
    saveSettings({ openaiApiKey: "sk-cache-1" }, "ws-a");
    expect(loadSettings("ws-a").openaiApiKey).toBe("sk-cache-1");

    const read = vi.spyOn(fileTenantStateBackend, "read");
    const stamp = vi.spyOn(fileTenantStateBackend, "stamp");
    for (let i = 0; i < 20; i += 1) {
      expect(loadSettings("ws-a").openaiApiKey).toBe("sk-cache-1");
    }
    expect(read).not.toHaveBeenCalled();
    expect(stamp).toHaveBeenCalledTimes(20);
  });

  it("re-reads as soon as the stamp moves, so a write from elsewhere is never served stale", () => {
    saveSettings({ openaiApiKey: "sk-cache-1" }, "ws-a");
    expect(loadSettings("ws-a").openaiApiKey).toBe("sk-cache-1");

    // Another process rewrites the file: same path, new mtime.
    const read = vi.spyOn(fileTenantStateBackend, "read");
    saveSettings({ openaiApiKey: "sk-cache-2" }, "ws-a");
    const file = join(dir, "settings.enc");
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    read.mockClear();
    expect(loadSettings("ws-a").openaiApiKey).toBe("sk-cache-2");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("falls back to a full read when the file disappears (null stamp)", () => {
    saveSettings({ openaiApiKey: "sk-cache-1" }, "ws-a");
    expect(loadSettings("ws-a").openaiApiKey).toBe("sk-cache-1");
    rmSync(join(dir, "settings.enc"));
    const read = vi.spyOn(fileTenantStateBackend, "read");
    expect(loadSettings("ws-a").openaiApiKey).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  describe("on the hosted tenant_state backend", () => {
    let sqlite: Database.Database;
    const scope = { tenantId: "tenant-cache", workspaceId: "ws-cache" };

    beforeEach(() => {
      sqlite = new Database(":memory:");
      ensureSchema(sqlite);
      registerTenantStateSql(sqlite as unknown as Parameters<typeof registerTenantStateSql>[0]);
      resetTenantStateAdoptionForTests();
      process.env.AGENTFORGE_SERVER = "1";
      sqlite
        .prepare("INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(scope.tenantId, scope.tenantId, scope.tenantId, "active", Date.now());
    });

    afterEach(() => {
      resetTenantStateSqlForTests();
      sqlite.close();
    });

    it("reads only updated_at on a hot read and the whole row once it changes", () => {
      saveSettings({ openaiApiKey: "sk-db-1" }, scope);
      expect(loadSettings(scope).openaiApiKey).toBe("sk-db-1");

      const read = vi.spyOn(dbTenantStateBackend, "read");
      const stamp = vi.spyOn(dbTenantStateBackend, "stamp");
      for (let i = 0; i < 10; i += 1) {
        expect(loadSettings(scope).openaiApiKey).toBe("sk-db-1");
      }
      expect(read).not.toHaveBeenCalled();
      expect(stamp).toHaveBeenCalledTimes(10);

      saveSettings({ openaiApiKey: "sk-db-2" }, scope);
      read.mockClear();
      expect(loadSettings(scope).openaiApiKey).toBe("sk-db-2");
      expect(read).toHaveBeenCalledTimes(1);
    });
  });
});

describe("tenantFingerprintKey memoization", () => {
  let previousKey: string | undefined;

  beforeEach(() => {
    previousKey = process.env.AGENTFORGE_SECRETS_KEY;
  });

  afterEach(() => {
    if (previousKey === undefined) {
      delete process.env.AGENTFORGE_SECRETS_KEY;
    } else {
      process.env.AGENTFORGE_SECRETS_KEY = previousKey;
    }
    resetSettingsCacheForTests();
  });

  const expected = (organizationId: string) =>
    createHmac("sha256", getLocalVaultKey()).update(`key-fingerprint-v1:${organizationId}`, "utf8").digest();

  it("returns the same HMAC key as the uncached derivation, per organisation", () => {
    process.env.AGENTFORGE_SECRETS_KEY = randomBytes(32).toString("hex");
    for (const org of ["org-a", "org-b", "org-a"]) {
      expect(tenantFingerprintKey(org)).toEqual(expected(org));
    }
    expect(tenantFingerprintKey("org-a")).not.toEqual(tenantFingerprintKey("org-b"));
  });

  it("follows a rotated wrap key instead of serving the old derivation", () => {
    process.env.AGENTFORGE_SECRETS_KEY = randomBytes(32).toString("hex");
    const before = tenantFingerprintKey("org-rotate");
    process.env.AGENTFORGE_SECRETS_KEY = randomBytes(32).toString("hex");
    const after = tenantFingerprintKey("org-rotate");
    expect(after).not.toEqual(before);
    expect(after).toEqual(expected("org-rotate"));
  });

  it("hands out copies, so a caller cannot corrupt the cached key", () => {
    process.env.AGENTFORGE_SECRETS_KEY = randomBytes(32).toString("hex");
    const first = tenantFingerprintKey("org-copy");
    first.fill(0);
    expect(tenantFingerprintKey("org-copy")).toEqual(expected("org-copy"));
  });

  it("stays bounded under a stream of organisation ids and still answers correctly", () => {
    process.env.AGENTFORGE_SECRETS_KEY = randomBytes(32).toString("hex");
    for (let i = 0; i < 600; i += 1) {
      tenantFingerprintKey(`org-${i}`);
    }
    expect(tenantFingerprintKey("org-0")).toEqual(expected("org-0"));
    expect(tenantFingerprintKey("org-599")).toEqual(expected("org-599"));
  });
});
