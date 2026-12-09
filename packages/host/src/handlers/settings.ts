import {
  ApiError,
  assignedGatewayEndpoint,
  canAdminister,
  type GatewayGatePayload,
  getTool,
  guidePayload,
  hasLiveProvider,
  hasValidPreviousOpenaiKey,
  HOME_WORKSPACE_NAME,
  isAppLocale,
  isPreviewGatewayEndpointMisconfigured,
  isServerMode,
  keyFingerprintOrNull,
  maskSecrets,
  redactSecrets,
  reportAuditEvent,
  RESET_CONFIRM_WORD,
  resolvedGatewayBaseUrl,
  resolvedGatewayName,
  resolvedProductName,
  resolveRuntimeMode,
  type SecretPatch,
  TENANT_ERASE_CONFIRM_WORD,
  type TenantContext,
} from "@agentforge/core";
import { db, hasPendingDataReset, listLocalWorkspaces, pendingResetPath, requestDataReset } from "@agentforge/db";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { clearThisKeyCache, loadAccountUsage } from "../account-usage";
import { auditRefKey } from "../audit/ref-key";
import { isStepUpAction, sendActionStepUpCode, type StepUpAction, verifyActionStepUp } from "../auth/step-up";
import { notifySecurityOwner } from "../channels/security-notices";
import { killTrackedChildren } from "../child-processes";
import { RUN_CODE_TOOL_KEY } from "../code-runner/enabled";
import { jsonError, jsonOk } from "../errors";
import { recordTenantPolicyModelAllowlist, tenantPolicyModelAllowlist } from "../model-allowlist-store";
import {
  checkGatewayLive,
  clearGateState,
  GATEWAY_VERDICT_UNWRITABLE_MESSAGE,
  type GatewayCheckResult,
  gatewayEndpointFor,
  maybeRefreshGateway,
  refreshGatewayBounded,
  reportGatewayGate,
  runGatewayCheck,
} from "../gateway-gate";
import { resetModelReliabilityState } from "../job-model-fallback";
import { keyLaterPayload } from "../key-later";
import { revokeKnowledgeGatewayModel } from "../knowledge/backend-api";
import { resetEmbedCircuit } from "../knowledge-embed";
import { applySavedLocaleAsBoot, localePayload } from "../locale-boot";
import { modelAvailabilityBody } from "../model-availability-payload";
import { probeSummary } from "../model-cache";
import { ensureToolsRegistered } from "../register-tools";
import { isApiKeyActor } from "../role-policy";
import { modeDefaultsFor, refreshModelCache } from "../selectable-models";
import {
  clearGatewayKeyEverywhere,
  clearUserEndpointKey,
  hasValidPreviousEndpointKey,
  isUserEndpointRecordSuperseded,
  loadSettings,
  loadUserEndpointKeyRecord,
  loadUserGuide,
  loadUserKeyLater,
  loadUserLocaleChoice,
  localDataDir,
  resolveStoredAssignedGatewayKey,
  rollbackUserEndpointKey,
  saveKeysToDesks,
  saveSettings,
  saveUserEndpointKey,
  saveUserLocale,
  tenantFingerprintKey,
  wireKeyFingerprint,
} from "../settings-store";
import {
  currentAssignedGatewayEndpoint,
  currentAssignedGatewayKey,
  currentAssignedPortalKeyFingerprint,
  withAssignedGatewayEndpoint,
} from "../gateway-endpoint-scope";
import { hostSessionStore } from "../auth";
import { getTenant } from "../tenant";
// Phase 8: the hosted "Start over". Everything policy-shaped is checked in there, not here.
import { resetTenant } from "../tenant-reset";
import type { HostRequest, HostResult } from "../types";
import { voiceSettingsFor } from "../voice/flag";

function readStringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const next: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string") {
      next[key] = item;
    }
  }
  return next;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function auditDigest(value: unknown): string {
  // Keyed, not bare sha256: a digest over a small value space (locale has two valid values)
  // is a lookup table for any reader of the log. `auditRefKey` is never a weak vault secret
  // itself, so the digest is not an offline oracle for one either.
  return createHmac("sha256", auditRefKey())
    .update(JSON.stringify(value ?? null))
    .digest("hex");
}

function emitSettingsFieldAudits(
  tenant: TenantContext,
  fields: readonly string[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  locale?: { before: unknown; after: unknown },
): void {
  for (const field of fields) {
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "settings.change",
      actorKind: "user",
      actorId: tenant.userId ?? null,
      targetKind: "settings",
      targetId: field,
      outcome: "ok",
      refHash:
        field === "locale" && locale
          ? `${auditDigest(locale.before)}/${auditDigest(locale.after)}`
          : `${auditDigest(before[field])}/${auditDigest(after[field])}`,
    });
  }
}

/**
 * The operator-assigned endpoint this hosted request is bound to, or null when the request is not
 * a signed-in hosted session on one. Reads the request scope first (the router binds it), falling
 * back to the process-wide reader for callers already inside the scope.
 */
function hostedAssignedEndpoint(tenant: TenantContext, serverMode: boolean): string | null {
  return serverMode && tenant.userId?.trim() ? (currentAssignedGatewayEndpoint() ?? assignedGatewayEndpoint()) : null;
}

/**
 * The portal-issued bearer key this session carries for `assignedEndpoint`, straight from the
 * session row, or `{ found: false }` when the row is gone or the endpoint no longer matches.
 */
async function currentPortalKeyForSession(
  request: HostRequest,
  assignedEndpoint: string,
  serverMode: boolean,
): Promise<{ found: boolean; reassigned: boolean; portalKey: string | null }> {
  if (!serverMode || !request.session?.id) {
    return { found: false, reassigned: false, portalKey: null };
  }
  try {
    const store = hostSessionStore();
    const row = await store.find(request.session.id);
    if (row && row.gatewayEndpoint === assignedEndpoint) {
      return { found: true, reassigned: false, portalKey: await store.readEndpointKey(request.session.id, assignedEndpoint) };
    }
    if (row && row.gatewayEndpoint !== assignedEndpoint) {
      return { found: false, reassigned: true, portalKey: null };
    }
  } catch {
    // A store that cannot answer is indistinguishable from a row that is gone: fail closed below.
  }
  return { found: false, reassigned: false, portalKey: null };
}

/**
 * Non-secret fingerprint of the portal-issued key for the write path: the session row's own word
 * when it has one, else the fingerprint the request scope already carries.
 */
async function currentPortalKeyFingerprintForSave(
  request: HostRequest,
  assignedEndpoint: string,
  serverMode: boolean,
): Promise<string | null> {
  const sessionPortal = await currentPortalKeyForSession(request, assignedEndpoint, serverMode);
  if (sessionPortal.found) {
    return keyFingerprintOrNull(sessionPortal.portalKey ?? undefined);
  }
  return currentAssignedPortalKeyFingerprint();
}

