"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, CardBody, CardHead, Field, Input } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { useSession } from "@/lib/session";
import { PasswordInput } from "./password-input";

export type MfaStatus = {
  readonly enabled: boolean;
  readonly required: boolean;
  readonly canEnroll: boolean;
  readonly pending: boolean;
  readonly signInMode: "password" | "code";
  readonly recoveryCodesRemaining: number;
};

export type MfaSetup = {
  readonly setupKey: string;
  readonly formattedSetupKey: string;
  readonly otpauthUri: string;
  readonly issuer: string;
  readonly accountName: string;
  readonly qrModules: string[];
  readonly expiresAt: string;
};

type Stage = "idle" | "password" | "scan" | "recovery" | "disable";

const MFA_PATH = "/api/v1/settings/mfa";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseMfaStatus(payload: unknown): MfaStatus | null {
  const body = record(payload);
  if (!body || typeof body.enabled !== "boolean") {
    return null;
  }
  return {
    enabled: body.enabled,
    required: body.required === true,
    canEnroll: body.canEnroll !== false,
    pending: body.pending === true,
    signInMode: body.signInMode === "password" ? "password" : "code",
    recoveryCodesRemaining:
      typeof body.recoveryCodesRemaining === "number" && Number.isFinite(body.recoveryCodesRemaining)
        ? Math.max(0, Math.floor(body.recoveryCodesRemaining))
        : 0,
  };
}

export function parseMfaSetup(payload: unknown): MfaSetup | null {
  const body = record(payload);
  if (!body || typeof body.setupKey !== "string" || !Array.isArray(body.qrModules)) {
    return null;
  }
  const qrModules = body.qrModules.filter((row): row is string => typeof row === "string");
  if (qrModules.length !== body.qrModules.length) {
    return null;
  }
  return {
    setupKey: body.setupKey,
    formattedSetupKey: typeof body.formattedSetupKey === "string" && body.formattedSetupKey.trim()
      ? body.formattedSetupKey
      : formatMfaSetupKey(body.setupKey),
    otpauthUri: typeof body.otpauthUri === "string" ? body.otpauthUri : "",
    issuer: typeof body.issuer === "string" ? body.issuer : "",
    accountName: typeof body.accountName === "string" ? body.accountName : "",
    qrModules,
    expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : "",
  };
}

export function formatMfaSetupKey(key: string): string {
  return key.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}

export function qrPathFromModules(modules: readonly string[], quietZone = 4): string {
  if (modules.length === 0 || modules.some((row) => row.length !== modules.length || !/^[01]+$/.test(row))) {
    return "";
  }
  const parts: string[] = [];
  for (const [y, row] of modules.entries()) {
    for (const [x, cell] of [...row].entries()) {
      if (cell === "1") {
        parts.push(`M${x + quietZone},${y + quietZone}h1v1h-1z`);
      }
    }
  }
  return parts.join("");
}

export function qrViewBoxFromModules(modules: readonly string[], quietZone = 4): string {
  if (modules.length === 0 || modules.some((row) => row.length !== modules.length)) {
    return "0 0 0 0";
  }
  const size = modules.length + quietZone * 2;
  return `0 0 ${size} ${size}`;
}

function errorCode(payload: unknown): string | null {
  const body = record(payload);
  const error = record(body?.error);
  return typeof error?.code === "string" ? error.code : null;
}

