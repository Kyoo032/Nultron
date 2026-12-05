import { reportAuditEvent, type TenantContext } from "@agentforge/core";
import { type NoticeDelivery, type OwnerNoticeKind, sanitizeNoticeDetail, sendSecurityNoticeEmail } from "./email/notices";
import { TelegramClient } from "./telegram";

async function webhook(url: string | undefined, kind: OwnerNoticeKind, detail: string, at: string): Promise<NoticeDelivery> {
  if (!url) return "unconfigured";
  try {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password) return "failed";
    const response = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ kind, detail, at }),
    });
    await response.body?.cancel();
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

async function telegram(token: string | undefined, chat: string | undefined, detail: string): Promise<NoticeDelivery> {
  if (!token && !chat) return "unconfigured";
  if (!token || !chat) return "failed";
  try {
    await new TelegramClient(token, { timeoutMs: 4000 }).sendMessage(chat, detail);
    return "sent";
  } catch {
    return "failed";
  }
}

export async function notifySecurityOwner(
  tenant: TenantContext,
  kind: "gateway_key_changed" | "spend_spike",
  detail: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const safeDetail = sanitizeNoticeDetail(detail);
  const [email, outboundWebhook, outboundTelegram] = await Promise.all([
    sendSecurityNoticeEmail(tenant.workspaceId, kind, safeDetail, env),
    webhook(env.AGENTFORGE_SECURITY_NOTICE_WEBHOOK_URL, kind, safeDetail, at),
    telegram(env.AGENTFORGE_SECURITY_NOTICE_TELEGRAM_TOKEN, env.AGENTFORGE_SECURITY_NOTICE_TELEGRAM_CHAT_ID, safeDetail),
  ]);
  reportAuditEvent({
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    actorKind: "system",
    event: "security.notice",
    targetKind: kind,
    targetId: `${safeDetail} [email: ${email}; webhook: ${outboundWebhook}; Telegram: ${outboundTelegram}]`,
    outcome: email === "sent" ? "ok" : "failed",
    at: now,
  });
}
