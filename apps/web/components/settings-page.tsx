"use client";

import { useEffect, useRef, useState } from "react";
import { DEFAULT_GATEWAY_IMAGE_MODEL, DEFAULT_GATEWAY_VIDEO_MODEL } from "@agentforge/core/media-kind";
import { isAppLocale, parseAppLocale, type AppLocale } from "@agentforge/core/locale";
import { UiSelect } from "@/components/ui-select";
import { Badge, Button, Card, CardBody, CardFoot, CardHead, Field, Input, SegmentedControl } from "@/components/ui";
import { apiFetch, checkGateway } from "@/lib/api-client";
import { useMayChangeCompanyKey } from "@/lib/company-key-access";
import { publishGate } from "@/lib/gate-state";
import {
  formatGateTimestamp,
  gatewayReasonKey,
  gatewayStatusKey,
  parseGatewayBlocked,
  parseGatewayGate,
  type GatewayGatePayload,
  type GatewayGateStatus,
} from "@/lib/gateway-gate";
import { useHostCapabilities } from "@/lib/host-capabilities";
import { applyLocale, getLocale, LOCALE_RESTART_EVENT, t } from "@/lib/i18n";
import { gatewayHostLabel, useProductBrand } from "@/lib/product-brand";
import { useSession } from "@/lib/session";
import { getStoredTheme, resolveTheme, setStoredTheme, type Theme } from "@/lib/theme";
import { useWorkspaceScope } from "@/lib/workspace-scope";
import { AccountPlanPanel } from "./account-plan-panel";
import { PasswordInput } from "./password-input";
import { AccountSessionRow } from "./account-session-row";
import { SettingsPasswordCard } from "./settings-password-card";
import { SettingsTwoFactorCard } from "./settings-two-factor-card";
import { useActionStepUp } from "./action-step-up";
import { SettingsGuideCard } from "./settings-guide-card";
import { availabilityFrom, SettingsModelsCard, type ModelAvailabilityWire } from "./settings-models-card";
import { SettingsResetCard } from "./settings-reset-card";
// Phase 8: renders only where there is a ceiling to show (hosted); null on a desk.
import { SettingsStorageCard } from "./settings-storage-card";
import { SettingsApiKeysCard } from "./settings-api-keys";
import { UsagePanel, type AccountUsage } from "./usage-panel";

type Probe = {
  detectedDialect?: string;
};

function gatewayBadgeTone(status: GatewayGateStatus): "ok" | "warn" | "danger" | "neutral" {
  if (status === "ok") {
    return "ok";
  }
  if (status === "unreachable") {
    return "warn";
  }
  if (status === "invalid_key" || status === "error") {
    return "danger";
  }
  return "neutral";
}

export function runtimeStatusLabel(mode: "ai" | "stub", mayChangeKey: boolean): string {
  if (mode === "ai") {
    return t("settings.runtimeLive");
  }
  // "Paste one below" points at a field a member of a hosted company is not given.
  return mayChangeKey ? t("settings.runtimeStub") : t("settings.runtimeStubRestricted");
}

/** What `/api/v1/settings` (and `apply-locale` / `policy` / `rollback`) answer with. */
export type SettingsPayload = {
  hasOpenai?: boolean;
  hasGoogle?: boolean;
  hasAnthropic?: boolean;
  hasVolcengine?: boolean;
  openaiKeyFingerprint?: string | null;
  hasPreviousOpenaiKey?: boolean;
  previousOpenaiKeyReplacedAt?: number | null;
  previousOpenaiKeyFingerprint?: string | null;
  runtime?: string;
  gateway?: unknown;
  googleBaseUrl?: string;
  anthropicBaseUrl?: string;
  volcengineBaseUrl?: string;
  probe?: Probe;
  /** The models this key cannot use and what each kind still offers (`settings-models-card.tsx`). */
  modelAvailability?: unknown;
  toolBackends?: Record<string, string>;
  imageGenModel?: string;
  videoGenModel?: string;
  documentGenModel?: string;
  researchGenModel?: string;
  presentationGenModel?: string;
  editTurnCapUsd?: number;
  disabledTools?: string[];
  defaults?: {
    image?: string;
    video?: string;
    documents?: string;
    research?: string;
    presentations?: string;
  };
  usage?: AccountUsage;
  locale?: string;
  savedLocale?: string;
  resetPending?: boolean;
};

