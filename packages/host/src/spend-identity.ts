import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { resolveProviderKeys, type TenantContext } from "@agentforge/core";
import { loadSettings, tenantFingerprintKey } from "./settings-store";

const scope = new AsyncLocalStorage<{ tenant: TenantContext; key: string | null }>();

export function withGatewaySpendKey<T>(tenant: TenantContext, fn: () => T): T {
  return scope.run({ tenant, key: gatewaySpendKey(tenant) }, fn);
}

export function gatewaySpendKey(tenant: TenantContext): string | null {
  const active = scope.getStore();
  if (active && active.tenant.tenantId === tenant.tenantId &&
    active.tenant.organizationId === tenant.organizationId && active.tenant.workspaceId === tenant.workspaceId) {
    return active.key;
  }
  const key = resolveProviderKeys(loadSettings(tenant)).openai;
  return key ? createHmac("sha256", tenantFingerprintKey(tenant.organizationId))
    .update("gateway-spend-v1\0").update(key).digest("hex") : null;
}
