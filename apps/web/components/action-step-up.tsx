"use client";

import { useId, useRef, useState } from "react";
import { Button, Field, Input, Select } from "@/components/ui";
import { type ActionProof, apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { useSession } from "@/lib/session";
import { PasswordInput } from "./password-input";

type Action = "gateway_key_change" | "gateway_key_delete" | "data_reset";
export type StepUpMethod = "password" | "totp" | "emailCode";

export function stepUpMethods(passwordMode: boolean, totpEnabled: boolean): readonly StepUpMethod[] {
  if (!passwordMode) {
    return totpEnabled ? ["totp"] : ["emailCode"];
  }
  return totpEnabled ? ["password", "totp"] : ["password"];
}

export function defaultStepUpMethod(passwordMode: boolean, totpEnabled: boolean): StepUpMethod {
  return !passwordMode && totpEnabled ? "totp" : passwordMode ? "password" : "emailCode";
}

export function useActionStepUp() {
  const name = useId();
  const element = useRef<HTMLDialogElement>(null);
  const pending = useRef<((proof: ActionProof | null) => void) | null>(null);
  const action = useRef<Action | null>(null);
  const statusProbe = useRef(0);
  const session = useSession();
  const passwordMode = session.signInMode === "password";
  const [method, setMethod] = useState<StepUpMethod>(() => defaultStepUpMethod(passwordMode, false));
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [sending, setSending] = useState(false);
  const [promptSeq, setPromptSeq] = useState(0);
  const [notice, setNotice] = useState("");

  function finish(proof: ActionProof | null) {
    statusProbe.current += 1;
    setPromptSeq((current) => current + 1);
    const resolve = pending.current;
    pending.current = null;
    action.current = null;
    element.current?.querySelector("form")?.reset();
    element.current?.close();
    resolve?.(proof);
  }

  async function probeTotp(generation: number) {
    try {
      const response = await apiFetch("/api/v1/settings/mfa");
      const result: unknown = await response.json().catch(() => null);
      const enabled = response.ok && Boolean(result && typeof result === "object" && !Array.isArray(result) &&
        (result as { enabled?: unknown }).enabled === true);
      if (statusProbe.current !== generation) return;
      setTotpEnabled(enabled);
      setMethod((current) => {
        const methods = stepUpMethods(passwordMode, enabled);
        if (!methods.includes(current)) {
          return defaultStepUpMethod(passwordMode, enabled);
        }
        const typed = (element.current?.querySelector('input[name="proof"]') as HTMLInputElement | null)?.value ?? "";
        if (!passwordMode && enabled && current === "emailCode" && typed === "") return "totp";
        return current;
      });
    } catch {
      // Step-up still works with password or email proof when the status check cannot answer.
    }
  }

  function ask(nextAction: Action): Promise<ActionProof | null> {
    if (!element.current || pending.current) return Promise.resolve(null);
    action.current = nextAction;
    statusProbe.current += 1;
    const generation = statusProbe.current;
    setTotpEnabled(false);
    setMethod(defaultStepUpMethod(passwordMode, false));
    setSending(false);
    setNotice("");
    element.current.showModal();
    if (session.status === "signed-in") {
      void probeTotp(generation);
    }
    return new Promise((resolve) => { pending.current = resolve; });
  }

  async function sendCode() {
    const resolve = pending.current;
    if (!resolve || !action.current || sending) return;
    setSending(true);
    setNotice("");
    try {
      const response = await apiFetch("/api/v1/settings/step-up/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: action.current }),
      });
      const result = await response.json();
      if (pending.current !== resolve) return;
      if (response.ok && result?.sent === true) {
        setNotice(t("settings.actionProofCodeSent"));
      } else if (result?.error?.code === "reauth_totp_required") {
        setTotpEnabled(true);
        setMethod("totp");
        setNotice(t("settings.actionProofUseTotp"));
      } else {
        setNotice(t("settings.actionProofSendFailed"));
      }
    } catch {
      if (pending.current === resolve) setNotice(t("settings.actionProofSendFailed"));
    } finally {
      if (pending.current === resolve) setSending(false);
    }
  }

  const methods = stepUpMethods(passwordMode, totpEnabled);
  const dialog = (
    <dialog
      ref={element}
      aria-labelledby={name}
      className="w-[min(440px,calc(100vw-32px))] rounded-sheet border border-[var(--line)] bg-[var(--card)] p-0 text-[var(--ink)] shadow-e4 backdrop:bg-[var(--scrim)]"
      onCancel={(event) => {
        event.preventDefault();
        finish(null);
      }}
    >
      <form
        className="grid gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const fields = new FormData(event.currentTarget);
          const raw = String(fields.get("proof") ?? "");
          const code = method === "password" ? raw : raw.replace(/\s+/g, "");
          if (!code || (method !== "password" && !/^\d{6}$/.test(code))) {
            const input = event.currentTarget.elements.namedItem("proof") as HTMLInputElement;
            input.setCustomValidity(t("settings.actionProofInvalid"));
            input.reportValidity();
            return;
          }
          finish(method === "totp" ? { totp: code } : method === "emailCode" ? { emailCode: code } : { password: code });
        }}
      >
        <h2 id={name} className="font-heading text-title font-bold tracking-[var(--track-snug)] text-[var(--ink)]">
          {t("settings.actionProofTitle")}
        </h2>
        {methods.length > 1 ? (
          <Field label={t("settings.actionProofMethod")}>
            <Select
              name="method"
              value={method}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (next === "password" || next === "totp" || next === "emailCode") setMethod(next);
              }}
            >
              {methods.includes("password") ? <option value="password">{t("settings.actionProofPassword")}</option> : null}
              {methods.includes("emailCode") ? <option value="emailCode">{t("settings.actionProofEmailCode")}</option> : null}
              {methods.includes("totp") ? <option value="totp">{t("settings.actionProofTotp")}</option> : null}
            </Select>
          </Field>
        ) : null}
        <Field label={t("settings.actionProofValue")}>
          {method === "password" ? (
            <PasswordInput
              key={`${method}-${promptSeq}`}
              name="proof"
              required
              maxLength={800}
              autoComplete="current-password"
              toggleTestId="action-proof-password-toggle"
              onInput={(event) => event.currentTarget.setCustomValidity("")}
            />
          ) : (
            <Input
              key={method}
              name="proof"
              type="text"
              required
              maxLength={200}
              inputMode="numeric"
              autoComplete="one-time-code"
              onInput={(event) => event.currentTarget.setCustomValidity("")}
            />
          )}
        </Field>
        {method === "emailCode" ? (
          <div>
            <Button type="button" variant="secondary" size="sm" busy={sending} disabled={sending} onClick={() => void sendCode()}>
              {t("settings.actionProofSendCode")}
            </Button>
          </div>
        ) : null}
        {notice ? (
          <p role="status" className="rounded-control bg-[var(--info-soft)] px-3 py-2 text-label font-medium text-[var(--info)]">
            {notice}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 border-t border-[var(--line)] pt-3">
          <Button type="button" variant="ghost" onClick={() => finish(null)}>
            {t("settings.actionProofCancel")}
          </Button>
          <Button type="submit" variant="primary">
            {t("settings.actionProofContinue")}
          </Button>
        </div>
      </form>
    </dialog>
  );
  return { ask, dialog };
}
