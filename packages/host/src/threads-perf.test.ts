import { afterEach, describe, expect, it, vi } from "vitest";
import type { TenantContext } from "@agentforge/core";
import { sql } from "@agentforge/db";
import { formatPastSessionsHint } from "./session-recall";
import { agentService, getTenant } from "./tenant";
import { createThread, insertMessage, listPastSessionsForAgent, pastSessionsPageSize } from "./threads";

/** A user of its own, so threads other suites left in the shared desk never show up here. */
async function isolatedTenant(): Promise<{ tenant: TenantContext; agentId: string }> {
  const base = await getTenant();
  const ready = await agentService.ensureDefaultChat(base);
  return { tenant: { ...base, userId: `perf-user-${crypto.randomUUID()}` }, agentId: ready.agent.id };
}

/** Pin created_at so ordering is deterministic: higher `order` is newer. */
function setCreatedAt(threadId: string, order: number): void {
  sql.prepare("UPDATE threads SET created_at = ? WHERE id = ?").run(1_800_000_000_000 + order * 1_000, threadId);
}

function messagesQueries(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(([text]) => /\bfrom\s+"?messages"?/i.test(String(text))).length;
}

describe("past sessions on the Chat hot path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("formatPastSessionsHint issues no messages query and matches the preview-reading listing", async () => {
    const { tenant, agentId } = await isolatedTenant();
    const current = await createThread(tenant, agentId, "Current");
    for (let i = 0; i < 10; i += 1) {
      const thread = await createThread(tenant, agentId, `Session ${i}`);
      setCreatedAt(thread.id, i);
      await insertMessage(tenant, thread.id, "user", [{ type: "text", text: `First question ${i}` }]);
    }

    const prepare = vi.spyOn(sql, "prepare");
    const hint = await formatPastSessionsHint(tenant, agentId, current.id);
    expect(messagesQueries(prepare)).toBe(0);
    prepare.mockClear();

    // Same sessions, same order, as the full listing that does read previews.
    const full = await listPastSessionsForAgent(tenant, agentId, current.id, 8);
    expect(messagesQueries(prepare)).toBe(8);
    expect(full.map((s) => s.title)).toEqual(Array.from({ length: 8 }, (_, i) => `Session ${9 - i}`));
    expect(full[0]?.preview).toBe("First question 9");
    for (const [index, session] of full.entries()) {
      expect(hint).toContain(`${index + 1}. "${session.title}"`);
      expect(hint).toContain(`(id: ${session.id})`);
    }
    expect(hint).toContain("Recent sessions:\n");

    const lean = await listPastSessionsForAgent(tenant, agentId, current.id, 8, { includePreview: false });
    expect(lean.map(({ id, title, createdAt }) => ({ id, title, createdAt }))).toEqual(
      full.map(({ id, title, createdAt }) => ({ id, title, createdAt })),
    );
    expect(lean.every((s) => s.preview === null)).toBe(true);
  });

  it("pages past newer default-titled threads instead of loading every thread at once", async () => {
    const { tenant, agentId } = await isolatedTenant();
    const current = await createThread(tenant, agentId, "Current");
    const named: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const thread = await createThread(tenant, agentId, `Older named ${i}`);
      setCreatedAt(thread.id, i);
      named.unshift(thread.id);
    }
    // More untitled threads than one page, all newer than the named ones.
    const untitled = pastSessionsPageSize(2) + 5;
    for (let i = 0; i < untitled; i += 1) {
      const thread = await createThread(tenant, agentId);
      setCreatedAt(thread.id, 100 + i);
    }

    const sessions = await listPastSessionsForAgent(tenant, agentId, current.id, 2, { includePreview: false });
    expect(sessions.map((s) => s.id)).toEqual(named.slice(0, 2));

    const all = await listPastSessionsForAgent(tenant, agentId, current.id, 20, { includePreview: false });
    expect(all.map((s) => s.id)).toEqual(named);
    expect(await listPastSessionsForAgent(tenant, agentId, current.id, 0)).toEqual([]);
  });
});

describe("SQLite tuning and hot-path indexes", () => {
  it("keeps the security pragmas and adds the throughput ones", () => {
    expect(sql.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(sql.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(sql.pragma("secure_delete", { simple: true })).toBe(1);
    expect(sql.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(sql.pragma("journal_size_limit", { simple: true })).toBe(16777216);
    expect(sql.pragma("synchronous", { simple: true })).toBe(1); // NORMAL
    expect(sql.pragma("cache_size", { simple: true })).toBe(-65536);
    expect(sql.pragma("temp_store", { simple: true })).toBe(2); // MEMORY
  });

  it("creates every hot-path index", () => {
    const names = new Set(
      (sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const name of [
      "threads_workspace_idx",
      "threads_org_ws_user_agent_created_idx",
      "messages_org_thread_role_created_idx",
      "knowledge_graph_edges_ws_to_idx",
      "knowledge_retrievals_ws_thread_idx",
      "tenant_usage_tenant_org_at_idx",
    ]) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it("answers the session-preview lookup from the new messages index", () => {
    const detail = (
      sql
        .prepare(
          `EXPLAIN QUERY PLAN SELECT content FROM messages
           WHERE organization_id = ? AND thread_id = ? AND role = ? ORDER BY created_at ASC LIMIT 1`,
        )
        .all("org", "thread", "user") as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join(" | ");
    expect(detail).toMatch(/messages_org_thread_role_created_idx/);
    expect(detail).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
  });
});
