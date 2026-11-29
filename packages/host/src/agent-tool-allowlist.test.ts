import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-allowlist-hardening-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "3f8a1c05d97e26b4084fa3c1e5d7290b6c48af13e02d95b7ca6318fd4e7092a5";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { agentToolAllowlistGet } from "./agent-tool-allowlist";
import { handleGetAgent, handlePostAgentSoul } from "./handlers/agents";

describe("F6 hardening: host agent allowlist authorization and validation", () => {
  let orgId = "";
  let wsId = "";
  const ownerId = "hardening-owner";
  const memberId = "hardening-member";
  const builderId = "hardening-builder";
  let ownerAgentId = "";

  beforeAll(async () => {
    const { db, ensurePortalOwner, DrizzleAgentRepository, user, organizationMembers } = await import(
      "@agentforge/db"
    );
    const { AgentService } = await import("@agentforge/core");
    const seeded = await ensurePortalOwner(db, {
      tenantId: "hardening-tenant",
      orgId: "hardening-org",
      userId: ownerId,
      role: "owner",
    });
    orgId = seeded.organizationId;
    wsId = seeded.workspaceId;

    await db.insert(user).values([
      { id: memberId, name: "Member", email: "member@hardening.local", emailVerified: true },
      { id: builderId, name: "Builder", email: "builder@hardening.local", emailVerified: true },
    ]);
    await db.insert(organizationMembers).values([
      { organizationId: orgId, userId: memberId, role: "member" },
      { organizationId: orgId, userId: builderId, role: "builder" },
    ]);

    const service = new AgentService(new DrizzleAgentRepository(db));
    const created = await service.create(
      { tenantId: "hardening-tenant", organizationId: orgId, workspaceId: wsId, userId: ownerId, role: "owner" },
      {
        name: "Owner Workspace Agent",
        systemPrompt: "helpful",
        model: "gpt-4o",
        visibility: "workspace",
      },
    );
    ownerAgentId = created.agent.id;
  });

  afterAll(async () => {
    const { sql } = await import("@agentforge/db");
    sql.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("refuses a non-owner member calling handlePostAgentSoul on a workspace agent with 403", async () => {
    const res = await handlePostAgentSoul({
      method: "POST",
      path: `/api/v1/agents/${ownerAgentId}/soul`,
      query: {},
      params: { agentId: ownerAgentId },
      headers: {},
      body: { allowedTools: ["calculator"] },
      session: { id: "s-member", tenantId: "hardening-tenant", orgId, userId: memberId },
    });
    expect(res.status).toBe(403);
    expect(agentToolAllowlistGet(ownerAgentId)).toBeNull();
  });

  it("refuses a non-creator builder calling handlePostAgentSoul on another user's workspace agent with 403", async () => {
    const res = await handlePostAgentSoul({
      method: "POST",
      path: `/api/v1/agents/${ownerAgentId}/soul`,
      query: {},
      params: { agentId: ownerAgentId },
      headers: {},
      body: { allowedTools: ["calculator"] },
      session: { id: "s-builder", tenantId: "hardening-tenant", orgId, userId: builderId },
    });
    expect(res.status).toBe(403);
    expect(agentToolAllowlistGet(ownerAgentId)).toBeNull();
  });

  it("returns 400 when allowedTools is not an array", async () => {
    for (const invalid of ["calculator", 42, { tool: "calculator" }, null]) {
      const res = await handlePostAgentSoul({
        method: "POST",
        path: `/api/v1/agents/${ownerAgentId}/soul`,
        query: {},
        params: { agentId: ownerAgentId },
        headers: {},
        body: { allowedTools: invalid },
        session: { id: "s-owner", tenantId: "hardening-tenant", orgId, userId: ownerId },
      });
      expect(res.status).toBe(400);
    }
    expect(agentToolAllowlistGet(ownerAgentId)).toBeNull();
  });

  it("allows the owner to set, read back, and clear allowedTools", async () => {
    const setRes = await handlePostAgentSoul({
      method: "POST",
      path: `/api/v1/agents/${ownerAgentId}/soul`,
      query: {},
      params: { agentId: ownerAgentId },
      headers: {},
      body: { allowedTools: ["calculator"] },
      session: { id: "s-owner", tenantId: "hardening-tenant", orgId, userId: ownerId },
    });
    expect(setRes.status).toBe(200);
    expect(agentToolAllowlistGet(ownerAgentId)).toEqual(["calculator"]);

    const getRes = await handleGetAgent({
      method: "GET",
      path: `/api/v1/agents/${ownerAgentId}`,
      query: {},
      params: { agentId: ownerAgentId },
      headers: {},
      session: { id: "s-owner", tenantId: "hardening-tenant", orgId, userId: ownerId },
    });
    expect(getRes.status).toBe(200);
    expect((getRes as { body: { allowedTools?: string[] } }).body.allowedTools).toEqual(["calculator"]);

    const clearRes = await handlePostAgentSoul({
      method: "POST",
      path: `/api/v1/agents/${ownerAgentId}/soul`,
      query: {},
      params: { agentId: ownerAgentId },
      headers: {},
      body: { allowedTools: [] },
      session: { id: "s-owner", tenantId: "hardening-tenant", orgId, userId: ownerId },
    });
    expect(clearRes.status).toBe(200);
    expect(agentToolAllowlistGet(ownerAgentId)).toBeNull();
  });
});
