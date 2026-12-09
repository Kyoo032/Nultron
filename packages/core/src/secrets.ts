import { guessDialectFromKey } from "./models/probe";
import {
  assignedGatewayEndpoint,
  assignedGatewayKey,
  isPreviewGatewayEndpointMisconfigured,
  resolvedGatewayBaseUrl,
} from "./gateway";
import { keyFingerprintOrNull, saltedKeyFingerprintOrNull } from "./security/fingerprint";
import { maskToolKeys } from "./tools/credentials";
import { providerBaseUrl } from "./providers/registry";
import { isServerMode, providerEnv, type EnvLike } from "./server-mode";

/** Retention window for a displaced gateway key so an owner can roll back a bad swap (SEC-02). */
export const PREVIOUS_OPENAI_KEY_TTL_MS = 7 * 86_400_000;

export type StoredSecrets = {
  openaiApiKey?: string;
  /** Sealed previous gateway key retained for 7 days on replace or key-only reset (SEC-02). */
  previousOpenaiApiKey?: string;
  /** Epoch milliseconds when `previousOpenaiApiKey` was displaced. */
  previousOpenaiKeyReplacedAt?: number;
  googleApiKey?: string;
  anthropicApiKey?: string;
  volcengineApiKey?: string;
  openaiBaseUrl?: string;
  googleBaseUrl?: string;
  anthropicBaseUrl?: string;
  volcengineBaseUrl?: string;
  toolKeys?: Record<string, string>;
  toolBackends?: Record<string, string>;
  /** Default model id for image_generate (not a secret). */
  imageGenModel?: string;
  /** Default model id for video_generate (not a secret). */
  videoGenModel?: string;
  /** Default model id for music_generate (not a secret). */
  musicGenModel?: string;
  /** Default chat model for Documents jobs. */
  documentGenModel?: string;
  /** Default chat model for Research jobs. */
  researchGenModel?: string;
  /** Default chat model for Presentation jobs. */
  presentationGenModel?: string;
  /** Tool keys disabled on this machine (e.g. "image_generate"). */
  disabledTools?: string[];
  /** Advanced-only: skip injection scans. Thinning still runs. Default absent = protected. */
  injectionGuardBypass?: boolean;
  /** Per-turn Edit spend cap in USD. Host defaults to 2 when absent. */
  editTurnCapUsd?: number;
  /**
   * Which engine answers retrieval for this desk. Absent = `builtin` (in-process FTS5 + vectors).
   * `weknora` is honoured only when the sidecar is present and healthy; see knowledge/registry.ts.
   */
  knowledgeBackend?: KnowledgeBackendSetting;
  /** WeKnora sidecar credentials, generated locally on first bootstrap. They never leave this machine. */
  weknoraApiKey?: string;
  weknoraTenantId?: string;
  /** 32-char AES key the sidecar encrypts its own stored model keys with. */
  weknoraAesKey?: string;
  weknoraJwtSecret?: string;
  /**
   * Backend-side model rows whose gateway key must be deleted, comma separated. Queued here when
   * the sidecar was down at the moment the key was revoked, and replayed on the next connect: a
   * revoked key that is still sitting in a third-party database has not actually been revoked.
   */
  weknoraRevokedModelIds?: string;
  /**
   * Telegram Bot API token for this desk's channels (docs/internal/telegram-channels-plan.md).
   * Handled exactly like the gateway key: same envelope, same clear-on-empty rule, never returned
   * to the renderer — `hasTelegramBot` and the fingerprint are all it ever sees.
   */
  telegramBotToken?: string;
  /**
   * WhatsApp Business access token for this desk's customer inbox
   * (docs/internal/whatsapp-omnichannel-plan.md). Same envelope and the same clear-on-empty rule as
   * the Telegram token; the renderer is told only whether one is saved, through the Customers
   * routes, and never sees the value. The Meta app secret is NOT here: it is install-wide, in the
   * server environment.
   */
  whatsappAccessToken?: string;
  /**
   * Per-connector MCP access tokens (gmail, google_drive, onedrive, notion), encrypted inside the
   * same settings.enc envelope as gateway/Telegram/WhatsApp tokens and never returned to the renderer.
   */
  mcpTokens?: Record<string, string>;
  /**
   * The desk-side model allowlist, used only when no portal supplies one
   * (`tenant_config.model_allowlist`). Empty or absent keeps the default: every model is allowed.
   * A configuration value, not a secret.
   */
  modelAllowlist?: string[];
};