/** One settings request's outcome: the payload, a closed gateway gate, or the sentence to show. */
export type SettingsAnswer =
  | { kind: "ok"; payload: SettingsPayload }
  | { kind: "blocked"; status: GatewayGateStatus }
  | { kind: "failed"; message: string; code?: string };

type SettingsFailureKey =
  | "settings.loadFailed"
  | "settings.saveFailed"
  | "settings.localeFailed"
  | "settings.policySaveFailed"
  | "settings.keyRollbackFailed";

function hostErrorMessage(body: unknown): string | null {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" && message.trim() ? message.trim() : null;
}

function hostErrorCode(body: unknown): string | undefined {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && code.trim() ? code.trim() : undefined;
}

/**
 * The body of a `POST /api/v1/settings` key save.
 * The key field is sent only when someone typed a key into it; replacing an existing key carries
 * explicit `confirmKeyReplace: true` (SEC-02). Spend/policy fields go to `PUT /api/v1/settings/policy`
 * via `settingsPolicyBody` (SEC-03).
 */
export function settingsSaveBody(input: {
  mayChangeKey: boolean;
  openaiApiKey: string;
  confirmKeyReplace?: boolean;
}): {
  openaiApiKey?: string;
  confirmKeyReplace?: boolean;
} {
  const typed = input.mayChangeKey && input.openaiApiKey.trim().length > 0;
  if (!typed) {
    return {};
  }
  return {
    openaiApiKey: input.openaiApiKey,
    ...(input.confirmKeyReplace ? { confirmKeyReplace: true } : {}),
  };
}

/** The body of a `PUT /api/v1/settings/policy` save (SEC-03 + D8). */
export function settingsPolicyBody(input: { mayChangePolicy: boolean; editTurnCapUsd: number }): {
  editTurnCapUsd?: number;
} {
  return input.mayChangePolicy ? { editTurnCapUsd: input.editTurnCapUsd } : {};
}

/**
 * Send one settings request and read its answer. Never throws: a request that did not come back, a
 * non-JSON error page and an error body all become `failed`, with the host's own message when it
 * sent one and the catalog's `fallbackKey` otherwise. Only a settings object is ever `ok`.
 */
export async function readSettingsAnswer(
  request: () => Promise<Response>,
  fallbackKey: SettingsFailureKey,
): Promise<SettingsAnswer> {
  let res: Response;
  try {
    res = await request();
  } catch {
    return { kind: "failed", message: t(fallbackKey) };
  }
  const body: unknown = await res.json().catch(() => null);
  const blocked = parseGatewayBlocked(body);
  if (blocked) {
    return { kind: "blocked", status: blocked.status };
  }
  if (!res.ok || !body || typeof body !== "object" || Array.isArray(body) || (body as { error?: unknown }).error) {
    const code = hostErrorCode(body);
    return {
      kind: "failed",
      message: hostErrorMessage(body) ?? t(fallbackKey),
      ...(code === "reauth_required" ? { code } : {}),
    };
  }
  return { kind: "ok", payload: body as SettingsPayload };
}

