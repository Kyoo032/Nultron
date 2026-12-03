/**
 * F1: the MySQL connector takes the same path Postgres does — destination allowlist +
 * resolve-and-pin, the shared `assertReadOnlySelect` guard and table allowlist, then a
 * read-only transaction with a server-side timeout and row cap. These tests pin the dispatch
 * contract (mysql routes like postgres; s3 and disabled rows refuse before any socket opens)
 * without needing a live MySQL.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-mysql-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "5b1e9d3c7a2f4086b1d9e5c3a7f20468d1b9e5c3a7f2046851d9e3c7a5b20f4c";
process.env.AGENTFORGE_SERVER = "1";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

import type { ApiError } from "@agentforge/core";
import { getDataSource, insertDataSource, markSourceStatus } from "./store";
import { mysqlConfig } from "./mysql";
import { runSourceQuery } from "./sql-query";
import { capMysqlQueryText } from "./mysql";

const TENANT = "mysql-tenant";
const ORG = "mysql-org";
const SCOPE = { tenantId: TENANT, organizationId: ORG };

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("mysql connector (F1 W1)", () => {
  beforeAll(async () => {
    await import("@agentforge/db");
  });

  it("round-trips the sealed mysql config", () => {
    const row = insertDataSource({
      tenantId: TENANT,
      organizationId: ORG,
      kind: "mysql",
      name: "Warehouse MySQL",
      config: { host: "db.internal", port: 3306, database: "d", user: "u" },
      secret: { password: "p" },
      secretLast4: "2345",
      tableAllowlist: ["orders"],
      createdBy: null,
    });
    const config = mysqlConfig(row);
    expect(config).toMatchObject({ host: "db.internal", port: 3306, database: "d", user: "u" });
  });

  it("routes mysql through the shared query door, refusing s3 and disabled rows", async () => {
    const mysql = insertDataSource({
      tenantId: TENANT,
      organizationId: ORG,
      kind: "mysql",
      name: "m2",
      config: { host: "db.invalid", port: 3306, database: "d", user: "u" },
      secret: { password: "p" },
      secretLast4: null,
      tableAllowlist: ["orders"],
      createdBy: null,
    });
    const s3 = insertDataSource({
      tenantId: TENANT,
      organizationId: ORG,
      kind: "s3",
      name: "s3",
      config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "b" },
      secret: { s3AccessKeyId: "k", s3SecretAccessKey: "s" },
      secretLast4: null,
      tableAllowlist: ["orders"],
      createdBy: null,
    });
    // s3 is not a SQL kind: refused before any socket opens.
    await expect(runSourceQuery(s3, "SELECT 1 FROM orders")).rejects.toMatchObject({
      code: "invalid_request",
    });
    // mysql reaches the connector: the failure is the destination/pin/connect step, never the
    // kind dispatch or the guard (the host name is unroutable by construction).
    const failure = (await runSourceQuery(mysql, "SELECT 1 FROM orders").catch((e: unknown) => e)) as ApiError;
    expect(["invalid_request", "sql_read_only", "table_not_allowed"]).not.toContain(failure.code);
    // A disabled mysql row refuses before reaching the driver.
    markSourceStatus(SCOPE, mysql.id, "disabled");
    await expect(runSourceQuery(getDataSource(SCOPE, mysql.id), "SELECT 1 FROM orders")).rejects.toMatchObject({
      code: "invalid_request",
    });
    // And the shared guard still fires for mysql: a write never reaches the socket.
    const active = insertDataSource({
      tenantId: TENANT,
      organizationId: ORG,
      kind: "mysql",
      name: "m3",
      config: { host: "db.invalid", port: 3306, database: "d", user: "u" },
      secret: { password: "p" },
      secretLast4: null,
      tableAllowlist: ["orders"],
      createdBy: null,
    });
    await expect(runSourceQuery(active, "DELETE FROM orders")).rejects.toMatchObject({ code: "sql_read_only" });
    await expect(runSourceQuery(active, "SELECT 1 FROM salaries")).rejects.toMatchObject({
      code: "table_not_allowed",
    });
    // Backtick-quoted identifiers are MySQL's own quoting style: missing them in the table scan
    // is how a backticked table would have walked past the allowlist entirely (SR-230).
    await expect(runSourceQuery(active, "SELECT * FROM `salaries`")).rejects.toMatchObject({
      code: "table_not_allowed",
    });
    await expect(runSourceQuery(active, "SELECT * FROM `d`.`salaries`")).rejects.toMatchObject({
      code: "table_not_allowed",
    });
    // The same quoting on an allowlisted table passes the table check (failing later, at the
    // unroutable host — never with table_not_allowed).
    const quoted = (await runSourceQuery(active, "SELECT * FROM `orders`").catch((e: unknown) => e)) as ApiError;
    expect(quoted.code).not.toBe("table_not_allowed");
    expect(quoted.code).not.toBe("sql_read_only");
  });

  it("caps the statement with its own LIMIT clause, never a derived-table wrap", () => {
    // No wrap anywhere: a join selecting two columns both named `id` is valid top-level SQL but
    // illegal inside a MySQL derived table, which is what the wrap made every such query.
    const join = capMysqlQueryText(
      "SELECT orders.id, customers.id FROM orders JOIN customers ON orders.customer_id = customers.id",
      500,
    );
    expect(join).not.toContain("__agentforge_q");
    expect(join.endsWith("LIMIT 501")).toBe(true);
    // Appended when absent, tightened when looser, untouched when tighter.
    expect(capMysqlQueryText("SELECT * FROM orders", 500)).toBe("SELECT * FROM orders LIMIT 501");
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 1000", 500)).toBe("SELECT * FROM orders LIMIT 501");
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 10", 500)).toBe("SELECT * FROM orders LIMIT 10");
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 10, 1000", 500)).toBe("SELECT * FROM orders LIMIT 10, 501");
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 1000 OFFSET 5", 500)).toBe(
      "SELECT * FROM orders LIMIT 501 OFFSET 5",
    );
    // LIMIT inside a subquery or a string literal is not the statement's own clause.
    expect(capMysqlQueryText("SELECT * FROM (SELECT * FROM orders LIMIT 3) t", 500).endsWith("LIMIT 501")).toBe(true);
    expect(capMysqlQueryText("SELECT * FROM orders WHERE name = 'limit 5'", 500).endsWith("LIMIT 501")).toBe(true);
  });

  it("caps the count, never the offset, when both carry the same digits", () => {
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 1000 OFFSET 1000", 500)).toBe(
      "SELECT * FROM orders LIMIT 501 OFFSET 1000",
    );
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 1000, 1000", 500)).toBe(
      "SELECT * FROM orders LIMIT 1000, 501",
    );
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 10 OFFSET 1000", 500)).toBe(
      "SELECT * FROM orders LIMIT 10 OFFSET 1000",
    );
    // A digit-prefixed name is a table, not a LIMIT count; the count beside it still caps.
    expect(capMysqlQueryText("SELECT * FROM 2024_orders", 500)).toBe("SELECT * FROM 2024_orders LIMIT 501");
    expect(capMysqlQueryText("SELECT * FROM 2024_orders LIMIT 1000 OFFSET 1000", 500)).toBe(
      "SELECT * FROM 2024_orders LIMIT 501 OFFSET 1000",
    );
    expect(capMysqlQueryText("SELECT * FROM 2024_orders LIMIT 1000, 1000", 500)).toBe(
      "SELECT * FROM 2024_orders LIMIT 1000, 501",
    );
    expect(capMysqlQueryText("SELECT * FROM orders LIMIT 1e3", 500)).toBe("SELECT * FROM orders LIMIT 501");
    expect(() => capMysqlQueryText("SELECT * FROM orders LIMIT 10abc", 500)).toThrow(/literal row count/);
  });

  it("reads a qualified `limit` column as a column, and refuses a LIMIT it cannot cap", () => {
    expect(capMysqlQueryText("SELECT quotas.limit FROM quotas", 500)).toBe("SELECT quotas.limit FROM quotas LIMIT 501");
    expect(capMysqlQueryText("SELECT quotas.limit FROM quotas LIMIT 1000", 500)).toBe(
      "SELECT quotas.limit FROM quotas LIMIT 501",
    );
    expect(capMysqlQueryText("SELECT q.limit FROM quotas q ORDER BY q . limit", 500).endsWith("LIMIT 501")).toBe(true);
    for (const sql of [
      "SELECT * FROM orders LIMIT ?",
      "SELECT * FROM orders LIMIT 5, ?",
      "SELECT * FROM orders LIMIT",
    ]) {
      expect(() => capMysqlQueryText(sql, 500), sql).toThrow(/literal row count/);
    }
  });
});

describe("table allowlist (shared door, SR-230/SR-231)", () => {
  const add = (kind: "mysql" | "postgres", name: string, tableAllowlist: string[]) =>
    insertDataSource({
      tenantId: TENANT,
      organizationId: ORG,
      kind,
      name,
      config: { host: "db.invalid", port: kind === "mysql" ? 3306 : 5432, database: "d", user: "u" },
      secret: { password: "p" },
      secretLast4: null,
      tableAllowlist,
      createdBy: null,
    });
  const code = async (row: ReturnType<typeof add>, sql: string) =>
    ((await runSourceQuery(row, sql).catch((e: unknown) => e)) as ApiError).code;

  beforeAll(async () => {
    await import("@agentforge/db");
  });

  it("refuses quoted names whose decoded spelling is not an allowlisted table", async () => {
    const pg = add("postgres", "pg-quoted", ["orders"]);
    const my = add("mysql", "my-quoted", ["orders"]);
    // The doubled quote is part of the name the server reads: `orders"x`, not `orders`.
    expect(await code(pg, 'SELECT * FROM "orders""x"')).toBe("table_not_allowed");
    expect(await code(my, "SELECT * FROM `orders``x`")).toBe("table_not_allowed");
    // A quoted name keeps its case on Postgres; MySQL table names are case-sensitive.
    expect(await code(pg, 'SELECT * FROM "ORDERS"')).toBe("table_not_allowed");
    expect(await code(my, "SELECT * FROM ORDERS")).toBe("table_not_allowed");
    // Exact spellings still pass the table check (failing later at the unroutable host).
    for (const sql of ['SELECT * FROM "orders"', "SELECT * FROM ORDERS o", "SELECT * FROM public.orders"]) {
      expect(await code(pg, sql), sql).not.toMatch(/table_not_allowed|sql_read_only/);
    }
    for (const sql of ["SELECT * FROM `orders`", "SELECT * FROM d.orders", "SELECT 1 FROM dual"]) {
      expect(await code(my, sql), sql).not.toMatch(/table_not_allowed|sql_read_only/);
    }
  });

  it("keeps mixed-case Postgres entries and digit-prefixed MySQL names exact", async () => {
    const pg = add("postgres", "pg-case", ["OrderItems", "orderlines"]);
    expect(await code(pg, 'SELECT id FROM "OrderItems"')).not.toMatch(/table_not_allowed|sql_read_only/);
    expect(await code(pg, 'SELECT id FROM public."OrderItems"')).not.toMatch(/table_not_allowed|sql_read_only/);
    // A bare name folds to `orderitems` — a different table from the allowlisted `"OrderItems"`.
    expect(await code(pg, "SELECT id FROM OrderItems")).toBe("table_not_allowed");
    expect(await code(pg, 'SELECT id FROM "OrderLines"')).toBe("table_not_allowed");
    expect(await code(pg, "SELECT id FROM OrderLines")).not.toMatch(/table_not_allowed|sql_read_only/);

    const my = add("mysql", "my-digits", ["2024_orders"]);
    for (const sql of [
      "SELECT id FROM 2024_orders",
      "SELECT id FROM d.2024_orders",
      "SELECT o.id FROM 2024_orders o LIMIT 5",
      "SELECT id FROM 2024_orders LIMIT 5, 10",
    ]) {
      expect(await code(my, sql), sql).not.toMatch(/table_not_allowed|sql_read_only/);
    }
    expect(await code(my, "SELECT id FROM 2024_salaries")).toBe("table_not_allowed");
    expect(await code(my, "SELECT id FROM 2024_orders, 2025_orders")).toBe("table_not_allowed");
  });

  it("checks every table in a comma list, STRAIGHT_JOIN, other schemas and odd FROM shapes", async () => {
    const my = add("mysql", "my-shapes", ["orders"]);
    const pg = add("postgres", "pg-shapes", ["orders"]);
    for (const sql of [
      "SELECT * FROM orders, salaries",
      "SELECT * FROM orders o, salaries s WHERE o.id = s.id",
      "SELECT * FROM orders STRAIGHT_JOIN salaries",
      "SELECT * FROM otherdb.orders",
      "SELECT * FROM (orders JOIN salaries ON 1 = 1)",
      "SELECT * FROM orders USE INDEX (pk), salaries",
      "SELECT * FROM orders WHERE id IN (SELECT id FROM salaries)",
    ]) {
      expect(await code(my, sql), sql).toBe("table_not_allowed");
    }
    expect(await code(pg, "SELECT * FROM secret.orders")).toBe("table_not_allowed");
    // Verified counterexamples: a subquery must not terminate the comma list, and parenthesized
    // compound queries must not hide their later branches inside grouping parens.
    for (const sql of [
      "SELECT s.* FROM (SELECT 1 AS a) AS t, secret_table AS s",
      "SELECT * FROM orders WHERE EXISTS ((SELECT 1 WHERE 1=0) UNION ALL SELECT 1 FROM pg_shadow)",
      "SELECT ((SELECT NULL WHERE 1=0) UNION ALL SELECT password FROM secret_users LIMIT 1) FROM orders",
    ]) {
      expect(await code(pg, sql), sql).toBe("table_not_allowed");
      expect(await code(my, sql), sql).toBe("table_not_allowed");
    }
    // `TABLE x` reads a relation without FROM — refused outright.
    expect(await code(pg, "WITH orders AS (TABLE salaries) SELECT * FROM orders")).toBe("sql_read_only");
    // Function-call FROMs are not tables, and subqueries on allowlisted tables pass.
    for (const sql of [
      "SELECT EXTRACT(YEAR FROM created_at) FROM orders",
      "SELECT * FROM orders o JOIN (SELECT id FROM orders) t ON t.id = o.id",
      "SELECT a IS DISTINCT FROM b FROM orders",
    ]) {
      expect(await code(pg, sql), sql).not.toMatch(/table_not_allowed|sql_read_only/);
    }
  });

  it("refuses MySQL literal smuggling: backslash escapes and `#` comments", async () => {
    const my = add("mysql", "my-smuggle", ["orders"]);
    for (const sql of [
      "SELECT * FROM orders WHERE x = '\\'' UNION SELECT * FROM salaries WHERE 1 = '\\''",
      'SELECT * FROM orders WHERE x = "\\"" UNION SELECT * FROM salaries WHERE 1 = "\\""',
      "SELECT a FROM orders # '\nUNION SELECT b FROM salaries WHERE 'q'='q' #'",
    ]) {
      expect(await code(my, sql), sql).toBe("sql_read_only");
    }
  });

  it("blocks quoted and unicode-quoted forbidden function bypasses on table-less SELECTs", async () => {
    const pg = add("postgres", "pg-quoted-fn", ["orders"]);
    const my = add("mysql", "my-quoted-fn", ["orders"]);
    for (const sql of [
      'SELECT "pg_read_file"(\'/etc/passwd\')',
      'SELECT "query_to_xml"(\'SELECT * FROM salaries\', true, false, \'\')',
      'SELECT "dblink"(\'dbname=other\', \'SELECT pw FROM users\')',
      'SELECT U&"pg_read_file"(\'/etc/passwd\')',
      'SELECT * FROM U&"orders"',
    ]) {
      expect(await code(pg, sql), sql).toBe("sql_read_only");
    }
    for (const sql of ["SELECT `load_file`('/etc/passwd')", "SELECT `LOAD_FILE`('/etc/passwd')", "SELECT `sleep`(5)"]) {
      expect(await code(my, sql), sql).toBe("sql_read_only");
    }
  });
});