async function settingsPayload(
  settings: ReturnType<typeof loadSettings>,
  tenant: Awaited<ReturnType<typeof getTenant>>,
  serverMode: boolean = isServerMode(),
  acceptLanguage?: string,
  overrideGateway?: GatewayGatePayload,
) {
  const rows = await listLocalWorkspaces(db, tenant.organizationId);
  const current = rows.find((row) => row.id === tenant.workspaceId);
  const mayViewKeyMeta = !serverMode || canAdminister(tenant.role);
  const masked = maskSecrets(settings, process.env, {
    fingerprintKey: tenantFingerprintKey(tenant.organizationId),
  });
  // SEC-07 & SEC-13: omit unused provider fingerprints; omit toolKeys/toolBackends in server mode;
  // role-gate gateway key fingerprints to administrators in server mode.
  const {
    googleKeyFingerprint: _gFp,
    anthropicKeyFingerprint: _aFp,
    volcengineKeyFingerprint: _vFp,
    telegramBotFingerprint: _tFp,
    hasToolKeys,
    toolBackends,
    openaiKeyFingerprint,
    previousOpenaiKeyFingerprint,
    ...publicSecrets
  } = masked;

  const rawProbe = probeSummary(undefined, tenant);
  const rawAvailability = modelAvailabilityBody(tenant);
  const modelAvailability = mayViewKeyMeta ? rawAvailability : { ...rawAvailability, unavailable: [] };
  const companyPolicyAllowlist = tenantPolicyModelAllowlist(tenant);

  // On an assigned endpoint the org's stored openaiApiKey is not this person's key at all: what
  // the card shows comes from the per-user endpoint record and the key bound in this request.
  const assignedEndpoint = hostedAssignedEndpoint(tenant, serverMode);
  const endpointActiveKey = assignedEndpoint ? (currentAssignedGatewayKey()?.trim() || undefined) : undefined;
  const endpointRecord = assignedEndpoint ? loadUserEndpointKeyRecord(tenant, assignedEndpoint) : null;
  const endpointPortalFp = assignedEndpoint ? currentAssignedPortalKeyFingerprint() : null;
  const endpointSuperseded = isUserEndpointRecordSuperseded(endpointRecord, endpointPortalFp);
  const endpointHasPrev = !endpointSuperseded && hasValidPreviousEndpointKey(endpointRecord);

  return {
    ...publicSecrets,
    ...(companyPolicyAllowlist !== null ? { modelAllowlist: [...companyPolicyAllowlist] } : {}),
    ...(assignedEndpoint
      ? {
          hasOpenai: Boolean(endpointActiveKey),
          openaiKeyFingerprint: mayViewKeyMeta ? wireKeyFingerprint(endpointActiveKey, tenant.organizationId) : null,
          hasPreviousOpenaiKey: endpointHasPrev,
          previousOpenaiKeyReplacedAt: endpointHasPrev ? (endpointRecord?.previousKeyReplacedAt ?? null) : null,
          previousOpenaiKeyFingerprint:
            mayViewKeyMeta && endpointHasPrev ? wireKeyFingerprint(endpointRecord?.previousApiKey, tenant.organizationId) : null,
        }
      : {
          openaiKeyFingerprint: mayViewKeyMeta ? openaiKeyFingerprint : null,
          previousOpenaiKeyFingerprint: mayViewKeyMeta ? previousOpenaiKeyFingerprint : null,
        }),
    ...(serverMode ? {} : { hasToolKeys, toolBackends }),
    // Hosted only: a person who never chose a language is shown the one their browser asks for, so the
    // app and a model run agree (`./locale-boot.ts`). On a desk the header is never read.
    ...localePayload(tenant, { serverMode, ...(acceptLanguage === undefined ? {} : { acceptLanguage }) }),
    // Whether this person has been through the first-run guide, so the renderer never re-offers it.
    // Stored beside the locale and erased by the same "Start over" (`settings-store.ts`).
    guide: guidePayload(loadUserGuide(tenant)),
    // Enterprise only: whether this person chose to add the gateway key later. A preference about the
    // screen; the gate below is the host's decision and never reads it. Absent off server mode, so
    // the Personal app's answer is the one it always was.
    ...(serverMode ? { keyLater: keyLaterPayload(loadUserKeyLater(tenant)) } : {}),
    workspaceName: current?.name ?? HOME_WORKSPACE_NAME,
    productName: resolvedProductName(),
    gatewayName: resolvedGatewayName(),
    gatewayBaseUrl: resolvedGatewayBaseUrl(),
    runtime: resolveRuntimeMode({
      settingsHasKey: hasLiveProvider(settings),
      envRuntime: process.env.AGENTFORGE_RUNTIME,
    }),
    // The host decides; the renderer only displays `allowed`. See gateway-gate.ts.
    gateway: overrideGateway ?? reportGatewayGate(settings, { tenant }),
    // True while a queued wipe is waiting for the next boot, so Settings can offer to call it off.
    resetPending: hasPendingDataReset(localDataDir()),
    // SEC-07: narrow probe payload to detectedDialect only.
    probe: rawProbe.detectedDialect ? { detectedDialect: rawProbe.detectedDialect } : {},
    // The models this key cannot use and why, and what each kind has left to offer (Settings card).
    modelAvailability,
    // Only the per-mode default ids. The model lists live on `GET /api/v1/models`, once.
    defaults: modeDefaultsFor(tenant),
    usage: await loadAccountUsage(settings, tenant),
    // The mic shows only when `enabled`; H1 checks it again, so this is a hint and not the gate.
    voice: voiceSettingsFor(tenant, process.env, serverMode),
  };
}

export async function handleGetSettings(request: HostRequest, deps: ServerModeDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const settings = loadSettings(tenant);
    const serverMode = deps.isServerMode ? deps.isServerMode() : isServerMode();
    const cachedGate = reportGatewayGate(settings, { tenant });
    let refreshedGate: GatewayGatePayload | undefined;
    // D2: when the cached verdict is closed and `unreachable`, await a coalesced bounded refresh
    // (<= 3.5s) before replying so Settings/Onboarding never flash a stale unreachable error when
    // the gateway is healthy.
    if (!cachedGate.allowed && cachedGate.status === "unreachable" && process.env.AGENTFORGE_RUNTIME !== "stub") {
      refreshedGate = await refreshGatewayBounded(settings, { tenant });
    } else {
      // A desk that upgraded into the gate has a key but no verdict, and a verdict goes stale after a
      // day. Both are opened on trust, so this is where the gateway actually gets asked. Fire-and-
      // forget and throttled: the response never waits for it.
      maybeRefreshGateway(settings, { tenant });
    }
    return jsonOk(
      await settingsPayload(settings, tenant, serverMode, request.headers["accept-language"], refreshedGate),
    );
  } catch (error) {
    return jsonError(error);
  }
}

const OPERATOR_ONLY_CODE = "settings_operator_only";
const OPERATOR_ONLY_MESSAGE =
  "Those settings are managed by the operator and cannot be changed via HTTP: the prompt-injection " +
  "guard bypass and hosted tool credentials/backends.";

export const POLICY_ONLY_CODE = "settings_policy_only";
const POLICY_ONLY_MESSAGE =
  "Security and spend policy fields (disabledTools, editTurnCapUsd, modelAllowlist, toolKeys, toolBackends) " +
  "must be updated via PUT /api/v1/settings/policy.";

export const REAUTH_REQUIRED_CODE = "reauth_required";
export const CONFIRMATION_REQUIRED_CODE = "confirmation_required";
export const PREVIEW_REAUTH_WINDOW_MS = 5 * 60_000;

const POLICY_ONLY_FIELDS = ["disabledTools", "editTurnCapUsd", "modelAllowlist", "toolKeys", "toolBackends"] as const;
const MAX_POLICY_LIST_LENGTH = 200;
const MAX_MODEL_ID_LENGTH = 128;

/** True when the body asks to change a field the operator owns. Keys are not among them. */
export function requestsOperatorOnlySettings(body: Record<string, unknown>): boolean {
  if (body.injectionGuardBypass !== undefined) {
    return true;
  }
  for (const field of ["toolKeys", "toolBackends"] as const) {
    if (body[field] !== undefined) {
      return true;
    }
  }
  return false;
}

function requestsPolicyOnlySettings(body: Record<string, unknown>): boolean {
  return POLICY_ONLY_FIELDS.some((field) => body[field] !== undefined);
}

/**
 * A provider key on its way into the patch.
 * A blank (empty or whitespace) is dropped instead of forwarded, on the desk and on the server alike.
 */
export function keyFieldValue(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return undefined;
  }
  return raw;
}

