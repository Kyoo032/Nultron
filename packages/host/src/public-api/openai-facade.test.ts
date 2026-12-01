import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-openai-facade-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { ApiError } from "@agentforge/core";
import { chatCompletionsHandler } from "./openai-facade";
import { createApiKey } from "./keys";
import { dispatchPublicApi } from "./routes";
import type { ServiceIdentity } from "./auth";
import type { ApiKeyRow } from "./keys";
import { resetSpendGuardState, SpendGuardError } from "../spend-guard";
import { agentService, getTenant } from "../tenant";
import type { HostRequest } from "../types";

afterEach(() => {
  resetSpendGuardState();
  delete process.env.AGENTFORGE_PUBLIC_API;
  delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function identity(agentIds: string[] = ["*"]): ServiceIdentity {
  const key: ApiKeyRow = {
    id: "key-1",
    tenant_id: "t1",
    workspace_id: null,
    name: "qa",
    key_prefix: "nk_live_00000000",
    key_hash: Buffer.alloc(32),
    last4: "0000",
    allowed_agents: JSON.stringify(agentIds),
    rate_limit_rpm: null,
    status: "active",
    expires_at: null,
    revoked_at: null,
    last_used_at: null,
    created_by: null,
    created_at: 0,
  };
  return {
    key,
    tenant: {
      tenantId: "t1",
      organizationId: "org",
      workspaceId: "ws",
      userId: "apikey-key-1",
      role: "admin",
    },
  };
}

function request(body: unknown): HostRequest {
  return { method: "POST", path: "/v1/chat/completions", headers: {}, params: {}, query: {}, body };
}

describe("chat completions facade (F5a)", () => {
  it("answers not_found for an agent the desk does not have, never a foreign-key 500", async () => {
    // Regression: the allow-list alone let an unknown agent id reach `createThread`,
    // which failed on the agents FK and surfaced a 500 `internal_error`.
    await expect(
      chatCompletionsHandler(
        request({ model: "no-such-agent", messages: [{ role: "user", content: "hi" }] }),
        identity(),
      ),
    ).rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it("still refuses an agent outside the key's allow-list before existence is checked", async () => {
    await expect(
      chatCompletionsHandler(
        request({ model: "no-such-agent", messages: [{ role: "user", content: "hi" }] }),
        identity(["other-agent"]),
      ),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
  });

  it("requires a model and a non-empty last message", async () => {
    await expect(
      chatCompletionsHandler(request({ messages: [{ role: "user", content: "hi" }] }), identity()),
    ).rejects.toBeInstanceOf(ApiError);
    // Existence is checked before the prompt parses, matching `requireAgent` on the
    // sibling routes, so an unknown agent with empty messages is still a 404.
    await expect(chatCompletionsHandler(request({ model: "a", messages: [] }), identity())).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
  });

  it("returns HTTP 429 JSON error (not truncated HTTP 200 SSE) when streaming /v1/chat/completions hits spend cap (#5 Item 10)", async () => {
    const tenant = await getTenant({});
    const created = await agentService.create(tenant, {
      name: "Facade Bot",
      systemPrompt: "Be helpful.",
      model: "gpt-5-mini",
    });
    await agentService.publish(tenant, created.agent.id, created.version.id);
    const agentId = created.agent.id;

    process.env.AGENTFORGE_PUBLIC_API = "on";
    const { key } = createApiKey({
      workspaceId: tenant.workspaceId,
      tenantId: tenant.tenantId,
      name: "facade-stream-429",
      allowedAgents: ["*"],
      createdBy: tenant.userId,
    });

    // Cap below the $0.05 reserve forces pre-stream 429 spend_quota_exceeded on first iterator step.
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.01";
    const refused = await dispatchPublicApi({
      method: "POST",
      path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key}` },
      params: {},
      query: {},
      body: {
        model: agentId,
        stream: true,
        messages: [{ role: "user", content: "Hello" }],
      },
    });
    expect(refused.type).toBe("json");
    if (refused.type === "json") {
      expect(refused.status).toBe(429);
      expect(refused.body).toMatchObject({ error: { code: "spend_quota_exceeded" } });
      expect(refused.headers?.["Retry-After"]).toBeTruthy();
    }

    // Directly calling chatCompletionsHandler rejects with SpendGuardError before returning a 200 stream.
    await expect(
      chatCompletionsHandler(
        request({ model: agentId, stream: true, messages: [{ role: "user", content: "Hello" }] }),
        {
          key: { ...identity().key, tenant_id: tenant.tenantId, workspace_id: tenant.workspaceId },
          tenant: { ...tenant, userId: "apikey-test", role: "admin" },
        },
      ),
    ).rejects.toBeInstanceOf(SpendGuardError);

    // When spend cap is cleared, streaming returns HTTP 200 SSE with assistant role + replayed deltas + [DONE].
    delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
    resetSpendGuardState();
    const ok = await dispatchPublicApi({
      method: "POST",
      path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key}` },
      params: {},
      query: {},
      body: {
        model: agentId,
        stream: true,
        messages: [{ role: "user", content: "Hello" }],
      },
    });
    expect(ok.type).toBe("stream");
    if (ok.type === "stream") {
      expect(ok.status).toBe(200);
      const chunks: string[] = [];
      for await (const chunk of ok.events) {
        chunks.push(chunk);
      }
      expect(chunks[0]).toContain('"role":"assistant"');
      expect(chunks.some((chunk) => chunk.includes('"content":'))).toBe(true);
      expect(chunks.at(-1)).toBe("data: [DONE]\n\n");
    }
  });
});
