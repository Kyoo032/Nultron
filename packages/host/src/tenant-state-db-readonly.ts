import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { sqliteFilePath } from "@agentforge/db/vault-key";
import { registerTenantStateSql, type TenantStateSql } from "./tenant-state-store";

/**
 * Install a read-only SQLite connection for hosted `--dry-run` rehearsals without importing
 * `@agentforge/db` (which opens SQLite for writes and runs `ensureSchema`). Refuses a missing
 * database instead of creating one.
 */
export function registerReadOnlyTenantStateDb(): { close: () => void } {
  const dbPath = sqliteFilePath();
  if (!existsSync(dbPath)) {
    throw new Error(`Database file does not exist at ${dbPath}; --dry-run will not create one.`);
  }
  const db = new Database(dbPath, { fileMustExist: true, readonly: true });
  registerTenantStateSql(db as unknown as TenantStateSql);
  return {
    close: () => {
      db.close();
    },
  };
}
