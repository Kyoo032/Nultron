/**
 * Phase 4 — the wrap-key rotation drill.
 *
 * The plan's test for this phase is "a wrap-key rotation re-encrypts without data loss"
 * (`docs/internal/web-migration-plan.md`, Phase 4). Data loss here has a specific shape: a rotation
 * that gets partway through leaves some tenants sealed under the old key and some under the new
 * one, which is a state no single key can read. So the cases that matter most are the refusals —
 * the ones that prove nothing was written — and the re-run that finishes a run that stopped while
 * writing (DFIND-240). A payload under neither key is the refusal case; `STRANGER_KEY` seals it.
 *
 * Both backends are driven, because the drill has to work on a desk (files) and on the hosted
 * server (rows), and the whole reason it can is that the stored bytes are the same in both.
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { decryptJson, encryptJson, LOCAL_TENANT_ID, type TenantContext, wrappingKeyFromSecret } from "@agentforge/core";
import { ensureSchema } from "@agentforge/db/ensure-schema";

const dataDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
delete process.env.AGENTFORGE_SERVER;

const { rotateWrapKey, sqlSessionTokens, WrapKeyRotationError } = await import("./wrap-key-rotation");
const { endpointMac, endpointMacVerify, openEndpointKey, openRefresh, sealEndpointKey, sealRefresh } = await import(
  "./auth/session-secrets"
);
const { dataSourceSealingKeyFor, tryOpenDataSourceColumnWithWrapKey } = await import("./data-sources/store");
const stateStore = await import("./tenant-state-store");
const { TENANTS_DIR } = await import("./tenant-paths");

const OLD_KEY = "11aa22bb33cc44dd55ee66ff7788990011aa22bb33cc44dd55ee66ff77889900";
const NEW_KEY = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
/** Neither key in the drill: a payload sealed under it opens with neither `from` nor `to`. */
const STRANGER_KEY = "9c3e5a7b1d2f40688a6c4e2b0d9f7135a1b3c5d7e9f20416283a4c5e6f708192";

const A = "tenant-alpha";
const B = "tenant-beta";

function payloadFor(deskId: string, apiKey: string): unknown {
  return { version: 2, workspaces: { [deskId]: { openaiApiKey: apiKey } } };
}

function sealed(payload: unknown, secret: string): string {
  return `${JSON.stringify(encryptJson(payload, wrappingKeyFromSecret(secret)))}\n`;
}

function openWith(raw: string, secret: string): unknown {
  return decryptJson<unknown>(JSON.parse(raw), wrappingKeyFromSecret(secret));
}

/* -------------------------------------------------------------------------------- file backend */

function tenantFile(tenantId: string): string {
  return tenantId === LOCAL_TENANT_ID
    ? path.join(dataDir, "settings.enc")
    : path.join(dataDir, TENANTS_DIR, tenantId, "settings.enc");
}

function writeFileState(tenantId: string, value: string): void {
  const file = tenantFile(tenantId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value, "utf8");
}

function clearDataDir(): void {
  for (const entry of readdirSync(dataDir)) {
    rmSync(path.join(dataDir, entry), { recursive: true, force: true });
  }
}

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("rotating the file store (a desk, or a webdev instance)", () => {
  beforeEach(() => {
    clearDataDir();
  });

  it("re-seals every tenant and loses nothing", () => {
    writeFileState(LOCAL_TENANT_ID, sealed(payloadFor("home", "sk-local-key-0000"), OLD_KEY));
    writeFileState(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));
    writeFileState(B, sealed(payloadFor("desk-b", "sk-beta-key-00000"), OLD_KEY));

    const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.fileTenantStateBackend });

    expect(result.backend).toBe("file");
    expect(result.rotated.sort()).toEqual([A, B, LOCAL_TENANT_ID].sort());
    expect(openWith(readFileSync(tenantFile(A), "utf8"), NEW_KEY)).toEqual(payloadFor("desk-a", "sk-alpha-key-0000"));
    expect(openWith(readFileSync(tenantFile(LOCAL_TENANT_ID), "utf8"), NEW_KEY)).toEqual(
      payloadFor("home", "sk-local-key-0000"),
    );
    // And the old key no longer opens any of them, which is the point of rotating.
    expect(() => openWith(readFileSync(tenantFile(B), "utf8"), OLD_KEY)).toThrow();
  });

  it("finds the local tenant at the install root and every other under tenants/", () => {
    writeFileState(LOCAL_TENANT_ID, sealed(payloadFor("home", "sk-local-key-0000"), OLD_KEY));
    writeFileState(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));

    // Lane D's one rule, seen from the rotation's side: the local tenant's root IS the install root,
    // so a walk that only looked under `tenants/` would silently skip the desktop owner's own key.
    expect(stateStore.fileTenantStateBackend.tenantsWith("settings").sort()).toEqual([A, LOCAL_TENANT_ID].sort());
  });

  it("writes NOTHING when one tenant will not open with the current key", () => {
    const goodA = sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY);
    const strangerB = sealed(payloadFor("desk-b", "sk-beta-key-00000"), STRANGER_KEY);
    writeFileState(A, goodA);
    writeFileState(B, strangerB);

    expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.fileTenantStateBackend })).toThrow(
      WrapKeyRotationError,
    );

    // The tenant that would have rotated first is untouched: this is the two-phase commit working.
    expect(readFileSync(tenantFile(A), "utf8")).toBe(goodA);
    expect(readFileSync(tenantFile(B), "utf8")).toBe(strangerB);
  });

  it("leaves a tenant already sealed under the new key as it is, and rotates the rest", () => {
    const doneA = sealed(payloadFor("desk-a", "sk-alpha-key-0000"), NEW_KEY);
    writeFileState(A, doneA);
    writeFileState(B, sealed(payloadFor("desk-b", "sk-beta-key-00000"), OLD_KEY));

    const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.fileTenantStateBackend });

    expect(result).toMatchObject({ rotated: [B], alreadyRotated: 1 });
    expect(readFileSync(tenantFile(A), "utf8")).toBe(doneA);
    expect(openWith(readFileSync(tenantFile(B), "utf8"), NEW_KEY)).toEqual(payloadFor("desk-b", "sk-beta-key-00000"));
  });

  it("names the tenant that would not open, and nothing about the key", () => {
    writeFileState(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), STRANGER_KEY));
    try {
      rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.fileTenantStateBackend });
      throw new Error("expected the rotation to refuse");
    } catch (error) {
      expect(error).toBeInstanceOf(WrapKeyRotationError);
      expect((error as InstanceType<typeof WrapKeyRotationError>).tenantId).toBe(A);
      expect((error as Error).message).not.toContain(OLD_KEY);
      expect((error as Error).message).not.toContain(NEW_KEY);
    }
  });

  it("rehearses with --dry-run and writes nothing", () => {
    const before = sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY);
    writeFileState(A, before);

    const result = rotateWrapKey({
      from: OLD_KEY,
      to: NEW_KEY,
      dryRun: true,
      backend: stateStore.fileTenantStateBackend,
    });

    expect(result).toMatchObject({ dryRun: true, rotated: [A] });
    expect(readFileSync(tenantFile(A), "utf8")).toBe(before);
  });

  it("is a no-op that reports nothing when there is nothing stored", () => {
    expect(rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.fileTenantStateBackend })).toMatchObject({
      rotated: [],
      skipped: [],
    });
  });

  it("refuses a payload that is not a sealed envelope, before writing anything", () => {
    writeFileState(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));
    writeFileState(B, "{}\n");
    expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.fileTenantStateBackend })).toThrow(
      /not a sealed envelope/,
    );
    expect(openWith(readFileSync(tenantFile(A), "utf8"), OLD_KEY)).toBeTruthy();
  });

  it("refuses a weak or malformed key on either side", () => {
    writeFileState(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));
    const backend = stateStore.fileTenantStateBackend;
    // Too short to be a wrap key at all.
    expect(() => rotateWrapKey({ from: "abcd", to: NEW_KEY, backend })).toThrow(/current wrap key/);
    // Long enough, but typed rather than generated. Refused as the NEW key, allowed as the current
    // one: rotating AWAY from a weak key is exactly what someone would want this for.
    expect(() => rotateWrapKey({ from: OLD_KEY, to: "a".repeat(64), backend })).toThrow(/not random/);
    expect(() => rotateWrapKey({ from: "a".repeat(64), to: NEW_KEY, backend })).toThrow(
      /do not open with the current wrap key/,
    );
    // And rotating onto the same key is a mistake, not a no-op.
    expect(() => rotateWrapKey({ from: OLD_KEY, to: OLD_KEY, backend })).toThrow(/same as the current one/);
  });
});

