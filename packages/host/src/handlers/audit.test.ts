import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import { notifyWorkspaceOwner, sanitizeNoticeDetail } from "../channels/email/notices";
import type { EmailChannelRow, EmailStore } from "../channels/email/store";
import type { HostRequest, HostResult } from "../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-audit-notices-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "8".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.OPENAI_API_KEY;
delete process.env.AGENTFORGE_SERVER;

let dispatch: (request: HostRequest) => Promise<HostResult>;

beforeAll(async () => {
  ({ dispatch } = await import("../router"));
}, ROUTER_IMPORT_BUDGET_MS);

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("SEC-10 audit handler actorId fallback", () => {
  it("does not proxy Portal sign-in activity on a standalone desk", async () => {
    const response = await dispatch({
      method: "GET",
      path: "/api/v1/audit/portal-auth",
      query: {},
      params: {},
      headers: {},
    });
    expect(response.status).toBe(404);
  });

  it("falls back to tenant.userId on audit.read and audit.export when request.session is absent", async () => {
    const readRes = await dispatch({
      method: "GET",
      path: "/api/v1/audit/events",
      query: {},
      params: {},
      headers: {},
    });
    expect(readRes.type).toBe("json");
    expect(readRes.status).toBe(200);

    const exportRes = await dispatch({
      method: "GET",
      path: "/api/v1/audit/export",
      query: { format: "jsonl" },
      params: {},
      headers: {},
    });
    expect(exportRes.type).toBe("bytes");
    expect(exportRes.status).toBe(200);

    const { sql } = await import("@agentforge/db");
    const rows = sql
      .prepare(
        "SELECT event, actor_id FROM audit_events WHERE event IN ('audit.read', 'audit.export') ORDER BY seq DESC LIMIT 2",
      )
      .all() as Array<{ event: string; actor_id: string | null }>;
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.actor_id).toBeTruthy();
    }
  });
});

describe("SEC-02 owner notice sanitization and workspace delivery", () => {
  it("scrubs secrets, PII, and control characters and truncates safely", () => {
    const raw =
      "Key sk-live-secret1234567890abcdef replaced by alice@company.example NIK 3174051508950001\u0000\u0007 " +
      "x".repeat(2_000);
    const clean = sanitizeNoticeDetail(raw, 200);
    expect(clean.length).toBeLessThanOrEqual(200);
    expect(clean).not.toContain("sk-live-secret1234567890abcdef");
    expect(clean).not.toContain("alice@company.example");
    expect(clean).not.toContain("3174051508950001");
    expect(
      [...clean].every((ch) => {
        const code = ch.charCodeAt(0);
        return (code >= 0x20 && code !== 0x7f) || code === 0x09 || code === 0x0a || code === 0x0d;
      }),
    ).toBe(true);
  });

  it("delivers sanitized gateway_key_changed notices via active workspace email channel and no-ops when unconfigured", async () => {
    const { getTenant } = await import("../tenant");
    const tenant = await getTenant({});

    // Unconfigured store -> no-op returns false without throwing.
    const emptyStore = { listChannels: () => [] } as unknown as EmailStore;
    expect(
      await notifyWorkspaceOwner({
        workspaceId: tenant.workspaceId,
        kind: "gateway_key_changed",
        detail: "Replaced key:11111111 -> key:22222222",
        store: emptyStore,
      }),
    ).toBe(false);

    // Configured channel + mailer + owner email -> delivers sanitized subject & body.
    const { sql } = await import("@agentforge/db");
    sql.prepare("UPDATE user SET email = ? WHERE id = ?").run("owner@example.com", tenant.userId);
    const sent: Array<{ to: string; subject: string; text: string }> = [];
    const channel: EmailChannelRow = {
      id: "ch-1",
      workspaceId: tenant.workspaceId,
      address: "desk@mail.example.com",
      status: "active",
      createdAt: Date.now(),
    } as EmailChannelRow;
    const store = { listChannels: () => [channel] } as unknown as EmailStore;
    const delivered = await notifyWorkspaceOwner({
      workspaceId: tenant.workspaceId,
      kind: "gateway_key_changed",
      detail: "Gateway key replaced (key:11111111 -> key:22222222). Raw sk-shouldnotappear1234567890",
      store,
      mailer: {
        async send(msg) {
          sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
        },
      },
    });
    expect(delivered).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("owner@example.com");
    expect(sent[0]?.subject).toContain("Gateway API key changed");
    expect(sent[0]?.text).toContain("key:11111111 -> key:22222222");
    expect(sent[0]?.text).not.toContain("sk-shouldnotappear1234567890");
  });
});
