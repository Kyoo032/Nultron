/**
 * F1: the read-only SQL guard for the external connectors (`data-sql-guard`, W1.4/W1.5).
 *
 * `sql-guard.ts` beside it guards the desk's own SQLite; this one guards text going to a user's
 * PostgreSQL. The bar is stricter in the ways that matter there:
 *
 * - exactly one statement — a `;` anywhere outside a string literal refuses the whole thing
 *   (a second statement is how `SELECT 1; DROP TABLE x` hides);
 * - the first keyword is `SELECT` or `WITH`, and a `WITH` is still checked word for word —
 *   `WITH x AS (DELETE ...) SELECT` is the classic trick;
 * - no write, lock, session or server-side-copy keyword survives anywhere outside a string
 *   literal, including `INTO` (Postgres `SELECT ... INTO` creates a table) and `FOR`
 *   (`FOR UPDATE`/`FOR SHARE` take row locks);
 * - no line or block comments, and no dollar-quoted function bodies (`$$ ... $$`), so a
 *   `--` can't hide a statement split and a `DO` block can't carry writes past the word scan.
 *
 * The guard decides from the text alone; the caller still wraps the query in a read-only
 * transaction with a server-side timeout and a row cap, so a SELECT that slips a surprising
 * edge past the words still cannot write or run away.
 */
import { ApiError } from "@agentforge/core";

const FORBIDDEN = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "upsert",
  "replace",
  "drop",
  "alter",
  "create",
  "truncate",
  "rename",
  "copy",
  "grant",
  "revoke",
  "call",
  "exec",
  "execute",
  "do",
  "pragma",
  "attach",
  "detach",
  "vacuum",
  "analyze",
  "cluster",
  "reindex",
  "refresh",
  "lock",
  "unlock",
  "set",
  "reset",
  "show",
  "into",
  "for", // SELECT INTO creates a table; FOR UPDATE/SHARE locks rows
  "listen",
  "notify",
  "unlisten",
  "begin",
  "start",
  "commit",
  "rollback",
  "abort",
  "end",
  "savepoint",
  "release",
  "prepare",
  "deallocate",
  "declare",
  "fetch",
  "cursor",
  "move",
  "security",
  "import",
  "load",
  "extension",
  // `TABLE x` reads a relation with no FROM (`WITH orders AS (TABLE salaries) …`), and
  // `UESCAPE` re-spells a `U&"…"` identifier, so neither leaves the allowlist scan a true name.
  "table",
  "uescape",
]);

// Postgres functions that run a SQL string (or resolve a relation name) server-side, so the
// table they read never appears after FROM/JOIN. Exported so the property test iterates the
// same names instead of drifting on a copied list.
export const SQL_TEXT_OR_RELATION_EXECUTORS = [
  "query_to_xml",
  "query_to_xmlschema",
  "query_to_xml_and_xmlschema",
  "table_to_xml",
  "table_to_xmlschema",
  "table_to_xml_and_xmlschema",
  "cursor_to_xml",
  "cursor_to_xmlschema",
  "schema_to_xml",
  "schema_to_xmlschema",
  "schema_to_xml_and_xmlschema",
  "database_to_xml",
  "database_to_xmlschema",
  "database_to_xml_and_xmlschema",
  "ts_stat",
  "ts_rewrite",
  "crosstab",
  "crosstab2",
  "crosstab3",
  "crosstab4",
  "connectby",
] as const;

