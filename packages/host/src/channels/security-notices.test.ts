import { installAuditWriter, type AuditEventInput, type TenantContext } from "@agentforge/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifySecurityOwner } from "./security-notices";

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("./email/notices", async (importOriginal) => ({
  ...await importOriginal<typeof import("./email/notices")>(),
  sendSecurityNoticeEmail: sendEmail,
}));

describe("security notice delivery", () => {
  afterEach(() => {
    installAuditWriter(null);
    vi.unstubAllGlobals();
  });

  it("records the key transition and independent delivery results in Activity when email is unconfigured", async () => {
    const rows: AuditEventInput[] = [];
    installAuditWriter((row) => rows.push(row));
    sendEmail.mockResolvedValue("unconfigured");
    const fetchNotice = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchNotice);
    const tenant = { tenantId: "tenant", organizationId: "org", workspaceId: "desk" } as TenantContext;
    const detail = "Gateway API key replaced (key:1234abcd -> key:abcd5678)";
    await notifySecurityOwner(tenant, "gateway_key_changed", detail, {
      AGENTFORGE_SECURITY_NOTICE_WEBHOOK_URL: "https://webhook.example.test/notice",
    });
    expect(fetchNotice).toHaveBeenCalledOnce();
    expect(fetchNotice).toHaveBeenCalledWith(new URL("https://webhook.example.test/notice"), expect.objectContaining({ redirect: "error" }));
    expect(rows).toMatchObject([{
      tenantId: "tenant", orgId: "org", event: "security.notice",
      targetId: expect.stringContaining(`${detail} [email: unconfigured; webhook: sent; Telegram: unconfigured]`),
      outcome: "failed",
    }]);
  });
});
