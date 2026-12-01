/**
 * Regression suite for F5b email channel CRUD route validation:
 * `POST /api/v1/channels/email` must verify that `agentId` exists in `tenant.workspaceId` and
 * `tenant.organizationId`, rejecting unknown, other-workspace, and cross-organization agent ids.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-email-routes-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "5b1e9d3c7a2f4086b1d9e5c3a7f20468d1b9e5c3a7f2046851d9e3c7a5b20f4c";
process.env.AGENTFORGE_SERVER = "1";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

import { createSession } from "../../auth/session";
import { createMemorySessionStore, type SessionStore } from "../../auth/session-store";
import { listAuditEvents } from "../../audit/store";
import { dispatch } from "../../router";
import type { HostJsonResult, HostRequest, HostResult } from "../../types";
import { createEmailStore } from "./store";

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const PARTNER = "email-routes-partner";
const ORG_A = { tenantId: PARTNER, orgId: "email-routes-org-a", userId: "email-routes-owner-a" };
const ORG_B = { tenantId: PARTNER, orgId: "email-routes-org-b", userId: "email-routes-owner-b" };

let sql: typeof import("@agentforge/db").sql;
let sessions: SessionStore;
let cookieA = "";
let agentInWorkspaceA1 = "";
let agentInWorkspaceA2 = "";
let agentInOrgB = "";

type JsonBody = Record<string, unknown> & { error?: { code?: string; message?: string } };

function jsonOf(result: HostResult): { status: number; body: JsonBody } {
  if (result.type !== "json") throw new Error(`expected json, got ${result.type}`);
  const r = result as HostJsonResult;
  return { status: r.status, body: r.body as JsonBody };
}

async function postChannel(body: Record<string, unknown>): Promise<{ status: number; body: JsonBody }> {
  const req: HostRequest = {
    method: "POST",
    path: "/api/v1/channels/email",
    query: {},
    params: {},
    headers: { cookie: cookieA },
    body,
  };
  return jsonOf(await dispatch(req, { serverMode: true, sessionStore: sessions, now: () => T0 }));
}

beforeAll(async () => {
  const db = await import("@agentforge/db");
  sql = db.sql;
  const provA = await db.ensurePortalOwner(db.db, { ...ORG_A, role: "owner" });
  const provB = await db.ensurePortalOwner(db.db, { ...ORG_B, role: "owner" });

  // Create a second workspace in Org A to verify workspace-level scoping too.
  const wsA2 = "ws-org-a-second";
  sql
    .prepare(
      `INSERT INTO workspaces (id, organization_id, name, slug, created_at)
       VALUES (?, ?, 'Second Desk', 'second-desk', 1)`,
    )
    .run(wsA2, ORG_A.orgId);

  agentInWorkspaceA1 = "agent-a1";
  agentInWorkspaceA2 = "agent-a2";
  agentInOrgB = "agent-b1";

  const insertAgent = sql.prepare(
    `INSERT INTO agents (id, organization_id, workspace_id, name, slug, description, visibility, created_by_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', 'private', ?, 1, 1)`,
  );
  insertAgent.run(agentInWorkspaceA1, ORG_A.orgId, provA.workspaceId, "Desk A1 Agent", "desk-a1", ORG_A.userId);
  insertAgent.run(agentInWorkspaceA2, ORG_A.orgId, wsA2, "Desk A2 Agent", "desk-a2", ORG_A.userId);
  insertAgent.run(agentInOrgB, ORG_B.orgId, provB.workspaceId, "Org B Agent", "org-b", ORG_B.userId);

  sessions = createMemorySessionStore();
  const sessionA = createSession({ ...ORG_A, now: T0 });
  await sessions.create(sessionA);
  cookieA = `__Host-agentforge_session=${sessionA.id}`;
});

afterAll(() => {
  sql?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("POST /api/v1/channels/email agentId validation", () => {
  it("accepts an agent belonging to the caller's workspace and organization", async () => {
    const res = await postChannel({
      address: "valid-bot@mail.example.com",
      agentId: agentInWorkspaceA1,
      unknownSenderPolicy: "ignore",
    });
    expect(res.status).toBe(201);
    expect(res.body.agentId).toBe(agentInWorkspaceA1);
    const events = listAuditEvents(sql, { tenantId: PARTNER, orgId: ORG_A.orgId, event: "channel.connect" });
    expect(events.some((e) => e.target_id === res.body.id && e.org_id === ORG_A.orgId)).toBe(true);
  });

  it("refuses unknown, blank, other-workspace, and cross-organization agentIds", async () => {
    for (const badAgentId of ["", "   ", "agent-does-not-exist", agentInWorkspaceA2, agentInOrgB]) {
      const res = await postChannel({
        address: `bad-${Math.random().toString(16).slice(2)}@mail.example.com`,
        agentId: badAgentId,
        unknownSenderPolicy: "ignore",
      });
      expect(res.status, `agentId=${badAgentId}`).toBe(400);
      expect(res.body.error?.code, `agentId=${badAgentId}`).toBe("invalid_agent");
    }
  });

  it("returns 409 pattern_taken on duplicate allowlist patterns (including normalized aliases) without leaking SQLite errors", async () => {
    const created = await postChannel({
      address: "allowlist-bot@mail.example.com",
      agentId: agentInWorkspaceA1,
      unknownSenderPolicy: "ignore",
    });
    expect(created.status).toBe(201);
    const channelId = String(created.body.id ?? "");

    const addPattern = async (pattern: string) =>
      jsonOf(
        await dispatch(
          {
            method: "POST",
            path: `/api/v1/channels/email/${channelId}/allowlist`,
            query: {},
            params: {},
            headers: { cookie: cookieA },
            body: { pattern },
          },
          { serverMode: true, sessionStore: sessions, now: () => T0 },
        ),
      );

    const first = await addPattern("@trusted.example");
    expect(first.status).toBe(201);

    for (const duplicate of ["@trusted.example", "*@trusted.example", "  @TRUSTED.EXAMPLE  "]) {
      const dup = await addPattern(duplicate);
      expect(dup.status, duplicate).toBe(409);
      expect(dup.body.error?.code, duplicate).toBe("pattern_taken");
      expect(dup.body.error?.message ?? "", duplicate).not.toMatch(/UNIQUE|email_sender_allowlist/i);
    }

    // Store-level race guard: direct duplicate insert also raises 409 pattern_taken, never raw SqliteError.
    const store = createEmailStore(sql);
    expect(() => store.addAllowlistEntry(channelId, "@trusted.example", null)).toThrow(
      expect.objectContaining({ code: "pattern_taken", status: 409 }),
    );
  });
});