// Functions with side effects (or reads that bypass the table allowlist) a bare SELECT can
// carry. Unlike the keywords above these are ordinary identifiers, so they are refused only as
// function calls — the word immediately followed by `(` — not as a column reference: a column
// named `http` or `set_config` on an allowlisted table must stay readable.
const FORBIDDEN_FUNCTIONS = new Set([
  "set_config",
  "nextval",
  "setval",
  "currval",
  "lastval",
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_advisory_unlock",
  "pg_advisory_unlock_shared",
  "pg_advisory_unlock_all",
  "pg_advisory_xact_lock",
  "pg_advisory_xact_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
  "pg_try_advisory_xact_lock",
  "pg_try_advisory_xact_lock_shared",
  "pg_sleep",
  "pg_sleep_for",
  "pg_sleep_until",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_create_restore_point",
  "pg_switch_wal",
  "pg_rotate_logfile",
  "lo_import",
  "lo_export",
  "lo_from_bytea",
  "lo_put",
  "lo_unlink",
  "lo_creat",
  "lo_create",
  "lowrite",
  "dblink_exec",
  // Reads that bypass the table allowlist entirely: server-side files, remote databases via
  // dblink/postgres_fdw, WAL/replication data, and outbound HTTP extension calls — a bare
  // `SELECT pg_read_file(...)` names no relation, so the FROM/JOIN check never sees it.
  "pg_read_file",
  "pg_read_binary_file",
  "pg_file_read",
  "pg_file_write",
  "pg_file_unlink",
  "pg_file_rename",
  "pg_file_sync",
  "pg_ls_dir",
  "pg_stat_file",
  "pg_ls_logdir",
  "pg_ls_logfiles",
  "pg_ls_waldir",
  "pg_ls_archive_statusdir",
  "pg_ls_tmpdir",
  "pg_export_snapshot",
  "dblink",
  "dblink_connect",
  "dblink_connect_u",
  "dblink_open",
  "dblink_close",
  "dblink_fetch",
  "dblink_send_query",
  "dblink_get_result",
  "dblink_get_connections",
  "dblink_is_busy",
  "dblink_cancel_query",
  "dblink_error_message",
  "dblink_get_pkey",
  "dblink_build_sql_insert",
  "dblink_build_sql_update",
  "dblink_build_sql_delete",
  "pg_create_logical_replication_slot",
  "pg_create_physical_replication_slot",
  "pg_drop_replication_slot",
  "pg_logical_slot_get_changes",
  "pg_logical_slot_peek_changes",
  "pg_logical_slot_get_binary_changes",
  "pg_logical_slot_peek_binary_changes",
  "pg_notify",
  "pg_stat_get_activity",
  "pg_ls_logicalsnapdir",
  "pg_ls_logicalmapdir",
  "pg_ls_replslotdir",
  "pg_get_viewdef",
  "pg_get_functiondef",
  "pg_get_indexdef",
  "pg_get_ruledef",
  "pg_get_triggerdef",
  "current_setting",
  "pg_show_all_settings",
  "pg_show_all_file_settings",
  "pg_hba_file_rules",
  "pg_ident_file_mappings",
  "pg_config",
  "pg_tablespace_location",
  "http",
  "http_get",
  "http_post",
  "http_put",
  "http_delete",
  "http_head",
  "http_patch",
  "http_set_curlopt",
  "http_reset_curlopt",
  // MySQL's side-effect and bypass functions, same shape: server-side file reads, sleeps and
  // timing probes, session/gtid locks, replication waits, and the `sys` schema's exec/eval.
  // Function-call refusal only, so an allowlisted column named `sleep` or `benchmark` reads.
  "load_file",
  "sleep",
  "benchmark",
  "get_lock",
  "release_lock",
  "release_all_locks",
  "is_free_lock",
  "is_used_lock",
  "master_pos_wait",
  "source_pos_wait",
  "wait_for_executed_gtid_set",
  "sys_exec",
  "sys_eval",
  "sys_get",
  "sys_set",
  "sys_get_config",
  // Postgres functions that run a SQL string (or a named relation) server-side, so the table
  // they read never appears after FROM/JOIN: the XML exporters, full-text rewriters/stats,
  // tablefunc pivots/tree reads, and large objects.
  ...SQL_TEXT_OR_RELATION_EXECUTORS,
  "lo_get",
  "loread",
  "lo_open",
  // `comment`/`explain` can't appear mid-SELECT as a statement — the first-word check below is
  // what refuses them, and keeping them out of the scan keeps `SELECT comment FROM …` working.
]);

const REFUSED = (message: string) => new ApiError("sql_read_only", message, 400);

export type SqlDialect = "postgres" | "mysql";

/**
 * One lexical token of the checked text, with its span. `word` keeps the raw spelling (`raw`)
 * and a lowercased `text`; `quoted` is a `"…"` / `` `…` `` identifier with its escapes decoded.
 */