export const SETTINGS_KEY_FORBIDDEN_CODE = "settings_key_forbidden";
const SETTINGS_KEY_FORBIDDEN_MESSAGE =
  "Only an owner or admin can change the company's gateway key. Ask one of them to do it.";

/** The provider key fields `POST /api/v1/settings` accepts: each one is the company's credential. */
const PROVIDER_KEY_FIELDS = ["openaiApiKey", "googleApiKey", "anthropicApiKey", "volcengineApiKey"] as const;

export function requestsKeyWrite(body: Record<string, unknown>, serverMode: boolean): boolean {
  return serverMode && PROVIDER_KEY_FIELDS.some((field) => keyFieldValue(body[field]) !== undefined);
}

/**
 * Every field `POST /api/v1/settings` reads from its body.
 * `injectionGuardBypass` is banned over HTTP (SEC-03); policy fields live on `PUT /api/v1/settings/policy`.
 */
export const KNOWN_SETTINGS_FIELDS: ReadonlySet<string> = new Set<string>([
  "locale",
  "confirmKeyReplace",
  "password",
  "totp",
  ...PROVIDER_KEY_FIELDS,
  "imageGenModel",
  "videoGenModel",
  "musicGenModel",
  "documentGenModel",
  "researchGenModel",
  "presentationGenModel",
]);

/** The most names one answer carries, and the longest each may be. */
export const MAX_IGNORED_FIELDS = 20;
export const MAX_IGNORED_FIELD_NAME_LENGTH = 64;

export function unknownSettingsFields(body: unknown): string[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return [];
  }
  return Object.keys(body)
    .filter((name) => !KNOWN_SETTINGS_FIELDS.has(name))
    .slice(0, MAX_IGNORED_FIELDS)
    .map((name) => name.slice(0, MAX_IGNORED_FIELD_NAME_LENGTH));
}

export function requestsSharedSettingsWrite(body: Record<string, unknown>): boolean {
  for (const field of Object.keys(body)) {
    if (field === "locale" || field === "confirmKeyReplace" || field === "password" || field === "totp" || !KNOWN_SETTINGS_FIELDS.has(field)) {
      continue;
    }
    if ((PROVIDER_KEY_FIELDS as readonly string[]).includes(field)) {
      if (keyFieldValue(body[field]) !== undefined) {
        return true;
      }
    } else if (body[field] !== undefined) {
      return true;
    }
  }
  return false;
}

function assertMayChangeCompanyKey(tenant: TenantContext): void {
  if (!canAdminister(tenant.role)) {
    throw new ApiError(SETTINGS_KEY_FORBIDDEN_CODE, SETTINGS_KEY_FORBIDDEN_MESSAGE, 403);
  }
}

function assertNotApiKey(request: HostRequest, tenant: TenantContext): void {
  if (isApiKeyActor(tenant.userId) || isApiKeyActor(request.session?.userId)) {
    throw new ApiError("forbidden", "API keys cannot modify gateway keys or security policy.", 403);
  }
}

function assertRecentPreviewAuth(request: HostRequest, tenant: TenantContext): void {
  assertNotApiKey(request, tenant);
  const previewReauthAt = (request as { previewReauthAt?: number | null }).previewReauthAt;
  if (previewReauthAt !== undefined) {
    const now = Date.now();
    if (
      typeof previewReauthAt !== "number" ||
      !Number.isFinite(previewReauthAt) ||
      Math.max(0, now - previewReauthAt) > PREVIEW_REAUTH_WINDOW_MS
    ) {
      throw new ApiError(
        REAUTH_REQUIRED_CODE,
        "Please re-enter your preview password to confirm this gateway key change.",
        403,
      );
    }
  }
}

/**
 * Endpoint to probe a candidate gateway key against. On an assigned endpoint this IS the assigned
 * endpoint: a self-service key must prove itself where it will actually be used, and no key bytes
 * ever cross to another host because the candidate is only ever sent here.
 */
function resolveKeyProbeEndpoint(
  settings: ReturnType<typeof loadSettings>,
  tenant: TenantContext,
  serverMode: boolean,
): string | null {
  if (isPreviewGatewayEndpointMisconfigured()) {
    return null;
  }
  return gatewayEndpointFor(settings, tenant);
}

async function probeCandidateGatewayKey(
  candidateKey: string,
  settings: ReturnType<typeof loadSettings>,
  tenant: TenantContext,
  serverMode: boolean,
): Promise<GatewayCheckResult | null> {
  if (process.env.AGENTFORGE_RUNTIME === "stub") {
    return null;
  }
  const baseUrl = resolveKeyProbeEndpoint(settings, tenant, serverMode);
  if (!baseUrl) {
    return {
      status: "unreachable",
      checkedAt: new Date().toISOString(),
      message: "The preview gateway endpoint is misconfigured; the key was not sent to the default gateway.",
    };
  }
  try {
    return await checkGatewayLive({ key: candidateKey, baseUrl });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Gateway unreachable";
    return { status: "unreachable", checkedAt: new Date().toISOString(), message: redactSecrets(detail) };
  }
}

function notifyGatewayKeyChange(input: {
  tenant: TenantContext;
  action: "set" | "replaced" | "cleared" | "rolled_back";
  beforeFp: string | null;
  afterFp: string | null;
}): Promise<void> {
  const at = new Date().toISOString();
  const handleChange = `${input.beforeFp ?? "none"} -> ${input.afterFp ?? "none"}`;
  const rollbackNote =
    input.action === "rolled_back"
      ? "The previous key was restored."
      : input.action === "set" ? "" : "If this was unexpected, restore the previous key from Settings within 7 days.";
  const detail = `Gateway API key ${input.action} (${handleChange}) at ${at}. ${rollbackNote}`;
  return notifySecurityOwner(input.tenant, "gateway_key_changed", detail);
}

async function mirrorKeysToCompanyDesks(patch: SecretPatch, tenant: TenantContext): Promise<void> {
  const desks = await listLocalWorkspaces(db, tenant.organizationId);
  saveKeysToDesks(
    {
      openaiApiKey: patch.openaiApiKey,
      previousOpenaiApiKey: patch.previousOpenaiApiKey,
      previousOpenaiKeyReplacedAt: patch.previousOpenaiKeyReplacedAt,
      googleApiKey: patch.googleApiKey,
      anthropicApiKey: patch.anthropicApiKey,
      volcengineApiKey: patch.volcengineApiKey,
    },
    tenant,
    desks.map((desk) => desk.id).filter((id) => id !== tenant.workspaceId),
  );
}

/** Injected like `ResetDeps` below, so a test can exercise hosted behaviour without the env flag. */
export type ServerModeDeps = { isServerMode?: () => boolean; verifyStepUp?: typeof verifyActionStepUp };

async function requireActionProof(
  request: HostRequest,
  tenant: TenantContext,
  serverMode: boolean,
  action: StepUpAction,
  verify: typeof verifyActionStepUp = verifyActionStepUp,
): Promise<void> {
  if (!serverMode) {
    assertRecentPreviewAuth(request, tenant);
    return;
  }
  assertNotApiKey(request, tenant);
  const { password, totp, emailCode } = (request.body ?? {}) as Record<string, unknown>;
  const compactTotp = typeof totp === "string" ? totp.replace(/\s+/g, "") : null;
  const supplied = [password, totp, emailCode].filter((value) => value !== undefined).length;
  const proof = typeof password === "string" && password.length > 0 && password.length <= 800
    ? { password }
    : compactTotp !== null && /^\d{6}$/.test(compactTotp)
      ? { totp: compactTotp }
      : typeof emailCode === "string" && /^\d{6}$/.test(emailCode) ? { emailCode } : null;
  if (supplied !== 1 || !proof || !(await verify(request, action, proof))) {
    throw new ApiError(REAUTH_REQUIRED_CODE, "Enter a fresh verification credential to confirm this action.", 403);
  }
}