export function mfaErrorCopy(payload: unknown): string {
  switch (errorCode(payload)) {
    case "invalid_request":
    case "mfa_invalid":
      return t("settings.mfa.errorInvalid");
    case "mfa_refused":
      return t("settings.mfa.errorRefused");
    case "mfa_rate_limited":
      return t("settings.mfa.errorRateLimited");
    case "mfa_required":
      return t("settings.mfa.errorRequired");
    case "mfa_already_enabled":
      return t("settings.mfa.errorAlreadyEnabled");
    case "mfa_not_enabled":
      return t("settings.mfa.errorNotEnabled");
    case "mfa_setup_expired":
      return t("settings.mfa.errorSetupExpired");
    case "mfa_password_mode_only":
    case "mfa_signing_key_required":
    case "mfa_busy":
    case "portal_unavailable":
      return t("settings.mfa.errorUnavailable");
    default:
      return t("settings.mfa.errorFailed");
  }
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

async function postMfa(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; payload: unknown }> {
  const response = await apiFetch(`${MFA_PATH}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await readJson(response);
  return { ok: response.ok, payload };
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function SettingsTwoFactorCard({
  initialStatus = null,
  initialStage = "idle",
}: {
  readonly initialStatus?: MfaStatus | null;
  readonly initialStage?: Stage;
} = {}) {
  const session = useSession();
  const signedIn = session.status === "signed-in";
  const [status, setStatus] = useState<MfaStatus | null>(initialStatus);
  const [stage, setStage] = useState<Stage>(initialStage);
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [disablePassword, setDisablePassword] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(initialStatus === null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [guideOpen, setGuideOpen] = useState(initialStage !== "idle");

  const refreshStatus = useCallback(async () => {
    if (!signedIn) {
      return;
    }
    setLoading(true);
    try {
      const response = await apiFetch(MFA_PATH);
      const payload = await readJson(response);
      const next = parseMfaStatus(payload);
      if (!response.ok || !next) {
        setError(mfaErrorCopy(payload));
        return;
      }
      setStatus(next);
      setError(null);
    } catch {
      setError(t("settings.mfa.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [signedIn]);

  useEffect(() => {
    if (signedIn && initialStatus === null) {
      void refreshStatus();
    }
  }, [initialStatus, refreshStatus, signedIn]);

  if (!signedIn) {
    return null;
  }

  const passwordMode = (status?.signInMode ?? session.signInMode) === "password";
  if (status && !status.enabled && status.signInMode !== "password") {
    return null;
  }

  function clearSetupFields() {
    setPassword("");
    setCode("");
  }

  function closeSetup() {
    clearSetupFields();
    setSetup(null);
    setRecoveryCodes([]);
    setError(null);
    setStage("idle");
  }

  async function beginSetup(withPassword: boolean) {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = withPassword ? { password } : {};
      const result = await postMfa("/setup", body);
      const nextSetup = result.ok ? parseMfaSetup(result.payload) : null;
      if (!result.ok || !nextSetup) {
        setError(mfaErrorCopy(result.payload));
        return;
      }
      setSetup(nextSetup);
      setCopiedKey(false);
      setGuideOpen(true);
      setStage("scan");
    } catch {
      setError(t("settings.mfa.errorFailed"));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  function openSetup() {
    setError(null);
    setGuideOpen(true);
    if (passwordMode) {
      setStage("password");
    } else {
      void beginSetup(false);
    }
  }

  async function confirmSetup() {
    const compact = code.replace(/\s+/g, "");
    if (busy || !/^\d{6}$/.test(compact)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await postMfa("/confirm", { code: compact });
      const body = record(result.payload);
      const codes = Array.isArray(body?.recoveryCodes)
        ? body.recoveryCodes.filter((item): item is string => typeof item === "string")
        : [];
      if (!result.ok || body?.enabled !== true) {
        setError(mfaErrorCopy(result.payload));
        return;
      }
      setRecoveryCodes(codes);
      setCopiedRecovery(false);
      setStage("recovery");
      setStatus((current) => current
        ? { ...current, enabled: true, pending: false, canEnroll: false, recoveryCodesRemaining: codes.length }
        : current);
      clearSetupFields();
    } catch {
      setError(t("settings.mfa.errorFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function cancelSetup() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await postMfa("/cancel", {});
      if (!result.ok) {
        setError(mfaErrorCopy(result.payload));
        return;
      }
      closeSetup();
      void refreshStatus();
    } catch {
      setError(t("settings.mfa.errorFailed"));
    } finally {
      setBusy(false);
    }
  }

  function finishRecovery() {
    setRecoveryCodes([]);
    setSetup(null);
    setStage("idle");
    void refreshStatus();
  }

  async function submitDisable() {
    if (busy || !disableCode.trim() || (passwordMode && !disablePassword)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { code: disableCode.trim() };
      if (passwordMode) {
        body.password = disablePassword;
      }
      const result = await postMfa("/disable", body);
      if (!result.ok) {
        setError(mfaErrorCopy(result.payload));
        return;
      }
      setDisableCode("");
      setStage("idle");
      setStatus((current) => current ? { ...current, enabled: false, canEnroll: current.signInMode === "password", recoveryCodesRemaining: 0 } : current);
      void refreshStatus();
    } catch {
      setError(t("settings.mfa.errorFailed"));
    } finally {
      setDisablePassword("");
      setBusy(false);
    }
  }

  function downloadRecoveryCodes() {
    if (recoveryCodes.length === 0 || typeof document === "undefined") {
      return;
    }
    const blob = new Blob([`${recoveryCodes.join("\n")}\n`], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "nultron-recovery-codes.txt";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const statusWord = status?.required
    ? t("settings.mfa.statusRequired")
    : status?.enabled
      ? t("settings.mfa.statusEnabled")
      : t("settings.mfa.statusOff");
  const qrPath = setup ? qrPathFromModules(setup.qrModules) : "";

  const statusTone = loading
    ? "neutral"
    : status?.required
      ? "danger"
      : status?.enabled
        ? "ok"
        : "neutral";

  return (
    <Card as="section" data-testid="settings-mfa-card">
      <CardHead
        level={3}
        title={t("settings.mfa.title")}
        sub={t("settings.mfa.help")}
        actions={
          <Badge tone={statusTone} dot={!loading} data-testid="settings-mfa-status">
            {loading ? t("settings.mfa.statusLoading") : statusWord}
          </Badge>
        }
      />

      <CardBody className="space-y-3.5">
        {status?.enabled ? (
          <p className="text-label text-[var(--ink-2)]" data-testid="settings-mfa-recovery-count">
            {t("settings.mfa.recoveryRemaining", { count: status.recoveryCodesRemaining })}
          </p>
        ) : null}
        {status && !status.enabled && !status.required ? (
          <p className="text-label text-[var(--ink-2)]">{t("settings.mfa.optIn")}</p>
        ) : null}
        {error ? (
          <p
            className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3 py-2 text-label font-medium text-[var(--danger)]"
            role="alert"
          >
            {error}
          </p>
        ) : null}

        <details
          className="rounded-control border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5"
          data-testid="settings-mfa-guide"
          open={guideOpen}
          onToggle={(event) => setGuideOpen(event.currentTarget.open)}
        >
          <summary className="cursor-pointer select-none text-control font-semibold text-[var(--ink)]">
            {t("settings.mfa.guideSummary")}
          </summary>
          <ol className="mt-3 space-y-3 border-t border-[var(--line)] pt-3 text-control text-[var(--ink-2)]">
            <li>
              <strong className="font-semibold text-[var(--ink)]">{t("settings.mfa.guide1Title")}</strong>
              <p className="mt-1 text-label text-[var(--ink-3)]">{t("settings.mfa.guide1Body")}</p>
            </li>
            <li>
              <strong className="font-semibold text-[var(--ink)]">{t("settings.mfa.guide2Title")}</strong>
              <p className="mt-1 text-label text-[var(--ink-3)]">{t("settings.mfa.guide2Body")}</p>
            </li>
            <li>
              <strong className="font-semibold text-[var(--ink)]">{t("settings.mfa.guide3Title")}</strong>
              <p className="mt-1 text-label text-[var(--ink-3)]">{t("settings.mfa.guide3Body")}</p>
            </li>
            <li>
              <strong className="font-semibold text-[var(--ink)]">{t("settings.mfa.guide4Title")}</strong>
              <p className="mt-1 text-label text-[var(--ink-3)]">{t("settings.mfa.guide4Body")}</p>
            </li>
          </ol>
        </details>

        {stage === "idle" && status && !status.enabled && status.canEnroll ? (
          <div>
            <Button
              type="button"
              variant="secondary"
              data-testid="settings-mfa-start"
              busy={busy}
              disabled={busy}
              onClick={openSetup}
            >
              {t("settings.mfa.enable")}
            </Button>
          </div>
        ) : null}

        {stage === "password" ? (
          <form
            className="space-y-3.5 rounded-control border border-[var(--line)] bg-[var(--surface)] p-4"
            onSubmit={(event) => {
              event.preventDefault();
              void beginSetup(true);
            }}
          >
            <div>
              <h4 className="text-control font-semibold text-[var(--ink)]">{t("settings.mfa.passwordTitle")}</h4>
              <p className="mt-1 text-label text-[var(--ink-3)]">{t("settings.mfa.passwordHelp")}</p>
            </div>
            <Field label={t("settings.mfa.passwordLabel")}>
              <PasswordInput
                value={password}
                required
                maxLength={800}
                autoComplete="current-password"
                onChange={(event) => setPassword(event.currentTarget.value)}
                data-testid="settings-mfa-password"
                toggleTestId="settings-mfa-password-toggle"
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="secondary" busy={busy} disabled={busy || !password}>
                {t("settings.mfa.continue")}
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={closeSetup}>
                {t("settings.mfa.cancel")}
              </Button>
            </div>
          </form>
        ) : null}

        {stage === "scan" && setup ? (
          <div className="space-y-4 rounded-control border border-[var(--line)] bg-[var(--surface)] p-4">
            <div>
              <h4 className="text-control font-semibold text-[var(--ink)]">{t("settings.mfa.scanTitle")}</h4>
              <p className="mt-1 text-label text-[var(--ink-3)]">{t("settings.mfa.scanHelp")}</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-[auto_1fr]">
              {qrPath ? (
                <svg
                  className="h-44 w-44 rounded-control border border-[var(--line)] bg-[#ffffff]"
                  viewBox={qrViewBoxFromModules(setup.qrModules)}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label={t("settings.mfa.qrLabel")}
                  data-testid="settings-mfa-qr"
                >
                  <rect width="100%" height="100%" fill="#ffffff" />
                  <path fill="#0b1020" d={qrPath} />
                </svg>
              ) : null}
              <div className="min-w-0 space-y-2.5">
                <p className="text-label font-semibold text-[var(--ink-2)]">{t("settings.mfa.manualKey")}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <code
                    className="break-all rounded-chip border border-[var(--line)] bg-[var(--card)] px-2.5 py-1.5 font-mono text-control text-[var(--ink)]"
                    data-testid="settings-mfa-key"
                  >
                    {setup.formattedSetupKey}
                  </code>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void copyText(setup.setupKey).then((ok) => setCopiedKey(ok))}
                  >
                    {copiedKey ? t("settings.mfa.copied") : t("settings.mfa.copyKey")}
                  </Button>
                </div>
                <dl className="space-y-1 text-label text-[var(--ink-3)]">
                  <div className="flex gap-2">
                    <dt>{t("settings.mfa.accountLabel")}</dt>
                    <dd className="text-[var(--ink-2)]">{setup.accountName}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt>{t("settings.mfa.issuerLabel")}</dt>
                    <dd className="text-[var(--ink-2)]">{setup.issuer}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt>{t("settings.mfa.typeLabel")}</dt>
                    <dd className="text-[var(--ink-2)]">{t("settings.mfa.typeValue")}</dd>
                  </div>
                </dl>
              </div>
            </div>
            <form
              className="space-y-3 border-t border-[var(--line)] pt-3.5"
              onSubmit={(event) => {
                event.preventDefault();
                void confirmSetup();
              }}
            >
              <Field label={t("settings.mfa.codeLabel")}>
                <Input
                  className="max-w-44 text-center font-mono tracking-[0.35em]"
                  type="text"
                  value={code}
                  required
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={12}
                  pattern="[0-9]{6}"
                  onChange={(event) => setCode(event.currentTarget.value.replace(/\D/g, "").slice(0, 6))}
                  data-testid="settings-mfa-code"
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  variant="secondary"
                  busy={busy}
                  disabled={busy || !/^\d{6}$/.test(code)}
                  data-testid="settings-mfa-confirm"
                >
                  {t("settings.mfa.activate")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void cancelSetup()}
                  data-testid="settings-mfa-cancel"
                >
                  {t("settings.mfa.cancel")}
                </Button>
              </div>
            </form>
          </div>
        ) : null}

        {stage === "recovery" ? (
          <div
            className="space-y-3.5 rounded-control border border-[color-mix(in_srgb,var(--accent)_40%,var(--line))] bg-[var(--surface)] p-4"
            data-testid="settings-mfa-recovery"
          >
            <div>
              <h4 className="text-control font-semibold text-[var(--ink)]">{t("settings.mfa.recoveryTitle")}</h4>
              <p className="mt-1 text-label font-medium text-[var(--danger)]">{t("settings.mfa.recoveryWarning")}</p>
            </div>
            {recoveryCodes.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {recoveryCodes.map((recovery) => (
                  <code
                    key={recovery}
                    className="rounded-chip border border-[var(--line)] bg-[var(--card)] px-2.5 py-1.5 text-center font-mono text-control tabular-nums text-[var(--ink)]"
                  >
                    {recovery}
                  </code>
                ))}
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {recoveryCodes.length > 0 ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void copyText(recoveryCodes.join("\n")).then((ok) => setCopiedRecovery(ok))}
                    data-testid="settings-mfa-copy-recovery"
                  >
                    {copiedRecovery ? t("settings.mfa.copied") : t("settings.mfa.copyAll")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={downloadRecoveryCodes}
                    data-testid="settings-mfa-download-recovery"
                  >
                    {t("settings.mfa.download")}
                  </Button>
                </>
              ) : null}
              <Button type="button" variant="secondary" size="sm" onClick={finishRecovery} data-testid="settings-mfa-done">
                {t("settings.mfa.done")}
              </Button>
            </div>
          </div>
        ) : null}

        {stage === "idle" && status?.enabled && !status.required ? (
          <div>
            <Button
              type="button"
              variant="secondary"
              tone="danger"
              size="sm"
              data-testid="settings-mfa-disable-open"
              onClick={() => {
                setError(null);
                setStage("disable");
              }}
            >
              {t("settings.mfa.disableOpen")}
            </Button>
          </div>
        ) : null}
        {status?.required ? <p className="text-label text-[var(--ink-3)]">{t("settings.mfa.policyNote")}</p> : null}

        {stage === "disable" ? (
          <form
            className="space-y-3.5 rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] p-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitDisable();
            }}
          >
            <div>
              <h4 className="text-control font-semibold text-[var(--ink)]">{t("settings.mfa.disableTitle")}</h4>
              <p className="mt-1 text-label text-[var(--ink-2)]">
                {passwordMode ? t("settings.mfa.disableHelp") : t("settings.mfa.disableHelpCode")}
              </p>
            </div>
            {passwordMode ? (
              <Field label={t("settings.mfa.passwordLabel")}>
                <PasswordInput
                  value={disablePassword}
                  required
                  maxLength={800}
                  autoComplete="current-password"
                  onChange={(event) => setDisablePassword(event.currentTarget.value)}
                  data-testid="settings-mfa-disable-password"
                  toggleTestId="settings-mfa-disable-password-toggle"
                />
              </Field>
            ) : null}
            <Field label={t("settings.mfa.disableCodeLabel")}>
              <Input
                type="text"
                value={disableCode}
                required
                autoComplete="one-time-code"
                onChange={(event) => setDisableCode(event.currentTarget.value)}
                data-testid="settings-mfa-disable-code"
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="secondary"
                tone="danger"
                busy={busy}
                disabled={busy || !disableCode.trim() || (passwordMode && !disablePassword)}
              >
                {t("settings.mfa.disableSubmit")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setDisablePassword("");
                  setDisableCode("");
                  setError(null);
                  setStage("idle");
                }}
              >
                {t("settings.mfa.cancel")}
              </Button>
            </div>
          </form>
        ) : null}
      </CardBody>
    </Card>
  );
}