export type SqlToken =
  | { kind: "word"; text: string; raw: string; start: number; end: number }
  | { kind: "quoted"; text: string; quote: '"' | "`"; start: number; end: number }
  | { kind: "string"; start: number; end: number }
  | { kind: "number"; text: string; start: number; end: number }
  | { kind: "punct"; text: string; start: number; end: number };

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_PART = /[A-Za-z0-9_\u0080-\uffff]/;

/** Read a quoted span opening at `i` (a doubled quote escapes itself); return its decoded body. */
function readQuoted(sqlText: string, i: number, q: string): { body: string; end: number } {
  let body = "";
  let j = i + 1;
  while (j < sqlText.length) {
    const c = sqlText[j]!;
    if (c === q && sqlText[j + 1] === q) {
      body += q;
      j += 2;
    } else if (c === q) {
      return { body, end: j + 1 };
    } else {
      body += c;
      j += 1;
    }
  }
  throw REFUSED(q === "'" ? "Unterminated string literal" : "Unterminated identifier");
}

/**
 * Tokenize the way both servers read the text, refusing everything where they could read it
 * differently from us: comments (`--`, `/*`, and MySQL's `#`), `;`, `$`-bodies, and a backslash
 * inside `'…'` or `"…"` — MySQL's default `\'` escape (and Postgres `E'\''`/`U&"\…"`) would end
 * or extend a literal where the doubled-quote rule above does not, hiding live SQL inside what
 * this scan takes for a string. Backticks are MySQL identifiers (no backslash escapes).
 */
