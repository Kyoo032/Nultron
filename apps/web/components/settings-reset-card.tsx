"use client";

import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button, Card, CardBody, CardHead, Field, Input } from "@/components/ui";
import { apiFetch, cancelReset } from "@/lib/api-client";
import { useHostCapabilities } from "@/lib/host-capabilities";
import { useMayChangeCompanyKey } from "@/lib/company-key-access";
import { announceGate } from "@/lib/gateway-gate";
import { t } from "@/lib/i18n";
import { useProductBrand } from "@/lib/product-brand";
import { useSession } from "@/lib/session";
// The host owns the word (`@agentforge/core` once it exports it); this copy is the same literal.
import { parseResetResult, RESET_CONFIRM_WORD } from "@/lib/reset-app";
import { SettingsEraseAccount } from "./settings-erase-account";
import { useActionStepUp } from "./action-step-up";

/**
 * Start over — the two destructive doors out of a configured install.
 *
 * Neither one decides anything locally: the host deletes and answers with the
 * gate it now reports. Sign-out drops the app back to onboarding through
 * `announceGate`; a fresh install is applied by the host on the next boot, so
 * the app has to restart for it to take effect.
 *
 * Between the request and that boot the wipe is only *queued* (`resetPending`),
 * which is the owner's last chance to call it off — hence the banner.
 */

type Panel = "none" | "key" | "all";
type Outcome = "none" | "restarting" | "restartNeeded" | "pendingCancelled";

export type SettingsResetCardProps = {
  /** From `GET /api/v1/settings`: a wipe is queued and will be applied by the next launch. */
  resetPending?: boolean;
};

const panelClass =
  "mt-3 space-y-3 rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] p-3.5";

