/**
 * Regression suite for F5b email channel runtime guards & org-scoped webhook auditing:
 * - `admitRun` saturation resolves to `{ kind: "refused", reason: "busy" }` without throwing,
 *   releases any spend reservation, unmarks `email_inbound_seen` for retry, and emits an org-scoped
 *   `channel.trigger` audit event.
 * - SEC-05 `admitInternalGenerativeCall` enforces daily spend caps and generative RPM limits.
 * - `runtime.execute` receives `untrusted: true` so Layer 2 spotlight taint starts armed.
 */
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-email-run-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "ai";
process.env.AGENTFORGE_SECRETS_KEY = "5b1e9d3c7a2f4086b1d9e5c3a7f20468d1b9e5c3a7f2046851d9e3c7a5b20f4c";
process.env.AGENTFORGE_SERVER = "1";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

import type { AgentRuntime, TenantContext } from "@agentforge/core";

type ExecuteInput = Parameters<AgentRuntime["execute"]>[0];
import { listAuditEvents } from "../../audit/store";
import { runGatewayCheck } from "../../gateway-gate";
import { activeRuns, admitRun, MAX_RUNS_PER_TENANT_ENV } from "../../run-limits";
import { loadSettings, saveSettings } from "../../settings-store";
import {
  DAILY_SPEND_CAP_ENV,
  GEN_TEXT_BURST_ENV,
  GEN_TEXT_RPM_ENV,
  inFlightSpendMicros,
  resetSpendGuardState,
} from "../../spend-guard";
import { createThread, listMessages } from "../../threads";
import type { HostRequest } from "../../types";
import { handleEmailWebhook, resetDefaultEmailSenderCap } from "./inbound";
import { EMAIL_SIGNATURE_HEADER, EMAIL_WEBHOOK_SECRET_ENV } from "./path";
import { runEmailReply } from "./run";
import { createEmailStore, type EmailStore } from "./store";

const SECRET = "email-run-webhook-secret";
const PARTNER = "email-run-tenant";
const ORG_A = { tenantId: PARTNER, orgId: "email-org-a", userId: "email-owner-a" };
const ORG_B = { tenantId: PARTNER, orgId: "email-org-b", userId: "email-owner-b" };

let sql: typeof import("@agentforge/db").sql;
let tenantA: TenantContext;
let agentIdA: string;
let store: EmailStore;

function webhookRequest(payload: unknown): HostRequest {
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  const sig = `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`;
  return {
    method: "POST",
    path: "/api/v1/channels/email/webhook",
    query: {},
    params: {},
    headers: { [EMAIL_SIGNATURE_HEADER]: sig },
    rawBody: raw,
  } as HostRequest;
}

beforeAll(async () => {
  const db = await import("@agentforge/db");
  await import("../../audit/install");
  await import("../../tenant-state-db");
  await import("../../entitlement-db");
  sql = db.sql;
  const provA = await db.ensurePortalOwner(db.db, { ...ORG_A, role: "owner" });
  await db.ensurePortalOwner(db.db, { ...ORG_B, role: "owner" });
  tenantA = {
    tenantId: PARTNER,
    organizationId: ORG_A.orgId,
    workspaceId: provA.workspaceId,
    userId: ORG_A.userId,
    role: "owner",
  };
  // Open the server-mode gateway gate for tenantA with a saved key + verified "ok" verdict.
  saveSettings({ openaiApiKey: "sk-email-run-test-key-1234567890" }, tenantA);
  await runGatewayCheck(loadSettings(tenantA), {
    tenant: tenantA,
    envRuntime: "ai",
    prechecked: { status: "ok", checkedAt: new Date().toISOString() },
  });
  const agentRow = sql
    .prepare("SELECT id FROM agents WHERE workspace_id = ? AND organization_id = ? LIMIT 1")
    .get(tenantA.workspaceId, tenantA.organizationId) as { id: string } | undefined;
  if (agentRow) {
    agentIdA = agentRow.id;
  } else {
    agentIdA = "agent-email-run-a";
    const versionId = "ver-email-run-a";
    sql
      .prepare(
        `INSERT INTO agents (id, organization_id, workspace_id, name, slug, description, visibility, created_by_user_id, current_version_id, created_at, updated_at)
         VALUES (?, ?, ?, 'Mail Bot', 'mail-bot', '', 'private', ?, ?, 1, 1)`,
      )
      .run(agentIdA, tenantA.organizationId, tenantA.workspaceId, tenantA.userId, versionId);
    sql
      .prepare(
        `INSERT INTO agent_versions (id, agent_id, organization_id, version, system_prompt, model, input_modalities, config, created_at)
         VALUES (?, ?, ?, 1, 'You answer emails.', 'stub-model', '["text"]', '{}', 1)`,
      )
      .run(versionId, agentIdA, tenantA.organizationId);
  }
  store = createEmailStore(sql);
});

afterEach(() => {
  delete process.env[MAX_RUNS_PER_TENANT_ENV];
  delete process.env[DAILY_SPEND_CAP_ENV];
  delete process.env[GEN_TEXT_RPM_ENV];
  delete process.env[GEN_TEXT_BURST_ENV];
  resetSpendGuardState();
  resetDefaultEmailSenderCap();
});

