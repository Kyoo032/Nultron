import { ApiError, decryptJson, encryptJson, isEnvelope, isServerMode, type TenantContext } from "@agentforge/core";
import { getLocalVaultKey } from "@agentforge/db/vault-key";
import { log } from "./log";
import { loadSettings } from "./settings-store";
import { tenantStateBackend } from "./tenant-state-store";

export type AllowlistScope =
  | (Pick<TenantContext, "tenantId"> & { organizationId?: string; workspaceId?: string })
  | string
  | null
  | undefined;

const MODEL_ALLOWLIST_KEY = "model_allowlist" as const;

type PersistedAllowlistPayload = {
  /** Portal-level model allowlist (`[]` means unrestricted by portal). */
  allowlist: string[];
  /** Tenant-wide owner policy allowlist (used when no organizationId is scoped). */
  policyAllowlist?: string[];
  /** Company/organization-scoped owner policy allowlists (`PUT /api/v1/settings/policy`). */
  orgPolicyAllowlists?: Record<string, string[]>;
};

type CachedPolicyAllowlists = {
  tenant?: readonly string[];
  byOrg: Record<string, readonly string[]>;
};

const PORTAL_MODEL_ALLOWLISTS = new Map<string, readonly string[]>();
const POLICY_MODEL_ALLOWLISTS = new Map<string, CachedPolicyAllowlists>();