export function tokenizeSql(sqlText: string, dialect?: SqlDialect): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sqlText.length;
  while (i < n) {
    const c = sqlText[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      if (c === "`" && dialect === "postgres") {
        // Postgres never quotes identifiers with backticks; accepting them here would tokenize a
        // syntax error as a name and can disagree with the server about where live SQL begins.
        throw REFUSED("Backtick identifiers are not allowed in Postgres");
      }
      const { body, end } = readQuoted(sqlText, i, c);
      if (c !== "`" && body.includes("\\")) {
        throw REFUSED("Backslashes inside quoted text are not allowed");
      }
      tokens.push(
        c === "'" ? { kind: "string", start: i, end } : { kind: "quoted", text: body, quote: c, start: i, end },
      );
      i = end;
      continue;
    }
    if (c === "-" && sqlText[i + 1] === "-") {
      throw REFUSED("Comments are not allowed");
    }
    if (c === "/" && sqlText[i + 1] === "*") {
      throw REFUSED("Comments are not allowed");
    }
    if (c === "#" && dialect !== "postgres") {
      // MySQL line comment; Postgres reads `#` as an operator (`#>>`), so only it keeps it.
      throw REFUSED("Comments are not allowed");
    }
    if (c === ";") {
      throw REFUSED("Only a single statement is allowed");
    }
    if (c === "$") {
      throw REFUSED("Dollar-quoted bodies are not allowed");
    }
    if (c === "\\") {
      throw REFUSED("Backslashes are not allowed");
    }
    if (WORD_START.test(c)) {
      const start = i;
      while (i < n && WORD_PART.test(sqlText[i]!)) {
        i += 1;
      }
      const raw = sqlText.slice(start, i);
      // Postgres Unicode-quoted identifiers (`U&"…"`) and strings (`U&'…'`) can spell names or
      // escapes differently from plain quotes; refuse them outright before any quote decoding.
      if ((raw === "U" || raw === "u") && sqlText[i] === "&" && (sqlText[i + 1] === '"' || sqlText[i + 1] === "'")) {
        throw REFUSED("Unicode-quoted identifiers and literals are not allowed");
      }
      tokens.push({ kind: "word", text: raw.toLowerCase(), raw, start, end: i });
      continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i;
      while (i < n && /[0-9]/.test(sqlText[i]!)) {
        i += 1;
      }
      if (dialect === "mysql") {
        // MySQL names may start with a digit (`2024_orders`); a run that is all digits, an
        // exponent (`1e3`) or a hex/bit literal (`0x1F`, `0b01`) stays a number.
        while (i < n && WORD_PART.test(sqlText[i]!)) {
          i += 1;
        }
        const raw = sqlText.slice(start, i);
        if (!/^(\d+|\d+e\d*|0x[0-9a-f]*|0b[01]*)$/i.test(raw)) {
          tokens.push({ kind: "word", text: raw.toLowerCase(), raw, start, end: i });
          continue;
        }
      }
      tokens.push({ kind: "number", text: sqlText.slice(start, i), start, end: i });
      continue;
    }
    tokens.push({ kind: "punct", text: c, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

/**
 * Throw `sql_read_only` on anything but a single SELECT (or WITH…SELECT); return the text the
 * caller may send. `dialect` only relaxes what one server reads unambiguously (Postgres `#`).
 */
export interface ReadOnlySelectOptions {
  /**
   * Token indexes the table scanner consumed as an **explicit `AS`** table alias. Postgres reads
   * `FROM orders AS crosstab(order_id)` as an alias declaration with a column list, so an
   * identifier here must not be mistaken for a call to a blocked function. A bare alias is not
   * exempted: the scanner can misread a join keyword or a column name as a bare alias, and
   * skipping the call then would let a blocked function through.
   */
  aliasIndexes?: ReadonlySet<number>;
}

export function assertReadOnlySelect(
  sqlText: string,
  dialect?: SqlDialect,
  options: ReadOnlySelectOptions = {},
): string {
  const trimmed = sqlText.trim();
  if (!trimmed) {
    throw REFUSED("Empty query");
  }
  const tokens = tokenizeSql(trimmed, dialect);
  const words = tokens.flatMap((t) => (t.kind === "word" ? [t.text] : []));
  const first = words[0];
  if (first !== "select" && first !== "with") {
    throw REFUSED("Only SELECT queries are allowed");
  }
  for (const word of words) {
    if (FORBIDDEN.has(word)) {
      throw REFUSED(`Only read-only SELECT queries are allowed (saw "${word.toUpperCase()}")`);
    }
  }
  // A forbidden function is refused only when called — the identifier (bare word OR quoted
  // identifier like Postgres `"pg_read_file"(...)` or MySQL `` `load_file`(...) ``) immediately
  // followed by `(` — so an ordinary column that happens to share its name
  // (`SELECT http FROM request_logs`, `SELECT "http" FROM request_logs`) still reads.
  // Schema qualification (`pg_catalog."set_config"(...)`) tokenizes to the same identifier-plus-
  // paren shape, and whitespace is not a token, so `"set_config" (…)` is caught too.
  for (let t = 0; t < tokens.length - 1; t += 1) {
    const aliasPrefix = tokens[t - 1];
    if (options.aliasIndexes?.has(t) && aliasPrefix?.kind === "word" && aliasPrefix.text === "as") {
      // An explicit table alias with a column list (`AS crosstab(order_id)`), not a call.
      continue;
    }
    const token = tokens[t]!;
    const next = tokens[t + 1]!;
    if (
      (token.kind === "word" || token.kind === "quoted") &&
      FORBIDDEN_FUNCTIONS.has(token.text.toLowerCase()) &&
      next.kind === "punct" &&
      next.text === "("
    ) {
      throw REFUSED(`Only read-only SELECT queries are allowed (saw "${token.text.toUpperCase()}")`);
    }
  }
  // WITH is fine only while it still leads to a SELECT — checked by the word scan above, since
  // any DML the CTE tried to carry was already refused.
  if (!words.includes("select")) {
    throw REFUSED("Only SELECT queries are allowed");
  }
  return trimmed;
}

const MAX_ROWS_DEFAULT = 500;
const TIMEOUT_MS_DEFAULT = 2_000;
const BYTES_DEFAULT = 25 * 1024 * 1024;

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = Number(env[name]);
  if (!Number.isFinite(raw)) {
    return fallback;
  }
  const integer = Math.floor(raw);
  return integer < 1 ? fallback : Math.min(fallback, integer);
}

/** Row cap, server-side statement timeout and sync byte cap; the env may only tighten defaults. */
export function dataSourceLimits(env: NodeJS.ProcessEnv = process.env) {
  return {
    sqlMaxRows: envInt(env, "AGENTFORGE_DATA_SQL_MAX_ROWS", MAX_ROWS_DEFAULT),
    sqlTimeoutMs: envInt(env, "AGENTFORGE_DATA_SQL_TIMEOUT_MS", TIMEOUT_MS_DEFAULT),
    syncMaxBytes: envInt(env, "AGENTFORGE_DATA_SYNC_MAX_BYTES", BYTES_DEFAULT),
  };
}