export function SettingsResetCard({ resetPending = false }: SettingsResetCardProps = {}) {
  const stepUp = useActionStepUp();
  const navigate = useNavigate();
  const { productName } = useProductBrand();
  /*
   * Phase 8 — the host decides which of the two destructive doors this target has, and it is never
   * both. `startOver` wipes the machine's whole data directory, which on a hosted box is every
   * tenant's work, so the hosted server says no to it and the desk says yes. `tenantReset` erases
   * the signed-in account and nobody else's, which only means anything where there is more than
   * one account, so the two flags are mirror images.
   *
   * Before ping answers, every capability is false and this card shows only "forget my key" —
   * which is the one row that is true on every target. A control that appears a moment late is
   * better than one that appears and then answers 403.
   */
  const capabilities = useHostCapabilities();
  /*
   * SR-65: the host refuses the account erase to anybody who is not an owner (403 `tenant_reset_forbidden`),
   * so the screen does not offer it to them either. The role is what the host reports for the person
   * (`GET /api/v1/auth/session`, the membership row); a person whose role is not known to be `owner` —
   * an admin, a member, a host that sent none — does not see the red button. A courtesy only: the 403 is
   * the control, and a stale role here costs a refused click, never an erase.
   */
  const isOwner = useSession().identity?.role === "owner";
  /*
   * M4: forgetting the key signs the whole company out of the gateway, so the host answers a member
   * `403 settings_key_forbidden` (an owner or an admin may). The same courtesy as above: the row is not
   * offered to somebody the host will refuse. A desk has no session and always passes.
   */
  const mayChangeKey = useMayChangeCompanyKey();
  const [panel, setPanel] = useState<Panel>("none");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reauthAction, setReauthAction] = useState<"key" | "all" | null>(null);
  const [reauthPassword, setReauthPassword] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("none");
  const [restartReason, setRestartReason] = useState<string | null>(null);
  const [pending, setPending] = useState(resetPending);

  // The settings payload arrives after the first render, so follow it until this card changes it.
  useEffect(() => {
    setPending(resetPending);
  }, [resetPending]);

  async function requestRestart(): Promise<boolean> {
    setRestartReason(null);
    setOutcome("restartNeeded");
    return false;
  }

  async function onCancelPending() {
    setError(null);
    setBusy(true);
    try {
      const result = await cancelReset();
      setPending(result.resetPending);
      if (!result.ok) {
        setError(result.error ?? t("settings.reset.failed"));
        return;
      }
      setRestartReason(null);
      setOutcome("pendingCancelled");
    } catch {
      setError(t("settings.reset.failed"));
    } finally {
      setBusy(false);
    }
  }

  function closePanel() {
    setPanel("none");
    setTyped("");
    setReauthAction(null);
    setReauthPassword("");
  }

  function openPanel(next: Panel) {
    setError(null);
    setOutcome("none");
    setRestartReason(null);
    setTyped("");
    setReauthAction(null);
    setReauthPassword("");
    setPanel(next);
  }

  function isReauthCode(body: unknown): boolean {
    const err = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    return Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "reauth_required");
  }

  async function onSignOut() {
    setError(null);
    setBusy(true);
    try {
      const proof = capabilities.sessions ? await stepUp.ask("gateway_key_delete") : {};
      if (!proof) return;
      const res = await apiFetch("/api/v1/settings/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "key", confirmKeyReplace: true, ...proof }),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 403 && isReauthCode(body)) {
        if (!capabilities.sessions) {
          setReauthAction("key");
        }
        setError(t("settings.reauthRequired"));
        return;
      }
      const result = parseResetResult(res.status, body, "key");
      if (!result.ok) {
        setError(result.error ?? t("settings.reset.failed"));
        return;
      }
      closePanel();
      // Leave the settings route first so the gate change does not unmount under it.
      void navigate("/chat");
      announceGate(result.gateway);
    } catch {
      setError(t("settings.reset.failed"));
    } finally {
      setBusy(false);
    }
  }

  async function onFreshInstall() {
    setError(null);
    setBusy(true);
    try {
      // Send what the owner actually typed: the host compares it, and a constant would let a
      // mismatched confirm box through on its say-so instead of theirs.
      const res = await apiFetch("/api/v1/settings/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "all", confirm: typed.trim() }),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 403 && isReauthCode(body)) {
        if (!capabilities.sessions) {
          setReauthAction("all");
        }
        setError(t("settings.reauthRequired"));
        return;
      }
      const result = parseResetResult(res.status, body, "all");
      if (!result.ok) {
        setError(result.error ?? t("settings.reset.failed"));
        return;
      }
      closePanel();
      setPending(result.resetPending || result.relaunch);
      if (!result.relaunch) {
        setRestartReason(null);
        setOutcome("restartNeeded");
        return;
      }
      await requestRestart();
    } catch {
      setError(t("settings.reset.failed"));
    } finally {
      setBusy(false);
    }
  }

  async function onPreviewReauth() {
    if (!reauthAction || !reauthPassword) {
      return;
    }
    const target = reauthAction;
    setError(null);
    setBusy(true);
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
      setReauthAction(null);
      if (target === "key") {
        await onSignOut();
      } else {
        await onFreshInstall();
      }
    } catch {
      setError(t("settings.reauthFailed"));
    } finally {
      setBusy(false);
    }
  }

  const showErase = capabilities.tenantReset && isOwner;
  // Hosted member: no key row, no Start over (the hosted server has none), no erase. A card with a
  // heading and nothing under it is not a courtesy, so it is not drawn.
  if (!mayChangeKey && !capabilities.startOver && !showErase && !pending) {
    return null;
  }

  return (
    <Card
      as="section"
      className="border-[color-mix(in_srgb,var(--danger)_35%,var(--line))]"
      data-testid="settings-reset"
    >
      {stepUp.dialog}
      <CardHead
        level={2}
        title={<span className="text-[var(--danger)]">{t("settings.reset.heading")}</span>}
        sub={t("settings.reset.help")}
      />

      <CardBody className="space-y-4">
        {pending ? (
          <div className={panelClass} data-testid="settings-reset-pending">
            <p className="text-control font-medium text-[var(--ink)]">{t("settings.reset.pending")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="settings-reset-pending-cancel"
                disabled={busy}
                onClick={() => void onCancelPending()}
              >
                {t("settings.reset.pendingCancel")}
              </Button>
            </div>
          </div>
        ) : null}

        {mayChangeKey || capabilities.startOver ? (
          <details
            className="space-y-3 rounded-control border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5"
            data-testid="settings-reset-danger"
          >
            <summary className="cursor-pointer select-none text-control font-semibold text-[var(--ink)]">
              {t("settings.reset.dangerSummary")}
            </summary>
            {mayChangeKey ? (
              <div className="space-y-1.5 border-t border-[var(--line)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-control font-medium text-[var(--ink)]">{t("settings.reset.signOut")}</p>
                  <Button
                    type="button"
                    variant="secondary"
                    tone="danger"
                    size="sm"
                    data-testid="settings-reset-key"
                    disabled={busy}
                    onClick={() => openPanel("key")}
                  >
                    {t("settings.reset.signOutSubmit")}
                  </Button>
                </div>
                <p className="text-label text-[var(--ink-3)]">{t("settings.reset.signOutHelp")}</p>
                {panel === "key" ? (
                  <div className={panelClass} data-testid="settings-reset-key-confirm">
                    <p className="text-control text-[var(--ink)]">{t("settings.reset.signOutConfirm")}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        tone="danger"
                        size="sm"
                        busy={busy}
                        data-testid="settings-reset-key-submit"
                        disabled={busy}
                        onClick={() => void onSignOut()}
                      >
                        {t("settings.reset.signOutSubmit")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="settings-reset-cancel"
                        disabled={busy}
                        onClick={closePanel}
                      >
                        {t("settings.reset.cancel")}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {capabilities.startOver ? (
              <div className="space-y-1.5 border-t border-[var(--line)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-control font-medium text-[var(--ink)]">{t("settings.reset.freshInstall")}</p>
                  <Button
                    type="button"
                    variant="secondary"
                    tone="danger"
                    size="sm"
                    data-testid="settings-reset-all"
                    disabled={busy}
                    onClick={() => openPanel("all")}
                  >
                    {t("settings.reset.freshInstallSubmit")}
                  </Button>
                </div>
                <p className="text-label text-[var(--ink-3)]">{t("settings.reset.freshInstallHelp", { productName })}</p>
                {panel === "all" ? (
                  <div className={panelClass} data-testid="settings-reset-all-confirm">
                    <p className="text-control text-[var(--ink)]">
                      {t("settings.reset.freshInstallWarning", { productName })}
                    </p>
                    <p className="text-label text-[var(--ink-2)]">{t("settings.reset.freshInstallTypeToConfirm")}</p>
                    <Input
                      value={typed}
                      onChange={(event) => setTyped(event.target.value)}
                      placeholder={RESET_CONFIRM_WORD}
                      data-testid="settings-reset-all-confirm-name"
                      autoComplete="off"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        tone="danger"
                        size="sm"
                        busy={busy}
                        data-testid="settings-reset-all-submit"
                        disabled={busy || typed.trim() !== RESET_CONFIRM_WORD}
                        onClick={() => void onFreshInstall()}
                      >
                        {t("settings.reset.freshInstallSubmit")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="settings-reset-cancel"
                        disabled={busy}
                        onClick={closePanel}
                      >
                        {t("settings.reset.cancel")}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </details>
        ) : null}

        {/*
          The hosted company erase (owner decision 2026-10-01, SR-65): a bright red button with a second,
          typed step, outside the disclosure above on purpose. Owner-only on the host; the flag is false on
          a desk, where "Reset to a fresh install" is the one that works.
        */}
        {showErase ? <SettingsEraseAccount /> : null}

        {reauthAction ? (
          <div className={panelClass} data-testid="settings-reset-reauth">
            <Field label={t("settings.reauthPasswordLabel")}>
              <Input
                type="password"
                autoComplete="current-password"
                value={reauthPassword}
                onChange={(event) => setReauthPassword(event.target.value)}
                placeholder={t("settings.reauthPasswordPlaceholder")}
                data-testid="settings-reset-reauth-password"
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                tone="danger"
                size="sm"
                busy={busy}
                disabled={busy || !reauthPassword}
                data-testid="settings-reset-reauth-submit"
                onClick={() => void onPreviewReauth()}
              >
                {t("settings.reauthSubmit")}
              </Button>
            </div>
          </div>
        ) : null}

        {error ? (
          <p className="text-control font-medium text-[var(--danger)]" data-testid="settings-reset-error">
            {error}
          </p>
        ) : null}
        {outcome === "restarting" ? (
          <p className="text-control text-[var(--ink-2)]" data-testid="settings-reset-restarting">
            {t("settings.reset.restarting", { productName })}
          </p>
        ) : null}
        {outcome === "restartNeeded" ? (
          <p className="text-control text-[var(--ink-2)]" data-testid="settings-reset-restart-needed">
            {restartReason
              ? t("settings.reset.restartRefused", { productName, reason: restartReason })
              : t("settings.reset.restartNeeded", { productName })}
          </p>
        ) : null}
        {outcome === "pendingCancelled" ? (
          <p className="text-control text-[var(--ink-2)]" data-testid="settings-reset-pending-cancelled">
            {t("settings.reset.pendingCancelled")}
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}