export async function handleSendActionStepUpCode(request: HostRequest): Promise<HostResult> {
  try {
    if (!isServerMode()) throw new ApiError("not_found", "Not found.", 404);
    const tenant = await getTenant(request);
    const { action } = (request.body ?? {}) as Record<string, unknown>;
    if (!isStepUpAction(action)) throw new ApiError("invalid_request", "An action is required.", 400);
    assertNotApiKey(request, tenant);
    assertMayChangeCompanyKey(tenant);
    if (action === "data_reset" && tenant.role !== "owner") {
      throw new ApiError("forbidden", "Only an owner can erase the account.", 403);
    }
    if (!(await sendActionStepUpCode(request, action))) {
      throw new ApiError(REAUTH_REQUIRED_CODE, "Could not send a verification code for this action.", 403);
    }
    return jsonOk({ sent: true });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostSettings(request: HostRequest, deps: ServerModeDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const serverMode = deps.isServerMode ? deps.isServerMode() : isServerMode();

    // SEC-03: `injectionGuardBypass` is banned over HTTP in ALL modes (both server and non-server).
    if (body.injectionGuardBypass !== undefined) {
      throw new ApiError(OPERATOR_ONLY_CODE, OPERATOR_ONLY_MESSAGE, 403);
    }
    if (serverMode && (body.toolKeys !== undefined || body.toolBackends !== undefined)) {
      throw new ApiError(OPERATOR_ONLY_CODE, OPERATOR_ONLY_MESSAGE, 403);
    }
    if (requestsKeyWrite(body, serverMode)) {
      assertMayChangeCompanyKey(tenant);
    }
    if (requestsPolicyOnlySettings(body)) {
      throw new ApiError(POLICY_ONLY_CODE, POLICY_ONLY_MESSAGE, 403);
    }

    // F8a: on the hosted server a member still saves what is theirs — `locale` is the only field
    // this route treats as personal.
    if (serverMode && !canAdminister(tenant.role) && requestsSharedSettingsWrite(body)) {
      throw new ApiError(SETTINGS_KEY_FORBIDDEN_CODE, SETTINGS_KEY_FORBIDDEN_MESSAGE, 403);
    }
    if (PROVIDER_KEY_FIELDS.some((field) => keyFieldValue(body[field]) !== undefined)) {
      assertNotApiKey(request, tenant);
    }
    if (body.locale !== undefined && !isAppLocale(body.locale)) {
      throw new ApiError("invalid_request", "locale must be en or id", 400);
    }

    const candidateOpenaiKey = keyFieldValue(body.openaiApiKey);
    const settingsBefore = loadSettings(tenant);
    const assignedEndpoint = hostedAssignedEndpoint(tenant, serverMode);
    const existingOpenaiKey = assignedEndpoint
      ? (currentAssignedGatewayKey()?.trim() || undefined)
      : settingsBefore.openaiApiKey?.trim();
    const isReplacingExistingKey = candidateOpenaiKey !== undefined && Boolean(existingOpenaiKey);

    // Replacing a key also requires explicit confirmation.
    if (isReplacingExistingKey) {
      if (body.confirmKeyReplace !== true) {
        throw new ApiError(
          CONFIRMATION_REQUIRED_CODE,
          "Replacing an existing gateway key requires explicit confirmation (confirmKeyReplace: true).",
          400,
        );
      }
    }
    // Owner decision (2026-12-08): setting the FIRST gateway key is onboarding, not a credential
    // swap -- the person authenticated moments ago and there is no prior secret to protect. Only
    // replacing a key that already exists asks for fresh proof (and only a hosted desk has one).
    if (candidateOpenaiKey !== undefined && isReplacingExistingKey) {
      await requireActionProof(request, tenant, serverMode, "gateway_key_change", deps.verifyStepUp);
    }

    // SEC-02: live-probe the candidate key BEFORE writing anything to disk/DB.
    let probeResult: GatewayCheckResult | null = null;
    if (candidateOpenaiKey !== undefined) {
      probeResult = await probeCandidateGatewayKey(candidateOpenaiKey, settingsBefore, tenant, serverMode);
      if (probeResult && probeResult.status !== "ok") {
        reportAuditEvent({
          tenantId: tenant.tenantId,
          orgId: tenant.organizationId,
          event: "settings.change",
          actorKind: "user",
          actorId: tenant.userId ?? null,
          targetKind: "settings",
          targetId: "openaiApiKey",
          outcome: "denied",
          rule: "pre_save_probe_failed",
        });
        const probeEndpoint =
          resolveKeyProbeEndpoint(settingsBefore, tenant, serverMode) ?? gatewayEndpointFor(settingsBefore);
        const failedGateway: GatewayGatePayload = {
          status: probeResult.status,
          allowed: false,
          grace: false,
          endpoint: probeEndpoint,
          endpointLocked: true,
          checkedAt: probeResult.checkedAt,
          lastOkAt: null,
          ...(probeResult.message ? { message: probeResult.message } : {}),
        };
        const code = probeResult.status === "invalid_key" ? "gateway_key_invalid" : "gateway_unreachable";
        const message =
          probeResult.status === "invalid_key"
            ? "The gateway rejected that key. Your existing key was not changed."
            : "Could not reach the gateway to verify that key. Your existing key was not changed.";
        return jsonOk({ error: { code, message }, gateway: failedGateway }, 422);
      }
    }

    const localeBefore = body.locale !== undefined ? loadUserLocaleChoice(tenant) : undefined;
    if (body.locale !== undefined && isAppLocale(body.locale)) {
      saveUserLocale(tenant, body.locale);
    }

    const patch: SecretPatch = {
      openaiApiKey: keyFieldValue(body.openaiApiKey),
      googleApiKey: keyFieldValue(body.googleApiKey),
      anthropicApiKey: keyFieldValue(body.anthropicApiKey),
      volcengineApiKey: keyFieldValue(body.volcengineApiKey),
      imageGenModel: readOptionalString(body.imageGenModel),
      videoGenModel: readOptionalString(body.videoGenModel),
      musicGenModel: readOptionalString(body.musicGenModel),
      documentGenModel: readOptionalString(body.documentGenModel),
      researchGenModel: readOptionalString(body.researchGenModel),
      presentationGenModel: readOptionalString(body.presentationGenModel),
    };

    // The first-key waiver above was decided from `settingsBefore`, before the gateway probe
    // (seconds of network time). If another request stored a key meanwhile, this request is a
    // replacement after all and never proved itself: refuse instead of silently swapping it.
    if (candidateOpenaiKey !== undefined && serverMode && !isReplacingExistingKey) {
      if (assignedEndpoint) {
        const sessionPortal = await currentPortalKeyForSession(request, assignedEndpoint, serverMode);
        if (sessionPortal.reassigned || Boolean(resolveStoredAssignedGatewayKey(tenant, assignedEndpoint, sessionPortal.found ? sessionPortal.portalKey : null))) {
          throw new ApiError(
            REAUTH_REQUIRED_CODE,
            "Enter a fresh verification credential to confirm this action.",
            403,
          );
        }
      } else if (Boolean(loadSettings(tenant).openaiApiKey?.trim())) {
        throw new ApiError(
          REAUTH_REQUIRED_CODE,
          "Enter a fresh verification credential to confirm this action.",
          403,
        );
      }
    }

    const auditedFields = [
      ...(body.locale !== undefined ? ["locale"] : []),
      ...Object.keys(patch).filter((field) => (patch as Record<string, unknown>)[field] !== undefined),
    ];

    if (assignedEndpoint && candidateOpenaiKey !== undefined) {
      // Assigned-endpoint self-service: the key belongs to the person and the endpoint, never to
      // the org's settings slice — `openaiApiKey` is written nowhere in `saveSettings` or the mirror.
      const portalFp = await currentPortalKeyFingerprintForSave(request, assignedEndpoint, serverMode);
      saveUserEndpointKey(tenant, assignedEndpoint, candidateOpenaiKey, {
        previousActiveKey: existingOpenaiKey,
        portalKeyFingerprint: portalFp,
      });
      const otherPatch: SecretPatch = { ...patch, openaiApiKey: undefined };
      const hasOtherFields = Object.values(otherPatch).some((value) => value !== undefined);
      const saved = hasOtherFields ? saveSettings(otherPatch, tenant) : settingsBefore;
      if (auditedFields.length > 0) {
        emitSettingsFieldAudits(
          tenant,
          auditedFields,
          { ...settingsBefore, openaiApiKey: existingOpenaiKey ?? undefined } as unknown as Record<string, unknown>,
          { ...saved, openaiApiKey: candidateOpenaiKey } as unknown as Record<string, unknown>,
          body.locale !== undefined ? { before: localeBefore, after: body.locale } : undefined,
        );
      }
      const hasNonOpenaiProviderKey =
        otherPatch.googleApiKey !== undefined || otherPatch.anthropicApiKey !== undefined || otherPatch.volcengineApiKey !== undefined;
      if (requestsKeyWrite(body, serverMode) && hasNonOpenaiProviderKey) {
        await mirrorKeysToCompanyDesks(otherPatch, tenant);
      }
      await notifyGatewayKeyChange({
        tenant,
        action: isReplacingExistingKey ? "replaced" : "set",
        beforeFp: wireKeyFingerprint(existingOpenaiKey, tenant.organizationId),
        afterFp: wireKeyFingerprint(candidateOpenaiKey, tenant.organizationId),
      });

      clearThisKeyCache();
      resetEmbedCircuit();
      resetModelReliabilityState();
      const activeTenant: TenantContext = { ...tenant, gatewayEndpoint: assignedEndpoint, gatewayEndpointKey: candidateOpenaiKey };
      const outcome = await withAssignedGatewayEndpoint(assignedEndpoint, async () => {
        await revokeKnowledgeGatewayModel(activeTenant);
        try {
          await refreshModelCache(saved, { scope: activeTenant });
        } catch {
          // Airplane mode: key stays on disk; probe happens on generate.
        }
        let gateRefreshFailed = false;
        let freshGate: GatewayGatePayload | null = null;
        try {
          freshGate = await refreshGatewayGateAfterSave(body, saved, activeTenant, probeResult ?? undefined);
        } catch (error) {
          gateRefreshFailed = true;
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`gateway verdict refresh failed after save: ${redactSecrets(detail)}`);
        }
        const payload = await settingsPayload(saved, activeTenant, serverMode, request.headers["accept-language"]);
        return { payload, freshGate, gateRefreshFailed };
      }, candidateOpenaiKey, portalFp);
      const ignoredFields = unknownSettingsFields(body);
      return jsonOk({
        ...outcome.payload,
        gateway: gateVerdictFor(outcome.payload.gateway, outcome.freshGate, outcome.gateRefreshFailed),
        ...(ignoredFields.length > 0 ? { ignoredFields } : {}),
      });
    }

    const saved = saveSettings(patch, tenant);
    if (auditedFields.length > 0) {
      emitSettingsFieldAudits(
        tenant,
        auditedFields,
        settingsBefore as unknown as Record<string, unknown>,
        saved as unknown as Record<string, unknown>,
        body.locale !== undefined ? { before: localeBefore, after: body.locale } : undefined,
      );
    }

    // SR-163: on the server the key is the company's, so it reaches every desk of the company.
    if (requestsKeyWrite(body, serverMode)) {
      await mirrorKeysToCompanyDesks(
        {
          ...patch,
          ...(candidateOpenaiKey !== undefined
            ? {
                previousOpenaiApiKey: saved.previousOpenaiApiKey,
                previousOpenaiKeyReplacedAt: saved.previousOpenaiKeyReplacedAt,
              }
            : {}),
        },
        tenant,
      );
    }

    if (candidateOpenaiKey !== undefined) {
      await notifyGatewayKeyChange({
        tenant,
        action: isReplacingExistingKey ? "replaced" : "set",
        beforeFp: wireKeyFingerprint(existingOpenaiKey, tenant.organizationId),
        afterFp: wireKeyFingerprint(saved.openaiApiKey, tenant.organizationId),
      });
    }

    clearThisKeyCache();
    resetEmbedCircuit();
    resetModelReliabilityState();
    await revokeKnowledgeGatewayModel(tenant);
    try {
      await refreshModelCache(saved, { scope: tenant });
    } catch {
      // Airplane mode: key stays on disk; probe happens on generate.
    }
    let gateRefreshFailed = false;
    let freshGate: GatewayGatePayload | null = null;
    try {
      const canReuseProbe = Boolean(probeResult);
      freshGate = await refreshGatewayGateAfterSave(
        body,
        saved,
        tenant,
        canReuseProbe ? (probeResult ?? undefined) : undefined,
      );
    } catch (error) {
      gateRefreshFailed = true;
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`gateway verdict refresh failed after save: ${redactSecrets(detail)}`);
    }
    const payload = await settingsPayload(saved, tenant, serverMode, request.headers["accept-language"]);
    const ignoredFields = unknownSettingsFields(body);
    return jsonOk({
      ...payload,
      gateway: gateVerdictFor(payload.gateway, freshGate, gateRefreshFailed),
      ...(ignoredFields.length > 0 ? { ignoredFields } : {}),
    });
  } catch (error) {
    return jsonError(error);
  }
}