/** The retrieval engines a desk may select. */
export const KNOWLEDGE_BACKEND_IDS = ["builtin", "weknora"] as const;
export type KnowledgeBackendSetting = (typeof KNOWLEDGE_BACKEND_IDS)[number];

/** `value` when it names a known backend, otherwise undefined (the caller falls back to builtin). */
export function knowledgeBackendSetting(value: unknown): KnowledgeBackendSetting | undefined {
  return typeof value === "string" && (KNOWLEDGE_BACKEND_IDS as readonly string[]).includes(value)
    ? (value as KnowledgeBackendSetting)
    : undefined;
}

export type SecretPatch = StoredSecrets;

export type MaskedSecrets = {
  hasOpenai: boolean;
  hasGoogle: boolean;
  hasAnthropic: boolean;
  hasVolcengine: boolean;
  hasTelegramBot: boolean;
  /** Non-secret handle of the saved gateway key, or null when none. Never the raw secret. */
  openaiKeyFingerprint: string | null;
  hasPreviousOpenaiKey: boolean;
  previousOpenaiKeyReplacedAt: number | null;
  previousOpenaiKeyFingerprint: string | null;
  googleKeyFingerprint: string | null;
  anthropicKeyFingerprint: string | null;
  volcengineKeyFingerprint: string | null;
  telegramBotFingerprint: string | null;
  openaiBaseUrl?: string;
  googleBaseUrl?: string;
  anthropicBaseUrl?: string;
  volcengineBaseUrl?: string;
  hasToolKeys: Record<string, boolean>;
  toolBackends: Record<string, string>;
  imageGenModel?: string;
  videoGenModel?: string;
  musicGenModel?: string;
  documentGenModel?: string;
  researchGenModel?: string;
  presentationGenModel?: string;
  disabledTools: string[];
  injectionGuardBypass: boolean;
  editTurnCapUsd?: number;
};

const KEY_FIELDS = [
  "openaiApiKey",
  "googleApiKey",
  "anthropicApiKey",
  "volcengineApiKey",
  "telegramBotToken",
  "whatsappAccessToken",
] as const;
const URL_FIELDS = ["openaiBaseUrl", "googleBaseUrl", "anthropicBaseUrl", "volcengineBaseUrl"] as const;
/** Opaque local strings: stored verbatim, cleared by an empty patch value. */
const WEKNORA_FIELDS = [
  "weknoraApiKey",
  "weknoraTenantId",
  "weknoraAesKey",
  "weknoraJwtSecret",
  "weknoraRevokedModelIds",
] as const;

const MODEL_FIELDS = [
  "imageGenModel",
  "videoGenModel",
  "musicGenModel",
  "documentGenModel",
  "researchGenModel",
  "presentationGenModel",
] as const;

/** True when a retained previous gateway key is non-empty and within the 7-day rollback window. */
export function hasValidPreviousOpenaiKey(
  current: Pick<StoredSecrets, "previousOpenaiApiKey" | "previousOpenaiKeyReplacedAt">,
  now: number = Date.now(),
): boolean {
  if (typeof current.previousOpenaiApiKey !== "string" || current.previousOpenaiApiKey.trim().length === 0) {
    return false;
  }
  const replacedAt = current.previousOpenaiKeyReplacedAt;
  if (typeof replacedAt !== "number" || !Number.isFinite(replacedAt) || replacedAt <= 0) {
    return false;
  }
  return Math.max(0, now - replacedAt) <= PREVIOUS_OPENAI_KEY_TTL_MS;
}

