"use client";

import { useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { useSession } from "@/lib/session";
import { PasswordInput } from "./password-input";

const PASSWORD_PATH = "/api/v1/settings/password";
const inputClass =
  "w-full rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/50 px-3 py-2 text-sm text-[var(--text)] placeholder:text-[var(--text-3)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none";
const primaryButtonClass = "btn btn-primary disabled:opacity-50";
const secondaryButtonClass = "btn btn-secondary disabled:opacity-50";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function errorCode(payload: unknown): string | null {
  const error = record(record(payload)?.error);
  return typeof error?.code === "string" ? error.code : null;
}

export function passwordErrorCopy(payload: unknown): string {
  switch (errorCode(payload)) {
    case "password_too_short":
      return t("settings.password.errorTooShort");
    case "password_too_long":
      return t("settings.password.errorTooLong");
    case "password_control_characters":
      return t("settings.password.errorControlCharacters");
    case "password_mismatch":
      return t("settings.password.errorMismatch");
    case "password_same_as_username":
      return t("settings.password.errorSameAsUsername");
    case "password_same_as_email":
      return t("settings.password.errorSameAsEmail");
    case "password_same_as_current":
      return t("settings.password.errorSameAsCurrent");
    case "password_refused":
      return t("settings.password.errorWrongCurrent");
    case "password_mode_only":
      return t("settings.password.errorModeOnly");
    case "password_factor_required":
      return t("settings.password.errorFactorRequired");
    case "password_factor_refused":
      return t("settings.password.errorFactorRefused");
    case "session_required":
      return t("settings.password.errorSessionRequired");
    case "password_rate_limited":
      return t("settings.password.errorRateLimited");
    case "password_busy":
    case "portal_unavailable":
      return t("settings.password.errorBusy");
    case "invalid_request":
    case "password_invalid":
      return t("settings.password.errorInvalid");
    default:
      return t("settings.password.errorFailed");
  }
}

export type PasswordChangeBody = {
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly confirmPassword: string;
  /** An authenticator or recovery code, sent once the host has asked for one. */
  readonly code?: string;
};

export type PasswordChangeSubmission =
  | { readonly kind: "success" }
  /** `needsCode`: the account has a confirmed authenticator, so the card shows the code field. */
  | { readonly kind: "error"; readonly message: string; readonly needsCode?: true };

const FACTOR_ERRORS: ReadonlySet<string> = new Set(["password_factor_required", "password_factor_refused"]);

type PasswordChangeFetch = (path: string, init?: RequestInit) => Promise<Response>;

/** One password-change POST, with the host's error body translated for the card. */
export async function submitPasswordChange(
  body: PasswordChangeBody,
  fetcher: PasswordChangeFetch = apiFetch,
): Promise<PasswordChangeSubmission> {
  try {
    const response = await fetcher(PASSWORD_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const needsCode = FACTOR_ERRORS.has(errorCode(payload) ?? "");
      return { kind: "error", message: passwordErrorCopy(payload), ...(needsCode ? { needsCode: true } : {}) };
    }
    return { kind: "success" };
  } catch {
    return { kind: "error", message: t("settings.password.errorFailed") };
  }
}

/** The signed-in person's own password change. Collapsed until asked for so secrets are never on screen idle. */
export function SettingsPasswordCard({ initialOpen = false }: { readonly initialOpen?: boolean } = {}) {
  const session = useSession();
  const [open, setOpen] = useState(initialOpen);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [formKey, setFormKey] = useState(0);

  if (session.status !== "signed-in" || session.signInMode !== "password") {
    return null;
  }

  function clearFields() {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setCode("");
  }

  function close() {
    clearFields();
    setError(null);
    setOpen(false);
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSuccess(false);
    const compactCode = code.replace(/\s+/g, "");
    const result = await submitPasswordChange({
      currentPassword,
      newPassword,
      confirmPassword,
      ...(needsCode && compactCode ? { code: compactCode } : {}),
    });
    if (result.kind === "error") {
      setError(result.message);
      if (result.needsCode) setNeedsCode(true);
    } else {
      clearFields();
      setOpen(false);
      setSuccess(true);
      setFormKey((current) => current + 1);
    }
    setBusy(false);
  }

  return (
    <section
      className="rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 py-3"
      data-testid="settings-password-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="text-sm font-semibold text-[var(--text)]">{t("settings.password.title")}</h3>
          <p className="mt-1 text-xs text-[var(--text-3)]">{t("settings.password.help")}</p>
        </div>
      </div>
      {success ? (
        <p className="mt-2 text-sm text-[var(--text-2)]" data-testid="settings-password-success">
          {t("settings.password.success")}
        </p>
      ) : null}
      {error ? <p className="mt-2 text-sm text-[var(--danger)]" role="alert">{error}</p> : null}

      {!open ? (
        <button
          type="button"
          className={`${primaryButtonClass} mt-3`}
          data-testid="settings-password-open"
          onClick={() => {
            setSuccess(false);
            setError(null);
            setOpen(true);
          }}
        >
          {t("settings.password.open")}
        </button>
      ) : (
        <form
          key={formKey}
          className="mt-3 space-y-3 rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="block text-sm text-[var(--text-2)]">
            {t("settings.password.currentLabel")}
            <PasswordInput
              containerClassName="relative mt-1.5 block"
              className={inputClass}
              value={currentPassword}
              required
              maxLength={800}
              autoComplete="current-password"
              onChange={(event) => setCurrentPassword(event.currentTarget.value)}
              data-testid="settings-password-current"
              toggleTestId="settings-password-current-toggle"
            />
          </label>
          <label className="block text-sm text-[var(--text-2)]">
            {t("settings.password.newLabel")}
            <PasswordInput
              containerClassName="relative mt-1.5 block"
              className={inputClass}
              value={newPassword}
              required
              maxLength={800}
              autoComplete="new-password"
              onChange={(event) => setNewPassword(event.currentTarget.value)}
              data-testid="settings-password-new"
              toggleTestId="settings-password-new-toggle"
            />
          </label>
          <label className="block text-sm text-[var(--text-2)]">
            {t("settings.password.confirmLabel")}
            <PasswordInput
              containerClassName="relative mt-1.5 block"
              className={inputClass}
              value={confirmPassword}
              required
              maxLength={800}
              autoComplete="new-password"
              onChange={(event) => setConfirmPassword(event.currentTarget.value)}
              data-testid="settings-password-confirm"
              toggleTestId="settings-password-confirm-toggle"
            />
          </label>
          <p className="text-xs text-[var(--text-3)]">{t("settings.password.hint")}</p>
          {needsCode ? (
            <label className="block text-sm text-[var(--text-2)]">
              {t("settings.password.codeLabel")}
              <input
                className={`${inputClass} mt-1.5`}
                type="text"
                value={code}
                required
                maxLength={64}
                autoComplete="one-time-code"
                onChange={(event) => setCode(event.currentTarget.value)}
                data-testid="settings-password-code"
              />
            </label>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              className={primaryButtonClass}
              disabled={busy || !currentPassword || !newPassword || !confirmPassword || (needsCode && !code.trim())}
              data-testid="settings-password-submit"
            >
              {busy ? t("settings.password.changing") : t("settings.password.submit")}
            </button>
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy}
              data-testid="settings-password-cancel"
              onClick={close}
            >
              {t("settings.password.cancel")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
