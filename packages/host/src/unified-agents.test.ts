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

  it("blocks tombstoned agents across legacy routes and threads creation while keeping existing threads readable", async () => {
    const { dispatch } = await import("./router");
    const service = await import("./unified-agents");
    const created = await service.createUnifiedAgent(tenant, {
      name: "Tombstone Route Check",
      role: "Checks archived route rejection",
      prompt: "You check archived route rejection.",
    });
    const req = (method: string, path: string, body?: unknown) =>
      ({ method, path, query: {}, params: {}, headers: {}, body }) as never;

    const madeThread = (await dispatch(req("POST", "/api/v1/threads", { agentId: created.id, title: "Survives" }))) as {
      status: number;
      body: { thread: { id: string } };
    };
    expect(madeThread.status).toBe(201);
    const threadId = madeThread.body.thread.id;

    await service.deleteUnifiedAgent(tenant, created.id);

    for (const [method, path, body] of [
      ["GET", `/api/v1/agents/${created.id}`, undefined],
      ["GET", `/api/v1/agents/${created.id}/capabilities`, undefined],
      ["POST", `/api/v1/agents/${created.id}/tools`, { toolKey: "web_search" }],
      ["POST", `/api/v1/agents/${created.id}/soul`, { systemPrompt: "resurrect" }],
      ["POST", `/api/v1/agents/${created.id}/share`, { visibility: "workspace" }],
      ["POST", `/api/v1/agents/${created.id}/product-modes`, { productModes: ["chat"] }],
      ["POST", `/api/v1/agents/${created.id}/generate-defaults`, { imageGenModel: null }],
      ["POST", "/api/v1/threads", { agentId: created.id, title: "Should fail" }],
    ] as const) {
      const res = (await dispatch(req(method, path, body))) as { status: number };
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    const oldThread = (await dispatch(req("GET", `/api/v1/threads/${threadId}`))) as { status: number };
    expect(oldThread.status).toBe(200);
  });

  it("never resurrects deleted template agents when GET /api/v1/virtual-agents is called", async () => {
    const { dispatch } = await import("./router");
    const service = await import("./unified-agents");
    const req = (method: string, path: string, body?: unknown) =>
      ({ method, path, query: {}, params: {}, headers: {}, body }) as never;

    const legalCopy = await service.createUnifiedAgent(tenant, { templateId: "legal" });
    await service.deleteUnifiedAgent(tenant, legalCopy.id);

    const before = (await service.listUnifiedAgents(tenant)).agents.map((agent) => agent.id);
    const va = (await dispatch(req("GET", "/api/v1/virtual-agents"))) as {
      status: number;
      body: { agents: Array<{ id: string; agentId: string | null }> };
    };
    expect(va.status).toBe(200);
    expect(va.body.agents.some((entry) => entry.agentId === legalCopy.id)).toBe(false);

    const after = (await service.listUnifiedAgents(tenant)).agents.map((agent) => agent.id);
    expect(after).toEqual(before);
  });

  it("allocates distinct slugs under concurrent creates and hides legacy non-unified rows from /agents", async () => {
    const service = await import("./unified-agents");
    const { agentService } = await import("./tenant");
    const [first, second] = await Promise.all([
      service.createUnifiedAgent(tenant, {
        name: "Race Analyst",
        role: "First concurrent copy",
        prompt: "You are the first concurrent copy.",
      }),
      service.createUnifiedAgent(tenant, {
        name: "Race Analyst",
        role: "Second concurrent copy",
        prompt: "You are the second concurrent copy.",
      }),
    ]);
    expect(first.slug).not.toBe(second.slug);
    expect((await service.getUnifiedAgent(tenant, first.slug)).agent.id).toBe(first.id);
    expect((await service.getUnifiedAgent(tenant, second.slug)).agent.id).toBe(second.id);

    const legacy = await agentService.create(tenant, {
      name: "Legacy Raw Row",
      systemPrompt: "Legacy non-unified custom agent",
      model: "gpt-4o-mini",
      visibility: "workspace",
    });
    await agentService.publish(tenant, legacy.agent.id, legacy.version.id);
    await agentService.bindTool(tenant, legacy.agent.id, legacy.version.id, "run_sql");

    const listed = await service.listUnifiedAgents(tenant);
    expect(listed.agents.some((agent) => agent.id === legacy.agent.id)).toBe(false);
  });

  it("retains required template worker, resolves preferredTier reasoning effort, and preserves explicit body.model", async () => {
    const service = await import("./unified-agents");
    const { agentService } = await import("./tenant");
    const { prepareChatRun } = await import("./runs");
    const { createThread } = await import("./threads");

    const research = await service.createUnifiedAgent(tenant, {
      templateId: "research",
      tier: "reasoning",
    });
    // Simulate clearing all bindings directly via legacy /soul revision.
    await agentService.createRevision(tenant, research.id, { toolKeys: [] });

    const thread = await createThread(tenant, research.id, "Tier & worker test");
    if (!thread) {
      throw new Error("expected thread");
    }

    const preparedReasoning = await prepareChatRun({
      tenant,
      threadId: thread.id,
      modality: "text",
      body: { content: [{ type: "text", text: "Check filings" }] },
    });
    expect(preparedReasoning.bindings.map((binding) => binding.toolKey)).toContain("research_dossier");
    expect(preparedReasoning.reasoningEffort).toBe("high");
    expect(preparedReasoning.reasoningEffortExplicit).toBe(true);
    expect(preparedReasoning.thinkingEnabled).toBe(true);

    const preparedExplicit = await prepareChatRun({
      tenant,
      threadId: thread.id,
      modality: "text",
      body: { model: "gpt-4o-mini", content: [{ type: "text", text: "Check filings" }] },
    });
    expect(preparedExplicit.model).toBe("gpt-4o-mini");

    const fastAgent = await service.createUnifiedAgent(tenant, {
      name: "Fast Desk Helper",
      role: "Answers briefly",
      prompt: "Answer briefly.",
      tier: "fastest",
    });
    const fastThread = await createThread(tenant, fastAgent.id, "Fast tier test");
    if (!fastThread) {
      throw new Error("expected fast thread");
    }
    const preparedFast = await prepareChatRun({
      tenant,
      threadId: fastThread.id,
      modality: "text",
      body: { content: [{ type: "text", text: "Hi" }] },
    });
    expect(preparedFast.reasoningEffort).toBe("medium");
    expect(preparedFast.thinkingEnabled).toBe(true);
  });

  it("validates brief and builder role before spending SEC-05 RPM quota on propose routes", async () => {
    const { dispatch } = await import("./router");
    const { resetSpendGuardState } = await import("./spend-guard");
    const req = (method: string, path: string, body?: unknown) =>
      ({ method, path, query: {}, params: {}, headers: {}, body }) as never;

    resetSpendGuardState();
    for (const path of ["/api/v1/agents/propose", "/api/v1/team/propose"] as const) {
      for (let i = 0; i < 65; i += 1) {
        const bad = (await dispatch(req("POST", path, { brief: "   " }))) as { status: number };
        expect(bad.status, `${path} empty #${i}`).toBe(400);
      }
      const tooLong = (await dispatch(req("POST", path, { brief: "x".repeat(2001) }))) as { status: number };
      expect(tooLong.status).toBe(400);
      // A valid call immediately after 66 invalid requests must NOT hit 429 rate_limited.
      const valid = (await dispatch(req("POST", path, { brief: "Review vendor contracts" }))) as { status: number };
      expect(valid.status, `${path} valid after invalid burst`).toBe(200);
    }
  });

  it("creates an agent named Quick Chat under a safe non-default slug without duplicating the default agent", async () => {
    const service = await import("./unified-agents");
    const created = await service.createUnifiedAgent(tenant, {
      name: "Quick Chat",
      role: "Fast Q&A helper",
      prompt: "Answer short operational questions clearly.",
      toolKeys: ["web_search"],
    });
    expect(created.slug).toBe("custom-quick-chat");
    expect(created.isDefault).toBe(false);
    expect(created.canDelete).toBe(true);
    expect(created.toolKeys).toEqual(["web_search"]);

    const listed = await service.listUnifiedAgents(tenant);
    expect(listed.agents.filter((agent) => agent.isDefault)).toHaveLength(1);
    await service.deleteUnifiedAgent(tenant, created.id);
  });

  it("marks video_generate-only unified agents as longRunningTools so approved video renders do not time out", async () => {
    const service = await import("./unified-agents");
    const { agentService } = await import("./tenant");
    const { runPolicyFor } = await import("./virtual-agents");

    const videoOnly = await service.createUnifiedAgent(tenant, {
      name: "Clip Producer",
      role: "Renders approved video clips",
      prompt: "Help draft and render approved video clips.",
      toolKeys: ["video_generate"],
    });
    const published = await agentService.getPublishedForRun(tenant, videoOnly.id);
    const policy = runPolicyFor(published);
    expect(policy?.longRunningTools).toBe(true);
    await service.deleteUnifiedAgent(tenant, videoOnly.id);
  });
});

describe("unified agent delete with an email channel", () => {
  it("refuses while a mailbox still points at the agent, then deletes once the channel is removed", async () => {
    const service = await import("./unified-agents");
    const { emailStore } = await import("./channels/email/db");
    const created = await service.createUnifiedAgent(tenant, { templateId: "research" });
    const channel = emailStore().createChannel({
      workspaceId: tenant.workspaceId,
      agentId: created.id,
      address: `delete-guard-${created.id}@example.test`,
      unknownSenderPolicy: "ignore",
    });

    await expectApiError(() => service.deleteUnifiedAgent(tenant, created.id), "agent_has_channels", 409);
    expect((await service.getUnifiedAgent(tenant, created.id)).agent.id).toBe(created.id);

    expect(emailStore().removeChannel(tenant.workspaceId, channel.id)).toBe(true);
    await service.deleteUnifiedAgent(tenant, created.id);
    await expectApiError(() => service.getUnifiedAgent(tenant, created.id), "not_found", 404);
  });
});
