import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { sqliteFilePath } from "@agentforge/db/vault-key";
import { registerTenantStateSql, type TenantStateSql } from "./tenant-state-store";

type FileStamp = { size: number; mtimeMs: number } | null;

function stampOf(filePath: string): FileStamp {
  if (!existsSync(filePath)) return null;
  const st = statSync(filePath);
  return { size: st.size, mtimeMs: st.mtimeMs };
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/**
 * Open a consistent read-only snapshot of a SQLite database inside a `0o700` scratch directory so
 * dry-run rehearsals never write to `dataDir` or leave behind `-wal` / `-shm` sidecars on a
 * cleanly stopped WAL-mode database, while still seeing any committed WAL frames.
 */
export function openReadOnlySqliteSnapshot(dbPath: string): { db: Database.Database; close: () => void } {
  if (!existsSync(dbPath)) {
    throw new Error(`Database file does not exist at ${dbPath}; --dry-run will not create one.`);
  }
  const scratchDir = mkdtempSync(path.join(tmpdir(), "nultron-dry-run-db-"));
  try {
    chmodSync(scratchDir, 0o700);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  const scratchDb = path.join(scratchDir, "agentforge.sqlite");
  const walPath = `${dbPath}-wal`;
  const cleanup = () => {
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  let copied = false;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const dbBefore = stampOf(dbPath);
      const walBefore = stampOf(walPath);
      copyFileSync(dbPath, scratchDb);
      if (walBefore !== null && existsSync(walPath)) {
        copyFileSync(walPath, `${scratchDb}-wal`);
      } else {
        rmSync(`${scratchDb}-wal`, { force: true });
      }
      rmSync(`${scratchDb}-shm`, { force: true });
      const dbAfter = stampOf(dbPath);
      const walAfter = stampOf(walPath);
      if (sameStamp(dbBefore, dbAfter) && sameStamp(walBefore, walAfter)) {
        copied = true;
        break;
      }
    }
    if (!copied) {
      throw new Error(
        `Database at ${dbPath} was modified concurrently during --dry-run snapshot; stop the app and retry.`,
      );
    }
    // Open the private scratch copy so SQLite can recover any copied `-wal` frames into the
    // scratch directory's own `-shm`, then enforce read-only queries with `query_only = ON`.
    const db = new Database(scratchDb, { fileMustExist: true });
    db.pragma("query_only = ON");
    return {
      db,
      close: () => {
        try {
          db.close();
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Install a read-only SQLite snapshot connection for hosted `--dry-run` rehearsals without
 * importing `@agentforge/db` (which opens SQLite for writes and runs `ensureSchema`) and without
 * leaving SQLite `-wal`/`-shm` sidecars in the live data directory.
 */
export function registerReadOnlyTenantStateDb(): { close: () => void } {
  const snapshot = openReadOnlySqliteSnapshot(sqliteFilePath());
  registerTenantStateSql(snapshot.db as unknown as TenantStateSql);
  return {
    close: () => {
      snapshot.close();
    },
  };
}
