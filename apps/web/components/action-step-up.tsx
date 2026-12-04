"use client";

import { useId, useRef, useState } from "react";
import { type ActionProof, apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { useSession } from "@/lib/session";

type Action = "gateway_key_change" | "gateway_key_delete" | "data_reset";

export function useActionStepUp() {
  const name = useId();
  const element = useRef<HTMLDialogElement>(null);
  const pending = useRef<((proof: ActionProof | null) => void) | null>(null);
  const action = useRef<Action | null>(null);
  const passwordMode = useSession().signInMode === "password";
  const [method, setMethod] = useState<"password" | "totp" | "emailCode">("password");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");

  function finish(proof: ActionProof | null) {
    const resolve = pending.current;
    pending.current = null;
    action.current = null;
    element.current?.querySelector("form")?.reset();
    element.current?.close();
    resolve?.(proof);
  }

  function ask(nextAction: Action): Promise<ActionProof | null> {
    if (!element.current || pending.current) return Promise.resolve(null);
    action.current = nextAction;
    setMethod(passwordMode ? "password" : "emailCode");
    setSending(false);
    setNotice("");
    element.current.showModal();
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

  const dialog = (
    <dialog ref={element} aria-labelledby={name} className="rounded-xl border p-5 backdrop:bg-black/50"
      onCancel={(event) => { event.preventDefault(); finish(null); }}>
      <form className="grid gap-3" onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const fields = new FormData(event.currentTarget);
        const code = String(fields.get("proof") ?? "");
        if (!code || (method !== "password" && !/^\d{6}$/.test(code))) {
          const input = event.currentTarget.elements.namedItem("proof") as HTMLInputElement;
          input.setCustomValidity(t("settings.actionProofInvalid"));
          input.reportValidity();
          return;
        }
        finish(method === "totp" ? { totp: code } : method === "emailCode" ? { emailCode: code } : { password: code });
      }}>
        <h2 id={name}>{t("settings.actionProofTitle")}</h2>
        <label>{t("settings.actionProofMethod")}
          <select name="method" className="ms-2" value={method} onChange={(event) => {
            const next = event.currentTarget.value;
            if (next === "password" || next === "totp" || next === "emailCode") setMethod(next);
          }}>
            {passwordMode ? <option value="password">{t("settings.actionProofPassword")}</option>
              : <option value="emailCode">{t("settings.actionProofEmailCode")}</option>}
            <option value="totp">{t("settings.actionProofTotp")}</option>
          </select>
        </label>
        <label>{t("settings.actionProofValue")}
          <input key={method} name="proof" type="password" required maxLength={200} autoComplete="off"
            className="ms-2 rounded border px-2" onInput={(event) => event.currentTarget.setCustomValidity("")} />
        </label>
        {method === "emailCode" && <button type="button" disabled={sending} onClick={() => void sendCode()}>
          {t("settings.actionProofSendCode")}
        </button>}
        {notice && <p role="status">{notice}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" onClick={() => finish(null)}>{t("settings.actionProofCancel")}</button>
          <button type="submit">{t("settings.actionProofContinue")}</button>
        </div>
      </form>
    </dialog>
  );
  return { ask, dialog };
}
