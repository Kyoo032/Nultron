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
      const res = await dispatchPublicApi(request("/api/public/v1/agents", "GET", { authorization: `Bearer ${key}` }));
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

  it("prices embeddings from a cold pricing cache when available and falls back to cumulative unpriced cap on catalog failure", async () => {
    const { clearPricingCache } = await import("../account-usage");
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
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.08";
    saveSettings({ openaiApiKey: "sk-test-public-embed-ledger-0001" }, tenant);
    resetEmbedCircuit();
    resetSpendGuardState();
    clearPricingCache();
    sql.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").run(tenant.tenantId);

    let pricingAvailable = true;
    let pricingFetches = 0;
    let embedPromptTokens = 12;
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith("/api/pricing")) {
        pricingFetches += 1;
        if (!pricingAvailable) {
          return new Response("catalog unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: "text-embedding-3-small",
                quota_type: 0,
                model_ratio: 0.01,
                completion_ratio: 1,
                model_price: 0,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      return new Response(
        JSON.stringify({
          model: "text-embedding-3-small",
          data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
          usage: { prompt_tokens: embedPromptTokens, total_tokens: embedPromptTokens },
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

      // 1. Cold pricing cache + gateway publishes price -> accurately priced (<$0.01), does NOT inflate to $0.05.
      const pricedIngest = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/ingest", "POST", { authorization: `Bearer ${key}` }),
        body: { name: "Priced note", text: "Quarterly cashflow overview" },
      });
      expect(pricedIngest.status).toBe(201);
      expect(pricingFetches).toBe(1);

      const pricedRows = sql
        .prepare(
          "SELECT mode, unit, input_tokens, cost_usd_micros, unpriced_reason FROM tenant_usage WHERE tenant_id = ? AND mode = 'knowledge'",
        )
        .all(tenant.tenantId) as Array<{
        mode: string;
        unit: string;
        input_tokens: number;
        cost_usd_micros: number | null;
        unpriced_reason: string | null;
      }>;
      expect(pricedRows).toHaveLength(1);
      expect(pricedRows[0]).toMatchObject({
        mode: "knowledge",
        unit: "tokens",
        input_tokens: 12,
        cost_usd_micros: 1,
        unpriced_reason: null,
      });

      // Subsequent 60-token search (1.2 microdollars) rounds to nearest microdollar (1, not 2) and stays under $0.08.
      embedPromptTokens = 60;
      const pricedSearch = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/search", "GET", { authorization: `Bearer ${key}` }),
        query: { query: "cashflow" },
      });
      expect(pricedSearch.status).toBe(200);
      // Pricing catalog stayed cached across batches/requests, and 1.2 microdollars rounded to 1.
      expect(pricingFetches).toBe(1);
      const afterSearchRows = sql
        .prepare("SELECT input_tokens, cost_usd_micros FROM tenant_usage WHERE tenant_id = ? AND mode = 'knowledge'")
        .all(tenant.tenantId) as Array<{ input_tokens: number; cost_usd_micros: number | null }>;
      expect(afterSearchRows).toEqual([
        { input_tokens: 12, cost_usd_micros: 1 },
        { input_tokens: 60, cost_usd_micros: 1 },
      ]);

      // Tiered-billing (unpriced) catalog entries stay unpriced rather than being treated as free or 1 micro.
      sql.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").run(tenant.tenantId);
      clearPricingCache();
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/api/pricing")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  model_name: "text-embedding-3-small",
                  quota_type: 1,
                  model_ratio: 0,
                  completion_ratio: 1,
                  model_price: 0,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [];
        return new Response(
          JSON.stringify({
            model: "text-embedding-3-small",
            data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
            usage: { prompt_tokens: 12, total_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      const tieredSearch = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/search", "GET", { authorization: `Bearer ${key}` }),
        query: { query: "cashflow" },
      });
      expect(tieredSearch.status).toBe(200);
      const tieredRow = sql
        .prepare("SELECT cost_usd_micros, unpriced_reason FROM tenant_usage WHERE tenant_id = ? AND mode = 'knowledge'")
        .get(tenant.tenantId) as { cost_usd_micros: number | null; unpriced_reason: string | null } | undefined;
      expect(tieredRow).toEqual({ cost_usd_micros: null, unpriced_reason: "tiered_billing" });

      // 2. Cold pricing cache + catalog outage -> falls back to unpriced ($0.05) and blocks the next request.
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/api/pricing")) {
          return new Response("catalog unavailable", { status: 503 });
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [];
        return new Response(
          JSON.stringify({
            model: "text-embedding-3-small",
            data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
            usage: { prompt_tokens: 12, total_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      sql.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").run(tenant.tenantId);
      clearPricingCache();
      pricingAvailable = false;

      const unpricedIngest = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/ingest", "POST", { authorization: `Bearer ${key}` }),
        body: { name: "Unpriced note", text: "Fallback spend tracking" },
      });
      expect(unpricedIngest.status).toBe(201);
      const unpricedRow = sql
        .prepare("SELECT cost_usd_micros, unpriced_reason FROM tenant_usage WHERE tenant_id = ? AND mode = 'knowledge'")
        .get(tenant.tenantId) as { cost_usd_micros: number | null; unpriced_reason: string | null } | undefined;
      expect(unpricedRow).toEqual({ cost_usd_micros: null, unpriced_reason: "catalog_unavailable" });

      const cappedSearch = await dispatchPublicApi({
        ...request("/api/public/v1/knowledge/search", "GET", { authorization: `Bearer ${key}` }),
        query: { query: "fallback" },
      });
      expect(cappedSearch.status).toBe(429);
      if (cappedSearch.type === "json") {
        expect(cappedSearch.body).toMatchObject({ error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day" } });
      }
    } finally {
      clearPricingCache();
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

  it("rejects org-wide knowledge, files, and usage routes for agent-restricted keys with 403 (DFIND-216)", async () => {
    const tenant = await getTenant({});
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      const { key: restrictedKey } = createApiKey({
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        name: "restricted-agent-key",
        allowedAgents: ["only-this-agent"],
        createdBy: tenant.userId,
      });
      const auth = { authorization: `Bearer ${restrictedKey}` };
      const orgWideCalls: Array<{ label: string; req: HostRequest }> = [
        {
          label: "POST /api/public/v1/knowledge/ingest",
          req: { ...request("/api/public/v1/knowledge/ingest", "POST", auth), body: { name: "Doc", text: "Body" } },
        },
        {
          label: "GET /api/public/v1/knowledge/search",
          req: { ...request("/api/public/v1/knowledge/search", "GET", auth), query: { query: "secret" } },
        },
        {
          label: "POST /api/public/v1/files",
          req: {
            ...request("/api/public/v1/files", "POST", auth),
            body: { name: "a.png", type: "image/png", data: Buffer.from("png").toString("base64") },
          },
        },
        {
          label: "GET /api/public/v1/files/:id",
          req: request("/api/public/v1/files/media-1", "GET", auth),
        },
        {
          label: "GET /api/public/v1/usage",
          req: request("/api/public/v1/usage", "GET", auth),
        },
      ];

      for (const { label, req } of orgWideCalls) {
        const res = await dispatchPublicApi(req);
        expect(res.status, label).toBe(403);
        if (res.type === "json") {
          expect(res.body, label).toMatchObject({ error: { code: "forbidden" } });
        }
      }

      // Every route registered as org-wide must refuse an agent-restricted key at dispatch.
      for (const route of publicRouteRegistrations().filter((r) => r.scope === "org-wide")) {
        const resolvedPath = route.path.replace(/:([A-Za-z]+)/g, "probe-id");
        const res = await dispatchPublicApi(request(resolvedPath, route.method, auth));
        expect(res.status, `${route.method} ${route.path}`).toBe(403);
      }
    } finally {
      if (saved === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });

  it("enforces allowed_agents on GET /api/public/v1/threads and filters out disallowed agents (DFIND-216)", async () => {
    const { agentService } = await import("../tenant");
    const { createThread } = await import("../threads");
    const tenant = await getTenant({});
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      const allowedAgent = await agentService.create(tenant, {
        name: "Allowed Bot 216",
        systemPrompt: "Be helpful.",
        model: "gpt-5-mini",
      });
      const hiddenAgent = await agentService.create(tenant, {
        name: "Hidden Bot 216",
        systemPrompt: "Be helpful.",
        model: "gpt-5-mini",
      });
      const { key: restrictedKey, apiKey } = createApiKey({
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        name: "threads-restricted-key",
        allowedAgents: [allowedAgent.agent.id],
        createdBy: tenant.userId,
      });
      const serviceTenant = { ...tenant, userId: `apikey-${apiKey.id}` };
      const allowedThread = await createThread(serviceTenant, allowedAgent.agent.id, "Allowed thread");
      const hiddenThread = await createThread(serviceTenant, hiddenAgent.agent.id, "Hidden thread");
      const auth = { authorization: `Bearer ${restrictedKey}` };

      const forbiddenFilter = await dispatchPublicApi({
        ...request("/api/public/v1/threads", "GET", auth),
        query: { agentId: hiddenAgent.agent.id },
      });
      expect(forbiddenFilter.status).toBe(403);

      const listRes = await dispatchPublicApi(request("/api/public/v1/threads", "GET", auth));
      expect(listRes.status).toBe(200);
      if (listRes.type === "json") {
        const threads = (listRes.body as { threads: Array<{ id: string; agentId: string }> }).threads;
        expect(threads.some((t) => t.id === allowedThread.id)).toBe(true);
        expect(threads.some((t) => t.id === hiddenThread.id)).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });

  it("does not let 45 newer disallowed threads crowd out an older permitted thread (DFIND-216)", async () => {
    const { agentService } = await import("../tenant");
    const { createThread } = await import("../threads");
    const tenant = await getTenant({});
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      const allowedAgent = await agentService.create(tenant, {
        name: "Allowed Crowded Bot 216",
        systemPrompt: "Be helpful.",
        model: "gpt-5-mini",
      });
      const hiddenAgent = await agentService.create(tenant, {
        name: "Hidden Crowded Bot 216",
        systemPrompt: "Be helpful.",
        model: "gpt-5-mini",
      });
      const { key: restrictedKey, apiKey } = createApiKey({
        workspaceId: tenant.workspaceId,
        tenantId: tenant.tenantId,
        name: "threads-crowded-restricted-key",
        allowedAgents: [allowedAgent.agent.id],
        createdBy: tenant.userId,
      });
      const serviceTenant = { ...tenant, userId: `apikey-${apiKey.id}` };
      const base = Date.now() - 100_000;
      const allowedThread = await createThread(serviceTenant, allowedAgent.agent.id, "Older allowed thread");
      sql.prepare("UPDATE threads SET created_at = ? WHERE id = ?").run(base, allowedThread.id);
      const hiddenIds: string[] = [];
      for (let index = 0; index < 45; index += 1) {
        const hidden = await createThread(serviceTenant, hiddenAgent.agent.id, `Newer hidden thread ${index}`);
        sql.prepare("UPDATE threads SET created_at = ? WHERE id = ?").run(base + index + 1, hidden.id);
        hiddenIds.push(hidden.id);
      }

      const listRes = await dispatchPublicApi(
        request("/api/public/v1/threads", "GET", { authorization: `Bearer ${restrictedKey}` }),
      );
      expect(listRes.status).toBe(200);
      if (listRes.type === "json") {
        const threads = (listRes.body as { threads: Array<{ id: string; agentId: string }> }).threads;
        expect(threads.map((thread) => thread.id)).toEqual([allowedThread.id]);
        expect(threads.every((thread) => thread.agentId === allowedAgent.agent.id)).toBe(true);
        expect(hiddenIds.some((id) => threads.some((thread) => thread.id === id))).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });
});
