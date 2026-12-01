/**
 * F1: the PostgreSQL connector — read-only, through the destination allowlist and resolve-and-pin.
 *
 * `pg` (a dependency Rizky already ships in `apps/portal`) connects with the addresses
 * `resolvePinnedDestination` verified: `host` gets the first pinned address so the TCP peer is the
 * one we checked, and `servername` keeps TLS verification on the configured name — a DNS answer
 * that changes after our check cannot redirect the socket.
 *
 * Read-only is enforced three ways, all in this file's caller (`runSourceQuery`): the
 * `assertReadOnlySelect` text guard, `BEGIN READ ONLY`, and a server-side `statement_timeout`
 * plus a row cap, so a query that writes or runs away fails closed.
 */
import { Client } from "pg";
import { ApiError, resolvePinnedDestination } from "@agentforge/core";
import type { DataSourceRow } from "./store";
import { openSourceConfig, openSourceSecret } from "./store";
import type { SourceQueryResult } from "./sql-query";
import { tokenizeSql } from "./sql-guard";

export type PgConfig = { kind: "postgres"; host: string; port: number; database: string; user: string };
type PgSecret = { secret: string };

export type PgQueryClient = {
  query(query: string | { text: string; rowMode: "array" }): Promise<{
    rows: unknown[];
    fields: Array<{ name: string }>;
  }>;
  end(): Promise<void>;
};

export function pgConfig(row: DataSourceRow): PgConfig {
  return openSourceConfig<PgConfig>(row);
}

async function connect(row: DataSourceRow): Promise<Client> {
  const config = pgConfig(row);
  const secret = openSourceSecret<PgSecret>(row);
  const pinned = await resolvePinnedDestination(config.host, config.port, { tenantId: row.tenant_id });
  const client = new Client({
    host: pinned.address,
    port: config.port,
    database: config.database,
    user: config.user,
    password: secret.secret,
    ssl: { servername: config.host, rejectUnauthorized: true },
    connectionTimeoutMillis: 5_000,
  });
  await client.connect().catch((error) => {
    // Credentials or TLS refused: the message names the class, never the password or host detail.
    throw new ApiError(
      "source_auth_failed",
      `PostgreSQL connect failed: ${error instanceof Error ? error.message.split("\n")[0] : "refused"}`,
      400,
    );
  });
  return client;
}

/** The test-connection round-trip: connect, `SELECT 1`, close. Credentials never leave the error. */
export async function testPostgres(row: DataSourceRow): Promise<void> {
  const client = await connect(row);
  try {
    await client.query("SELECT 1");
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Wrap a pre-checked Postgres SELECT (or `WITH ... SELECT`) in a derived table with a server-side
 * `LIMIT maxRows + 1` so Postgres itself stops sending rows one past the cap instead of buffering
 * an unbounded result set in Node memory. Postgres allows duplicate column names inside a subquery
 * selected via `SELECT *` (unlike MySQL) and supports `WITH ... SELECT` inside subqueries, keeping
 * inner `ORDER BY`, `LIMIT`, `OFFSET`, and `FETCH FIRST` intact.
 */
export function capPostgresQueryText(checked: string, maxRows: number): string {
  const safeMax = Math.max(1, Math.floor(maxRows));
  const cap = safeMax + 1;
  const body = checked.trim().replace(/(?:\s*;\s*)+$/, "");
  if (!body) {
    throw new ApiError("sql_read_only", "Empty query", 400);
  }
  // Defense in depth: verify no mid-query semicolon or unsafe lexical construct survives.
  tokenizeSql(body, "postgres");
  return `SELECT * FROM (${body}) AS _af_lim LIMIT ${cap}`;
}

/**
 * A pre-checked SELECT (already through `assertReadOnlySelect` and the table allowlist in
 * `sql-query.ts`) inside `BEGIN READ ONLY` with `statement_timeout` and a server-side row cap —
 * the SQL the model sent is shown back to the caller so the answer can cite exactly what ran.
 */
export async function runPostgresSelect(
  row: DataSourceRow,
  checked: string,
  limits: { sqlMaxRows: number; sqlTimeoutMs: number },
  connectClient: (row: DataSourceRow) => Promise<PgQueryClient> = connect,
): Promise<SourceQueryResult> {
  const maxRows = Math.max(1, Math.floor(limits.sqlMaxRows));
  const cappedSql = capPostgresQueryText(checked, maxRows);
  const client = await connectClient(row);
  try {
    await client.query("BEGIN READ ONLY");
    try {
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(limits.sqlTimeoutMs)}`);
      const result = await client.query({ text: cappedSql, rowMode: "array" });
      const rows = result.rows as unknown[][];
      return {
        columns: result.fields.map((f) => f.name),
        rows: rows.slice(0, maxRows),
        // The same contract MySQL honors: rows in this response, never a total it cannot
        // know without buffering the whole result. `truncated` says more rows matched.
        rowCount: Math.min(rows.length, maxRows),
        truncated: rows.length > maxRows,
      };
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}
