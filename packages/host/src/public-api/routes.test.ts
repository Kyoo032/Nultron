import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-public-routes-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { sql } from "@agentforge/db";
import "../audit/install";
import { createApiKey } from "./keys";
import { dispatchPublicApi, publicRouteRegistrations } from "./routes";
import { listAuditEvents } from "../audit/store";
import { getTenant } from "../tenant";
import type { HostRequest } from "../types";

afterAll(() => {
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function request(path: string, method = "GET", headers: Record<string, string> = {}): HostRequest {
  return { method, path, headers, params: {}, query: {}, body: undefined };
}

describe("public route table (F5a)", () => {
  it("every row is bearer-keyed: an anonymous call is a 401, never a handler run", async () => {
    const env = { ...process.env, AGENTFORGE_PUBLIC_API: "on" };
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      for (const route of publicRouteRegistrations()) {
        const path = route.path.replace(/:([A-Za-z]+)/g, "x");
        const result = await dispatchPublicApi(request(path, route.method));
        expect(result.type).toBe("json");
        // Every public row — including the OpenAPI doc — is behind the key. The doc
        // describes only authenticated endpoints, so it needs no anonymous carve-out.
        expect(result.status, `${route.method} ${route.path}`).toBe(401);
        const body = (result as { body: { error: { code: string } } }).body;
        expect(body.error.code).toBe("invalid_api_key");
      }
      void env;
    } finally {
      if (saved === undefined) {
        delete process.env.AGENTFORGE_PUBLIC_API;
      } else {
        process.env.AGENTFORGE_PUBLIC_API = saved;
      }
    }
  });

  it("disabled flag answers 404 for everything, even the doc", async () => {
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    delete process.env.AGENTFORGE_PUBLIC_API;
    try {
      const result = await dispatchPublicApi(request("/api/public/v1/openapi.json"));
      expect(result.status).toBe(404);
      expect((await dispatchPublicApi(request("/api/public/v1/agents"))).status).toBe(404);
    } finally {
      if (saved !== undefined) process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });

  it("non-public paths get a 404 under the public dispatcher", async () => {
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      expect((await dispatchPublicApi(request("/api/v1/settings"))).status).toBe(404);
    } finally {
      if (saved === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });

  it("stamps orgId on api_key.request audit events so Audit UI queries return them (#6 Item 4)", async () => {
    const tenant = await getTenant({});
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      const { key, apiKey } = createApiKey({
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        name: "audit-org-check",
        allowedAgents: ["*"],
        createdBy: tenant.userId,
      });
      const res = await dispatchPublicApi(
        request("/api/public/v1/agents", "GET", { authorization: `Bearer ${key}` }),
      );
      expect(res.status).toBe(200);
      const events = listAuditEvents(sql, {
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        event: "api_key.request",
      });
      expect(events.some((ev) => ev.actor_id === apiKey.id && ev.org_id === tenant.organizationId)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });

  it("enforces desk spend cap on public knowledge search and ingest routes", async () => {
    const { SPEND_QUOTA_EXCEEDED_CODE, resetSpendGuardState } = await import("../spend-guard");
    const tenant = await getTenant({});
    const savedPublic = process.env.AGENTFORGE_PUBLIC_API;
    const savedCap = process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.01";
    resetSpendGuardState();
    try {
      const { key } = createApiKey({
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        name: "spend-cap-check",
        allowedAgents: ["*"],
        createdBy: tenant.userId,
      });
      const searchRes = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/search", "GET", { authorization: `Bearer ${key}` }),
        query: { query: "budget" },
      });
      expect(searchRes.status).toBe(429);
      if (searchRes.type === "json") {
        expect(searchRes.body).toMatchObject({ error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day" } });
      }
      const ingestRes = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/ingest", "POST", { authorization: `Bearer ${key}` }),
        body: { name: "Budget", text: "Quarterly figures" },
      });
      expect(ingestRes.status).toBe(429);
      if (ingestRes.type === "json") {
        expect(ingestRes.body).toMatchObject({ error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day" } });
      }
    } finally {
      if (savedPublic === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = savedPublic;
      if (savedCap === undefined) delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
      else process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = savedCap;
      resetSpendGuardState();
    }
  });

  it("records completed live embeddings in tenant_usage so cumulative spend caps block subsequent public knowledge requests", async () => {
    const { SPEND_QUOTA_EXCEEDED_CODE, resetSpendGuardState } = await import("../spend-guard");
    const { resetEmbedCircuit } = await import("../knowledge-embed");
    const { saveSettings } = await import("../settings-store");
    const tenant = await getTenant({});
    const savedPublic = process.env.AGENTFORGE_PUBLIC_API;
    const savedCap = process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
    const savedRuntime = process.env.AGENTFORGE_RUNTIME;
    const originalFetch = globalThis.fetch;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    process.env.AGENTFORGE_RUNTIME = "ai";
    // $0.08 allows one unpriced embedding call ($0.05 conservative reserve) and must block the second.
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.08";
    saveSettings({ openaiApiKey: "sk-test-public-embed-ledger-0001" }, tenant);
    resetEmbedCircuit();
    resetSpendGuardState();
    sql.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").run(tenant.tenantId);

    globalThis.fetch = (async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      return new Response(
        JSON.stringify({
          data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
          usage: { prompt_tokens: 12, total_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const { key } = createApiKey({
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        name: "cumulative-embed-spend",
        allowedAgents: ["*"],
        createdBy: tenant.userId,
      });
      const first = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/ingest", "POST", { authorization: `Bearer ${key}` }),
        body: { name: "Ledger note", text: "Quarterly cashflow overview" },
      });
      expect(first.status).toBe(201);

      const recorded = sql
        .prepare("SELECT mode, unit, input_tokens FROM tenant_usage WHERE tenant_id = ? AND mode = 'knowledge'")
        .all(tenant.tenantId) as Array<{ mode: string; unit: string; input_tokens: number }>;
      expect(recorded.length).toBeGreaterThanOrEqual(1);
      expect(recorded[0]).toMatchObject({ mode: "knowledge", unit: "tokens", input_tokens: 12 });

      // The recorded embedding spend now pushes the next search over the $0.08 daily cap.
      const second = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/search", "GET", { authorization: `Bearer ${key}` }),
        query: { query: "cashflow" },
      });
      expect(second.status).toBe(429);
      if (second.type === "json") {
        expect(second.body).toMatchObject({ error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day" } });
      }
    } finally {
      globalThis.fetch = originalFetch;
      resetEmbedCircuit();
      sql.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").run(tenant.tenantId);
      if (savedPublic === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = savedPublic;
      if (savedCap === undefined) delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
      else process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = savedCap;
      if (savedRuntime === undefined) delete process.env.AGENTFORGE_RUNTIME;
      else process.env.AGENTFORGE_RUNTIME = savedRuntime;
      resetSpendGuardState();
    }
  });
});