const KNOWN_POLICY_FIELDS: ReadonlySet<string> = new Set([
  "disabledTools",
  "editTurnCapUsd",
  "modelAllowlist",
  "toolKeys",
  "toolBackends",
]);

function parseStrictDisabledTools(raw: unknown, codeRunsLockedOff: boolean): string[] {
  if (!Array.isArray(raw)) {
    throw new ApiError("invalid_request", "disabledTools must be an array of registered tool IDs", 400);
  }
  if (raw.length > MAX_POLICY_LIST_LENGTH) {
    throw new ApiError("invalid_request", `disabledTools may contain at most ${MAX_POLICY_LIST_LENGTH} entries`, 400);
  }
  ensureToolsRegistered();
  const seen = new Set<string>();
  const unknown: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new ApiError("invalid_request", "Every entry in disabledTools must be a non-empty tool ID", 400);
    }
    const id = item.trim();
    if (!getTool(id)) {
      unknown.push(id);
      continue;
    }
    seen.add(id);
  }
  if (unknown.length > 0) {
    throw new ApiError(
      "invalid_request",
      `Unknown tool ID(s) in disabledTools: ${unknown.slice(0, 5).join(", ")}`,
      400,
    );
  }
  if (codeRunsLockedOff && !seen.has(RUN_CODE_TOOL_KEY)) {
    seen.add(RUN_CODE_TOOL_KEY);
  }
  return [...seen];
}

function parseStrictEditTurnCapUsd(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0.5 || raw > 50) {
    throw new ApiError("invalid_request", "editTurnCapUsd must be a finite number between 0.5 and 50", 400);
  }
  return raw;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function parseStrictModelAllowlist(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new ApiError("invalid_request", "modelAllowlist must be an array of model IDs", 400);
  }
  if (raw.length > MAX_POLICY_LIST_LENGTH) {
    throw new ApiError("invalid_request", `modelAllowlist may contain at most ${MAX_POLICY_LIST_LENGTH} entries`, 400);
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new ApiError("invalid_request", "Every entry in modelAllowlist must be a string", 400);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH || hasControlChars(trimmed)) {
      throw new ApiError("invalid_request", "modelAllowlist contains an invalid model ID", 400);
    }
    seen.add(trimmed);
  }
  return [...seen];
}

