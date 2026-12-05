import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import { redactSecrets, type AuditEventInput } from "@agentforge/core";

export type AuditRequestMetadata = { clientIp: string | null; userAgent: string | null };
const context = new AsyncLocalStorage<AuditRequestMetadata>();

export function withAuditRequestMetadata<T>(ip: string | null, agent: string | undefined, run: () => T): T {
  return context.run({
    clientIp: ip && isIP(ip) ? ip : null,
    userAgent: agent ? redactSecrets(agent.slice(0, 256)).replace(/\p{Cc}/gu, " ").slice(0, 256) : null,
  }, run);
}

export function requestMetadataFor(event: AuditEventInput): AuditRequestMetadata | undefined {
  switch (event.event) {
    case "settings.change":
      if (event.targetId !== "openaiApiKey") return undefined;
      break;
    case "settings.reset":
    case "gateway.key_rollback":
    case "thread.delete":
    case "knowledge.delete":
    case "channel.connect":
    case "channel.disconnect":
      break;
    default:
      return undefined;
  }
  return context.getStore();
}
