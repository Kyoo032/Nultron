import { and, asc, desc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import { agents, checkpointWalTruncate, db, messages, runs, threads, toolInvocations } from "@agentforge/db";
import type { ContentPart, InputModality, TenantContext } from "@agentforge/core";
import { ApiError, DEFAULT_CHAT_SLUG, isDefaultChatAgent, openPayload, sealPayload } from "@agentforge/core";
import { getLocalVaultKey } from "@agentforge/db/vault-key";
import { defaultThreadTitle, isDefaultThreadTitle, titleFromParts } from "./thread-title";
import { isSealedThreadTitle, openThreadTitle, sealThreadTitle } from "./thread-title-seal";
import { localeForRun } from "./run-context";
import { deleteSourceByOrigin } from "./knowledge";
import { removeGraphForThread } from "./knowledge-graph-prune";
import { dropDelegationsForThread } from "./delegation/session-store";
import { messageText } from "./message-text";
import { log } from "./log";

export { isSealedThreadTitle, openThreadTitle, sealThreadTitle };

const PREVIEW_MAX = 80;
const READ_MESSAGE_MAX = 2_000;
const READ_TRANSCRIPT_MAX = 12_000;

function sealJson(value: unknown): unknown {
  if (value == null) {
    return value;
  }
  return sealPayload(value, getLocalVaultKey());
}

function openJson(value: unknown): unknown {
  if (value == null) {
    return value;
  }
  const key = getLocalVaultKey();
  try {
    return openPayload(value, key);
  } catch {
    return value;
  }
}

export async function createThread(tenant: TenantContext, agentId: string, title?: string) {
  const plainTitle = title ?? defaultThreadTitle(localeForRun());
  const [row] = await db
    .insert(threads)
    .values({
      organizationId: tenant.organizationId,
      workspaceId: tenant.workspaceId,
      agentId,
      userId: tenant.userId,
      title: sealThreadTitle(plainTitle),
    })
    .returning();
  return row ? { ...row, title: openThreadTitle(row.title) } : row;
}

export async function getThread(tenant: TenantContext, threadId: string) {
  const rows = await db
    .select()
    .from(threads)
    .where(
      and(
        eq(threads.organizationId, tenant.organizationId),
        // Workspaces are desks; a thread is only visible from the desk that owns it.
        eq(threads.workspaceId, tenant.workspaceId),
        eq(threads.userId, tenant.userId),
        eq(threads.id, threadId),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row ? { ...row, title: openThreadTitle(row.title) } : null;
}

export async function listThreads(tenant: TenantContext, agentId: string) {
  const rows = await db
    .select()
    .from(threads)
    .where(
      and(
        eq(threads.organizationId, tenant.organizationId),
        eq(threads.agentId, agentId),
        eq(threads.userId, tenant.userId),
      ),
    )
    .orderBy(desc(threads.createdAt));
  return rows.map((row) => ({ ...row, title: openThreadTitle(row.title) }));
}

export type WorkspaceThreadScope = "chat" | "agent" | "all";

export async function listWorkspaceThreads(
  tenant: TenantContext,
  options: {
    limit?: number;
    scope?: WorkspaceThreadScope;
    agentId?: string;
    allowedAgentIds?: readonly string[] | null;
  } = {},
) {
  const limit = options.limit ?? 40;
  const scope = options.scope ?? "all";
  const allowedAgentIds = options.allowedAgentIds == null ? null : [...new Set(options.allowedAgentIds)];
  if (allowedAgentIds?.length === 0) {
    return [];
  }
  const conditions = [
    eq(threads.organizationId, tenant.organizationId),
    eq(threads.workspaceId, tenant.workspaceId),
    eq(threads.userId, tenant.userId),
  ];
  if (allowedAgentIds) {
    conditions.push(inArray(threads.agentId, allowedAgentIds));
  }
  if (scope === "agent" && options.agentId) {
    conditions.push(eq(threads.agentId, options.agentId));
  } else if (scope === "chat") {
    conditions.push(eq(agents.slug, DEFAULT_CHAT_SLUG));
  }

  const rows = await db
    .select({
      id: threads.id,
      title: threads.title,
      agentId: threads.agentId,
      createdAt: threads.createdAt,
      agentName: agents.name,
      agentSlug: agents.slug,
    })
    .from(threads)
    .innerJoin(agents, eq(agents.id, threads.agentId))
    .where(and(...conditions))
    .orderBy(desc(threads.createdAt))
    .limit(limit);

  const opened = rows.map((row) => ({ ...row, title: openThreadTitle(row.title) }));
  if (scope === "agent" && !options.agentId) {
    return opened.filter((row) => !isDefaultChatAgent({ slug: row.agentSlug }));
  }
  return opened;
}

export async function deleteThread(tenant: TenantContext, threadId: string): Promise<boolean> {
  const thread = await getThread(tenant, threadId);
  if (!thread) {
    return false;
  }
  await db
    .delete(threads)
    .where(
      and(
        eq(threads.organizationId, tenant.organizationId),
        eq(threads.workspaceId, tenant.workspaceId),
        eq(threads.userId, tenant.userId),
        eq(threads.id, threadId),
      ),
    );
  // The thread's Knowledge work card goes with it; otherwise a deleted conversation keeps being
  // retrieved. So do its graph node, the `retrieved` / `cites` edges pointing at it and the
  // retrieval rows recorded against it — a deleted thread used to stay in the graph forever, with
  // every edge intact, because nothing on this path had ever touched the projections.
  try {
    deleteSourceByOrigin(tenant, { kind: "thread", id: threadId });
    removeGraphForThread(tenant, threadId);
    dropDelegationsForThread(tenant, threadId);
  } catch (error) {
    log.warn("threads_knowledge_card_not_dropped", {
      threadId,
      detail: error instanceof Error ? error.message : "unknown",
    });
  }
  checkpointWalTruncate();
  return true;
}

export type PastSessionSummary = {
  id: string;
  title: string;
  createdAt: Date;
  preview: string | null;
};

/**
 * Thread rows read per page while collecting named sessions. Titles are sealed and the "is this
 * still a default title" test runs on the opened value, so the filter cannot move into SQL; paging
 * keeps a long-lived agent from opening every thread it ever had just to list the newest few.
 */
export function pastSessionsPageSize(limit: number): number {
  return Math.max(limit * 4, 32);
}

export type ListPastSessionsOptions = {
  /**
   * Whether to read each session's first user message for `preview` (one `messages` query and one
   * AES-GCM open per session). Default true. `formatPastSessionsHint`, which runs on every Chat
   * turn and never shows a preview, passes false and gets `preview: null`.
   */
  includePreview?: boolean;
};

export async function listPastSessionsForAgent(
  tenant: TenantContext,
  agentId: string,
  excludeThreadId: string,
  limit = 12,
  options: ListPastSessionsOptions = {},
): Promise<PastSessionSummary[]> {
  const includePreview = options.includePreview ?? true;
  const named: Array<{ id: string; title: string; createdAt: Date }> = [];
  const want = Math.max(0, limit);
  const pageSize = pastSessionsPageSize(want);
  let cursor: { createdAt: Date; rowid: number } | null = null;
  while (named.length < want) {
    const page: Array<{ id: string; title: string; createdAt: Date; rowid: number }> = await db
      .select({
        id: threads.id,
        title: threads.title,
        createdAt: threads.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(threads)
      .where(
        cursor
          ? and(
              eq(threads.organizationId, tenant.organizationId),
              eq(threads.agentId, agentId),
              eq(threads.userId, tenant.userId),
              ne(threads.id, excludeThreadId),
              or(
                lt(threads.createdAt, cursor.createdAt),
                and(eq(threads.createdAt, cursor.createdAt), lt(sql`rowid`, cursor.rowid)),
              ),
            )
          : and(
              eq(threads.organizationId, tenant.organizationId),
              eq(threads.agentId, agentId),
              eq(threads.userId, tenant.userId),
              ne(threads.id, excludeThreadId),
            ),
      )
      // Matching DESC on both `created_at` and `rowid` lets SQLite walk
      // `threads_org_user_agent_created_idx` backwards with zero temp B-tree sort, while keyset
      // pagination prevents inserts/deletes between pages from skipping or duplicating rows.
      .orderBy(desc(threads.createdAt), desc(sql`rowid`))
      .limit(pageSize);
    for (const row of page) {
      const title = openThreadTitle(row.title);
      if (!isDefaultThreadTitle(title)) {
        named.push({ id: row.id, title, createdAt: row.createdAt });
        if (named.length >= want) {
          break;
        }
      }
    }
    const last = page.at(-1);
    if (!last || page.length < pageSize) {
      break;
    }
    cursor = { createdAt: last.createdAt, rowid: Number(last.rowid) };
  }

  const summaries: PastSessionSummary[] = [];
  for (const row of named) {
    if (!includePreview) {
      summaries.push({ id: row.id, title: row.title, createdAt: row.createdAt, preview: null });
      continue;
    }
    const [firstUser] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, tenant.organizationId),
          eq(messages.threadId, row.id),
          eq(messages.role, "user"),
        ),
      )
      .orderBy(asc(messages.createdAt))
      .limit(1);
    const opened = firstUser ? openJson(firstUser.content) : null;
    const previewSource = opened ? (titleFromParts(opened) ?? messageText(opened)) : null;
    const preview =
      previewSource && previewSource.length > PREVIEW_MAX
        ? `${previewSource.slice(0, PREVIEW_MAX - 1).trimEnd()}…`
        : previewSource;
    summaries.push({ id: row.id, title: row.title, createdAt: row.createdAt, preview });
  }
  return summaries;
}

export async function readPastSessionMessages(
  tenant: TenantContext,
  agentId: string,
  sessionId: string,
): Promise<{ title: string; messages: Array<{ role: string; text: string }> } | null> {
  const thread = await getThread(tenant, sessionId);
  if (!thread || thread.agentId !== agentId) {
    return null;
  }
  const rows = await listMessages(tenant, sessionId);
  const transcript: Array<{ role: string; text: string }> = [];
  let totalChars = 0;
  for (const row of rows) {
    if (row.role !== "user" && row.role !== "assistant") {
      continue;
    }
    const text = messageText(row.content);
    if (!text) {
      continue;
    }
    const clipped = text.length > READ_MESSAGE_MAX ? `${text.slice(0, READ_MESSAGE_MAX - 1).trimEnd()}…` : text;
    if (totalChars + clipped.length > READ_TRANSCRIPT_MAX) {
      break;
    }
    totalChars += clipped.length;
    transcript.push({ role: row.role, text: clipped });
  }
  return { title: thread.title, messages: transcript };
}

export async function setThreadTitleFromParts(tenant: TenantContext, threadId: string, parts: unknown) {
  const title = titleFromParts(parts);
  if (!title) {
    return;
  }
  const thread = await getThread(tenant, threadId);
  if (!thread || !isDefaultThreadTitle(thread.title)) {
    return;
  }
  await db
    .update(threads)
    .set({ title: sealThreadTitle(title) })
    .where(and(eq(threads.organizationId, tenant.organizationId), eq(threads.id, threadId)));
}

export async function listMessages(tenant: TenantContext, threadId: string) {
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.organizationId, tenant.organizationId), eq(messages.threadId, threadId)))
    .orderBy(asc(messages.createdAt));
  return rows.map((row) => ({ ...row, content: openJson(row.content) }));
}