export function mergeSecrets(
  current: StoredSecrets,
  patch: SecretPatch,
  options: { now?: number } = {},
): StoredSecrets {
  const now = options.now ?? Date.now();
  const next: StoredSecrets = { ...current };
  const priorOpenaiKey = current.openaiApiKey?.trim();
  if (!hasValidPreviousOpenaiKey(next, now)) {
    delete next.previousOpenaiApiKey;
    delete next.previousOpenaiKeyReplacedAt;
  }
  for (const field of KEY_FIELDS) {
    const value = patch[field];
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      delete next[field];
    } else {
      next[field] = trimmed;
    }
  }
  if (patch.previousOpenaiApiKey !== undefined) {
    const trimmed = typeof patch.previousOpenaiApiKey === "string" ? patch.previousOpenaiApiKey.trim() : "";
    if (trimmed.length === 0) {
      delete next.previousOpenaiApiKey;
      delete next.previousOpenaiKeyReplacedAt;
    } else {
      next.previousOpenaiApiKey = trimmed;
      next.previousOpenaiKeyReplacedAt =
        typeof patch.previousOpenaiKeyReplacedAt === "number" &&
        Number.isFinite(patch.previousOpenaiKeyReplacedAt) &&
        patch.previousOpenaiKeyReplacedAt > 0
          ? patch.previousOpenaiKeyReplacedAt
          : now;
    }
  } else if (typeof patch.openaiApiKey === "string") {
    const nextOpenaiKey = next.openaiApiKey?.trim();
    if (priorOpenaiKey && nextOpenaiKey !== priorOpenaiKey) {
      next.previousOpenaiApiKey = priorOpenaiKey;
      next.previousOpenaiKeyReplacedAt = now;
    }
  }
  for (const field of URL_FIELDS) {
    const value = patch[field];
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      delete next[field];
    } else {
      next[field] = trimmed.replace(/\/+$/, "");
    }
  }
  if (patch.toolKeys !== undefined) {
    const toolKeys = { ...current.toolKeys };
    for (const [name, value] of Object.entries(patch.toolKeys)) {
      if (typeof value !== "string") {
        continue;
      }
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        delete toolKeys[name];
      } else {
        toolKeys[name] = trimmed;
      }
    }
    if (Object.keys(toolKeys).length > 0) {
      next.toolKeys = toolKeys;
    } else {
      delete next.toolKeys;
    }
  }
  if (patch.mcpTokens !== undefined) {
    const mcpTokens = { ...current.mcpTokens };
    for (const [name, value] of Object.entries(patch.mcpTokens)) {
      if (typeof value !== "string") {
        continue;
      }
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        delete mcpTokens[name];
      } else {
        mcpTokens[name] = trimmed;
      }
    }
    if (Object.keys(mcpTokens).length > 0) {
      next.mcpTokens = mcpTokens;
    } else {
      delete next.mcpTokens;
    }
  }
  if (patch.toolBackends) {
    const toolBackends = { ...current.toolBackends };
    for (const [capability, backend] of Object.entries(patch.toolBackends)) {
      if (typeof backend !== "string") {
        continue;
      }
      const trimmed = backend.trim();
      if (trimmed.length === 0) {
        delete toolBackends[capability];
      } else {
        toolBackends[capability] = trimmed;
      }
    }
    if (Object.keys(toolBackends).length > 0) {
      next.toolBackends = toolBackends;
    } else {
      delete next.toolBackends;
    }
  }
  for (const field of WEKNORA_FIELDS) {
    const value = patch[field];
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      delete next[field];
    } else {
      next[field] = trimmed;
    }
  }
  if (patch.knowledgeBackend !== undefined) {
    const backend = knowledgeBackendSetting(patch.knowledgeBackend);
    if (backend) {
      next.knowledgeBackend = backend;
    } else {
      delete next.knowledgeBackend;
    }
  }
  for (const field of MODEL_FIELDS) {
    const value = patch[field];
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      delete next[field];
    } else {
      next[field] = trimmed;
    }
  }
  if (patch.disabledTools !== undefined) {
    next.disabledTools = Array.isArray(patch.disabledTools)
      ? patch.disabledTools
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
      : [];
  }
  if (patch.modelAllowlist !== undefined) {
    // Same shape rule as disabledTools: a present field is the whole new list, so [] clears it and
    // an emptied desk allowlist goes back to allowing every model.
    next.modelAllowlist = Array.isArray(patch.modelAllowlist)
      ? patch.modelAllowlist
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
      : [];
  }
  if (patch.editTurnCapUsd !== undefined) {
    const raw =
      typeof patch.editTurnCapUsd === "number"
        ? patch.editTurnCapUsd
        : typeof patch.editTurnCapUsd === "string"
          ? Number(patch.editTurnCapUsd)
          : Number.NaN;
    if (Number.isFinite(raw)) {
      next.editTurnCapUsd = Math.min(50, Math.max(0.5, raw));
    }
  }
  return next;
}

/**
 * What the renderer may be told about the saved settings. The provider base URLs (Google, Anthropic,
 * Volcengine) are reported only off the hosted server: on it they are never honoured (see
 * `resolveProviderKeys`), so a stored value from an older build is not echoed as if it were in force.
 */
