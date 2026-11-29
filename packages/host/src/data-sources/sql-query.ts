/**
 * F1: `runSourceQuery` — the shared door every SQL connector's SELECT goes through.
 *
 * It does the checks both dialects share once: the row must be active, `assertReadOnlySelect`
 * vets the text (single SELECT, no write/lock/session words, no server-side read functions),
 * and every table the statement reads must be on the source's sealed allowlist — which fails
 * closed while the operator has named no table, and refuses any table shape it cannot read. The dialect runners (`postgres.ts`,
 * `mysql.ts`) get the already-checked text and only wrap it in their read-only transaction
 * and timeout.
 */
import { ApiError } from "@agentforge/core";
import type { DataSourceRow } from "./store";
import { openTableAllowlist } from "./store";
import { assertReadOnlySelect, dataSourceLimits, type SqlDialect, type SqlToken, tokenizeSql } from "./sql-guard";
import { runPostgresSelect } from "./postgres";
import { mysqlConfig, runMysqlSelect } from "./mysql";

export type SourceQueryResult = {
  columns: string[];
  rows: unknown[][];
  /** Rows in this response — never a total: on `truncated` more rows matched, count unknown. */
  rowCount: number;
  truncated: boolean;
};

const REFUSED_TABLE = (message: string) => new ApiError("table_not_allowed", message, 403);

/** A word that may follow a table reference (and its alias) — anything else is refused. */
const AFTER_TABLE = new Set([
  "where",
  "join",
  "straight_join",
  "inner",
  "left",
  "right",
  "full",
  "outer",
  "cross",
  "natural",
  "on",
  "using",
  "group",
  "order",
  "having",
  "limit",
  "offset",
  "fetch",
  "window",
  "union",
  "except",
  "intersect",
]);

/** Words that bring a table reference in. `straight_join` is MySQL's spelled-out JOIN. */
const TABLE_INTRO = new Set(["from", "join", "straight_join"]);

type NamePart = SqlToken & { kind: "word" | "quoted" };

function isNamePart(token: SqlToken | undefined): token is NamePart {
  return token !== undefined && (token.kind === "word" || token.kind === "quoted");
}

/**
 * The identifier as the server resolves it: a quoted part keeps its exact (decoded) spelling,
 * a bare part folds to lowercase on Postgres and keeps its case on MySQL (whose table names are
 * case-sensitive on Linux). Stripping quotes instead is how `"orders""x"` read as `orders`.
 */
function partName(part: NamePart, dialect: SqlDialect): string {
  if (part.kind === "quoted") {
    return part.text;
  }
  return dialect === "postgres" ? part.text : part.raw;
}

function isQueryStart(token: SqlToken | undefined): boolean {
  return token?.kind === "word" && (token.text === "select" || token.text === "with");
}

/**
 * Every table the statement reads, as name parts. Each FROM/JOIN at query level (outside a
 * function call's parentheses, so `EXTRACT(YEAR FROM d)` is not a table) starts a list: name,
 * optional alias, then `,` for the next table or a clause word to stop. A shape this scan cannot
 * read — a parenthesized join, a table function, an index hint — is refused, never skipped: a
 * subquery `(SELECT …)` is the only parenthesis allowed, and its own FROM is scanned in turn.
 */