afterAll(() => {
  sql?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("runEmailReply guards & taint", () => {
  it("handles admitRun saturation cleanly inside try, releases spend reservation, unmarks seen, and writes org-scoped audit", async () => {
    process.env[MAX_RUNS_PER_TENANT_ENV] = "1";
    const thread = await createThread(tenantA, agentIdA, "Busy test");
    const holdSlot = admitRun(tenantA);
    try {
      const result = await runEmailReply({ tenant: tenantA, threadId: thread.id, body: "Hello while busy" });
      expect(result).toEqual({ kind: "refused", reason: "busy" });
      expect(inFlightSpendMicros(tenantA)).toBe(0);
      // No message was stored when refused before run admission.
      expect(await listMessages(tenantA, thread.id)).toHaveLength(0);

      // End-to-end through handleEmailWebhook: seen is unmarked and audit carries org_id.
      const channel = store.createChannel({
        workspaceId: tenantA.workspaceId,
        agentId: agentIdA,
        address: "busy-bot@mail.example.com",
        unknownSenderPolicy: "ignore",
      });
      store.addAllowlistEntry(channel.id, "alice@company.com", tenantA.userId);
      const env = { ...process.env, [EMAIL_WEBHOOK_SECRET_ENV]: SECRET } as NodeJS.ProcessEnv;
      const res = await handleEmailWebhook(
        webhookRequest({
          provider_message_id: "pm-busy-1",
          from: "alice@company.com",
          to: channel.address,
          headers: { from: "alice@company.com", "message-id": "<busy1@company.com>" },
          subject: "Need update",
          text: "Status please",
        }),
        {
          store,
          db: sql,
          env,
          mailer: { send: async () => undefined },
        },
      );
      expect((res as { status: number }).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Dedupe row was unmarked so the provider's redelivery can succeed later.
      const seenRow = sql
        .prepare("SELECT provider_message_id FROM email_inbound_seen WHERE provider_message_id = ? AND channel_id = ?")
        .get("pm-busy-1", channel.id);
      expect(seenRow).toBeUndefined();

      // Audit trail recorded `channel.trigger` with `org_id = ORG_A.orgId` (invisible to ORG_B).
      const orgAEvents = listAuditEvents(sql, {
        tenantId: PARTNER,
        orgId: ORG_A.orgId,
        event: "channel.trigger",
      });
      expect(orgAEvents.some((e) => e.rule === "busy" && e.outcome === "failed" && e.org_id === ORG_A.orgId)).toBe(
        true,
      );
      const orgBEvents = listAuditEvents(sql, {
        tenantId: PARTNER,
        orgId: ORG_B.orgId,
        event: "channel.trigger",
      });
      expect(orgBEvents).toHaveLength(0);
    } finally {
      holdSlot();
    }
    expect(activeRuns(tenantA)).toBe(0);
  });

  it("enforces SEC-05 spend quota and generative RPM before running or storing messages", async () => {
    const thread = await createThread(tenantA, agentIdA, "Spend guard test");
    let runtimeCalled = false;
    const spyRuntime = (): AgentRuntime =>
      ({
        execute: async () => {
          runtimeCalled = true;
          return { text: "should not run", steps: 0, toolCalls: 0, finishReason: "stop" };
        },
      }) as unknown as AgentRuntime;

    // Daily spend cap below the $0.05 unpriced reserve blocks immediately.
    process.env[DAILY_SPEND_CAP_ENV] = "0.01";
    const overQuota = await runEmailReply({
      tenant: tenantA,
      threadId: thread.id,
      body: "Please summarize",
      createRuntime: spyRuntime,
    });
    expect(overQuota).toEqual({ kind: "refused", reason: "spend_quota" });
    expect(runtimeCalled).toBe(false);
    expect(activeRuns(tenantA)).toBe(0);
    expect(inFlightSpendMicros(tenantA)).toBe(0);
    expect(await listMessages(tenantA, thread.id)).toHaveLength(0);

    // Generative RPM cap blocks excess bursts cleanly too.
    delete process.env[DAILY_SPEND_CAP_ENV];
    resetSpendGuardState();
    process.env[GEN_TEXT_RPM_ENV] = "1";
    process.env[GEN_TEXT_BURST_ENV] = "1";
    const first = await runEmailReply({
      tenant: tenantA,
      threadId: thread.id,
      body: "First question",
      createRuntime: () =>
        ({
          execute: async (exec: ExecuteInput) => {
            exec.onEvent({ type: "assistant.delta", text: "First answer." });
            return { text: "First answer.", steps: 1, toolCalls: 0, finishReason: "stop" };
          },
        }) as unknown as AgentRuntime,
    });
    expect(first).toEqual({ kind: "answered", text: "First answer." });
    const second = await runEmailReply({
      tenant: tenantA,
      threadId: thread.id,
      body: "Second question right away",
      createRuntime: spyRuntime,
    });
    expect(second).toEqual({ kind: "refused", reason: "busy" });
    expect(runtimeCalled).toBe(false);
    expect(activeRuns(tenantA)).toBe(0);
  });

  it("passes untrusted: true to runtime.execute for every inbound email run", async () => {
    const thread = await createThread(tenantA, agentIdA, "Untrusted flag test");
    const captured: ExecuteInput[] = [];
    const result = await runEmailReply({
      tenant: tenantA,
      threadId: thread.id,
      body: "External customer message",
      createRuntime: () =>
        ({
          execute: async (exec: ExecuteInput) => {
            captured.push(exec);
            exec.onEvent({ type: "assistant.delta", text: "Safe reply." });
            return { text: "Safe reply.", steps: 1, toolCalls: 0, finishReason: "stop" };
          },
        }) as unknown as AgentRuntime,
    });

    expect(result).toEqual({ kind: "answered", text: "Safe reply." });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.untrusted).toBe(true);
    expect(activeRuns(tenantA)).toBe(0);
    expect(inFlightSpendMicros(tenantA)).toBe(0);
  });
});