export function maskSecrets(
  current: StoredSecrets,
  env: EnvLike = process.env,
  options: { now?: number; fingerprintKey?: Buffer | Uint8Array | string } = {},
): MaskedSecrets {
  const honoursBaseUrls = !isServerMode(env);
  const now = options.now ?? Date.now();
  const fp = (secret: string | undefined): string | null =>
    options.fingerprintKey !== undefined
      ? saltedKeyFingerprintOrNull(secret, options.fingerprintKey)
      : keyFingerprintOrNull(secret);
  const hasPrev = hasValidPreviousOpenaiKey(current, now);
  return {
    hasOpenai: Boolean(current.openaiApiKey),
    hasGoogle: Boolean(current.googleApiKey),
    hasAnthropic: Boolean(current.anthropicApiKey),
    hasVolcengine: Boolean(current.volcengineApiKey),
    hasTelegramBot: Boolean(current.telegramBotToken),
    openaiKeyFingerprint: fp(current.openaiApiKey),
    hasPreviousOpenaiKey: hasPrev,
    previousOpenaiKeyReplacedAt: hasPrev ? (current.previousOpenaiKeyReplacedAt ?? null) : null,
    previousOpenaiKeyFingerprint: hasPrev ? fp(current.previousOpenaiApiKey) : null,
    googleKeyFingerprint: fp(current.googleApiKey),
    anthropicKeyFingerprint: fp(current.anthropicApiKey),
    volcengineKeyFingerprint: fp(current.volcengineApiKey),
    telegramBotFingerprint: fp(current.telegramBotToken),
    // Pinned: a value stored by an older build is tolerated on read but never reported back.
    openaiBaseUrl: resolvedGatewayBaseUrl(),
    googleBaseUrl: honoursBaseUrls ? current.googleBaseUrl : undefined,
    anthropicBaseUrl: honoursBaseUrls ? current.anthropicBaseUrl : undefined,
    volcengineBaseUrl: honoursBaseUrls ? current.volcengineBaseUrl : undefined,
    hasToolKeys: maskToolKeys(current),
    toolBackends: current.toolBackends ?? {},
    imageGenModel: current.imageGenModel,
    videoGenModel: current.videoGenModel,
    musicGenModel: current.musicGenModel,
    documentGenModel: current.documentGenModel,
    researchGenModel: current.researchGenModel,
    presentationGenModel: current.presentationGenModel,
    disabledTools: current.disabledTools ?? [],
    injectionGuardBypass: current.injectionGuardBypass === true,
    editTurnCapUsd: current.editTurnCapUsd,
  };
}

/**
 * Whether the settings name a live provider. A stored Anthropic or Volcengine base URL with no key is
 * a local server (Ollama, a proxy) and counts off the hosted server. On it a base URL is never
 * honoured (`resolveProviderKeys`), so it cannot make a keyless tenant live; only a key does.
 */
export function hasLiveProvider(settings: StoredSecrets, env: EnvLike = process.env): boolean {
  const honoursBaseUrls = !isServerMode(env);
  const previewMisconfigured = isPreviewGatewayEndpointMisconfigured(env);
  const assignedEndpoint = assignedGatewayEndpoint(env);
  const assignedKey = assignedGatewayKey();
  const isolatedAssignedKey = Boolean(assignedEndpoint && (isServerMode(env) || assignedKey));
  return Boolean(
    (!previewMisconfigured && !isolatedAssignedKey && settings.openaiApiKey) ||
      settings.googleApiKey ||
      settings.anthropicApiKey ||
      settings.volcengineApiKey ||
      // An operator-assigned endpoint with a sealed key the portal issued is a live provider even
      // when the desk stores no BYO key of its own (DFIND-155).
      (assignedGatewayEndpoint(env) && assignedGatewayKey()) ||
      (honoursBaseUrls && (settings.anthropicBaseUrl || settings.volcengineBaseUrl)),
  );
}

export function resolveRuntimeMode(input: { settingsHasKey: boolean; envRuntime?: string }): "ai" | "stub" {
  if (input.settingsHasKey) {
    return "ai";
  }
  return input.envRuntime === "ai" ? "ai" : "stub";
}