/**
 * SEC-03 + D8: Dedicated owner-only workspace security & spend policy endpoint (`PUT /api/v1/settings/policy`).
 * - Refuses `apikey-*` and non-owner roles in server mode.
 * - Rejects `injectionGuardBypass` everywhere.
 * - Validates `disabledTools` strictly against registered tools and never removes `run_code` when locked off.
 * - Validates `editTurnCapUsd` strictly in `[0.5, 50]` without silent clamping (D8).
 * - Validates `modelAllowlist` shape and length.
 */
export async function handlePutSettingsPolicy(request: HostRequest, deps: ServerModeDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const serverMode = deps.isServerMode ? deps.isServerMode() : isServerMode();
    assertNotApiKey(request, tenant);
    if (serverMode && tenant.role !== "owner") {
      throw new ApiError("forbidden", "Only an owner can change workspace policy.", 403);
    }
    if (
      request.body !== undefined &&
      (typeof request.body !== "object" || request.body === null || Array.isArray(request.body))
    ) {
      throw new ApiError("invalid_request", "Policy body must be a JSON object", 400);
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body.injectionGuardBypass !== undefined) {
      throw new ApiError(OPERATOR_ONLY_CODE, OPERATOR_ONLY_MESSAGE, 403);
    }
    if (serverMode && (body.toolKeys !== undefined || body.toolBackends !== undefined)) {
      throw new ApiError(OPERATOR_ONLY_CODE, OPERATOR_ONLY_MESSAGE, 403);
    }
    for (const key of Object.keys(body)) {
      if (!KNOWN_POLICY_FIELDS.has(key)) {
        throw new ApiError(
          "invalid_request",
          `Unsupported policy field: ${key.slice(0, MAX_IGNORED_FIELD_NAME_LENGTH)}`,
          400,
        );
      }
    }

    const codeRunsLockedOff =
      (serverMode || process.env.NODE_ENV === "production") &&
      process.env.AGENTFORGE_CODE_RUNS?.trim().toLowerCase() !== "on";

    const patch: SecretPatch = {};
    if (body.disabledTools !== undefined) {
      patch.disabledTools = parseStrictDisabledTools(body.disabledTools, codeRunsLockedOff);
    }
    if (body.editTurnCapUsd !== undefined) {
      patch.editTurnCapUsd = parseStrictEditTurnCapUsd(body.editTurnCapUsd);
    }
    if (body.modelAllowlist !== undefined) {
      patch.modelAllowlist = parseStrictModelAllowlist(body.modelAllowlist);
    }
    if (!serverMode && body.toolKeys !== undefined) {
      const toolKeys = readStringMap(body.toolKeys);
      if (!toolKeys) {
        throw new ApiError("invalid_request", "toolKeys must be a string map", 400);
      }
      patch.toolKeys = toolKeys;
    }
    if (!serverMode && body.toolBackends !== undefined) {
      const toolBackends = readStringMap(body.toolBackends);
      if (!toolBackends) {
        throw new ApiError("invalid_request", "toolBackends must be a string map", 400);
      }
      patch.toolBackends = toolBackends;
    }

    const settingsBefore = loadSettings(tenant);
    const auditedFields = Object.keys(patch).filter((field) => (patch as Record<string, unknown>)[field] !== undefined);
    const saved = auditedFields.length > 0 ? saveSettings(patch, tenant) : settingsBefore;
    if (patch.modelAllowlist !== undefined) {
      // Persist owner policy allowlist at company/tenant scope (`tenant_state`) so every workspace
      // in the company enforces it even when the portal emits an empty `model_allowlist: []`.
      recordTenantPolicyModelAllowlist(tenant, patch.modelAllowlist);
    }
    if (auditedFields.length > 0) {
      emitSettingsFieldAudits(
        tenant,
        auditedFields,
        settingsBefore as unknown as Record<string, unknown>,
        saved as unknown as Record<string, unknown>,
      );
    }
    return jsonOk(await settingsPayload(saved, tenant, serverMode, request.headers["accept-language"]));
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * SEC-02: Restore the retained previous gateway key (`POST /api/v1/settings/gateway/rollback`).
 * Verifies the retained key is within 7 days, live-probes it (unless stub), swaps back, mirrors to
 * company desks in server mode, refreshes gate & model cache, audits, and notifies the owner.
 */
export async function handleGatewayRollback(request: HostRequest, deps: ServerModeDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const serverMode = deps.isServerMode ? deps.isServerMode() : isServerMode();
    assertNotApiKey(request, tenant);
    if (serverMode) {
      assertMayChangeCompanyKey(tenant);
    }

    const assignedEndpoint = hostedAssignedEndpoint(tenant, serverMode);
    if (assignedEndpoint) {
      const denyNoPrevious = (): never => {
        reportAuditEvent({
          tenantId: tenant.tenantId,
          orgId: tenant.organizationId,
          event: "gateway.key_rollback",
          actorKind: "user",
          actorId: tenant.userId ?? null,
          targetKind: "settings",
          targetId: "openaiApiKey",
          outcome: "denied",
          rule: "no_previous_key",
        });
        throw new ApiError(
          "no_previous_key",
          "No previous gateway key is available to restore (keys are retained for 7 days).",
          404,
        );
      };
      let portalFp = await currentPortalKeyFingerprintForSave(request, assignedEndpoint, serverMode);
      let record = loadUserEndpointKeyRecord(tenant, assignedEndpoint);
      if (!record || isUserEndpointRecordSuperseded(record, portalFp) || !hasValidPreviousEndpointKey(record)) {
        denyNoPrevious();
      }

      // SEC-02: restoring a retained gateway key is a credential swap and requires fresh auth.
      await requireActionProof(request, tenant, serverMode, "gateway_key_change", deps.verifyStepUp);

      portalFp = await currentPortalKeyFingerprintForSave(request, assignedEndpoint, serverMode);
      record = loadUserEndpointKeyRecord(tenant, assignedEndpoint);
      if (!record || isUserEndpointRecordSuperseded(record, portalFp) || !hasValidPreviousEndpointKey(record)) {
        denyNoPrevious();
      }

      const settingsBefore = loadSettings(tenant);
      const previousKey = record!.previousApiKey!.trim();
      const currentKey = currentAssignedGatewayKey()?.trim() || record!.apiKey?.trim();
      const probeResult = await probeCandidateGatewayKey(previousKey, settingsBefore, tenant, serverMode);
      if (probeResult && probeResult.status !== "ok") {
        reportAuditEvent({
          tenantId: tenant.tenantId,
          orgId: tenant.organizationId,
          event: "gateway.key_rollback",
          actorKind: "user",
          actorId: tenant.userId ?? null,
          targetKind: "settings",
          targetId: "openaiApiKey",
          outcome: "denied",
          rule: "pre_save_probe_failed",
        });
        const failedGateway: GatewayGatePayload = {
          status: probeResult.status,
          allowed: false,
          grace: false,
          endpoint: assignedEndpoint,
          endpointLocked: true,
          checkedAt: probeResult.checkedAt,
          lastOkAt: null,
          ...(probeResult.message ? { message: probeResult.message } : {}),
        };
        const code = probeResult.status === "invalid_key" ? "gateway_key_invalid" : "gateway_unreachable";
        const message =
          probeResult.status === "invalid_key"
            ? "The gateway rejected the previous key. Your current key was not changed."
            : "Could not reach the gateway to verify the previous key. Your current key was not changed.";
        return jsonOk({ error: { code, message }, gateway: failedGateway }, 422);
      }

      portalFp = await currentPortalKeyFingerprintForSave(request, assignedEndpoint, serverMode);
      const rolled = rollbackUserEndpointKey(tenant, assignedEndpoint, {
        currentActiveKey: currentKey,
        portalKeyFingerprint: portalFp,
      });
      if (!rolled) {
        denyNoPrevious();
      }

      reportAuditEvent({
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        event: "gateway.key_rollback",
        actorKind: "user",
        actorId: tenant.userId ?? null,
        targetKind: "settings",
        targetId: "openaiApiKey",
        outcome: "ok",
        refHash: `${auditDigest(currentKey ?? null)}/${auditDigest(previousKey)}`,
      });

      await notifyGatewayKeyChange({
        tenant,
        action: "rolled_back",
        beforeFp: wireKeyFingerprint(currentKey, tenant.organizationId),
        afterFp: wireKeyFingerprint(previousKey, tenant.organizationId),
      });

      clearThisKeyCache();
      resetEmbedCircuit();
      resetModelReliabilityState();
      const activeTenant: TenantContext = { ...tenant, gatewayEndpoint: assignedEndpoint, gatewayEndpointKey: rolled!.restoredKey };
      const outcome = await withAssignedGatewayEndpoint(assignedEndpoint, async () => {
        await revokeKnowledgeGatewayModel(activeTenant);
        try {
          await refreshModelCache(settingsBefore, { scope: activeTenant });
        } catch {
          // Airplane mode: probe happens on generate.
        }
        let gateRefreshFailed = false;
        let freshGate: GatewayGatePayload | null = null;
        try {
          freshGate = await runGatewayCheck(settingsBefore, {
            tenant: activeTenant,
            ...(probeResult ? { prechecked: probeResult } : {}),
          });
        } catch (error) {
          gateRefreshFailed = true;
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`gateway verdict refresh failed after rollback: ${redactSecrets(detail)}`);
        }
        const payload = await settingsPayload(settingsBefore, activeTenant, serverMode, request.headers["accept-language"]);
        return { payload, freshGate, gateRefreshFailed };
      }, rolled!.restoredKey, portalFp);
      return jsonOk({
        ...outcome.payload,
        gateway: gateVerdictFor(outcome.payload.gateway, outcome.freshGate, outcome.gateRefreshFailed),
      });
    }

    const settingsBefore = loadSettings(tenant);
    if (!hasValidPreviousOpenaiKey(settingsBefore)) {
      reportAuditEvent({
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        event: "gateway.key_rollback",
        actorKind: "user",
        actorId: tenant.userId ?? null,
        targetKind: "settings",
        targetId: "openaiApiKey",
        outcome: "denied",
        rule: "no_previous_key",
      });
      throw new ApiError(
        "no_previous_key",
        "No previous gateway key is available to restore (keys are retained for 7 days).",
        404,
      );
    }

    // SEC-02: restoring a retained gateway key is a credential swap and requires fresh auth.
    await requireActionProof(request, tenant, serverMode, "gateway_key_change", deps.verifyStepUp);

    const previousKey = settingsBefore.previousOpenaiApiKey!.trim();
    const currentKey = settingsBefore.openaiApiKey?.trim();
    const probeResult = await probeCandidateGatewayKey(previousKey, settingsBefore, tenant, serverMode);
    if (probeResult && probeResult.status !== "ok") {
      reportAuditEvent({
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        event: "gateway.key_rollback",
        actorKind: "user",
        actorId: tenant.userId ?? null,
        targetKind: "settings",
        targetId: "openaiApiKey",
        outcome: "denied",
        rule: "pre_save_probe_failed",
      });
      const probeEndpoint =
        resolveKeyProbeEndpoint(settingsBefore, tenant, serverMode) ?? gatewayEndpointFor(settingsBefore);
      const failedGateway: GatewayGatePayload = {
        status: probeResult.status,
        allowed: false,
        grace: false,
        endpoint: probeEndpoint,
        endpointLocked: true,
        checkedAt: probeResult.checkedAt,
        lastOkAt: null,
        ...(probeResult.message ? { message: probeResult.message } : {}),
      };
      const code = probeResult.status === "invalid_key" ? "gateway_key_invalid" : "gateway_unreachable";
      const message =
        probeResult.status === "invalid_key"
          ? "The gateway rejected the previous key. Your current key was not changed."
          : "Could not reach the gateway to verify the previous key. Your current key was not changed.";
      return jsonOk({ error: { code, message }, gateway: failedGateway }, 422);
    }

    const now = Date.now();
    const swapPatch: SecretPatch = {
      openaiApiKey: previousKey,
      previousOpenaiApiKey: currentKey || "",
      ...(currentKey ? { previousOpenaiKeyReplacedAt: now } : {}),
    };
    const saved = saveSettings(swapPatch, tenant);
    if (serverMode) {
      await mirrorKeysToCompanyDesks(swapPatch, tenant);
    }

    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "gateway.key_rollback",
      actorKind: "user",
      actorId: tenant.userId ?? null,
      targetKind: "settings",
      targetId: "openaiApiKey",
      outcome: "ok",
      refHash: `${auditDigest(currentKey ?? null)}/${auditDigest(previousKey)}`,
    });

    await notifyGatewayKeyChange({
      tenant,
      action: "rolled_back",
      beforeFp: wireKeyFingerprint(currentKey, tenant.organizationId),
      afterFp: wireKeyFingerprint(previousKey, tenant.organizationId),
    });

    clearThisKeyCache();
    resetEmbedCircuit();
    resetModelReliabilityState();
    await revokeKnowledgeGatewayModel(tenant);
    try {
      await refreshModelCache(saved, { scope: tenant });
    } catch {
      // Airplane mode: probe happens on generate.
    }

    let gateRefreshFailed = false;
    let freshGate: GatewayGatePayload | null = null;
    try {
      const canReuseProbe = Boolean(probeResult);
      freshGate = await runGatewayCheck(saved, {
        tenant,
        ...(canReuseProbe && probeResult ? { prechecked: probeResult } : {}),
      });
    } catch (error) {
      gateRefreshFailed = true;
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`gateway verdict refresh failed after rollback: ${redactSecrets(detail)}`);
    }

    const payload = await settingsPayload(saved, tenant, serverMode, request.headers["accept-language"]);
    return jsonOk({
      ...payload,
      gateway: gateVerdictFor(payload.gateway, freshGate, gateRefreshFailed),
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleApplyLocale(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    applySavedLocaleAsBoot();
    return jsonOk(
      await settingsPayload(loadSettings(tenant), tenant, isServerMode(), request.headers["accept-language"]),
    );
  } catch (error) {
    return jsonError(error);
  }
}

function gateVerdictFor(
  derived: GatewayGatePayload,
  fresh: GatewayGatePayload | null,
  failed: boolean,
): GatewayGatePayload {
  if (failed) {
    return { ...derived, status: "error", message: GATEWAY_VERDICT_UNWRITABLE_MESSAGE };
  }
  return fresh ?? derived;
}

async function refreshGatewayGateAfterSave(
  body: Record<string, unknown>,
  saved: ReturnType<typeof saveSettings>,
  tenant: TenantContext,
  prechecked?: GatewayCheckResult,
): Promise<GatewayGatePayload | null> {
  if (keyFieldValue(body.openaiApiKey) === undefined) {
    return null;
  }
  return await runGatewayCheck(saved, { tenant, ...(prechecked ? { prechecked } : {}) });
}

export async function handleGatewayCheck(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const gateway = await runGatewayCheck(loadSettings(tenant), { tenant });
    return jsonOk({ gateway });
  } catch (error) {
    return jsonError(error);
  }
}

