import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FULL_CHAT_TOOLS, type TenantContext, type UnifiedAgentView } from "@agentforge/core";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-unified-agents-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "a".repeat(64);
delete process.env.AGENTFORGE_SERVER;
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

let tenant: TenantContext;
let sql: typeof import("@agentforge/db").sql;

function as(role: TenantContext["role"], userId: string): TenantContext {
  return { ...tenant, role, userId };
}

function setStoredTemplateHash(agentId: string, hash: string): void {
  const row = sql.prepare("SELECT current_version_id FROM agents WHERE id = ?").get(agentId) as {
    current_version_id: string;
  };
  const version = sql.prepare("SELECT config FROM agent_versions WHERE id = ?").get(row.current_version_id) as {
    config: string;
  };
  const config = { ...JSON.parse(version.config), templateHash: hash };
  sql.prepare("UPDATE agent_versions SET config = ? WHERE id = ?").run(JSON.stringify(config), row.current_version_id);
}

async function expectApiError(work: () => Promise<unknown>, code: string, status: number): Promise<void> {
  await expect(work()).rejects.toMatchObject({ code, status });
}

beforeAll(async () => {
  const { getTenant } = await import("./tenant");
  tenant = await getTenant();
  ({ sql } = await import("@agentforge/db"));
});

afterAll(async () => {
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("unified agents", () => {
  it("lists the default first with the template catalog and full-chat tool ceiling", async () => {
    const { listUnifiedAgents } = await import("./unified-agents");
    const listed = await listUnifiedAgents(tenant);
    expect(listed.agents[0]?.slug).toBe("quick-chat");
    expect(listed.agents[0]?.isDefault).toBe(true);
    expect(listed.agents[0]?.canEdit).toBe(false);
    expect(listed.templates.length).toBeGreaterThanOrEqual(13);
    expect(listed.toolCeiling).toEqual(FULL_CHAT_TOOLS);
    expect(listed.templates.some((template) => template.id === "research")).toBe(true);
  });

  it("creates from a template, edits safely, resets, acknowledges updates, and tombstones without losing threads", async () => {
    const service = await import("./unified-agents");
    const created = await service.createUnifiedAgent(tenant, { templateId: "research" });
    expect(created.templateId).toBe("research");
    expect(created.edited).toBe(false);
    expect(created.requiredTools).toEqual(created.worker ? [created.worker] : []);
    expect(created.toolKeys.every((key) => FULL_CHAT_TOOLS.includes(key))).toBe(true);

    const edited = await service.patchUnifiedAgent(tenant, created.id, {
      name: "Research Desk",
      role: "Checks markets carefully",
      prompt: "You are a careful market researcher. Use sources and state uncertainty.",
      tier: "daily",
      toolKeys: ["web_search", "not_a_tool", created.worker ?? "web_search"] as string[],
    });
    expect(edited.name).toBe("Research Desk");
    expect(edited.edited).toBe(true);
    expect(edited.prompt).toContain("careful market researcher");
    expect(edited.toolKeys).not.toContain("not_a_tool");
    if (created.worker) {
      expect(edited.toolKeys).toContain(created.worker);
    }
    expect(edited.toolKeys.every((key) => FULL_CHAT_TOOLS.includes(key))).toBe(true);

    const { createThread, insertMessage, listThreads } = await import("./threads");
    const thread = await createThread(tenant, created.id, "Research thread");
    if (!thread) {
      throw new Error("expected a thread");
    }
    await insertMessage(tenant, thread.id, "user", [{ type: "text", text: "thread survives tombstone" }]);

    setStoredTemplateHash(created.id, "outdated-test-hash");
    expect((await service.getUnifiedAgent(tenant, created.id)).agent.templateUpdated).toBe(true);
    const acknowledged = await service.patchUnifiedAgent(tenant, created.id, { acknowledgeTemplateUpdate: true });
    expect(acknowledged.templateUpdated).toBe(false);
    expect(acknowledged.prompt).toContain("careful market researcher");
    expect(acknowledged.edited).toBe(true);

    const reset = await service.patchUnifiedAgent(tenant, created.id, { resetToTemplate: true });
    expect(reset.edited).toBe(false);
    expect(reset.prompt).not.toContain("careful market researcher");
    if (reset.worker) {
      expect(reset.toolKeys).toContain(reset.worker);
    }

    await service.deleteUnifiedAgent(tenant, created.id);
    await expectApiError(() => service.getUnifiedAgent(tenant, created.id), "not_found", 404);
    expect((await listThreads(tenant, created.id)).some((entry) => entry.id === thread.id)).toBe(true);
    const { agentService } = await import("./tenant");
    const row = sql.prepare("SELECT current_version_id FROM agents WHERE id = ?").get(created.id) as {
      current_version_id: string;
    };
    await expect(agentService.publish(tenant, created.id, row.current_version_id)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("creates blank custom agents with unique safe slugs and refuses unsafe stored-tool widening", async () => {
    const service = await import("./unified-agents");
    const input = {
      name: "Ops Helper",
      role: "Keeps operations tidy",
      prompt: "You keep the owner's operations tidy and explain assumptions.",
      tier: "fastest" as const,
      toolKeys: ["web_search", "run_code", "definitely_not_real"],
    };
    const first = await service.createUnifiedAgent(tenant, input);
    const second = await service.createUnifiedAgent(tenant, input);
    expect(first.slug).not.toBe("quick-chat");
    expect(first.slug).not.toBe(second.slug);
    expect(first.toolKeys).toEqual(expect.arrayContaining(["web_search", "run_code"]));
    expect(first.toolKeys).not.toContain("definitely_not_real");
    expect(first.toolKeys.every((key) => FULL_CHAT_TOOLS.includes(key))).toBe(true);
    expect(second.tier).toBe("fastest");
  });

  it("enforces builder and creator-or-admin mutation rules", async () => {
    const service = await import("./unified-agents");
    const builder = as("builder", "builder-owner");
    const created = await service.createUnifiedAgent(builder, {
      name: "Builder Agent",
      role: "Tests ownership",
      prompt: "You test ownership rules precisely.",
    });
    await expectApiError(
      () =>
        service.createUnifiedAgent(as("member", "member-user"), {
          name: "Member Agent",
          prompt: "Members cannot build this.",
        }),
      "forbidden",
      403,
    );
    await expectApiError(
      () => service.patchUnifiedAgent(as("builder", "builder-other"), created.id, { name: "Not yours" }),
      "forbidden",
      403,
    );
    const ownerPatched = await service.patchUnifiedAgent(tenant, created.id, { name: "Owner fixed" });
    expect(ownerPatched.name).toBe("Owner fixed");
    await expectApiError(() => service.patchUnifiedAgent(tenant, "quick-chat", { name: "No" }), "default_agent_soul", 400);
    await expectApiError(() => service.deleteUnifiedAgent(tenant, "quick-chat"), "default_agent_soul", 400);
  });

  it("proposes drafts with a deterministic floor and installs valid drafts while skipping bad ones", async () => {
    const { proposeUnifiedAgents } = await import("./team-propose");
    const proposal = await proposeUnifiedAgents(tenant, "research competitors, analyze the numbers, and write a board memo");
    expect(proposal.drafts.length).toBeGreaterThan(0);
    expect(proposal.summary.length).toBeGreaterThan(0);
    expect(["model", "fallback"]).toContain(proposal.source);
    expect(proposal.drafts.every((draft) => draft.rationale.length > 0)).toBe(true);

    const service = await import("./unified-agents");
    const installed = await service.installUnifiedAgents(tenant, {
      drafts: [
        {
          id: "ops-1",
          name: "Install Ops",
          role: "Runs operations checks",
          rationale: "Operations need a repeatable checker.",
          prompt: "You run operations checks and report exceptions plainly.",
          suggestedToolKeys: ["run_code", "not_real"],
          tier: "daily",
        },
        { id: "bad", name: "", role: "", rationale: "", prompt: "", suggestedToolKeys: [], tier: "daily" },
      ],
    });
    expect(installed.created).toHaveLength(1);
    expect(installed.created[0]?.toolKeys).toContain("run_code");
    expect(installed.created[0]?.toolKeys).not.toContain("not_real");
    expect(installed.skipped).toEqual([{ id: "bad", reason: "invalid_draft" }]);
  });

  it("serves the unified HTTP routes and keeps archived rows out of chat specialists", async () => {
    const { dispatch } = await import("./router");
    const request = (method: string, path: string, body?: unknown) =>
      ({ method, path, query: {}, params: {}, headers: {}, body }) as never;
    const listed = (await dispatch(request("GET", "/api/v1/agents"))) as {
      status: number;
      body: { agents: UnifiedAgentView[] };
    };
    expect(listed.status).toBe(200);
    expect(listed.body.agents.length).toBeGreaterThan(0);

    const createdResult = (await dispatch(
      request("POST", "/api/v1/agents", {
        name: "Route Specialist",
        role: "Tests route integration",
        prompt: "You test route integration carefully.",
      }),
    )) as { status: number; body: { agent: UnifiedAgentView } };
    expect(createdResult.status).toBe(201);
    const id = createdResult.body.agent.id;

    const proposed = (await dispatch(request("POST", "/api/v1/agents/propose", { brief: "write a careful research memo" }))) as {
      status: number;
      body: { drafts: unknown[] };
    };
    expect(proposed.status).toBe(200);
    expect(proposed.body.drafts.length).toBeGreaterThan(0);

    const install = (await dispatch(
      request("POST", "/api/v1/agents/install", {
        drafts: [
          {
            id: "route-install",
            name: "Route Installed",
            role: "Verifies install",
            rationale: "The route must create drafts.",
            prompt: "You verify install behavior.",
            suggestedToolKeys: ["web_search"],
            tier: "daily",
          },
        ],
      }),
    )) as { status: number; body: { created: unknown[] } };
    expect(install.status).toBe(200);
    expect(install.body.created).toHaveLength(1);

    const deleted = (await dispatch(request("DELETE", `/api/v1/agents/${id}`))) as { status: number };
    expect(deleted.status).toBe(200);
    const chat = (await dispatch(request("GET", "/api/v1/chat"))) as {
      status: number;
      body: { specialists: Array<{ id: string }> };
    };
    expect(chat.status).toBe(200);
    expect(chat.body.specialists.some((agent) => agent.id === id)).toBe(false);
  });
});