function normalizeAllowlist(allowlist: readonly string[]): string[] {
  return allowlist.map((model) => model.trim()).filter((model) => model.length > 0);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isMissingBackend(error: unknown): boolean {
  return error instanceof ApiError && error.code === "tenant_state_backend_missing";
}

function readPersistedPayload(tenantId: string): PersistedAllowlistPayload | undefined {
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
  if (!payload || !isStringArray(payload.allowlist)) {
    throw new ApiError("model_allowlist_corrupt", "Stored model allowlist payload is malformed.", 500);
  }
  const normalizedPortal = normalizeAllowlist(payload.allowlist);
  PORTAL_MODEL_ALLOWLISTS.set(tenantId, normalizedPortal);

  const byOrg: Record<string, string[]> = {};
  if (payload.orgPolicyAllowlists && typeof payload.orgPolicyAllowlists === "object") {
    for (const [orgId, list] of Object.entries(payload.orgPolicyAllowlists)) {
      if (isStringArray(list)) {
        const clean = normalizeAllowlist(list);
        if (clean.length > 0) {
          byOrg[orgId] = clean;
        }
      }
    }
  }
  const tenantPolicy = isStringArray(payload.policyAllowlist) ? normalizeAllowlist(payload.policyAllowlist) : undefined;
  POLICY_MODEL_ALLOWLISTS.set(tenantId, {
    ...(tenantPolicy && tenantPolicy.length > 0 ? { tenant: tenantPolicy } : {}),
    byOrg,
  });

  return {
    allowlist: normalizedPortal,
    ...(tenantPolicy && tenantPolicy.length > 0 ? { policyAllowlist: tenantPolicy } : {}),
    ...(Object.keys(byOrg).length > 0 ? { orgPolicyAllowlists: byOrg } : {}),
  };
}

function writePersistedPayload(tenantId: string, payload: PersistedAllowlistPayload): void {
  try {
    const envelope = encryptJson(payload, getLocalVaultKey());
    tenantStateBackend().write(tenantId, MODEL_ALLOWLIST_KEY, `${JSON.stringify(envelope)}\n`);
  } catch (error) {
    log.warn("model_allowlist_not_persisted", {
      tenantId,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

function existingPersistedForWrite(tenantId: string): PersistedAllowlistPayload {
  try {
    const persisted = readPersistedPayload(tenantId);
    if (persisted) {
      return persisted;
    }
  } catch {
    // If existing stored payload is unreadable, fall back to in-memory caches when overwriting.
  }
  const cachedPortal = PORTAL_MODEL_ALLOWLISTS.get(tenantId);
  const cachedPolicy = POLICY_MODEL_ALLOWLISTS.get(tenantId);
  const orgPolicyAllowlists: Record<string, string[]> = {};
  if (cachedPolicy) {
    for (const [orgId, list] of Object.entries(cachedPolicy.byOrg)) {
      if (list.length > 0) {
        orgPolicyAllowlists[orgId] = [...list];
      }
    }
  }
  return {
    allowlist: cachedPortal ? [...cachedPortal] : [],
    ...(cachedPolicy?.tenant && cachedPolicy.tenant.length > 0 ? { policyAllowlist: [...cachedPolicy.tenant] } : {}),
    ...(Object.keys(orgPolicyAllowlists).length > 0 ? { orgPolicyAllowlists } : {}),
  };
}

export function recordTenantModelAllowlist(
  tenantId: string,
  allowlist: readonly string[] | null | undefined,
): void {
  if (allowlist === null || allowlist === undefined) {
    return;
  }
  const normalized = normalizeAllowlist(allowlist);
  const current = existingPersistedForWrite(tenantId);
  PORTAL_MODEL_ALLOWLISTS.set(tenantId, normalized);
  writePersistedPayload(tenantId, {
    ...current,
    allowlist: normalized,
  });
}

/**
 * Persists an owner's `PUT /api/v1/settings/policy` model allowlist at company/tenant scope
 * (`tenant_state` / `model-allowlist.enc`), independent of individual workspace `settings.enc`
 * slices and preserved across portal sign-in / refresh cycles.
 */
export function recordTenantPolicyModelAllowlist(
  scope: Pick<TenantContext, "tenantId"> & { organizationId?: string },
  allowlist: readonly string[] | null | undefined,
): void {
  if (allowlist === undefined) {
    return;
  }
  const normalized = allowlist ? normalizeAllowlist(allowlist) : [];
  const current = existingPersistedForWrite(scope.tenantId);
  const nextByOrg: Record<string, string[]> = { ...(current.orgPolicyAllowlists ?? {}) };
  let nextTenantPolicy = current.policyAllowlist ? [...current.policyAllowlist] : undefined;

  if (scope.organizationId && scope.organizationId.trim().length > 0) {
    if (normalized.length > 0) {
      nextByOrg[scope.organizationId] = normalized;
    } else {
      delete nextByOrg[scope.organizationId];
    }
  } else {
    nextTenantPolicy = normalized.length > 0 ? normalized : undefined;
  }

  POLICY_MODEL_ALLOWLISTS.set(scope.tenantId, {
    ...(nextTenantPolicy ? { tenant: nextTenantPolicy } : {}),
    byOrg: nextByOrg,
  });

  writePersistedPayload(scope.tenantId, {
    allowlist: current.allowlist,
    ...(nextTenantPolicy ? { policyAllowlist: nextTenantPolicy } : {}),
    ...(Object.keys(nextByOrg).length > 0 ? { orgPolicyAllowlists: nextByOrg } : {}),
  });
}

export function clearTenantModelAllowlist(tenantId: string, options?: { persisted?: boolean }): void {
  PORTAL_MODEL_ALLOWLISTS.delete(tenantId);
  POLICY_MODEL_ALLOWLISTS.delete(tenantId);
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

function hydrateTenantAllowlists(tenantId: string): void {
  if (!PORTAL_MODEL_ALLOWLISTS.has(tenantId) && !POLICY_MODEL_ALLOWLISTS.has(tenantId)) {
    readPersistedPayload(tenantId);
  }
}

/** Reads the company/tenant-scoped owner policy allowlist (or `null` when unrestricted). */
export function tenantPolicyModelAllowlist(
  scope: Pick<TenantContext, "tenantId"> & { organizationId?: string },
): readonly string[] | null {
  hydrateTenantAllowlists(scope.tenantId);
  const cached = POLICY_MODEL_ALLOWLISTS.get(scope.tenantId);
  if (!cached) {
    return null;
  }
  const list =
    scope.organizationId && cached.byOrg[scope.organizationId] !== undefined
      ? cached.byOrg[scope.organizationId]
      : cached.tenant;
  return list && list.length > 0 ? list : null;
}

function loadLegacySettingsAllowlist(
  scope: Pick<TenantContext, "tenantId"> & { workspaceId?: string },
): readonly string[] | null {
  try {
    const list = loadSettings({ tenantId: scope.tenantId, workspaceId: scope.workspaceId ?? "" }).modelAllowlist;
    if (!list) {
      return null;
    }
    const normalized = normalizeAllowlist(list);
    return normalized.length > 0 ? normalized : null;
  } catch (error) {
    if (isMissingBackend(error)) {
      return null;
    }
    throw error;
  }
}

type ResolvedAllowlists = {
  /** Non-empty portal restriction, or null when unrestricted by portal. */
  readonly portal: readonly string[] | null;
  /** Non-empty company/tenant policy restriction, or null when unrestricted by owner policy. */
  readonly policy: readonly string[] | null;
  /** True when the portal explicitly sent a record (including `[]`). */
  readonly hadPortalRecord: boolean;
  /** Legacy workspace `settings.enc` allowlist when no company-scoped policy record exists. */
  readonly legacySettings: readonly string[] | null;
};

function resolveTenantAllowlists(
  scope: Pick<TenantContext, "tenantId"> & { organizationId?: string; workspaceId?: string },
): ResolvedAllowlists {
  hydrateTenantAllowlists(scope.tenantId);
  const rawPortal = PORTAL_MODEL_ALLOWLISTS.get(scope.tenantId);
  const portal = rawPortal && rawPortal.length > 0 ? rawPortal : null;
  const policy = tenantPolicyModelAllowlist(scope);
  // Fall back to workspace `settings.enc` only when no company-scoped policy exists AND portal
  // did not specify a non-empty allowlist (preserves desk-only & legacy setting semantics).
  const legacySettings = !policy && !portal ? loadLegacySettingsAllowlist(scope) : null;
  return {
    portal,
    policy,
    hadPortalRecord: rawPortal !== undefined,
    legacySettings,
  };
}

function intersectAllowlists(primary: readonly string[], secondary: readonly string[]): string[] {
  const allowed = new Set(secondary.map((model) => model.trim().toLowerCase()));
  return primary.filter((model) => allowed.has(model.trim().toLowerCase()));
}

export function tenantModelAllowlist(scope: AllowlistScope): readonly string[] | null {
  if (scope && typeof scope === "object") {
    const { portal, policy, hadPortalRecord, legacySettings } = resolveTenantAllowlists(scope);
    if (portal && policy) {
      const both = intersectAllowlists(portal, policy);
      // Never return `[]` on a disjoint intersection (callers like `allowanceFor` treat `[]` as
      // unrestricted); keep portal's restriction here while `tenantAllowedModelIds` fails closed
      // with an empty Set.
      return both.length > 0 ? both : portal;
    }
    if (portal) {
      return portal;
    }
    if (policy) {
      return policy;
    }
    if (legacySettings) {
      return legacySettings;
    }
    return hadPortalRecord ? [] : null;
  }
  if (isServerMode()) {
    return null;
  }
  return loadSettings(scope).modelAllowlist ?? null;
}

export function tenantAllowedModelIds(scope: AllowlistScope): ReadonlySet<string> | null {
  if (scope && typeof scope === "object") {
    const { portal, policy, legacySettings } = resolveTenantAllowlists(scope);
    if (portal && policy) {
      const both = intersectAllowlists(portal, policy);
      // Disjoint portal + owner policy restrictions fail closed (empty Set = no model allowed).
      return new Set(both.map((model) => model.trim().toLowerCase()));
    }
    const effective = portal ?? policy ?? legacySettings;
    if (!effective || effective.length === 0) {
      return null;
    }
    return new Set(effective.map((model) => model.trim().toLowerCase()));
  }
  const allowlist = tenantModelAllowlist(scope);
  if (!allowlist || allowlist.length === 0) {
    return null;
  }
  return new Set(allowlist.map((model) => model.trim().toLowerCase()));
}
