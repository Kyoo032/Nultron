/**
 * Phase 4 — the rotation drill as an operator actually runs it.
 *
 * `wrap-key-rotation.test.ts` drives the rotation function, and every case in it hands over a
 * backend. That is how the drill shipped broken: run the way its own header documents — the hosted
 * store, `AGENTFORGE_SERVER=1` — `scripts/rotate-wrap-key.ts` died with
 * `tenant_state_backend_missing` before it read a byte, because only `router.ts` had ever installed
 * a database connection and the store fails closed rather than quietly reading a desk's files.
 *
 * A unit test could not see that: the bug was in the script's imports, not in the function. So this
 * runs the real file, in a real process, against a real database, and asserts the bytes that come
 * out the other side. It is the slowest test in the package, and worth it once.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { decryptJson, encryptJson, wrappingKeyFromSecret } from "@agentforge/core";
import { ensureSchema } from "@agentforge/db/ensure-schema";

const REPO = path.resolve(__dirname, "..", "..", "..");
const SCRIPT = path.join(REPO, "scripts", "rotate-wrap-key.ts");
/**
 * tsx's own JS entry, run by this Node — the same tsx the repo root installs. Not
 * `node_modules/.bin/tsx`: that is an extensionless POSIX shell shim Windows cannot execute, so every
 * run came back with no status and no output, and the "prints neither key" case passed on two empty
 * strings.
 */
const TSX_CLI = createRequire(path.join(REPO, "package.json")).resolve("tsx/cli");

const OLD_KEY = "11aa22bb33cc44dd55ee66ff7788990011aa22bb33cc44dd55ee66ff77889900";
const NEW_KEY = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
/** Neither key in the drill: a store sealed under OLD_KEY or NEW_KEY does not open with it. */
const STRANGER_KEY = "9c3e5a7b1d2f40688a6c4e2b0d9f7135a1b3c5d7e9f20416283a4c5e6f708192";
const TENANT = "tenant-alpha";
const PAYLOAD = { version: 2, workspaces: { "desk-a": { openaiApiKey: "sk-alpha-key-0000" } } };

const dataDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-script-"));

function sealed(secret: string): string {
  return `${JSON.stringify(encryptJson(PAYLOAD, wrappingKeyFromSecret(secret)))}\n`;
}