/* ---------------------------------------------------------------------------------- row backend */

describe("rotating the hosted row store", () => {
  let sqlite: Database.Database;

  function putRow(tenantId: string, value: string): void {
    sqlite
      .prepare("INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(tenantId, tenantId, tenantId, "active", Date.now());
    sqlite
      .prepare(
        `INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'settings', ?, ?)
         ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(tenantId, value, Date.now());
  }

  function rowValue(tenantId: string): string {
    return (
      sqlite.prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'settings'").get(tenantId) as {
        value: string;
      }
    ).value;
  }

  beforeEach(() => {
    sqlite = new Database(":memory:");
    ensureSchema(sqlite);
    stateStore.registerTenantStateSql(sqlite as unknown as Parameters<typeof stateStore.registerTenantStateSql>[0]);
  });

  it("re-seals every tenant's row", () => {
    putRow(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));
    putRow(B, sealed(payloadFor("desk-b", "sk-beta-key-00000"), OLD_KEY));

    const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend });

    expect(result).toMatchObject({ backend: "db", rotated: [A, B] });
    expect(openWith(rowValue(A), NEW_KEY)).toEqual(payloadFor("desk-a", "sk-alpha-key-0000"));
    expect(openWith(rowValue(B), NEW_KEY)).toEqual(payloadFor("desk-b", "sk-beta-key-00000"));
    expect(() => openWith(rowValue(A), OLD_KEY)).toThrow();
  });

  it("writes NOTHING when one row will not open with the current key", () => {
    const goodA = sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY);
    putRow(A, goodA);
    putRow(B, sealed(payloadFor("desk-b", "sk-beta-key-00000"), STRANGER_KEY));

    expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend })).toThrow(
      WrapKeyRotationError,
    );
    expect(rowValue(A)).toBe(goodA);
  });

  /**
   * Every case above and below hands `rotateWrapKey` a backend, and that is exactly how the drill
   * shipped broken: pointed at a hosted deployment the way its own header says to, the script died
   * with `tenant_state_backend_missing` before reading a byte, because nothing had installed a
   * database connection and the store fails closed rather than quietly reading the desk's files.
   *
   * So this one passes no backend. It is the call the script makes.
   */
  it("picks the hosted store itself when the caller injects nothing", () => {
    process.env.AGENTFORGE_SERVER = "1";
    try {
      putRow(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));

      const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY });

      expect(result).toMatchObject({ backend: "db", rotated: [A] });
      expect(openWith(rowValue(A), NEW_KEY)).toEqual(payloadFor("desk-a", "sk-alpha-key-0000"));
    } finally {
      delete process.env.AGENTFORGE_SERVER;
    }
  });

  it("leaves the gate verdict alone, because no wrap key opens it", () => {
    putRow(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY));
    sqlite
      .prepare("INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'gateway_gate', ?, ?)")
      .run(A, '{"version":1,"status":"ok"}\n', Date.now());

    rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend });

    const verdict = sqlite
      .prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'gateway_gate'")
      .get(A) as { value: string };
    expect(JSON.parse(verdict.value)).toMatchObject({ version: 1, status: "ok" });
  });
});

/**
 * The portal refresh tokens sealed on `auth_sessions` (owner decision 2026-09-23) are sealed under a
 * key derived from the same wrap key, so the drill has to carry them across too — or every hosted
 * session ends at its first check after the restart with the new key. Same rules as the settings:
 * open everything first, write nothing if anything will not open, read everything back.
 */
describe("rotating the session refresh tokens sealed on auth_sessions", () => {
  let sqlite: Database.Database;

  function wrap(secret: string): Buffer {
    return wrappingKeyFromSecret(secret);
  }

  function putSession(idHash: string, refreshToken: string, secret: string, revoked = false): void {
    sqlite
      .prepare(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, org_id, created_at, last_seen_at, expires_at,
           absolute_expires_at, revoked_at, portal_checked_at, refresh_sealed)
         VALUES (?, 't', 'u', 'o', 1, 1, 9999999999999, 9999999999999, ?, 1, ?)`,
      )
      .run(idHash, revoked ? 5 : null, sealRefresh(idHash, { refreshToken, deviceId: "dev_1" }, wrap(secret)));
  }

  function storedFor(idHash: string): string | null {
    return (
      sqlite.prepare("SELECT refresh_sealed FROM auth_sessions WHERE id = ?").get(idHash) as {
        refresh_sealed: string | null;
      }
    ).refresh_sealed;
  }

  const S1 = "1".repeat(64);
  const S2 = "2".repeat(64);

  beforeEach(() => {
    sqlite = new Database(":memory:");
    ensureSchema(sqlite);
    stateStore.registerTenantStateSql(sqlite as unknown as Parameters<typeof stateStore.registerTenantStateSql>[0]);
  });

  function tokensFrom(): ReturnType<typeof sqlSessionTokens> {
    return sqlSessionTokens(sqlite as unknown as Parameters<typeof sqlSessionTokens>[0]);
  }

  it("re-seals every stored session token under the new key, and loses none", () => {
    putSession(S1, "refresh-one", OLD_KEY);
    putSession(S2, "refresh-two", OLD_KEY);

    const result = rotateWrapKey({
      from: OLD_KEY,
      to: NEW_KEY,
      backend: stateStore.dbTenantStateBackend,
      sessionTokens: tokensFrom(),
    });

    expect(result.sessionTokens).toBe(2);
    expect(openRefresh(S1, storedFor(S1) as string, wrap(NEW_KEY))).toEqual({
      refreshToken: "refresh-one",
      deviceId: "dev_1",
    });
    expect(openRefresh(S2, storedFor(S2) as string, wrap(NEW_KEY))).toEqual({
      refreshToken: "refresh-two",
      deviceId: "dev_1",
    });
    expect(openRefresh(S1, storedFor(S1) as string, wrap(OLD_KEY))).toBeNull();
  });

  it("rehearses with --dry-run and re-seals none", () => {
    putSession(S1, "refresh-one", OLD_KEY);
    const before = storedFor(S1);
    const result = rotateWrapKey({
      from: OLD_KEY,
      to: NEW_KEY,
      dryRun: true,
      backend: stateStore.dbTenantStateBackend,
      sessionTokens: tokensFrom(),
    });
    expect(result.sessionTokens).toBe(1);
    expect(storedFor(S1)).toBe(before);
  });

  it("writes NOTHING — no session and no tenant — when one session token will not open with the current key", () => {
    const goodSettings = sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY);
    sqlite
      .prepare("INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(A, A, A, "active", Date.now());
    sqlite
      .prepare("INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'settings', ?, ?)")
      .run(A, goodSettings, Date.now());
    putSession(S1, "refresh-one", OLD_KEY);
    putSession(S2, "refresh-two", STRANGER_KEY);
    const before1 = storedFor(S1);

    expect(() =>
      rotateWrapKey({
        from: OLD_KEY,
        to: NEW_KEY,
        backend: stateStore.dbTenantStateBackend,
        sessionTokens: tokensFrom(),
      }),
    ).toThrow(WrapKeyRotationError);
    expect(storedFor(S1)).toBe(before1);
    const settings = sqlite
      .prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'settings'")
      .get(A) as {
      value: string;
    };
    expect(settings.value).toBe(goodSettings);
  });

  it("names the session by the first characters of its digest, and says nothing about any key or token", () => {
    putSession(S1, "refresh-one", STRANGER_KEY);
    try {
      rotateWrapKey({
        from: OLD_KEY,
        to: NEW_KEY,
        backend: stateStore.dbTenantStateBackend,
        sessionTokens: tokensFrom(),
      });
      throw new Error("expected a refusal");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain(S1.slice(0, 8));
      expect(message).not.toContain(S1);
      expect(message).not.toContain(OLD_KEY);
      expect(message).not.toContain("refresh-one");
    }
  });

  it("leaves a revoked session alone: it holds no token worth carrying", () => {
    sqlite
      .prepare(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, org_id, created_at, last_seen_at, expires_at,
           absolute_expires_at, revoked_at, portal_checked_at, refresh_sealed)
         VALUES (?, 't', 'u', 'o', 1, 1, 2, 3, 5, 1, NULL)`,
      )
      .run(S1);
    const result = rotateWrapKey({
      from: OLD_KEY,
      to: NEW_KEY,
      backend: stateStore.dbTenantStateBackend,
      sessionTokens: tokensFrom(),
    });
    expect(result.sessionTokens).toBe(0);
  });

  it("only replaces a token that is still the one it read, so a live rotation is never clobbered", () => {
    putSession(S1, "refresh-one", OLD_KEY);
    const store = tokensFrom();
    expect(store.replace(S1, "not-what-is-stored", "next")).toBe(false);
    expect(storedFor(S1)).not.toBe("next");
    const current = storedFor(S1) as string;
    expect(store.replace(S1, current, "next")).toBe(true);
    expect(storedFor(S1)).toBe("next");
  });

  it("finds the session tokens itself in server mode, as the script runs it", () => {
    process.env.AGENTFORGE_SERVER = "1";
    try {
      putSession(S1, "refresh-one", OLD_KEY);
      const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY });
      expect(result.sessionTokens).toBe(1);
      expect(openRefresh(S1, storedFor(S1) as string, wrap(NEW_KEY))).not.toBeNull();
    } finally {
      delete process.env.AGENTFORGE_SERVER;
    }
  });

  /*
   * DFIND-239. The same row carries two more wrap-key secrets (migration 0025): the MAC that
   * authenticates `gateway_endpoint` and the sealed per-endpoint bearer key. Left under the retired
   * key, the restarted app drops every assigned endpoint (the MAC no longer verifies) and can no
   * longer open the bearer key, while the retired key still can.
   */
  const ENDPOINT = "https://gw.example.test/v1";
  const BEARER = "sk-endpoint-bearer-0001";

  function putEndpointSession(idHash: string, secrets: { mac: string | null; keySealed: string | null }): void {
    putSession(idHash, "refresh-one", OLD_KEY);
    sqlite
      .prepare(
        "UPDATE auth_sessions SET gateway_endpoint = ?, gateway_endpoint_mac = ?, endpoint_key_sealed = ? WHERE id = ?",
      )
      .run(ENDPOINT, secrets.mac, secrets.keySealed, idHash);
  }

  function endpointRow(idHash: string): { mac: string | null; keySealed: string | null } {
    return sqlite
      .prepare("SELECT gateway_endpoint_mac AS mac, endpoint_key_sealed AS keySealed FROM auth_sessions WHERE id = ?")
      .get(idHash) as { mac: string | null; keySealed: string | null };
  }

  function inServerMode(body: () => void): void {
    process.env.AGENTFORGE_SERVER = "1";
    try {
      body();
    } finally {
      delete process.env.AGENTFORGE_SERVER;
    }
  }

  it("re-seals each live session's endpoint key and re-MACs its endpoint under the new key (DFIND-239)", () => {
    inServerMode(() => {
      putEndpointSession(S1, {
        mac: endpointMac(S1, ENDPOINT, wrap(OLD_KEY)),
        keySealed: sealEndpointKey(S1, ENDPOINT, BEARER, wrap(OLD_KEY)),
      });

      rotateWrapKey({ from: OLD_KEY, to: NEW_KEY });

      const row = endpointRow(S1);
      expect(openEndpointKey(S1, row.keySealed as string, ENDPOINT, wrap(NEW_KEY))).toBe(BEARER);
      expect(openEndpointKey(S1, row.keySealed as string, ENDPOINT, wrap(OLD_KEY))).toBeNull();
      expect(endpointMacVerify(S1, ENDPOINT, row.mac, wrap(NEW_KEY))).toBe(true);
      expect(endpointMacVerify(S1, ENDPOINT, row.mac, wrap(OLD_KEY))).toBe(false);
    });
  });

  it.each([
    ["endpoint key", () => endpointMac(S1, ENDPOINT, wrap(OLD_KEY)), () => sealEndpointKey(S1, ENDPOINT, BEARER, wrap(STRANGER_KEY))],
    ["endpoint MAC", () => endpointMac(S1, ENDPOINT, wrap(STRANGER_KEY)), () => sealEndpointKey(S1, ENDPOINT, BEARER, wrap(OLD_KEY))],
  ])("writes NOTHING when one session's %s will not open with the current key (DFIND-239)", (_what, mac, keySealed) => {
    inServerMode(() => {
      const goodSettings = sealed(payloadFor("desk-a", "sk-alpha-key-0000"), OLD_KEY);
      sqlite
        .prepare("INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(A, A, A, "active", Date.now());
      sqlite
        .prepare("INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'settings', ?, ?)")
        .run(A, goodSettings, Date.now());
      putEndpointSession(S1, { mac: mac(), keySealed: keySealed() });
      const endpointBefore = endpointRow(S1);
      const refreshBefore = storedFor(S1);

      expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY })).toThrow(WrapKeyRotationError);

      expect(endpointRow(S1)).toEqual(endpointBefore);
      expect(storedFor(S1)).toBe(refreshBefore);
      const settings = sqlite
        .prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'settings'")
        .get(A) as { value: string };
      expect(settings.value).toBe(goodSettings);
    });
  });

  it("never authenticates an endpoint that had no MAC: the rotation leaves it unauthenticated", () => {
    inServerMode(() => {
      putEndpointSession(S1, { mac: null, keySealed: null });

      rotateWrapKey({ from: OLD_KEY, to: NEW_KEY });

      expect(endpointRow(S1)).toEqual({ mac: null, keySealed: null });
    });
  });
});

describe("rotating every encrypted database store and desk file object", () => {
  let sqlite: Database.Database;
  let deskMediaRoot: string;

  beforeEach(() => {
    sqlite = new Database(":memory:");
    ensureSchema(sqlite);
    stateStore.registerTenantStateSql(sqlite as unknown as Parameters<typeof stateStore.registerTenantStateSql>[0]);
    deskMediaRoot = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-media-"));
    process.env.MEDIA_ROOT = deskMediaRoot;
  });

  afterAll(() => {
    delete process.env.MEDIA_ROOT;
  });

  function sealStr(value: unknown, secret: string): string {
    return JSON.stringify(encryptJson(value, wrappingKeyFromSecret(secret)));
  }

  function openStr<T>(raw: string, secret: string): T {
    return decryptJson<T>(JSON.parse(raw), wrappingKeyFromSecret(secret));
  }

  function seedAllStores(
    keySecret: string,
    options: { corruptTable?: "artifacts" | "desk_files" } = {},
  ): {
    deskObjectKey: string;
    deskObjectPath: string;
  } {
    const now = Date.now();
    sqlite
      .prepare("INSERT INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(A, A, A, "active", now);
    sqlite
      .prepare("INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'settings', ?, ?)")
      .run(A, sealed(payloadFor("desk-a", "sk-alpha-key-0000"), keySecret), now);
    sqlite
      .prepare(
        "INSERT INTO organizations (id, tenant_id, name, slug, industry_pack, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("org-1", A, "Org 1", "org-1", "general", now);
    sqlite
      .prepare("INSERT INTO workspaces (id, organization_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("ws-1", "org-1", "Desk 1", "ws-1", now);
    sqlite
      .prepare(
        "INSERT INTO agents (id, organization_id, workspace_id, name, slug, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("agent-1", "org-1", "ws-1", "Chat", "chat", "user-1", now, now);
    sqlite
      .prepare(
        "INSERT INTO agent_versions (id, agent_id, organization_id, version, system_prompt, model, input_modalities, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("ver-1", "agent-1", "org-1", 1, sealStr("secret system prompt", keySecret), "gpt-4o", '["text"]', now);
    sqlite
      .prepare(
        "INSERT INTO agent_versions (id, agent_id, organization_id, version, system_prompt, model, input_modalities, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("ver-legacy", "agent-1", "org-1", 2, "legacy plaintext prompt", "gpt-4o", '["text"]', now);
    sqlite
      .prepare(
        "INSERT INTO threads (id, organization_id, workspace_id, agent_id, user_id, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("thread-1", "org-1", "ws-1", "agent-1", "user-1", sealStr("Encrypted thread title", keySecret), now);
    sqlite
      .prepare(
        "INSERT INTO threads (id, organization_id, workspace_id, agent_id, user_id, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("thread-legacy", "org-1", "ws-1", "agent-1", "user-1", "Legacy plaintext title", now);
    sqlite
      .prepare(
        `INSERT INTO knowledge_sources
           (id, workspace_id, name, type, status, chunks, error, created_at, origin_kind, origin_id)
         VALUES (?, ?, ?, 'Chat', 'Indexed', 1, NULL, ?, 'thread', ?)`,
      )
      .run("source-thread-1", "ws-1", sealStr("Encrypted chat work card", keySecret), now, "thread-1");
    sqlite
      .prepare(
        `INSERT INTO knowledge_sources
           (id, workspace_id, name, type, status, chunks, error, created_at, origin_kind, origin_id)
         VALUES (?, ?, ?, 'Chat', 'Indexed', 1, NULL, ?, 'thread', ?)`,
      )
      .run("source-thread-legacy", "ws-1", "Legacy plaintext work card", now, "thread-legacy");
    sqlite
      .prepare(
        `INSERT INTO knowledge_graph_nodes (id, workspace_id, kind, label, payload, updated_at)
         VALUES (?, ?, 'thread', ?, NULL, ?)`,
      )
      .run("thread-1", "ws-1", sealStr("Encrypted graph thread label", keySecret), now);
    sqlite
      .prepare(
        `INSERT INTO knowledge_graph_nodes (id, workspace_id, kind, label, payload, updated_at)
         VALUES (?, ?, 'thread', ?, NULL, ?)`,
      )
      .run("thread-legacy", "ws-1", "Legacy plaintext graph label", now);
    sqlite
      .prepare(
        "INSERT INTO messages (id, organization_id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("msg-1", "org-1", "thread-1", "user", sealStr([{ type: "text", text: "secret message" }], keySecret), now);
    sqlite
      .prepare(
        "INSERT INTO runs (id, organization_id, thread_id, agent_version_id, modality, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("run-1", "org-1", "thread-1", "ver-1", "text", "completed", now);
    sqlite
      .prepare(
        "INSERT INTO tool_invocations (id, organization_id, run_id, tool_key, input, output, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "tool-1",
        "org-1",
        "run-1",
        "web_search",
        sealStr({ query: "confidential" }, keySecret),
        sealStr({ hits: ["classified"] }, keySecret),
        "ok",
      );
    sqlite
      .prepare(
        "INSERT INTO artifacts (id, workspace_id, mode, kind, title, mime, body, meta, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "art-1",
        "ws-1",
        "documents",
        "draft",
        "Memo",
        "text/markdown",
        options.corruptTable === "artifacts" ? sealStr("bad", STRANGER_KEY) : sealStr("# Secret artifact body", keySecret),
        "{}",
        20,
        now,
        now,
      );
    sqlite
      .prepare(
        "INSERT INTO channel_endpoints (id, organization_id, workspace_id, kind, external_id, status, created_at, updated_at) VALUES (?, ?, ?, 'whatsapp', '10001', 'active', ?, ?)",
      )
      .run("ep-1", "org-1", "ws-1", now, now);
    sqlite
      .prepare(
        `INSERT INTO customer_conversations
           (id, organization_id, workspace_id, endpoint_id, kind, contact_id, contact_name, state, unread_count,
            last_message_at, last_message_preview, last_message_direction, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'whatsapp', ?, ?, 'needs_you', 1, ?, ?, 'in', ?, ?)`,
      )
      .run(
        "conv-1",
        "org-1",
        "ws-1",
        "ep-1",
        "628120001",
        sealStr("Customer Dewi", keySecret),
        now,
        sealStr("Customer preview", keySecret),
        now,
        now,
      );
    sqlite
      .prepare(
        `INSERT INTO customer_messages
           (id, workspace_id, conversation_id, direction, sent_by, kind, external_id, text, created_at)
         VALUES (?, ?, ?, 'in', 'customer', 'text', 'wamid.1', ?, ?)`,
      )
      .run("cmsg-1", "ws-1", "conv-1", sealStr("Customer secret text", keySecret), now);
    sqlite
      .prepare(
        `INSERT INTO desk_files (id, workspace_id, path, head_version, bytes, mime, sha256, created_at, updated_at)
         VALUES (?, ?, 'notes/secret.md', 1, 15, 'text/markdown', 'abc', ?, ?)`,
      )
      .run("df-1", "ws-1", now, now);
    const deskObjectKey = `tenants/${A}/desk-files/df-1/1`;
    sqlite
      .prepare(
        `INSERT INTO desk_file_versions (file_id, version, object_key, bytes, sha256, author_kind, author_id, mode, created_at)
         VALUES (?, 1, ?, 15, 'abc', 'user', 'user-1', NULL, ?)`,
      )
      .run("df-1", deskObjectKey, now);
    // Also a version row with missing object on disk to ensure missing files don't abort rotation
    sqlite
      .prepare(
        `INSERT INTO desk_files (id, workspace_id, path, head_version, bytes, mime, sha256, created_at, updated_at)
         VALUES (?, ?, 'notes/missing.md', 1, 5, 'text/markdown', 'def', ?, ?)`,
      )
      .run("df-missing", "ws-1", now, now);
    sqlite
      .prepare(
        `INSERT INTO desk_file_versions (file_id, version, object_key, bytes, sha256, author_kind, author_id, mode, created_at)
         VALUES (?, 1, ?, 5, 'def', 'user', 'user-1', NULL, ?)`,
      )
      .run("df-missing", `tenants/${A}/desk-files/df-missing/1`, now);

    const deskObjectPath = path.join(deskMediaRoot, ...deskObjectKey.split("/"));
    mkdirSync(path.dirname(deskObjectPath), { recursive: true });
    writeFileSync(
      deskObjectPath,
      options.corruptTable === "desk_files"
        ? sealStr("wrong", STRANGER_KEY)
        : sealStr("Secret desk file content", keySecret),
      "utf8",
    );
    return { deskObjectKey, deskObjectPath };
  }

  it("rotates and verifies every encrypted store while preserving legacy plaintext rows", () => {
    const { deskObjectPath } = seedAllStores(OLD_KEY);
    try {
      const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend });

      expect(result.encryptedStores).toEqual({
        messages: 1,
        toolInvocations: 1,
        agentVersions: 1,
        artifacts: 1,
        threads: 1,
        customerConversations: 1,
        customerMessages: 1,
        deskFiles: 1,
        knowledgeSources: 1,
        knowledgeGraphNodes: 1,
        knowledgeVectors: 0,
        fileProposals: 0,
        delegations: 0,
        dataSources: 0,
        apiJobs: 0,
      });

      const msg = sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string };
      expect(openStr(msg.content, NEW_KEY)).toEqual([{ type: "text", text: "secret message" }]);
      expect(() => openStr(msg.content, OLD_KEY)).toThrow();

      const tool = sqlite.prepare("SELECT input, output FROM tool_invocations WHERE id = 'tool-1'").get() as {
        input: string;
        output: string;
      };
      expect(openStr(tool.input, NEW_KEY)).toEqual({ query: "confidential" });
      expect(openStr(tool.output, NEW_KEY)).toEqual({ hits: ["classified"] });

      const ver = sqlite.prepare("SELECT system_prompt FROM agent_versions WHERE id = 'ver-1'").get() as {
        system_prompt: string;
      };
      expect(openStr(ver.system_prompt, NEW_KEY)).toBe("secret system prompt");
      const verLegacy = sqlite.prepare("SELECT system_prompt FROM agent_versions WHERE id = 'ver-legacy'").get() as {
        system_prompt: string;
      };
      expect(verLegacy.system_prompt).toBe("legacy plaintext prompt");

      const art = sqlite.prepare("SELECT body FROM artifacts WHERE id = 'art-1'").get() as { body: string };
      expect(openStr(art.body, NEW_KEY)).toBe("# Secret artifact body");

      const thr = sqlite.prepare("SELECT title FROM threads WHERE id = 'thread-1'").get() as { title: string };
      expect(openStr(thr.title, NEW_KEY)).toBe("Encrypted thread title");
      const thrLegacy = sqlite.prepare("SELECT title FROM threads WHERE id = 'thread-legacy'").get() as {
        title: string;
      };
      expect(thrLegacy.title).toBe("Legacy plaintext title");

      const source = sqlite.prepare("SELECT name FROM knowledge_sources WHERE id = 'source-thread-1'").get() as {
        name: string;
      };
      expect(openStr(source.name, NEW_KEY)).toBe("Encrypted chat work card");
      expect(() => openStr(source.name, OLD_KEY)).toThrow();
      const sourceLegacy = sqlite
        .prepare("SELECT name FROM knowledge_sources WHERE id = 'source-thread-legacy'")
        .get() as {
        name: string;
      };
      expect(sourceLegacy.name).toBe("Legacy plaintext work card");

      const graphNode = sqlite.prepare("SELECT label FROM knowledge_graph_nodes WHERE id = 'thread-1'").get() as {
        label: string;
      };
      expect(openStr(graphNode.label, NEW_KEY)).toBe("Encrypted graph thread label");
      expect(() => openStr(graphNode.label, OLD_KEY)).toThrow();
      const graphLegacy = sqlite
        .prepare("SELECT label FROM knowledge_graph_nodes WHERE id = 'thread-legacy'")
        .get() as {
        label: string;
      };
      expect(graphLegacy.label).toBe("Legacy plaintext graph label");

      const conv = sqlite
        .prepare("SELECT contact_name, last_message_preview FROM customer_conversations WHERE id = 'conv-1'")
        .get() as { contact_name: string; last_message_preview: string };
      expect(openStr(conv.contact_name, NEW_KEY)).toBe("Customer Dewi");
      expect(openStr(conv.last_message_preview, NEW_KEY)).toBe("Customer preview");

      const cmsg = sqlite.prepare("SELECT text FROM customer_messages WHERE id = 'cmsg-1'").get() as { text: string };
      expect(openStr(cmsg.text, NEW_KEY)).toBe("Customer secret text");

      const deskBody = readFileSync(deskObjectPath, "utf8");
      expect(openStr(deskBody, NEW_KEY)).toBe("Secret desk file content");
      expect(() => openStr(deskBody, OLD_KEY)).toThrow();
    } finally {
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }
  });

  it("writes NOTHING across any store when one artifact or desk file fails to open with oldKey", () => {
    const { deskObjectPath } = seedAllStores(OLD_KEY, { corruptTable: "artifacts" });
    try {
      const msgBefore = (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string })
        .content;
      const deskBefore = readFileSync(deskObjectPath, "utf8");

      expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend })).toThrow(
        WrapKeyRotationError,
      );

      const msgAfter = (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string })
        .content;
      expect(msgAfter).toBe(msgBefore);
      expect(readFileSync(deskObjectPath, "utf8")).toBe(deskBefore);
    } finally {
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }

    // Also when a desk file fails to decrypt, nothing in SQLite is mutated
    sqlite = new Database(":memory:");
    ensureSchema(sqlite);
    stateStore.registerTenantStateSql(sqlite as unknown as Parameters<typeof stateStore.registerTenantStateSql>[0]);
    deskMediaRoot = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-media2-"));
    process.env.MEDIA_ROOT = deskMediaRoot;
    seedAllStores(OLD_KEY, { corruptTable: "desk_files" });
    try {
      const msgBefore = (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string })
        .content;
      expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend })).toThrow(
        WrapKeyRotationError,
      );
      const msgAfter = (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string })
        .content;
      expect(msgAfter).toBe(msgBefore);
    } finally {
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }
  });

  it("supports --dry-run without modifying any store or desk file", () => {
    const { deskObjectPath } = seedAllStores(OLD_KEY);
    try {
      const msgBefore = (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string })
        .content;
      const deskBefore = readFileSync(deskObjectPath, "utf8");

      const result = rotateWrapKey({
        from: OLD_KEY,
        to: NEW_KEY,
        dryRun: true,
        backend: stateStore.dbTenantStateBackend,
      });

      expect(result.dryRun).toBe(true);
      expect(result.encryptedStores.messages).toBe(1);
      expect(result.encryptedStores.deskFiles).toBe(1);
      expect(
        (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string }).content,
      ).toBe(msgBefore);
      expect(readFileSync(deskObjectPath, "utf8")).toBe(deskBefore);
    } finally {
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }
  });

  it("reads a rotated Chat work-card name through Knowledge under the new key", async () => {
    const { sql: knowledgeSql } = await import("@agentforge/db");
    stateStore.registerTenantStateSql(
      knowledgeSql as unknown as Parameters<typeof stateStore.registerTenantStateSql>[0],
    );
    const workspaceId = "ws-rotate-read";
    const threadId = "thread-rotate-read";
    const title = "Rotation-sensitive chat work card 7701";
    knowledgeSql
      .prepare(
        `INSERT INTO knowledge_sources
           (id, workspace_id, name, type, status, chunks, error, created_at, origin_kind, origin_id)
         VALUES (?, ?, ?, 'Chat', 'Indexed', 1, NULL, ?, 'thread', ?)`,
      )
      .run("source-rotate-read", workspaceId, sealStr(title, OLD_KEY), Date.now(), threadId);

    const previousSecretsKey = process.env.AGENTFORGE_SECRETS_KEY;
    try {
      rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend });
      process.env.AGENTFORGE_SECRETS_KEY = NEW_KEY;

      const { findSourceByOrigin } = await import("./knowledge");
      const tenant: TenantContext = {
        tenantId: A,
        organizationId: "org-rotate-read",
        workspaceId,
        userId: "user-rotate-read",
        role: "owner",
      };
      expect(findSourceByOrigin(tenant, { kind: "thread", id: threadId })?.name).toBe(title);
      const raw = knowledgeSql.prepare("SELECT name FROM knowledge_sources WHERE id = 'source-rotate-read'").get() as {
        name: string;
      };
      expect(openStr(raw.name, NEW_KEY)).toBe(title);
      expect(() => openStr(raw.name, OLD_KEY)).toThrow();
    } finally {
      if (previousSecretsKey === undefined) {
        delete process.env.AGENTFORGE_SECRETS_KEY;
      } else {
        process.env.AGENTFORGE_SECRETS_KEY = previousSecretsKey;
      }
      knowledgeSql.close();
    }
  });

  it("re-seals file_proposals, knowledge_vectors, delegation session files, and data_sources so the retired key cannot open them (DFIND-161)", () => {
    const now = Date.now();
    const oldBuf = wrappingKeyFromSecret(OLD_KEY);
    const newBuf = wrappingKeyFromSecret(NEW_KEY);
    const oldDsKey = dataSourceSealingKeyFor(oldBuf);

    seedAllStores(OLD_KEY);

    sqlite
      .prepare(
        `INSERT INTO file_proposals
           (id, workspace_id, run_id, path, kind, before_sha256, after_body, status, created_at, decided_at)
         VALUES (?, ?, ?, 'notes/draft.md', 'write', NULL, ?, 'pending', ?, NULL)`,
      )
      .run("prop-1", "ws-1", "run-1", sealStr("Proposed secret body", OLD_KEY), now);

    sqlite
      .prepare(
        `INSERT INTO knowledge_vectors
           (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
         VALUES (?, ?, ?, 0, ?, '[0.1,0.2]', 'text-embedding-3-small', ?)`,
      )
      .run("vec-1", "ws-1", "source-thread-1", sealStr("Secret vector chunk", OLD_KEY), now);

    const dsCtx = { id: "ds-1", tenantId: A, organizationId: "org-1" };
    sqlite
      .prepare(
        `INSERT INTO data_sources
           (id, tenant_id, organization_id, workspace_id, kind, name, config_sealed, secret_sealed, secret_last4,
            status, table_allowlist_sealed, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'postgres', 'ERP', ?, ?, '9999', 'active', ?, ?, ?)`,
      )
      .run(
        dsCtx.id,
        dsCtx.tenantId,
        dsCtx.organizationId,
        "ws-1",
        JSON.stringify(
          encryptJson({ kind: "postgres", host: "db.internal", port: 5432, database: "erp", user: "ro" }, oldDsKey, {
            aad: `data-source-v2:${dsCtx.id}:${dsCtx.tenantId}:${dsCtx.organizationId}:config_sealed`,
            kid: "ds-aad-v2",
          }),
        ),
        JSON.stringify(
          encryptJson({ secret: "pg-super-secret-9999" }, oldDsKey, {
            aad: `data-source-v2:${dsCtx.id}:${dsCtx.tenantId}:${dsCtx.organizationId}:secret_sealed`,
            kid: "ds-aad-v2",
          }),
        ),
        JSON.stringify(
          encryptJson(["orders"], oldDsKey, {
            aad: `data-source-v2:${dsCtx.id}:${dsCtx.tenantId}:${dsCtx.organizationId}:table_allowlist_sealed`,
            kid: "ds-aad-v2",
          }),
        ),
        now,
        now,
      );

    const delegRoot = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-deleg-"));
    const prevDataDir = process.env.AGENTFORGE_DATA_DIR;
    process.env.AGENTFORGE_DATA_DIR = delegRoot;
    mkdirSync(path.join(delegRoot, "delegations", "tenants", A, "ws-1", "user-1"), { recursive: true });
    const realDelegFile = path.join(delegRoot, "delegations", "tenants", A, "ws-1", "user-1", "thread-1.json");
    writeFileSync(
      realDelegFile,
      sealStr([{ id: "del-1", task: "secret delegated task", summary: "classified result" }], OLD_KEY),
      "utf8",
    );

    try {
      const result = rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend });
      expect(result.encryptedStores.fileProposals).toBe(1);
      expect(result.encryptedStores.knowledgeVectors).toBe(1);
      expect(result.encryptedStores.delegations).toBe(1);
      expect(result.encryptedStores.dataSources).toBe(1);

      const prop = sqlite.prepare("SELECT after_body FROM file_proposals WHERE id = 'prop-1'").get() as {
        after_body: string;
      };
      expect(openStr(prop.after_body, NEW_KEY)).toBe("Proposed secret body");
      expect(() => openStr(prop.after_body, OLD_KEY)).toThrow();

      const vec = sqlite.prepare("SELECT body FROM knowledge_vectors WHERE id = 'vec-1'").get() as { body: string };
      expect(openStr(vec.body, NEW_KEY)).toBe("Secret vector chunk");
      expect(() => openStr(vec.body, OLD_KEY)).toThrow();

      const delegRaw = readFileSync(realDelegFile, "utf8");
      expect(openStr(delegRaw, NEW_KEY)).toEqual([
        { id: "del-1", task: "secret delegated task", summary: "classified result" },
      ]);
      expect(() => openStr(delegRaw, OLD_KEY)).toThrow();

      const ds = sqlite
        .prepare("SELECT config_sealed, secret_sealed, table_allowlist_sealed FROM data_sources WHERE id = 'ds-1'")
        .get() as { config_sealed: string; secret_sealed: string; table_allowlist_sealed: string };
      expect(tryOpenDataSourceColumnWithWrapKey(ds.secret_sealed, newBuf, dsCtx, "secret_sealed")).toEqual({
        ok: true,
        value: { secret: "pg-super-secret-9999" },
      });
      expect(tryOpenDataSourceColumnWithWrapKey(ds.secret_sealed, oldBuf, dsCtx, "secret_sealed")).toEqual({
        ok: false,
      });
      expect(
        tryOpenDataSourceColumnWithWrapKey(ds.table_allowlist_sealed, newBuf, dsCtx, "table_allowlist_sealed"),
      ).toEqual({
        ok: true,
        value: ["orders"],
      });
    } finally {
      process.env.AGENTFORGE_DATA_DIR = prevDataDir;
      rmSync(delegRoot, { recursive: true, force: true });
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }
  });

  function settingsValue(): string {
    return (
      sqlite.prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'settings'").get(A) as {
        value: string;
      }
    ).value;
  }

  function messageContent(): string {
    return (sqlite.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get() as { content: string }).content;
  }

  /*
   * DFIND-240. The writes in phase two go store by store, and only the SQL columns share a
   * transaction. A failure after the settings and the SQL columns but before the desk files leaves
   * both keys in use; the fix is that running the same command again finishes the job.
   */
  it("finishes on a re-run after a run that stopped partway through writing (DFIND-240)", () => {
    const { deskObjectPath } = seedAllStores(OLD_KEY);
    const S1 = "1".repeat(64);
    const ENDPOINT = "https://gw.example.test/v1";
    const oldBuf = wrappingKeyFromSecret(OLD_KEY);
    const newBuf = wrappingKeyFromSecret(NEW_KEY);
    sqlite
      .prepare(
        `INSERT INTO auth_sessions (id, tenant_id, user_id, org_id, created_at, last_seen_at, expires_at,
           absolute_expires_at, revoked_at, portal_checked_at, refresh_sealed, gateway_endpoint,
           gateway_endpoint_mac, endpoint_key_sealed)
         VALUES (?, 't', 'u', 'o', 1, 1, 9999999999999, 9999999999999, NULL, 1, ?, ?, ?, ?)`,
      )
      .run(
        S1,
        sealRefresh(S1, { refreshToken: "refresh-one", deviceId: null }, oldBuf),
        ENDPOINT,
        endpointMac(S1, ENDPOINT, oldBuf),
        sealEndpointKey(S1, ENDPOINT, "sk-endpoint-bearer-0001", oldBuf),
      );
    let deskWritesFail = true;
    const objectPath = (objectKey: string) => path.join(deskMediaRoot, ...objectKey.split("/"));
    const deskFiles = {
      read: (objectKey: string) => (existsSync(objectPath(objectKey)) ? readFileSync(objectPath(objectKey), "utf8") : null),
      write: (objectKey: string, content: string) => {
        if (deskWritesFail) {
          throw new Error("ENOSPC: no space left on device");
        }
        writeFileSync(objectPath(objectKey), content, "utf8");
      },
    };
    process.env.AGENTFORGE_SERVER = "1";
    try {
      let stopped: unknown;
      try {
        rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend, deskFiles });
      } catch (error) {
        stopped = error;
      }
      expect(stopped).toBeInstanceOf(WrapKeyRotationError);
      expect((stopped as { written?: unknown }).written).toBe(true);
      expect((stopped as Error).message).not.toMatch(/NOTHING has been rotated/);
      // The split state: the settings and the SQL columns are under the new key, the desk file is not.
      expect(openWith(settingsValue(), NEW_KEY)).toEqual(payloadFor("desk-a", "sk-alpha-key-0000"));
      expect(openStr(messageContent(), NEW_KEY)).toEqual([{ type: "text", text: "secret message" }]);
      expect(openStr(readFileSync(deskObjectPath, "utf8"), OLD_KEY)).toBe("Secret desk file content");

      deskWritesFail = false;
      rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend, deskFiles });

      expect(openWith(settingsValue(), NEW_KEY)).toEqual(payloadFor("desk-a", "sk-alpha-key-0000"));
      expect(openStr(messageContent(), NEW_KEY)).toEqual([{ type: "text", text: "secret message" }]);
      expect(() => openStr(messageContent(), OLD_KEY)).toThrow();
      const deskBody = readFileSync(deskObjectPath, "utf8");
      expect(openStr(deskBody, NEW_KEY)).toBe("Secret desk file content");
      expect(() => openStr(deskBody, OLD_KEY)).toThrow();
      const session = sqlite
        .prepare(
          "SELECT refresh_sealed, gateway_endpoint_mac, endpoint_key_sealed FROM auth_sessions WHERE id = ?",
        )
        .get(S1) as { refresh_sealed: string; gateway_endpoint_mac: string; endpoint_key_sealed: string };
      expect(openRefresh(S1, session.refresh_sealed, newBuf)).toEqual({ refreshToken: "refresh-one", deviceId: null });
      expect(endpointMacVerify(S1, ENDPOINT, session.gateway_endpoint_mac, newBuf)).toBe(true);
      expect(openEndpointKey(S1, session.endpoint_key_sealed, ENDPOINT, newBuf)).toBe("sk-endpoint-bearer-0001");
    } finally {
      delete process.env.AGENTFORGE_SERVER;
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }
  });

  it("refuses under COS object storage, before writing anything, rather than skip the desk files (DFIND-240)", () => {
    const { deskObjectPath } = seedAllStores(OLD_KEY);
    const settingsBefore = settingsValue();
    const messageBefore = messageContent();
    const deskBefore = readFileSync(deskObjectPath, "utf8");
    process.env.AGENTFORGE_STORAGE = "cos";
    try {
      expect(() => rotateWrapKey({ from: OLD_KEY, to: NEW_KEY, backend: stateStore.dbTenantStateBackend })).toThrow(
        WrapKeyRotationError,
      );
      expect(settingsValue()).toBe(settingsBefore);
      expect(messageContent()).toBe(messageBefore);
      expect(readFileSync(deskObjectPath, "utf8")).toBe(deskBefore);
    } finally {
      delete process.env.AGENTFORGE_STORAGE;
      rmSync(deskMediaRoot, { recursive: true, force: true });
    }
  });
});