export function tableReferences(tokens: SqlToken[], dialect: SqlDialect): string[][] {
  const refs: string[][] = [];
  const groups: boolean[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "punct" && token.text === "(") {
      groups.push(isQueryStart(tokens[i + 1]));
      continue;
    }
    if (token.kind === "punct" && token.text === ")") {
      groups.pop();
      continue;
    }
    if (token.kind !== "word" || !TABLE_INTRO.has(token.text)) {
      continue;
    }
    if (groups.length > 0 && !groups[groups.length - 1]) {
      continue;
    }
    // `a IS [NOT] DISTINCT FROM b` compares values; `is` is reserved in both dialects, so the
    // shape cannot be a select list naming a column `is`.
    const prev = tokens[i - 1];
    const prev2 = tokens[i - 2];
    if (prev?.kind === "word" && prev.text === "distinct" && prev2?.kind === "word" && /^(is|not)$/.test(prev2.text)) {
      continue;
    }
    let j = i + 1;
    for (;;) {
      let next = tokens[j];
      if (next?.kind === "word" && next.text === "lateral") {
        j += 1;
        next = tokens[j];
      }
      if (next?.kind === "punct" && next.text === "(") {
        if (!isQueryStart(tokens[j + 1])) {
          throw REFUSED_TABLE("Only plain table names and (SELECT …) subqueries may follow FROM/JOIN");
        }
        break;
      }
      if (!isNamePart(next)) {
        throw REFUSED_TABLE("FROM/JOIN must name a table");
      }
      const parts = [partName(next, dialect)];
      j += 1;
      while (tokens[j]?.kind === "punct" && (tokens[j] as { text: string }).text === "." && isNamePart(tokens[j + 1])) {
        parts.push(partName(tokens[j + 1] as NamePart, dialect));
        j += 2;
      }
      refs.push(parts);
      // Optional alias: `AS x`, or a bare/quoted word that is not the next clause.
      const alias = tokens[j];
      if (alias?.kind === "word" && alias.text === "as") {
        if (!isNamePart(tokens[j + 1])) {
          throw REFUSED_TABLE("AS must name an alias");
        }
        j += 2;
      } else if (alias?.kind === "quoted" || (alias?.kind === "word" && !AFTER_TABLE.has(alias.text))) {
        j += 1;
      }
      const after = tokens[j];
      if (after === undefined || (after.kind === "punct" && after.text === ")")) {
        break;
      }
      if (after.kind === "punct" && after.text === ",") {
        j += 1;
        continue;
      }
      if (after.kind === "word" && AFTER_TABLE.has(after.text)) {
        break;
      }
      throw REFUSED_TABLE("Unsupported table reference after FROM/JOIN");
    }
  }
  return refs;
}

function checkedSelect(row: DataSourceRow, sqlText: string, dialect: SqlDialect): string {
  const checked = assertReadOnlySelect(sqlText, dialect);
  // Entries are catalog names, compared exactly: folding them would erase a mixed-case
  // Postgres table (`"OrderItems"`), while query references fold as the server reads them.
  const allowed = new Set(openTableAllowlist(row).map((t) => t.trim()));
  if (allowed.size === 0) {
    // No table is open until the operator names one — the query surface fails closed.
    throw REFUSED_TABLE("This source has no allowlisted tables");
  }
  // A qualified name passes when the whole name is listed, or when its bare table is listed and
  // the qualifier is the source's own namespace (the configured MySQL database, Postgres
  // `public`) — `otherdb.orders` is a different table from the allowlisted `orders` (SR-232).
  const home = dialect === "mysql" ? mysqlConfig(row).database : "public";
  for (const parts of tableReferences(tokenizeSql(checked, dialect), dialect)) {
    const full = parts.join(".");
    const bare = parts.at(-1) ?? "";
    const ok =
      allowed.has(full) ||
      (parts.length === 1 && dialect === "mysql" && full === "dual") ||
      (parts.length === 2 && parts[0] === home && allowed.has(bare));
    if (!ok) {
      throw REFUSED_TABLE(`Table "${full}" is not on this source's allowlist`);
    }
  }
  return checked;
}

/**
 * A query against one SQL source: the shared guard + allowlist above, then the connector's
 * read-only transaction with a server-side timeout and row cap. The SQL the model sent is
 * shown back to the caller so the answer can cite exactly what ran.
 */
export async function runSourceQuery(row: DataSourceRow, sqlText: string): Promise<SourceQueryResult> {
  if (row.status !== "active") {
    throw new ApiError("invalid_request", "Data source is disabled", 400);
  }
  if (row.kind !== "postgres" && row.kind !== "mysql") {
    throw new ApiError("invalid_request", "Only postgres and mysql sources answer SQL in W1", 400);
  }
  const checked = checkedSelect(row, sqlText, row.kind);
  const limits = dataSourceLimits();
  return row.kind === "postgres" ? runPostgresSelect(row, checked, limits) : runMysqlSelect(row, checked, limits);
}