/** The database the script will open for itself, seeded the way a hosted deployment's looks. */
function seed(): void {
  const sqlite = new Database(path.join(dataDir, "agentforge.sqlite"));
  try {
    ensureSchema(sqlite);
    sqlite
      .prepare("INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(TENANT, TENANT, TENANT, "active", Date.now());
    sqlite
      .prepare(
        `INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'settings', ?, ?)
         ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(TENANT, sealed(OLD_KEY), Date.now());
  } finally {
    sqlite.close();
  }
}

function storedValue(): string {
  const sqlite = new Database(path.join(dataDir, "agentforge.sqlite"), { readonly: true });
  try {
    return (
      sqlite.prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'settings'").get(TENANT) as {
        value: string;
      }
    ).value;
  } finally {
    sqlite.close();
  }
}

/**
 * Runs the script as a child process without blocking this worker. A synchronous spawn froze the
 * worker's event loop for the script's whole run; under CI load a test's runs added up past
 * vitest's 60 s worker RPC timeout, and the run failed with `Timeout calling "onTaskUpdate"`
 * although every test passed.
 */
function run(
  args: string[],
  options: { server?: boolean; cwd?: string; dataDir?: string | null; tmpDir?: string } = {},
): Promise<{ status: number; out: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTFORGE_SECRETS_KEY: OLD_KEY,
  };
  if (options.tmpDir) {
    env.TMPDIR = options.tmpDir;
    env.TEMP = options.tmpDir;
    env.TMP = options.tmpDir;
  }
  if (options.dataDir === null) {
    delete env.AGENTFORGE_DATA_DIR;
  } else {
    env.AGENTFORGE_DATA_DIR = options.dataDir ?? dataDir;
  }
  delete env.DATABASE_URL;
  delete env.AGENTFORGE_SETTINGS_PATH;
  delete env.MEDIA_ROOT;
  if (options.server ?? true) {
    env.AGENTFORGE_SERVER = "1";
  } else {
    delete env.AGENTFORGE_SERVER;
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [TSX_CLI, SCRIPT, ...args],
      { cwd: options.cwd ?? REPO, encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, out: stdout });
          return;
        }
        const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
        resolve({ status: code, out: `${stdout ?? ""}${stderr ?? ""}` });
      },
    );
  });
}

function databaseFiles(): string[] {
  return readdirSync(dataDir)
    .filter((entry) => entry.startsWith("agentforge.sqlite"))
    .sort();
}

beforeEach(() => {
  for (const suffix of ["", "-shm", "-wal"]) {
    rmSync(`${path.join(dataDir, "agentforge.sqlite")}${suffix}`, { force: true });
  }
  seed();
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/**
 * Every `run` starts a real Node process that compiles the script and opens a real database: about
 * 3 s each on a quiet Windows desk. The call is synchronous, so vitest's 5 s default failed a case
 * after the fact; the budgets below are 60 s per process a case starts.
 */
describe("scripts/rotate-wrap-key.ts against the hosted store", () => {
  it("rehearses the rotation without writing, and says so", async () => {
    const before = storedValue();

    const result = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"]);

    expect(result.out).not.toMatch(/tenant_state_backend_missing/);
    expect(result.status).toBe(0);
    expect(result.out).toContain("db store: would re-seal 1 tenant(s).");
    expect(storedValue()).toBe(before);
  }, 60_000);

  it("creates no database files when a desk dry run starts without one", async () => {
    for (const suffix of ["", "-shm", "-wal"]) {
      rmSync(`${path.join(dataDir, "agentforge.sqlite")}${suffix}`, { force: true });
    }

    const result = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], { server: false });

    expect(result.status).toBe(0);
    expect(result.out).toContain("file store: would re-seal 0 tenant(s).");
    expect(databaseFiles()).toEqual([]);
  }, 60_000);

  it("leaves an existing SQLite file byte-for-byte unchanged on a desk dry run", async () => {
    const beforeEntries = databaseFiles();
    const beforeBytes = new Map(beforeEntries.map((entry) => [entry, readFileSync(path.join(dataDir, entry))]));

    const result = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], { server: false });

    expect(result.status).toBe(0);
    expect(result.out).toContain("file store: would re-seal 0 tenant(s).");
    expect(databaseFiles()).toEqual(beforeEntries);
    for (const [entry, bytes] of beforeBytes) {
      expect(readFileSync(path.join(dataDir, entry))).toEqual(bytes);
    }
  }, 60_000);

  it("loads AGENTFORGE_DATA_DIR from .env during desk rotation without initializing SQLite on dry run", async () => {
    const dotenvWorkDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-dotenv-cwd-"));
    const dotenvDataDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-dotenv-data-"));
    const envOverrideDataDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-env-override-"));
    try {
      const settingsPath = path.join(dotenvDataDir, "settings.enc");
      const before = sealed(OLD_KEY);
      writeFileSync(settingsPath, before, { mode: 0o600 });
      writeFileSync(path.join(dotenvWorkDir, ".env"), `AGENTFORGE_DATA_DIR=${dotenvDataDir}\n`, "utf8");

      const dryRun = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], {
        server: false,
        cwd: dotenvWorkDir,
        dataDir: null,
      });
      expect(dryRun.status).toBe(0);
      expect(dryRun.out).toContain("file store: would re-seal 1 tenant(s).");
      expect(readFileSync(settingsPath, "utf8")).toBe(before);
      expect(readdirSync(dotenvDataDir).filter((e) => e.startsWith("agentforge.sqlite"))).toEqual([]);

      // Explicit process env must still take precedence over .env.
      const envPrecedence = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], {
        server: false,
        cwd: dotenvWorkDir,
        dataDir: envOverrideDataDir,
      });
      expect(envPrecedence.status).toBe(0);
      expect(envPrecedence.out).toContain("file store: would re-seal 0 tenant(s).");

      const rotated = await run(["--from", OLD_KEY, "--to", NEW_KEY], {
        server: false,
        cwd: dotenvWorkDir,
        dataDir: null,
      });
      expect(rotated.status).toBe(0);
      expect(rotated.out).toContain("file store: re-sealed 1 tenant(s).");
      const after = JSON.parse(readFileSync(settingsPath, "utf8"));
      expect(decryptJson<unknown>(after, wrappingKeyFromSecret(NEW_KEY))).toEqual(PAYLOAD);
      expect(() => decryptJson<unknown>(after, wrappingKeyFromSecret(OLD_KEY))).toThrow();
    } finally {
      rmSync(dotenvWorkDir, { recursive: true, force: true });
      rmSync(dotenvDataDir, { recursive: true, force: true });
      rmSync(envOverrideDataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses a missing database on hosted --dry-run when AGENTFORGE_SERVER=1 comes from .env", async () => {
    const dotenvWorkDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-dotenv-server-cwd-"));
    const missingDataDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-dotenv-server-missing-"));
    try {
      writeFileSync(
        path.join(dotenvWorkDir, ".env"),
        `AGENTFORGE_SERVER=1\nAGENTFORGE_DATA_DIR=${missingDataDir}\n`,
        "utf8",
      );

      const refused = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], {
        server: false,
        cwd: dotenvWorkDir,
        dataDir: null,
      });
      expect(refused.status).toBe(1);
      expect(refused.out).toMatch(/Refused:.*does not exist/i);
      expect(readdirSync(missingDataDir)).toEqual([]);

      // Pointing .env at the seeded hosted DB succeeds read-only and leaves the SQLite file untouched.
      writeFileSync(path.join(dotenvWorkDir, ".env"), `AGENTFORGE_SERVER=1\nAGENTFORGE_DATA_DIR=${dataDir}\n`, "utf8");
      const beforeEntries = databaseFiles();
      const beforeBytes = new Map(beforeEntries.map((entry) => [entry, readFileSync(path.join(dataDir, entry))]));

      const dryRun = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], {
        server: false,
        cwd: dotenvWorkDir,
        dataDir: null,
      });
      expect(dryRun.status).toBe(0);
      expect(dryRun.out).toContain("db store: would re-seal 1 tenant(s).");
      expect(databaseFiles()).toEqual(beforeEntries);
      for (const [entry, bytes] of beforeBytes) {
        expect(readFileSync(path.join(dataDir, entry))).toEqual(bytes);
      }
    } finally {
      rmSync(dotenvWorkDir, { recursive: true, force: true });
      rmSync(missingDataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("leaves a cleanly stopped WAL-mode database without sidecars untouched on hosted and desk dry runs", async () => {
    const walDir = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-wal-"));
    try {
      const walDbPath = path.join(walDir, "agentforge.sqlite");
      const sqlite = new Database(walDbPath);
      try {
        sqlite.pragma("journal_mode = WAL");
        ensureSchema(sqlite);
        sqlite
          .prepare("INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(TENANT, TENANT, TENANT, "active", Date.now());
        sqlite
          .prepare(
            `INSERT INTO tenant_state (tenant_id, key, value, updated_at) VALUES (?, 'settings', ?, ?)
             ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(TENANT, sealed(OLD_KEY), Date.now());
      } finally {
        sqlite.close();
      }

      // Clean close of the last WAL writer removes -wal and -shm while keeping WAL mode in the header.
      expect(readdirSync(walDir).sort()).toEqual(["agentforge.sqlite"]);
      const beforeBytes = readFileSync(walDbPath);

      const hostedDryRun = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], {
        server: true,
        dataDir: walDir,
      });
      expect(hostedDryRun.status).toBe(0);
      expect(hostedDryRun.out).toContain("db store: would re-seal 1 tenant(s).");
      expect(readdirSync(walDir).sort()).toEqual(["agentforge.sqlite"]);
      expect(readFileSync(walDbPath)).toEqual(beforeBytes);

      const deskDryRun = await run(["--from", OLD_KEY, "--to", NEW_KEY, "--dry-run"], {
        server: false,
        dataDir: walDir,
      });
      expect(deskDryRun.status).toBe(0);
      expect(deskDryRun.out).toContain("file store: would re-seal 0 tenant(s).");
      expect(readdirSync(walDir).sort()).toEqual(["agentforge.sqlite"]);
      expect(readFileSync(walDbPath)).toEqual(beforeBytes);
    } finally {
      rmSync(walDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 120_000);

  it("re-seals the tenant's row under the new key", async () => {
    const result = await run(["--from", OLD_KEY, "--to", NEW_KEY]);

    expect(result.status).toBe(0);
    expect(result.out).toContain("db store: re-sealed 1 tenant(s).");

    const after = JSON.parse(storedValue());
    expect(decryptJson<unknown>(after, wrappingKeyFromSecret(NEW_KEY))).toEqual(PAYLOAD);
    expect(() => decryptJson<unknown>(after, wrappingKeyFromSecret(OLD_KEY))).toThrow();
  }, 60_000);

  it("refuses a wrong current key and leaves the row exactly as it was", async () => {
    const before = storedValue();
    const isolatedTmp = mkdtempSync(path.join(tmpdir(), "agentforge-rotate-refused-tmp-"));
    try {
      const dryRunRefused = await run(["--from", STRANGER_KEY, "--to", NEW_KEY, "--dry-run"], {
        tmpDir: isolatedTmp,
      });
      expect(dryRunRefused.status).toBe(1);
      expect(dryRunRefused.out).toContain("Refused");
      expect(readdirSync(isolatedTmp).filter((e) => e.startsWith("nultron-dry-run-db-"))).toEqual([]);
      expect(storedValue()).toBe(before);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }

    const result = await run(["--from", STRANGER_KEY, "--to", NEW_KEY]);

    expect(result.status).toBe(1);
    expect(result.out).toContain("Refused");
    expect(storedValue()).toBe(before);
  }, 60_000);

  it("says a run that failed after it began writing is incomplete, exits 3, and a re-run finishes (DFIND-240)", async () => {
    const delegations = path.join(dataDir, "delegations");
    const delegationFile = path.join(delegations, "thread-1.json");
    const delegated = [{ id: "del-1", task: "secret delegated task" }];
    mkdirSync(delegations, { recursive: true });
    writeFileSync(delegationFile, JSON.stringify(encryptJson(delegated, wrappingKeyFromSecret(OLD_KEY))), "utf8");
    // The delegation files are written last, through `<file>.tmp`. A directory in that spot makes
    // the write fail after the settings row has already been re-sealed.
    mkdirSync(`${delegationFile}.tmp`);
    try {
      const stopped = await run(["--from", OLD_KEY, "--to", NEW_KEY]);

      expect(stopped.status).toBe(3);
      expect(stopped.out).not.toMatch(/Refused|NOTHING has been rotated|nothing has been written/i);
      expect(stopped.out).toMatch(/same --from and --to/);
      expect(decryptJson<unknown>(JSON.parse(storedValue()), wrappingKeyFromSecret(NEW_KEY))).toEqual(PAYLOAD);

      rmSync(`${delegationFile}.tmp`, { recursive: true, force: true });
      const finished = await run(["--from", OLD_KEY, "--to", NEW_KEY]);

      expect(finished.status).toBe(0);
      expect(decryptJson<unknown>(JSON.parse(storedValue()), wrappingKeyFromSecret(NEW_KEY))).toEqual(PAYLOAD);
      const delegationAfter = JSON.parse(readFileSync(delegationFile, "utf8"));
      expect(decryptJson<unknown>(delegationAfter, wrappingKeyFromSecret(NEW_KEY))).toEqual(delegated);
    } finally {
      rmSync(delegations, { recursive: true, force: true });
    }
  }, 120_000);

  it("prints neither key, whatever happens", async () => {
    const refused = await run(["--from", STRANGER_KEY, "--to", NEW_KEY]);
    const rotated = await run(["--from", OLD_KEY, "--to", NEW_KEY]);

    // Both paths really ran — a refusal and then a rotation — so the checks below read real output.
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("Refused");
    expect(rotated.out).toContain("db store: re-sealed 1 tenant(s).");
    for (const output of [rotated.out, refused.out]) {
      expect(output).not.toContain(OLD_KEY);
      expect(output).not.toContain(NEW_KEY);
      expect(output).not.toContain(STRANGER_KEY);
    }
  }, 120_000);
});
