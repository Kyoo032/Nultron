import { ApiError, decryptJson, encryptJson, isEnvelope, isServerMode, type TenantContext } from "@agentforge/core";
import { getLocalVaultKey } from "@agentforge/db/vault-key";
import { log } from "./log";
import { loadSettings } from "./settings-store";
import { tenantStateBackend } from "./tenant-state-store";

export type AllowlistScope =
  | (Pick<TenantContext, "tenantId"> & { workspaceId?: string })
  | string
  | null
  | undefined;

const MODEL_ALLOWLIST_KEY = "model_allowlist" as const;

type PersistedAllowlistPayload = {
  allowlist: string[];
};

const PORTAL_MODEL_ALLOWLISTS = new Map<string, readonly string[]>();

function normalizeAllowlist(allowlist: readonly string[]): string[] {
  return allowlist.map((model) => model.trim()).filter((model) => model.length > 0);
}

function isMissingBackend(error: unknown): boolean {
  return error instanceof ApiError && error.code === "tenant_state_backend_missing";
}

function readPersistedAllowlist(tenantId: string): readonly string[] | undefined {
  let stored: ReturnType<ReturnType<typeof tenantStateBackend>["read"]>;
  try {
    stored = tenantStateBackend().read(tenantId, MODEL_ALLOWLIST_KEY);
  } catch (error) {
    if (isMissingBackend(error)) {
      return undefined;
    }
    throw error;
  }
  if (!stored) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored.value);
  } catch {
    throw new ApiError("model_allowlist_corrupt", "Stored model allowlist could not be verified.", 500);
  }
  if (!isEnvelope(parsed)) {
    throw new ApiError("model_allowlist_corrupt", "Stored model allowlist is not a sealed envelope.", 500);
  }
  let payload: PersistedAllowlistPayload;
  try {
    payload = decryptJson<PersistedAllowlistPayload>(parsed, getLocalVaultKey());
  } catch {
    throw new ApiError("model_allowlist_corrupt", "Stored model allowlist could not be decrypted.", 500);
  }
  if (!payload || !Array.isArray(payload.allowlist) || !payload.allowlist.every((item) => typeof item === "string")) {
    throw new ApiError("model_allowlist_corrupt", "Stored model allowlist payload is malformed.", 500);
  }
  const normalized = normalizeAllowlist(payload.allowlist);
  PORTAL_MODEL_ALLOWLISTS.set(tenantId, normalized);
  return normalized;
}

export function recordTenantModelAllowlist(
  tenantId: string,
  allowlist: readonly string[] | null | undefined,
): void {
  if (allowlist === null || allowlist === undefined) {
    return;
  }
  const normalized = normalizeAllowlist(allowlist);
  PORTAL_MODEL_ALLOWLISTS.set(tenantId, normalized);
  try {
    const envelope = encryptJson({ allowlist: normalized }, getLocalVaultKey());
    tenantStateBackend().write(tenantId, MODEL_ALLOWLIST_KEY, `${JSON.stringify(envelope)}\n`);
  } catch (error) {
    log.warn("model_allowlist_not_persisted", {
      tenantId,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

export function clearTenantModelAllowlist(tenantId: string, options?: { persisted?: boolean }): void {
  PORTAL_MODEL_ALLOWLISTS.delete(tenantId);
  if (options?.persisted === true) {
    try {
      tenantStateBackend().remove(tenantId, MODEL_ALLOWLIST_KEY);
    } catch (error) {
      if (!isMissingBackend(error)) {
        throw error;
      }
    }
  }
}

export function tenantModelAllowlist(scope: AllowlistScope): readonly string[] | null {
  if (scope && typeof scope === "object") {
    const cached = PORTAL_MODEL_ALLOWLISTS.get(scope.tenantId);
    if (cached !== undefined) {
      return cached;
    }
    const persisted = readPersistedAllowlist(scope.tenantId);
    if (persisted !== undefined) {
      return persisted;
    }
    try {
      return loadSettings({ tenantId: scope.tenantId, workspaceId: scope.workspaceId ?? "" }).modelAllowlist ?? null;
    } catch (error) {
      if (isMissingBackend(error)) {
        return null;
      }
      throw error;
    }
  }
  if (isServerMode()) {
    return null;
  }
  return loadSettings(scope).modelAllowlist ?? null;
}

export function tenantAllowedModelIds(scope: AllowlistScope): ReadonlySet<string> | null {
  const allowlist = tenantModelAllowlist(scope);
  if (!allowlist || allowlist.length === 0) {
    return null;
  }
  return new Set(allowlist.map((model) => model.trim().toLowerCase()));
}
