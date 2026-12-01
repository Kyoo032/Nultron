import { describe, expect, it } from "vitest";
import { ApiError } from "@agentforge/core";
import { capPostgresQueryText, runPostgresSelect, type PgQueryClient } from "./postgres";
import type { DataSourceRow } from "./store";

const DUMMY_ROW: DataSourceRow = {
  id: "ds-pg-1",
  tenant_id: "t-pg",
  organization_id: "org-pg",
  workspace_id: "ws-pg",
  kind: "postgres",
  name: "Analytics PG",
  config_sealed: "{}",
  secret_sealed: "{}",
  secret_last4: "1234",
  status: "active",
  table_allowlist_sealed: null,
  last_sync_at: null,
  last_sync_result: null,
  created_by: null,
  created_at: 1,
  updated_at: 1,
};

describe("capPostgresQueryText", () => {
  it("wraps plain SELECT queries with a server-side LIMIT maxRows + 1", () => {
    expect(capPostgresQueryText("SELECT id, total FROM orders", 500)).toBe(
      "SELECT * FROM (SELECT id, total FROM orders) AS _af_lim LIMIT 501",
    );
  });

  it("strips trailing semicolons cleanly without allowing multi-statements", () => {
    expect(capPostgresQueryText("SELECT * FROM orders;", 100)).toBe(
      "SELECT * FROM (SELECT * FROM orders) AS _af_lim LIMIT 101",
    );
    expect(capPostgresQueryText("SELECT * FROM orders;   ", 10)).toBe(
      "SELECT * FROM (SELECT * FROM orders) AS _af_lim LIMIT 11",
    );
    expect(capPostgresQueryText("SELECT id FROM orders WHERE note = 'a;b';", 25)).toBe(
      "SELECT * FROM (SELECT id FROM orders WHERE note = 'a;b') AS _af_lim LIMIT 26",
    );
    expect(() => capPostgresQueryText("SELECT 1; SELECT 2;", 10)).toThrow(ApiError);
    expect(() => capPostgresQueryText("   ;  ", 10)).toThrow(ApiError);
  });

  it("preserves ORDER BY, inner LIMIT/OFFSET, FETCH FIRST, and CTEs (WITH ...)", () => {
    expect(capPostgresQueryText("SELECT id, total FROM orders ORDER BY total DESC", 50)).toBe(
      "SELECT * FROM (SELECT id, total FROM orders ORDER BY total DESC) AS _af_lim LIMIT 51",
    );
    expect(capPostgresQueryText("SELECT id FROM orders ORDER BY id LIMIT 10", 50)).toBe(
      "SELECT * FROM (SELECT id FROM orders ORDER BY id LIMIT 10) AS _af_lim LIMIT 51",
    );
    expect(capPostgresQueryText("SELECT id FROM orders ORDER BY id LIMIT 10000 OFFSET 20", 50)).toBe(
      "SELECT * FROM (SELECT id FROM orders ORDER BY id LIMIT 10000 OFFSET 20) AS _af_lim LIMIT 51",
    );
    expect(
      capPostgresQueryText(
        "WITH recent AS (SELECT id, total FROM orders ORDER BY created_at DESC LIMIT 1000) SELECT * FROM recent;",
        200,
      ),
    ).toBe(
      "SELECT * FROM (WITH recent AS (SELECT id, total FROM orders ORDER BY created_at DESC LIMIT 1000) SELECT * FROM recent) AS _af_lim LIMIT 201",
    );
  });
});

describe("runPostgresSelect", () => {
  it("sends the server-capped query inside BEGIN READ ONLY and flags truncation on maxRows + 1 rows", async () => {
    const seen: Array<string | { text: string; rowMode: "array" }> = [];
    let ended = false;
    const fakeClient: PgQueryClient = {
      async query(q) {
        seen.push(q);
        if (typeof q !== "string") {
          return {
            fields: [{ name: "id" }],
            rows: [[1], [2], [3]],
          };
        }
        return { fields: [], rows: [] };
      },
      async end() {
        ended = true;
      },
    };

    const result = await runPostgresSelect(
      DUMMY_ROW,
      "SELECT id FROM orders ORDER BY id",
      { sqlMaxRows: 2, sqlTimeoutMs: 1500 },
      async () => fakeClient,
    );

    expect(seen).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL statement_timeout = 1500",
      { text: "SELECT * FROM (SELECT id FROM orders ORDER BY id) AS _af_lim LIMIT 3", rowMode: "array" },
      "ROLLBACK",
    ]);
    expect(ended).toBe(true);
    expect(result).toEqual({
      columns: ["id"],
      rows: [[1], [2]],
      rowCount: 2,
      truncated: true,
    });
  });

  it("reports truncated: false when Postgres returns at most sqlMaxRows rows", async () => {
    const fakeClient: PgQueryClient = {
      async query(q) {
        if (typeof q !== "string") {
          return { fields: [{ name: "id" }], rows: [[1], [2]] };
        }
        return { fields: [], rows: [] };
      },
      async end() {},
    };

    const result = await runPostgresSelect(
      DUMMY_ROW,
      "SELECT id FROM orders LIMIT 2",
      { sqlMaxRows: 2, sqlTimeoutMs: 2000 },
      async () => fakeClient,
    );

    expect(result).toEqual({
      columns: ["id"],
      rows: [[1], [2]],
      rowCount: 2,
      truncated: false,
    });
  });
});