export function SettingsPage() {
  const { productName, gatewayName, gatewayBaseUrl } = useProductBrand();
  const { name: workspaceName } = useWorkspaceScope();
  const { sessions } = useHostCapabilities();
  const stepUp = useActionStepUp();
  const session = useSession();
  // Hosted only: the key is the company's, and the host refuses a member's write (M4). On a desk there
  // is no session, so this is always true and nothing below changes.
  const mayChangeKey = useMayChangeCompanyKey();
  // SEC-03: policy writes (`PUT /api/v1/settings/policy`) are owner-only on hosted servers, open on desks.
  const mayChangePolicy = !sessions || session.status !== "signed-in" || session.identity?.role === "owner";
  const [hasOpenai, setHasOpenai] = useState(false);
  const [hasGoogle, setHasGoogle] = useState(false);
  const [hasAnthropic, setHasAnthropic] = useState(false);
  const [hasVolcengine, setHasVolcengine] = useState(false);
  const [openaiKeyFingerprint, setOpenaiKeyFingerprint] = useState<string | null>(null);
  const [hasPreviousOpenaiKey, setHasPreviousOpenaiKey] = useState(false);
  const [previousOpenaiKeyReplacedAt, setPreviousOpenaiKeyReplacedAt] = useState<number | null>(null);
  const [previousOpenaiKeyFingerprint, setPreviousOpenaiKeyFingerprint] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<"ai" | "stub">("stub");
  const [loaded, setLoaded] = useState(false);
  const [openaiApiKey, setOpenaiApiKey] = useState("");
  const [, setGoogleApiKey] = useState("");
  const [, setAnthropicApiKey] = useState("");
  const [, setVolcengineApiKey] = useState("");
  const [gateway, setGateway] = useState<GatewayGatePayload | null>(null);
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [reauthOpen, setReauthOpen] = useState(false);
  const [reauthPassword, setReauthPassword] = useState("");
  const [reauthBusy, setReauthBusy] = useState(false);
  const [keyChangedNotice, setKeyChangedNotice] = useState(false);
  const [, setGoogleBaseUrl] = useState("");
  const [, setAnthropicBaseUrl] = useState("");
  const [, setVolcengineBaseUrl] = useState("");
  const [, setTavilyKey] = useState("");
  const [, setBraveKey] = useState("");
  const [, setFalKey] = useState("");
  const [, setToolBackends] = useState<Record<string, string>>({});
  const [, setDisabledTools] = useState<string[]>([]);
  const [, setImageGenModel] = useState(DEFAULT_GATEWAY_IMAGE_MODEL);
  const [, setVideoGenModel] = useState(DEFAULT_GATEWAY_VIDEO_MODEL);
  const [, setDocumentGenModel] = useState("");
  const [, setResearchGenModel] = useState("");
  const [, setPresentationGenModel] = useState("");
  const [editTurnCapUsd, setEditTurnCapUsd] = useState(2);
  const [savedEditTurnCapUsd, setSavedEditTurnCapUsd] = useState(2);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [modelAvailability, setModelAvailability] = useState<ModelAvailabilityWire | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<AccountUsage | null>(null);
  const [locale, setLocale] = useState<AppLocale>("en");
  const [savedLocale, setSavedLocale] = useState<AppLocale>("en");
  const [localeBusy, setLocaleBusy] = useState(false);
  const [localeSaving, setLocaleSaving] = useState(false);
  const [localeError, setLocaleError] = useState<string | null>(null);
  // The in-flight POST /settings. Restart waits for it so apply-locale reads the language just saved.
  const localeSaveRef = useRef<Promise<boolean> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // A queued wipe the host will apply on the next launch; the reset card offers to call it off.
  const [resetPending, setResetPending] = useState(false);
  const [theme, setTheme] = useState<Theme>(() => resolveTheme(getStoredTheme()));

  // Only the host label ever reaches the UI: the endpoint itself is pinned and stays hidden.
  const gatewayEndpoint = gateway?.endpoint ?? gatewayBaseUrl;
  const gatewayCheckedAt = formatGateTimestamp(gateway?.checkedAt, getLocale(), true);
  const gatewayLastOkAt = formatGateTimestamp(gateway?.lastOkAt, getLocale());
  const previousReplacedDate = formatGateTimestamp(
    previousOpenaiKeyReplacedAt ? new Date(previousOpenaiKeyReplacedAt).toISOString() : null,
    getLocale(),
  );
  const gatewayReason = gatewayReasonKey(gateway?.status);

  function applyPayload(payload: SettingsPayload) {
    setHasOpenai(Boolean(payload.hasOpenai));
    setHasGoogle(Boolean(payload.hasGoogle));
    setHasAnthropic(Boolean(payload.hasAnthropic));
    setHasVolcengine(Boolean(payload.hasVolcengine));
    setOpenaiKeyFingerprint(
      typeof payload.openaiKeyFingerprint === "string" && payload.openaiKeyFingerprint.trim()
        ? payload.openaiKeyFingerprint.trim()
        : null,
    );
    setHasPreviousOpenaiKey(payload.hasPreviousOpenaiKey === true);
    setPreviousOpenaiKeyReplacedAt(
      typeof payload.previousOpenaiKeyReplacedAt === "number" && Number.isFinite(payload.previousOpenaiKeyReplacedAt)
        ? payload.previousOpenaiKeyReplacedAt
        : null,
    );
    setPreviousOpenaiKeyFingerprint(
      typeof payload.previousOpenaiKeyFingerprint === "string" && payload.previousOpenaiKeyFingerprint.trim()
        ? payload.previousOpenaiKeyFingerprint.trim()
        : null,
    );
    setRuntime(payload.runtime === "ai" ? "ai" : "stub");
    const reportedGate = parseGatewayGate(payload.gateway);
    setGateway(reportedGate);
    publishGate(reportedGate);
    setGoogleBaseUrl(typeof payload.googleBaseUrl === "string" ? payload.googleBaseUrl : "");
    setAnthropicBaseUrl(typeof payload.anthropicBaseUrl === "string" ? payload.anthropicBaseUrl : "");
    setVolcengineBaseUrl(typeof payload.volcengineBaseUrl === "string" ? payload.volcengineBaseUrl : "");
    setToolBackends(payload.toolBackends ?? {});
    setDisabledTools(Array.isArray(payload.disabledTools) ? payload.disabledTools : []);
    setImageGenModel(
      typeof payload.imageGenModel === "string" && payload.imageGenModel.trim()
        ? payload.imageGenModel.trim()
        : payload.defaults?.image || DEFAULT_GATEWAY_IMAGE_MODEL,
    );
    setVideoGenModel(
      typeof payload.videoGenModel === "string" && payload.videoGenModel.trim()
        ? payload.videoGenModel.trim()
        : payload.defaults?.video || DEFAULT_GATEWAY_VIDEO_MODEL,
    );
    setDocumentGenModel(
      typeof payload.documentGenModel === "string" && payload.documentGenModel.trim()
        ? payload.documentGenModel.trim()
        : payload.defaults?.documents || "",
    );
    setResearchGenModel(
      typeof payload.researchGenModel === "string" && payload.researchGenModel.trim()
        ? payload.researchGenModel.trim()
        : payload.defaults?.research || "",
    );
    setPresentationGenModel(
      typeof payload.presentationGenModel === "string" && payload.presentationGenModel.trim()
        ? payload.presentationGenModel.trim()
        : payload.defaults?.presentations || "",
    );
    const nextCap =
      typeof payload.editTurnCapUsd === "number" && Number.isFinite(payload.editTurnCapUsd)
        ? Math.min(50, Math.max(0.5, payload.editTurnCapUsd))
        : 2;
    setEditTurnCapUsd(nextCap);
    setSavedEditTurnCapUsd(nextCap);
    if (payload.probe) {
      setProbe(payload.probe);
    }
    setModelAvailability(availabilityFrom(payload.modelAvailability));
    if (payload.usage) {
      setUsage(payload.usage);
    }
    setLocale(parseAppLocale(payload.locale));
    setSavedLocale(parseAppLocale(payload.savedLocale ?? payload.locale));
    setResetPending(payload.resetPending === true);
    setLoaded(true);
  }

  /** The sentence for an answer that did not land: a closed gate names its reason. */
  function answerError(answer: Exclude<SettingsAnswer, { kind: "ok" }>): string {
    return answer.kind === "blocked"
      ? t(gatewayReasonKey(answer.status) ?? "onboarding.gate.error", { gatewayName })
      : answer.message;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: applyPayload is redeclared every render and only sets state; the settings load must run once on mount
  useEffect(() => {
    let cancelled = false;
    void readSettingsAnswer(() => apiFetch("/api/v1/settings"), "settings.loadFailed").then((answer) => {
      if (cancelled) {
        return;
      }
      if (answer.kind === "ok") {
        setLoadError(null);
        applyPayload(answer.payload);
        return;
      }
      setLoadError(answer.kind === "failed" ? answer.message : t("settings.loadFailed"));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function onSubmit(event?: React.FormEvent, confirmedOverride?: boolean) {
    event?.preventDefault();
    const typingKey = mayChangeKey && openaiApiKey.trim().length > 0;
    const confirmed = confirmedOverride ?? confirmReplaceOpen;
    if (typingKey && hasOpenai && !confirmed) {
      setError(null);
      setMessage(null);
      setConfirmReplaceOpen(true);
      return;
    }
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const keyBody = settingsSaveBody({
        mayChangeKey,
        openaiApiKey,
        confirmKeyReplace: typingKey && hasOpenai,
      });
      const wantsKeyWrite = Boolean(keyBody.openaiApiKey);
      const wantsPolicyWrite = mayChangePolicy && hasOpenai && editTurnCapUsd !== savedEditTurnCapUsd;
      let latestPayload: SettingsPayload | null = null;

      if (wantsKeyWrite) {
        // A first key is onboarding; replacing a saved key still needs fresh proof.
        const proof = sessions && hasOpenai ? await stepUp.ask("gateway_key_change") : {};
        if (!proof) return;
        const answer = await readSettingsAnswer(
          () =>
            apiFetch("/api/v1/settings", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...keyBody, ...proof }),
            }),
          "settings.saveFailed",
        );
        if (answer.kind !== "ok") {
          if (answer.kind === "failed" && answer.code === "reauth_required") {
            setReauthOpen(!sessions);
            setError(t("settings.reauthRequired"));
            return;
          }
          setError(answerError(answer));
          return;
        }
        latestPayload = answer.payload;
        setOpenaiApiKey("");
        setGoogleApiKey("");
        setAnthropicApiKey("");
        setVolcengineApiKey("");
        setTavilyKey("");
        setBraveKey("");
        setFalKey("");
        setConfirmReplaceOpen(false);
        setReauthOpen(false);
        setKeyChangedNotice(typingKey && hasOpenai);
      }

      if (wantsPolicyWrite) {
        const policyAnswer = await readSettingsAnswer(
          () =>
            apiFetch("/api/v1/settings/policy", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(settingsPolicyBody({ mayChangePolicy, editTurnCapUsd })),
            }),
          "settings.policySaveFailed",
        );
        if (policyAnswer.kind !== "ok") {
          setError(answerError(policyAnswer));
          if (latestPayload) {
            applyPayload(latestPayload);
          }
          return;
        }
        latestPayload = policyAnswer.payload;
      }

      if (latestPayload) {
        applyPayload(latestPayload);
        setLoadError(null);
      }
      setMessage(t("settings.saved"));
    } finally {
      setBusy(false);
    }
  }

  async function onPreviewReauth() {
    if (!reauthPassword) {
      return;
    }
    setError(null);
    setReauthBusy(true);
    try {
      const res = await fetch("/login/reauth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: reauthPassword }),
      });
      if (!res.ok) {
        setError(t("settings.reauthFailed"));
        return;
      }
      setReauthPassword("");
      setReauthOpen(false);
      await onSubmit(undefined, hasOpenai && openaiApiKey.trim().length > 0);
    } catch {
      setError(t("settings.reauthFailed"));
    } finally {
      setReauthBusy(false);
    }
  }

  async function onRollbackKey() {
    setError(null);
    setMessage(null);
    setRollbackBusy(true);
    try {
      const proof = sessions ? await stepUp.ask("gateway_key_change") : {};
      if (!proof) return;
      const answer = await readSettingsAnswer(
        () => apiFetch("/api/v1/settings/gateway/rollback", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(proof),
        }),
        "settings.keyRollbackFailed",
      );
      if (answer.kind !== "ok") {
        setError(answerError(answer));
        return;
      }
      applyPayload(answer.payload);
      setKeyChangedNotice(true);
      setMessage(t("settings.keyRollbackDone"));
    } finally {
      setRollbackBusy(false);
    }
  }

  async function onLocaleChange(next: string): Promise<boolean> {
    if (!isAppLocale(next) || localeSaving) {
      return false;
    }
    const previous = savedLocale;
    setSavedLocale(next);
    setLocaleError(null);
    setLocaleSaving(true);
    const saving = (async (): Promise<boolean> => {
      try {
        const answer = await readSettingsAnswer(
          () =>
            apiFetch("/api/v1/settings", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ locale: next }),
            }),
          "settings.localeFailed",
        );
        if (answer.kind !== "ok") {
          setSavedLocale(previous);
          setLocaleError(answerError(answer));
          return false;
        }
        applyPayload(answer.payload);
        return true;
      } finally {
        setLocaleSaving(false);
      }
    })();
    localeSaveRef.current = saving;
    try {
      return await saving;
    } finally {
      if (localeSaveRef.current === saving) {
        localeSaveRef.current = null;
      }
    }
  }

  async function onRecheckGateway() {
    setError(null);
    setMessage(null);
    setGatewayBusy(true);
    try {
      const next = await checkGateway();
      if (next) {
        setGateway(next);
      } else {
        setError(t("settings.gateway.checkFailed"));
      }
    } catch {
      setError(t("settings.gateway.checkFailed"));
    } finally {
      setGatewayBusy(false);
    }
  }

  async function onRestart() {
    const pending = localeSaveRef.current;
    if (pending) {
      const saved = await pending;
      if (!saved) {
        return;
      }
    }
    setLocaleError(null);
    setLocaleBusy(true);
    try {
      const answer = await readSettingsAnswer(
        () => apiFetch("/api/v1/settings/apply-locale", { method: "POST" }),
        "settings.localeFailed",
      );
      if (answer.kind !== "ok") {
        setLocaleError(answerError(answer));
        return;
      }
      applyPayload(answer.payload);
      applyLocale(answer.payload.locale);
      window.dispatchEvent(new Event(LOCALE_RESTART_EVENT));
    } finally {
      setLocaleBusy(false);
    }
  }

  const introText = !mayChangeKey
    ? t("settings.introRestricted", { workspaceName, gatewayName })
    : hasOpenai
      ? t("settings.intro", {
          workspaceName,
          gatewayName,
          gatewayHost: gatewayHostLabel(gatewayEndpoint),
        })
      : t("settings.introNeedsKey", { gatewayName });

  const statusDetails = !loaded
    ? t("settings.statusReading")
    : [
        runtimeStatusLabel(runtime, mayChangeKey),
        hasOpenai ? t("settings.keyGateway") : null,
        hasAnthropic ? t("settings.keyAnthropic") : null,
        hasGoogle ? t("settings.keyGoogle") : null,
        hasVolcengine ? t("settings.keyVolcengine") : null,
        probe?.detectedDialect ? t("settings.detected", { dialect: probe.detectedDialect }) : null,
        !hasOpenai && !hasGoogle && !hasAnthropic && !hasVolcengine ? t("settings.noKeys") : null,
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <main className="mx-auto max-w-[var(--read-max)] space-y-5 px-6 py-7 text-[var(--ink)]">
      {stepUp.dialog}
      <div className="space-y-1.5">
        <p className="text-control text-[var(--ink-2)]" data-testid="settings-intro">
          {introText}
        </p>
        <p className="text-label text-[var(--ink-3)]" data-testid="runtime-status">
          {t("settings.status", { details: statusDetails })}
        </p>
        {loadError ? (
          <p
            className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3.5 py-2.5 text-control font-medium text-[var(--danger)]"
            role="alert"
            data-testid="settings-load-error"
          >
            {loadError}
          </p>
        ) : null}
      </div>

      {/* Primary: Gateway key & spend cap */}
      <form onSubmit={(event) => void onSubmit(event)} className="space-y-2.5" data-testid="settings-form">
        <Card as="section">
          <CardHead
            level={2}
            title={t("settings.gatewayHeading", { gatewayName })}
            sub={mayChangeKey ? t("settings.gatewayHelp") : undefined}
            actions={
              <div
                className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-label text-[var(--ink-3)]"
                data-testid="settings-gateway-status"
              >
                {gateway ? (
                  <Badge tone={gatewayBadgeTone(gateway.status)} dot>
                    {t(gatewayStatusKey(gateway.status))}
                  </Badge>
                ) : null}
                {gatewayCheckedAt ? <span>{t("settings.gateway.lastChecked", { date: gatewayCheckedAt })}</span> : null}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  busy={gatewayBusy}
                  onClick={() => void onRecheckGateway()}
                  disabled={gatewayBusy}
                  data-testid="settings-gateway-recheck"
                >
                  {t("settings.gateway.recheck")}
                </Button>
              </div>
            }
          />

          <CardBody className="space-y-4">
            {gateway?.grace && gatewayLastOkAt ? (
              <p
                className="rounded-control bg-[var(--warn-soft)] px-3.5 py-2 text-label font-medium text-[var(--warn)]"
                data-testid="settings-gateway-grace"
              >
                {t("settings.gateway.grace", { date: gatewayLastOkAt })}
              </p>
            ) : null}
            {gatewayReason ? (
              <p
                className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3.5 py-2.5 text-control font-medium text-[var(--danger)]"
                data-testid="settings-gateway-reason"
              >
                {t(gatewayReason, { gatewayName })}
              </p>
            ) : null}

            {mayChangeKey ? (
              <Field label={t("settings.keyLabel")}>
                <PasswordInput
                  autoComplete="off"
                  placeholder={hasOpenai ? t("settings.keyPlaceholderSaved") : t("settings.keyPlaceholderEmpty")}
                  value={openaiApiKey}
                  onChange={(event) => {
                    setOpenaiApiKey(event.target.value);
                    if (!event.target.value.trim()) {
                      setConfirmReplaceOpen(false);
                    }
                  }}
                  data-testid="openai-key"
                  toggleTestId="openai-key-toggle"
                />
              </Field>
            ) : (
              <p className="text-control text-[var(--ink-2)]" data-testid="settings-key-restricted">
                {t("settings.keyRestricted")}
              </p>
            )}

            {confirmReplaceOpen ? (
              <div
                className="space-y-2.5 rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] p-3.5"
                data-testid="settings-key-replace-confirm"
              >
                <p className="text-control font-semibold text-[var(--ink)]">{t("settings.keyReplaceConfirmTitle")}</p>
                <p className="text-label text-[var(--ink-2)]">
                  {t("settings.keyReplaceConfirmBody", { gatewayName })}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    tone="danger"
                    size="sm"
                    disabled={busy}
                    data-testid="settings-key-replace-submit"
                    onClick={() => void onSubmit(undefined, true)}
                  >
                    {t("settings.keyReplaceConfirmSubmit")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    data-testid="settings-key-replace-cancel"
                    onClick={() => setConfirmReplaceOpen(false)}
                  >
                    {t("settings.keyReplaceCancel")}
                  </Button>
                </div>
              </div>
            ) : null}

            {reauthOpen ? (
              <div
                className="space-y-3 rounded-control border border-[var(--line)] bg-[var(--wash)] p-3.5"
                data-testid="settings-reauth-panel"
              >
                <Field label={t("settings.reauthPasswordLabel")}>
                  <PasswordInput
                    autoComplete="current-password"
                    placeholder={t("settings.reauthPasswordPlaceholder")}
                    value={reauthPassword}
                    onChange={(event) => setReauthPassword(event.target.value)}
                    data-testid="settings-reauth-password"
                    toggleTestId="settings-reauth-password-toggle"
                  />
                </Field>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  busy={reauthBusy}
                  disabled={reauthBusy || !reauthPassword}
                  data-testid="settings-reauth-submit"
                  onClick={() => void onPreviewReauth()}
                >
                  {t("settings.reauthSubmit")}
                </Button>
              </div>
            ) : null}

            {hasOpenai && mayChangePolicy ? (
              <Field label={t("settings.editCapLabel")}>
                <Input
                  type="number"
                  min={0.5}
                  max={50}
                  step={0.5}
                  value={editTurnCapUsd}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (!Number.isFinite(next)) {
                      return;
                    }
                    setEditTurnCapUsd(Math.min(50, Math.max(0.5, next)));
                  }}
                  data-testid="settings-edit-turn-cap"
                />
              </Field>
            ) : null}
            {hasOpenai && !mayChangePolicy ? (
              <p className="text-label text-[var(--ink-2)]" data-testid="settings-edit-turn-cap-readonly">
                {t("settings.editCapLabel")}: ${editTurnCapUsd}
              </p>
            ) : null}

            {hasOpenai && openaiKeyFingerprint ? (
              <p className="font-mono text-label text-[var(--ink-3)]" data-testid="key-fingerprint">
                {t("settings.fingerprint", { fingerprint: openaiKeyFingerprint })}
              </p>
            ) : null}

            {mayChangeKey && hasPreviousOpenaiKey ? (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-[var(--line)] bg-[var(--wash)] px-3.5 py-2.5"
                data-testid="settings-gateway-rollback-card"
              >
                <p className="text-label text-[var(--ink-2)]">
                  {previousOpenaiKeyFingerprint
                    ? t("settings.keyRollbackHint", {
                        fingerprint: previousOpenaiKeyFingerprint,
                        date: previousReplacedDate ?? "",
                      })
                    : t("settings.keyRollbackHintNoFp", { date: previousReplacedDate ?? "" })}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  busy={rollbackBusy}
                  disabled={rollbackBusy || busy}
                  data-testid="settings-gateway-rollback"
                  onClick={() => void onRollbackKey()}
                >
                  {rollbackBusy ? t("settings.keyRollbackBusy") : t("settings.keyRollbackButton")}
                </Button>
              </div>
            ) : null}

            {keyChangedNotice ? (
              <p
                className="rounded-control bg-[var(--ok-soft)] px-3.5 py-2 text-label font-medium text-[var(--ok)]"
                data-testid="settings-key-changed-notice"
              >
                {t("settings.keyChangedNotice")}
              </p>
            ) : null}
            {error ? (
              <p
                className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3.5 py-2.5 text-control font-medium text-[var(--danger)]"
                role="alert"
                data-testid="settings-error"
              >
                {error}
              </p>
            ) : null}
            {message ? <p className="text-control font-medium text-[var(--ok)]">{message}</p> : null}
            <UsagePanel usage={usage} />
          </CardBody>

          <CardFoot>
            <Button type="submit" variant="primary" busy={busy} data-testid="save-settings" disabled={busy}>
              {t("settings.save")}
            </Button>
          </CardFoot>
        </Card>

      </form>

      {/* Preferences: Appearance (Theme) & Language */}
      <Card as="section">
        <CardHead level={2} title={t("settings.appearanceHeading")} sub={t("settings.appearanceHelp")} />
        <CardBody className="space-y-4">
          <div
            className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] pb-4"
            data-testid="settings-theme"
          >
            <span className="text-control font-semibold text-[var(--ink)]">{t("settings.themeLabel")}</span>
            <SegmentedControl
              aria-label={t("settings.themeLabel")}
              value={theme}
              onChange={(next) => {
                setTheme(next);
                setStoredTheme(next);
              }}
              options={[
                { value: "light", label: t("common.theme.light") },
                { value: "dark", label: t("common.theme.dark") },
              ]}
            />
          </div>

          <div className="space-y-1.5">
            <span className="block text-control font-semibold text-[var(--ink)]" id="settings-locale-label">
              {t("settings.languageLabel")}
            </span>
            <UiSelect
              variant="field"
              ariaLabel={t("settings.languageLabel")}
              ariaLabelledBy="settings-locale-label"
              testId="settings-locale"
              value={savedLocale}
              disabled={localeSaving}
              onChange={(next) => void onLocaleChange(next)}
              options={[
                { value: "en", label: t("common.english") },
                { value: "id", label: t("common.bahasa") },
              ]}
            />
            <p className="text-label text-[var(--ink-3)]">{t("settings.languageHelp")}</p>
          </div>
          {localeError ? (
            <p
              className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3.5 py-2.5 text-control font-medium text-[var(--danger)]"
              role="alert"
              data-testid="settings-locale-error"
            >
              {localeError}
            </p>
          ) : null}
          {savedLocale !== locale ? (
            <div className="space-y-2.5 border-t border-[var(--line)] pt-3" data-testid="settings-locale-restart">
              <p className="text-control text-[var(--ink-2)]">{t("common.restartHint")}</p>
              <Button
                type="button"
                variant="primary"
                busy={localeBusy}
                data-testid="settings-locale-restart-button"
                onClick={() => void onRestart()}
                disabled={localeBusy || localeSaving}
              >
                {t("common.restartApp")}
              </Button>
            </div>
          ) : null}
        </CardBody>
      </Card>

      <SettingsGuideCard />

      {/* Account, Security, Plan & collapsible Advanced (Models, Storage, API Keys) + Reset */}
      <div className="space-y-5">
        <AccountSessionRow />
        <section className="space-y-3" data-testid="settings-security-privacy">
          <div className="space-y-1 px-1">
            <h2 className="text-body font-bold text-[var(--ink)]">{t("settings.securityPrivacy.heading")}</h2>
            <p className="text-label text-[var(--ink-3)]">{t("settings.securityPrivacy.help")}</p>
          </div>
          <SettingsPasswordCard />
          <SettingsTwoFactorCard />
        <p className="px-1 text-label text-[var(--ink-3)]" data-testid="privacy-note">
          {t("settings.privacy", { productName, gatewayName, gatewayHost: gatewayHostLabel(gatewayEndpoint) })}
        </p>
        </section>
        <AccountPlanPanel />
        <details className="group space-y-4" data-testid="settings-advanced">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-card border border-[var(--line)] bg-[var(--card)] px-5 py-4 text-body font-bold text-[var(--ink)] shadow-e1 transition-colors hover:border-[color-mix(in_srgb,var(--accent)_35%,var(--line))]">
            <span>{t("settings.advancedHeading")}</span>
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
              className="shrink-0 text-[var(--ink-3)] transition group-open:rotate-180"
            >
              <path
                d="M4 6l4 4 4-4"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </summary>
          <div className="space-y-4">
            <SettingsModelsCard
              availability={modelAvailability}
              onRefreshed={setModelAvailability}
              hasKey={hasOpenai}
              mayChangeKey={mayChangeKey}
            />
            <SettingsStorageCard />
            <SettingsApiKeysCard />
          </div>
        </details>
        <SettingsResetCard resetPending={resetPending} />
      </div>
    </main>
  );
}