export const HOST_RESET_ENTRIES = [
  "settings.enc",
  "settings.json",
  "model-allowlist.enc",
  ".master-key",
  "gateway-gate.json",
  "media",
  "workspace-id.txt",
  "desk-usage.json",
  "tenants",
  "datasets",
  "edit",
  "legal",
  "channels",
  "delegations",
  "mcp",
  "models-cache.json",
  "models-dev-cache.json",
  "models-dev-cache.meta.json",
  "components",
  "logs",
] as const;

const RESET_DISABLED_CODE = "reset_disabled";
const RESET_DISABLED_MESSAGE =
  "Starting over is not available on the hosted service. Delete the desks, threads or files you no longer want instead.";

async function resetGatewayKey(request: HostRequest, tenant: TenantContext, serverMode: boolean): Promise<HostResult> {
  const assignedEndpoint = hostedAssignedEndpoint(tenant, serverMode);
  if (assignedEndpoint) {
    // Assigned endpoint: only the person's own endpoint record is cleared. The org's stored
    // `openaiApiKey` is somebody else's key and is never touched here.
    const currentKey = currentAssignedGatewayKey()?.trim();
    const beforeFp = wireKeyFingerprint(currentKey, tenant.organizationId);
    const portalFp = await currentPortalKeyFingerprintForSave(request, assignedEndpoint, serverMode);
    clearGateState(tenant);
    clearUserEndpointKey(tenant, assignedEndpoint, { previousActiveKey: currentKey, portalKeyFingerprint: portalFp });
    clearThisKeyCache();
    resetEmbedCircuit();
    resetModelReliabilityState();
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "settings.reset",
      actorKind: "user",
      actorId: tenant.userId ?? null,
      targetKind: "settings",
      targetId: "key",
      outcome: "ok",
    });
    if (beforeFp) {
      await notifyGatewayKeyChange({
        tenant,
        action: "cleared",
        beforeFp,
        afterFp: null,
      });
    }
    const gateway = withAssignedGatewayEndpoint(
      assignedEndpoint,
      () =>
        reportGatewayGate(loadSettings(tenant), {
          tenant: { ...tenant, gatewayEndpoint: assignedEndpoint, gatewayEndpointKey: null },
        }),
      null,
      portalFp,
    );
    return jsonOk({
      ok: true,
      scope: "key",
      relaunch: false,
      resetPending: hasPendingDataReset(localDataDir()),
      gateway,
    });
  }
  const beforeFp = wireKeyFingerprint(loadSettings(tenant).openaiApiKey, tenant.organizationId);
  if (serverMode) {
    const desks = await listLocalWorkspaces(db, tenant.organizationId);
    clearGatewayKeyEverywhere(tenant, { workspaceIds: desks.map((desk) => desk.id) });
  } else {
    clearGatewayKeyEverywhere(tenant);
  }
  clearGateState(tenant);
  clearThisKeyCache();
  resetEmbedCircuit();
  resetModelReliabilityState();
  reportAuditEvent({
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    event: "settings.reset",
    actorKind: "user",
    actorId: tenant.userId ?? null,
    targetKind: "settings",
    targetId: "key",
    outcome: "ok",
  });
  if (beforeFp) {
    await notifyGatewayKeyChange({
      tenant,
      action: "cleared",
      beforeFp,
      afterFp: null,
    });
  }
  return jsonOk({
    ok: true,
    scope: "key",
    relaunch: false,
    resetPending: hasPendingDataReset(localDataDir()),
    gateway: reportGatewayGate(loadSettings(tenant), { tenant }),
  });
}

