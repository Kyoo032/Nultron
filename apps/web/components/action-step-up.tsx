"use client";

import { useId, useRef } from "react";
import { t } from "@/lib/i18n";

export type ActionProof = { password: string } | { totp: string };

export function useActionStepUp() {
  const name = useId();
  const element = useRef<HTMLDialogElement>(null);
  const pending = useRef<((proof: ActionProof | null) => void) | null>(null);

  function finish(proof: ActionProof | null) {
    const resolve = pending.current;
    pending.current = null;
    element.current?.querySelector("form")?.reset();
    element.current?.close();
    resolve?.(proof);
  }

  function ask(): Promise<ActionProof | null> {
    if (!element.current || pending.current) return Promise.resolve(null);
    element.current.showModal();
    return new Promise((resolve) => { pending.current = resolve; });
  }

  const dialog = (
    <dialog ref={element} aria-labelledby={name} className="rounded-xl border p-5 backdrop:bg-black/50"
      onCancel={(event) => { event.preventDefault(); finish(null); }}>
      <form className="grid gap-3" onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const fields = new FormData(event.currentTarget);
        const code = String(fields.get("proof") ?? "");
        const totp = fields.get("method") === "totp";
        if (!code || (totp && !/^\d{6}$/.test(code))) {
          const input = event.currentTarget.elements.namedItem("proof") as HTMLInputElement;
          input.setCustomValidity(t("settings.actionProofInvalid"));
          input.reportValidity();
          return;
        }
        finish(totp ? { totp: code } : { password: code });
      }}>
        <h2 id={name}>{t("settings.actionProofTitle")}</h2>
        <label>{t("settings.actionProofMethod")}
          <select name="method" className="ms-2">
            <option value="password">{t("settings.actionProofPassword")}</option>
            <option value="totp">{t("settings.actionProofTotp")}</option>
          </select>
        </label>
        <label>{t("settings.actionProofValue")}
          <input name="proof" type="password" required maxLength={200} autoComplete="off"
            className="ms-2 rounded border px-2" onInput={(event) => event.currentTarget.setCustomValidity("")} />
        </label>
        <div className="flex justify-end gap-3">
          <button type="button" onClick={() => finish(null)}>{t("settings.actionProofCancel")}</button>
          <button type="submit">{t("settings.actionProofContinue")}</button>
        </div>
      </form>
    </dialog>
  );
  return { ask, dialog };
}
