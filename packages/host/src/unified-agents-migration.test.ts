import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TenantContext } from "@agentforge/core";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-unified-migration-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "f".repeat(64);
delete process.env.AGENTFORGE_SERVER;
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

let tenant: TenantContext;
let sql: typeof import("@agentforge/db").sql;

function setModes(value: unknown): void {
  sql
    .prepare("UPDATE workspaces SET product_modes = ? WHERE id = ? AND organization_id = ?")
    .run(value === null ? null : JSON.stringify(value), tenant.workspaceId, tenant.organizationId);
}

function storedModes(): string | null {
  const row = sql
    .prepare("SELECT product_modes FROM workspaces WHERE id = ? AND organization_id = ?")
    .get(tenant.workspaceId, tenant.organizationId) as { product_modes: string | null };
  return row.product_modes;
}

beforeAll(async () => {
  const { getTenant } = await import("./tenant");
  tenant = await getTenant();
  ({ sql } = await import("@agentforge/db"));
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("migrateDeskToUnifiedAgents", () => {
  it("keeps a legacy null-mode desk at the default agent, creates nothing extra, and never edits productModes", async () => {
    setModes(null);
    const { resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    const { listUnifiedAgents } = await import("./unified-agents");
    resetUnifiedAgentMigrationCache();
    const first = await listUnifiedAgents(tenant);
    expect(first.agents.map((agent) => agent.slug)).toEqual(["quick-chat"]);
    expect(first.agents[0]?.isDefault).toBe(true);
    expect(storedModes()).toBeNull();
  });

  it("materializes only explicit non-chat modes and is idempotent over repeated runs", async () => {
    setModes(["chat", "research", "documents"]);
    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    const { listUnifiedAgents } = await import("./unified-agents");
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    await migrateDeskToUnifiedAgents(tenant);
    await migrateDeskToUnifiedAgents(tenant);
    const listed = await listUnifiedAgents(tenant);
    expect(listed.agents.map((agent) => agent.slug)).toEqual(["quick-chat", "va-research", "va-documents"]);
    expect(listed.agents.find((agent) => agent.slug === "va-research")).toMatchObject({
      templateId: "research",
      edited: false,
      canEdit: true,
      canDelete: true,
    });
    expect(storedModes()).toBe(JSON.stringify(["chat", "research", "documents"]));
  });

  it("promotes a legacy va row in place, keeps its threads, and seeds full-chat bindings", async () => {
    const { listUnifiedAgents } = await import("./unified-agents");
    const before = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.slug === "va-research");
    if (!before) {
      throw new Error("expected va-research before migration");
    }
    const { createThread, insertMessage } = await import("./threads");
    const thread = await createThread(tenant, before.id, "Keep me");
    if (!thread) {
      throw new Error("expected a thread");
    }
    await insertMessage(tenant, thread.id, "user", [{ type: "text", text: "remember this thread" }]);

    const { sql } = await import("@agentforge/db");
    const row = sql.prepare("SELECT current_version_id FROM agents WHERE id = ?").get(before.id) as {
      current_version_id: string;
    };
    sql
      .prepare("UPDATE agent_versions SET config = ? WHERE id = ?")
      .run(JSON.stringify({ virtualAgent: "research" }), row.current_version_id);
    sql.prepare("DELETE FROM agent_tool_bindings WHERE agent_version_id = ?").run(row.current_version_id);

    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    const after = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.slug === "va-research");
    expect(after?.id).toBe(before.id);
    expect(after?.templateId).toBe("research");
    expect(after?.edited).toBe(false);
    expect(after?.toolKeys.length).toBeGreaterThan(10);
    const { listThreads } = await import("./threads");
    expect((await listThreads(tenant, before.id)).some((entry) => entry.id === thread.id)).toBe(true);
  });

  it("never overwrites edited unified metadata when migration runs again", async () => {
    const { listUnifiedAgents, patchUnifiedAgent } = await import("./unified-agents");
    const research = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.slug === "va-research");
    if (!research) {
      throw new Error("expected va-research");
    }
    await patchUnifiedAgent(tenant, research.id, { role: "Owner-edited research role", tier: "fastest" });

    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    const after = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.slug === "va-research");
    expect(after).toMatchObject({ role: "Owner-edited research role", tier: "fastest", edited: true });
  });

  it("never resurrects a deleted migrated template copy", async () => {
    const { deleteUnifiedAgent, listUnifiedAgents } = await import("./unified-agents");
    const research = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.slug === "va-research");
    if (!research) {
      throw new Error("expected va-research");
    }
    await deleteUnifiedAgent(tenant, research.id);
    expect((await listUnifiedAgents(tenant)).agents.some((agent) => agent.slug === "va-research")).toBe(false);

    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    expect((await listUnifiedAgents(tenant)).agents.some((agent) => agent.slug === "va-research")).toBe(false);
    expect(storedModes()).toBe(JSON.stringify(["chat", "research", "documents"]));
  });

  it("promotes live tb rows and keeps released tb rows archived across reruns", async () => {
    const { createTeamBot, releaseTeamBot, listTeamBots } = await import("./team-bots");
    const live = await createTeamBot(tenant, {
      name: "Migration Bot",
      role: "Checks migration behavior",
      prompt: "You check migration behavior carefully.",
    });
    const gone = await createTeamBot(tenant, {
      name: "Released Migration Bot",
      role: "Must stay deleted",
      prompt: "You must stay deleted.",
    });
    expect(await releaseTeamBot(tenant, gone.slug)).toBe(true);

    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);
    const liveSlugs = (await listTeamBots(tenant)).map((bot) => bot.slug);
    expect(liveSlugs).toContain(live.slug);
    expect(liveSlugs).not.toContain(gone.slug);

    const { sql } = await import("@agentforge/db");
    const versionRows = sql
      .prepare(
        "SELECT av.config AS config FROM agent_versions av JOIN agents a ON a.id = av.agent_id WHERE a.slug = ?",
      )
      .all(gone.slug) as Array<{ config: string }>;
    expect(versionRows.length).toBeGreaterThan(0);
    expect(versionRows.every((row) => JSON.parse(row.config).archived === true)).toBe(true);
  });

  it("never re-enables tools the owner intentionally disabled across repeated migrations", async () => {
    const { listUnifiedAgents, patchUnifiedAgent } = await import("./unified-agents");
    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    const { runPolicyFor } = await import("./virtual-agents");
    const docs = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.slug === "va-documents");
    if (!docs) {
      throw new Error("expected va-documents");
    }
    const cleared = await patchUnifiedAgent(tenant, docs.id, { toolKeys: [] });
    expect(cleared.toolKeys).toEqual([]);

    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);

    const after = (await listUnifiedAgents(tenant)).agents.find((agent) => agent.id === docs.id);
    expect(after?.toolKeys).toEqual([]);
    const { agentService } = await import("./tenant");
    const published = await agentService.getPublishedForRun(tenant, docs.id);
    const policy = runPolicyFor(published);
    expect(policy?.bindings).toEqual([]);
  });

  it("never promotes another user's private duplicate va-* row to workspace after one user deletes theirs", async () => {
    const { db, DrizzleAgentRepository } = await import("@agentforge/db");
    const { migrateDeskToUnifiedAgents, resetUnifiedAgentMigrationCache } = await import("./unified-agents-migration");
    const { deleteUnifiedAgent } = await import("./unified-agents");
    const repo = new DrizzleAgentRepository(db);
    const now = new Date();
    const userA = "user-alpha";
    const userB = "user-beta";

    for (const [suffix, userId, prompt] of [
      ["a", userA, "User A private finance prompt"],
      ["b", userB, "User B private finance prompt"],
    ] as const) {
      const agentId = `legacy-priv-fin-${suffix}`;
      const versionId = `legacy-priv-fin-v-${suffix}`;
      await repo.insertAgent({
        id: agentId,
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        name: "Finance",
        slug: "va-finance",
        description: "Legacy private finance",
        visibility: "private",
        createdByUserId: userId,
        currentVersionId: versionId,
        createdAt: now,
        updatedAt: now,
      });
      await repo.insertVersion({
        id: versionId,
        agentId,
        organizationId: tenant.organizationId,
        version: 1,
        systemPrompt: prompt,
        model: "gpt-4o-mini",
        inputModalities: ["text"],
        productModes: ["chat"],
        config: { virtualAgent: "finance" },
        createdAt: now,
      });
    }

    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);

    const rowABefore = await repo.findAgentById(tenant.organizationId, "legacy-priv-fin-a");
    const rowBBefore = await repo.findAgentById(tenant.organizationId, "legacy-priv-fin-b");
    expect(rowABefore?.visibility).toBe("private");
    expect(rowBBefore?.visibility).toBe("private");

    // User A deletes their private copy; a restart migration must NOT expose User B's private copy to the workspace.
    await deleteUnifiedAgent({ ...tenant, userId: userA, role: "builder" }, "legacy-priv-fin-a");
    resetUnifiedAgentMigrationCache();
    await migrateDeskToUnifiedAgents(tenant);

    const rowBAfter = await repo.findAgentById(tenant.organizationId, "legacy-priv-fin-b");
    expect(rowBAfter?.visibility).toBe("private");

    // A third member calling GET /api/v1/virtual-agents must NEVER receive User B's private agentId.
    const { listVirtualAgents } = await import("./virtual-agents");
    setModes(["chat", "research", "documents", "finance"]);
    const userC = { ...tenant, userId: "user-charlie", role: "member" as const };
    const catalog = await listVirtualAgents(userC);
    expect(catalog.agents.some((entry) => entry.agentId === "legacy-priv-fin-b")).toBe(false);

    // An admin/owner with their own private legacy copy keeps their own agentId even when a colleague's private copy exists.
    const adminUser = { ...tenant, userId: "user-admin-priv", role: "admin" as const };
    await repo.insertAgent({
      id: "legacy-priv-fin-admin",
      organizationId: tenant.organizationId,
      workspaceId: tenant.workspaceId,
      name: "Finance",
      slug: "va-finance",
      description: "Admin private finance",
      visibility: "private",
      createdByUserId: adminUser.userId,
      currentVersionId: "legacy-priv-fin-admin-v1",
      createdAt: now,
      updatedAt: now,
    });
    await repo.insertVersion({
      id: "legacy-priv-fin-admin-v1",
      agentId: "legacy-priv-fin-admin",
      organizationId: tenant.organizationId,
      version: 1,
      systemPrompt: "Admin private finance prompt",
      model: "gpt-4o-mini",
      inputModalities: ["text"],
      productModes: ["chat"],
      config: { template: "finance", role: "Admin finance", tier: "daily", edited: false },
      createdAt: now,
    });
    const adminCatalog = await listVirtualAgents(adminUser);
    expect(adminCatalog.agents.find((entry) => entry.id === "finance")?.agentId).toBe("legacy-priv-fin-admin");

    // Duplicate legacy slugs resolve unambiguously by agent ID in delegation.
    const { resolveDelegatable } = await import("./team-bots");
    await repo.updateAgent(tenant.organizationId, "legacy-priv-fin-b", { visibility: "workspace", updatedAt: now });
    expect((await resolveDelegatable(adminUser, "legacy-priv-fin-admin"))?.row.id).toBe("legacy-priv-fin-admin");
    expect((await resolveDelegatable(adminUser, "legacy-priv-fin-b"))?.row.id).toBe("legacy-priv-fin-b");

    // Adding an owned template copy does NOT displace an existing shared canonical va-<mode> agent in listVirtualAgents.
    const { createUnifiedAgent } = await import("./unified-agents");
    const colleague = { ...tenant, userId: "user-colleague-copy", role: "builder" as const };
    const extraCopy = await createUnifiedAgent(colleague, { templateId: "finance", name: "Colleague Finance Copy" });
    expect(extraCopy.slug).not.toBe("va-finance");
    const colleagueCatalog = await listVirtualAgents(colleague);
    expect(colleagueCatalog.agents.find((entry) => entry.id === "finance")?.agentId).toBe("legacy-priv-fin-b");
  });
});