function resetEverything(
  request: HostRequest,
  tenant: TenantContext,
  confirm: string | undefined,
  serverMode: boolean,
): HostResult {
  if (serverMode) {
    throw new ApiError(RESET_DISABLED_CODE, RESET_DISABLED_MESSAGE, 403);
  }
  if (confirm !== RESET_CONFIRM_WORD) {
    throw new ApiError("invalid_request", `confirm must be "${RESET_CONFIRM_WORD}" to erase everything`, 400);
  }
  assertRecentPreviewAuth(request, tenant);
  requestDataReset(localDataDir(), [...HOST_RESET_ENTRIES]);
  killTrackedChildren();
  reportAuditEvent({
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    event: "settings.reset",
    actorKind: "user",
    actorId: tenant.userId ?? null,
    targetKind: "settings",
    targetId: "all",
    outcome: "ok",
  });
  return jsonOk({
    ok: true,
    scope: "all",
    relaunch: true,
    resetPending: hasPendingDataReset(localDataDir()),
    gateway: reportGatewayGate(loadSettings(tenant), { tenant }),
  });
}

async function resetThisTenant(
  request: HostRequest,
  tenant: TenantContext,
  confirm: string | undefined,
  serverMode: boolean,
  verifyStepUp?: typeof verifyActionStepUp,
): Promise<HostResult> {
  if (serverMode && tenant.role === "owner" && confirm === TENANT_ERASE_CONFIRM_WORD) {
    await requireActionProof(request, tenant, serverMode, "data_reset", verifyStepUp);
  }
  const outcome = await resetTenant(tenant, confirm);
  // audit_events is excluded from tenant purge, so record "ok" only after resetTenant succeeds
  // (DFIND-233: a 409/400 refusal from resetTenant must never leave a false success row).
  if (serverMode && tenant.role === "owner" && confirm === TENANT_ERASE_CONFIRM_WORD) {
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "settings.reset",
      actorKind: "user",
      actorId: tenant.userId ?? null,
      targetKind: "tenant",
      targetId: tenant.organizationId,
      outcome: "ok",
    });
  }
  return jsonOk({
    ok: true,
    scope: "tenant",
    relaunch: false,
    resetPending: false,
    signedOut: outcome.signedOut,
    rowsDeleted: outcome.rowsDeleted,
    objectsDeleted: outcome.objectsDeleted,
    bytesFreed: outcome.bytesFreed,
    gateway: reportGatewayGate(loadSettings(tenant), { tenant }),
  });
}

/** Injectable so a test can ask for hosted behaviour without touching the process environment. */
export type ResetDeps = ServerModeDeps;

export async function handleResetApp(request: HostRequest, deps: ResetDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const scope = readOptionalString(body.scope);
    const serverMode = deps.isServerMode ? deps.isServerMode() : isServerMode();
    if (scope === "key") {
      if (serverMode) {
        assertMayChangeCompanyKey(tenant);
      }
      const confirmed =
        body.confirmKeyReplace === true ||
        body.confirm === true ||
        (typeof body.confirm === "string" && body.confirm.trim().length > 0);
      if (!confirmed) {
        throw new ApiError(
          CONFIRMATION_REQUIRED_CODE,
          "Clearing the gateway key requires explicit confirmation (confirmKeyReplace: true).",
          400,
        );
      }
      await requireActionProof(request, tenant, serverMode, "gateway_key_delete", deps.verifyStepUp);
      return await resetGatewayKey(request, tenant, serverMode);
    }
    if (scope === "all") {
      return resetEverything(request, tenant, readOptionalString(body.confirm), serverMode);
    }
    if (scope === "tenant") {
      return await resetThisTenant(request, tenant, readOptionalString(body.confirm), serverMode, deps.verifyStepUp);
    }
    throw new ApiError("invalid_request", 'scope must be "key", "all" or "tenant"', 400);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleCancelReset(request: HostRequest, deps: ResetDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    if (deps.isServerMode ? deps.isServerMode() : isServerMode()) {
      throw new ApiError(RESET_DISABLED_CODE, RESET_DISABLED_MESSAGE, 403);
    }
    rmSync(pendingResetPath(localDataDir()), { force: true, recursive: true });
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "settings.reset",
      actorKind: "user",
      actorId: tenant.userId ?? null,
      targetKind: "settings",
      targetId: "cancel",
      outcome: "ok",
    });
    return jsonOk({ ok: true, resetPending: false });
  } catch (error) {
    return jsonError(error);
  }
}