export async function insertMessage(
  tenant: TenantContext,
  threadId: string,
  role: "user" | "assistant",
  content: ContentPart[],
) {
  const [row] = await db
    .insert(messages)
    .values({
      organizationId: tenant.organizationId,
      threadId,
      role,
      content: sealJson(content),
    })
    .returning();
  if (!row) {
    return row;
  }
  return { ...row, content: openJson(row.content) };
}

export async function insertRun(
  tenant: TenantContext,
  threadId: string,
  agentVersionId: string,
  modality: InputModality,
) {
  const [row] = await db
    .insert(runs)
    .values({
      organizationId: tenant.organizationId,
      threadId,
      agentVersionId,
      modality,
      status: "streaming",
    })
    .returning();
  return row;
}

/**
 * Terminal transition for a run. Only a `streaming` row is updated, so whichever of the watchdog,
 * the client abort, or the model completion settles first wins and the others are no-ops.
 * Returns whether this call performed the transition.
 */
export async function finishRun(
  tenant: TenantContext,
  runId: string,
  status: "completed" | "failed",
  error?: string,
  usage?: Record<string, unknown> | null,
): Promise<boolean> {
  const rows = await db
    .update(runs)
    .set({
      status,
      error: error ?? null,
      finishedAt: new Date(),
      ...(usage ? { usage } : {}),
    })
    .where(and(eq(runs.organizationId, tenant.organizationId), eq(runs.id, runId), eq(runs.status, "streaming")))
    .returning({ id: runs.id });
  return rows.length > 0;
}

export async function listRunUsage(tenant: TenantContext) {
  return db
    .select({ usage: runs.usage, startedAt: runs.startedAt })
    .from(runs)
    .where(eq(runs.organizationId, tenant.organizationId));
}

export async function insertToolInvocation(
  tenant: TenantContext,
  runId: string,
  toolKey: string,
  input: unknown,
  output: unknown,
  status: string,
) {
  await db.insert(toolInvocations).values({
    organizationId: tenant.organizationId,
    runId,
    toolKey,
    input: sealJson(input),
    output: sealJson(output),
    status,
  });
}

export function requireThread(thread: unknown, message = "Thread not found") {
  if (!thread) {
    throw new ApiError("not_found", message, 404);
  }
  return thread;
}