/**
 * Phase 4 — the operator's own keys are not a tenant's keys, so the env fallback here goes through
 * `providerEnv`, which is empty in server mode. The reasoning is on that function in
 * `packages/core/src/server-mode.ts`.
 *
 * `settings` still wins wherever it is set, in both modes, so a tenant's own key is unaffected.
 */
export function resolveProviderKeys(
  settings: StoredSecrets,
  env: NodeJS.ProcessEnv = process.env,
): {
  openai?: string;
  google?: string;
  anthropic?: string;
  volcengine?: string;
  openaiBaseUrl?: string;
  googleBaseUrl?: string;
  anthropicBaseUrl?: string;
  volcengineBaseUrl?: string;
} {
  // In server mode nothing here may come from the process environment; see the note above.
  const fallback = providerEnv(env);
  const assignedEndpoint = assignedGatewayEndpoint(env);
  const assignedKey = assignedGatewayKey();
  const previewMisconfigured = isPreviewGatewayEndpointMisconfigured(env);
  // DFIND-155: in server mode, or whenever a portal-issued endpoint key is bound, an assigned
  // endpoint uses ONLY that issued key — never the company/desk key in settings. No key issued
  // means `undefined`, which the gate reports as needs_key instead of falling back to settings.
  // Off server mode with no issued key (isolated single-desk preview containers such as pusat01..05
  // where PREVIEW_ASSIGNED_GATEWAY_ENDPOINT only binds the gateway URL), the desk's own saved
  // settings.openaiApiKey is the bearer for that pinned endpoint.
  // DFIND-227: when a standalone preview desk configured an invalid preview endpoint (or set the
  // ignored dev hook AGENTFORGE_GATEWAY_URL in production), fail closed instead of attaching the
  // desk's saved key to PINNED_GATEWAY_BASE_URL.
  const isolatedAssignedKey = Boolean(assignedEndpoint && (isServerMode(env) || assignedKey));
  const openai = previewMisconfigured
    ? undefined
    : isolatedAssignedKey
      ? assignedKey || undefined
      : settings.openaiApiKey || fallback.OPENAI_API_KEY || undefined;
  // Pinned endpoint: neither the stored value nor OPENAI_BASE_URL can re-point the gateway.
  const openaiBaseUrl = resolvedGatewayBaseUrl(env);
  const openaiKeyDialect = openai ? guessDialectFromKey(openai) : undefined;
  // An assigned endpoint key is bound to its assigned gateway and is never borrowed for a
  // different provider's host, however its string happens to be shaped (DFIND-155).
  const reuseOpenAI = (dialect: "anthropic" | "google" | "volcengine") =>
    !assignedEndpoint && openaiKeyDialect === dialect ? openai : undefined;

  const google = settings.googleApiKey || fallback.GOOGLE_GENERATIVE_AI_API_KEY || reuseOpenAI("google");
  const anthropic = settings.anthropicApiKey || fallback.ANTHROPIC_API_KEY || reuseOpenAI("anthropic");
  const volcengine =
    settings.volcengineApiKey || fallback.ARK_API_KEY || fallback.VOLCENGINE_API_KEY || reuseOpenAI("volcengine");

  if (isServerMode(env)) {
    // Enterprise: a provider's host is a literal in the provider registry and nowhere else. Neither a
    // stored value (an older build, a hand-edited payload) nor a request can name one, so a tenant's
    // key can only travel to the provider it belongs to. The base URL follows the key: no key, no
    // endpoint. Volcengine is not a registry provider; the runtime uses its own pinned Ark constant.
    return {
      openai,
      google,
      anthropic,
      volcengine,
      openaiBaseUrl,
      googleBaseUrl: google ? providerBaseUrl("google") : undefined,
      anthropicBaseUrl: anthropic ? providerBaseUrl("anthropic") : undefined,
      volcengineBaseUrl: undefined,
    };
  }

  return {
    openai,
    google,
    anthropic,
    volcengine,
    openaiBaseUrl,
    // The base URLs follow the keys. An operator endpoint with no operator key behind it would
    // point a tenant's own key at a host that tenant never chose.
    googleBaseUrl: settings.googleBaseUrl || fallback.GOOGLE_GENERATIVE_AI_BASE_URL,
    anthropicBaseUrl: settings.anthropicBaseUrl || fallback.ANTHROPIC_BASE_URL,
    volcengineBaseUrl: settings.volcengineBaseUrl || fallback.ARK_BASE_URL || fallback.VOLCENGINE_BASE_URL,
  };
}
