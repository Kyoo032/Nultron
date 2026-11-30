import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import type { HostRequest, HostResult } from "../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-threads-handlers-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "7".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.OPENAI_API_KEY;
delete process.env.AGENTFORGE_SERVER;

let dispatch: (request: HostRequest) => Promise<HostResult>;

async function call(method: string, path: string, body?: unknown) {
  const result = await dispatch({ method, path, query: {}, params: {}, headers: {}, body });
  if (result.type !== "json") {
    throw new Error(`expected json, got ${result.type}`);
  }
  return { status: result.status, body: (result.body ?? {}) as Record<string, unknown> };
}

beforeAll(async () => {
  ({ dispatch } = await import("../router"));
}, ROUTER_IMPORT_BUDGET_MS);

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("SEC-07 thread payload trimming and SEC-10 thread.delete audit", () => {
  it("projects thread/messages/subagents keeping agentId while stripping internal tenant/workspace/user IDs", async () => {
    const chat = await call("GET", "/api/v1/chat");
    expect(chat.status).toBe(200);
    const agentId = (chat.body.agent as { id: string }).id;

    const created = await call("POST", "/api/v1/threads", { agentId, title: "Trim check" });
    expect(created.status).toBe(201);
    const thread = created.body.thread as Record<string, unknown>;
    expect(Object.keys(thread).sort()).toEqual(["agentId", "createdAt", "id", "title"]);
    expect(thread.agentId).toBe(agentId);
    expect(thread).not.toHaveProperty("organizationId");
    expect(thread).not.toHaveProperty("workspaceId");
    expect(thread).not.toHaveProperty("userId");

    const threadId = thread.id as string;

    // Seed one message and one delegated subagent session for this thread.
    const { getTenant } = await import("../tenant");
    const { insertMessage } = await import("../threads");
    const { recordDelegationStart } = await import("../delegation/session-store");
    const tenant = await getTenant({});
    await insertMessage(tenant, threadId, "user", [{ type: "text", text: "hello trimmed world" }]);
    recordDelegationStart(tenant, {
      parentThreadId: threadId,
      childThreadId: `${threadId}-child`,
      agentKey: "research",
      agentKind: "mode",
      agentName: "Research",
      task: "Find facts",
    });

    const fetched = await call("GET", `/api/v1/threads/${threadId}`);
    expect(fetched.status).toBe(200);
    const fetchedThread = fetched.body.thread as Record<string, unknown>;
    expect(Object.keys(fetchedThread).sort()).toEqual(["agentId", "createdAt", "id", "title"]);
    expect(fetchedThread.agentId).toBe(agentId);

    const messages = fetched.body.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    const firstMsg = messages[0] ?? {};
    expect(Object.keys(firstMsg).sort()).toEqual(["content", "createdAt", "id", "role", "threadId"]);
    expect(firstMsg).not.toHaveProperty("organizationId");

    const subagents = fetched.body.subagents as Array<Record<string, unknown>>;
    expect(subagents).toHaveLength(1);
    expect(subagents[0]).not.toHaveProperty("organizationId");
    expect(subagents[0]).not.toHaveProperty("workspaceId");
    expect(subagents[0]).not.toHaveProperty("userId");

    const subRes = await call("GET", `/api/v1/threads/${threadId}/subagents`);
    expect(subRes.status).toBe(200);
    const sessions = subRes.body.sessions as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).not.toHaveProperty("organizationId");
    expect(sessions[0]).not.toHaveProperty("workspaceId");
    expect(sessions[0]).not.toHaveProperty("userId");

    // SEC-10: deleting a thread emits a thread.delete audit row.
    const del = await call("DELETE", `/api/v1/threads/${threadId}`);
    expect(del.status).toBe(200);

    const { sql } = await import("@agentforge/db");
    const audit = sql
      .prepare(
        "SELECT event, target_kind, target_id, outcome FROM audit_events WHERE event = 'thread.delete' ORDER BY seq DESC LIMIT 1",
      )
      .get() as { event: string; target_kind: string; target_id: string; outcome: string } | undefined;
    expect(audit).toEqual({
      event: "thread.delete",
      target_kind: "thread",
      target_id: threadId,
      outcome: "ok",
    });
  });
});
