import { isServerMode, type EnvLike, type StoredSecrets } from "@agentforge/core";

/**
 * SEC-03: Prompt-injection guard bypass is NEVER writable over HTTP or from stored settings.
 * It may be enabled only via the local developer environment variable
 * `AGENTFORGE_INJECTION_GUARD_BYPASS=1` when off server mode and outside production.
 */
export function isInjectionGuardBypassEnabled(env: EnvLike = process.env): boolean {
  if (isServerMode(env) || env.NODE_ENV === "production") {
    return false;
  }
  return env.AGENTFORGE_INJECTION_GUARD_BYPASS?.trim() === "1";
}

export function withInjectionGuardBypass(
  secrets: StoredSecrets,
  _tenantId?: string,
  _workspaceId?: string,
  env: EnvLike = process.env,
): StoredSecrets {
  if (isInjectionGuardBypassEnabled(env)) {
    return { ...secrets, injectionGuardBypass: true };
  }
  if (secrets.injectionGuardBypass !== undefined) {
    const { injectionGuardBypass: _dropped, ...rest } = secrets;
    return rest;
  }
  return secrets;
}

export function carriesStoredBypass(workspaces: Record<string, unknown>): boolean {
  return Object.values(workspaces).some(
    (slice) => slice !== null && typeof slice === "object" && "injectionGuardBypass" in slice,
  );
}
