/**
 * Phase 9 lane C — the only door into the hosted deployment.
 *
 * One button. Pressing it asks the host for the portal's authorize URL
 * (`GET /api/v1/auth/start`, which also sets the `state` cookie the login is bound to) and hands
 * the browser over with a top-level navigation. There is nothing to type here: this app takes no
 * password and no code itself. The portal does, and it does it one of two ways. By default it emails
 * a code. A deployment can run it on a username and a password instead (`PORTAL_SIGNIN_MODE`,
 * owner decision 2026-10-07, one white-label deployment), and then the host says so (`useSession().signInMode`) and the
 * three sentences below say that instead: nothing here ever promises a code in front of a portal
 * that sends none. The portal's own page is where the username and the password are typed.
 *
 * Two rules on this screen are controls rather than polish:
 *
 *   - **The reason never becomes text.** `?reason=` is whatever is in the address bar. It selects a
 *     catalog key from a fixed list or it selects the generic one (`lib/auth-reason.ts`), so a
 *     visitor's own string is never rendered, escaped or otherwise.
 *   - **The authorize URL is validated before it is followed.** A 200 from our own host is not a
 *     permission to navigate anywhere its body names; `safeAuthorizeUrl` refuses everything that is
 *     not an absolute `http(s)` URL, which is what keeps a `javascript:` value out of
 *     `location.assign`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { apiFetch } from "@/lib/api-client";
import { authReasonMessage, errorCodeFrom } from "@/lib/auth-reason";
import { t } from "@/lib/i18n";
import { BrandMark } from "@/components/brand-mark";
import { Button, Card } from "@/components/ui";
import { useProductBrand, usesBundledMark } from "@/lib/product-brand";
import { useSession } from "@/lib/session";

export const START_PATH = "/api/v1/auth/start";

/** Fresh arrivals go straight to the portal; a reason means the portal already sent the person back. */
export function shouldAutoStartSignIn(arrivedWith: string | null): boolean {
  return arrivedWith === null;
}

export type StartResult = { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * An absolute `http(s)` URL, normalised — or null.
 *
 * `new URL` without a base already refuses everything relative, including the protocol-relative
 * `//host/path` that would otherwise read as same-origin. The protocol check is what refuses
 * `javascript:` and `data:`, which are absolute URLs and would otherwise pass.
 */
export function safeAuthorizeUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
}

/**
 * Hop one: ask the host where to send the person.
 *
 * Every failure comes back as a code with copy behind it rather than as an exception — the host's
 * own (`login_not_configured`, a portal reason, `not_found` off a hosted server), or
 * `portal_unavailable` when there was no usable answer at all.
 */
export async function startSignIn(): Promise<StartResult> {
  let response: Response;
  try {
    response = await apiFetch(START_PATH);
  } catch {
    return { ok: false, reason: "portal_unavailable" };
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    return { ok: false, reason: errorCodeFrom(body) ?? "portal_unavailable" };
  }
  const outer = record(body);
  const url = safeAuthorizeUrl((record(outer?.body) ?? outer)?.authorizeUrl);
  return url ? { ok: true, url } : { ok: false, reason: "portal_unavailable" };
}

export function SignInScreen() {
  const location = useLocation();
  const brand = useProductBrand();
  const { productName, logoSrc } = brand;
  // What the host says the portal does (`lib/session.tsx`). Only ever "password" or absent; absent is
  // the e-mailed code, and the screen below is then exactly what it was before the password mode.
  const usesPassword = useSession().signInMode === "password";
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const autoStarted = useRef(false);
  const inFlight = useRef(false);

  // What the portal sent us back with, until the button produces something newer to say.
  const arrivedWith = new URLSearchParams(location.search).get("reason");
  const reason = failure ?? arrivedWith;

  const onStart = useCallback(async (): Promise<void> => {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    const result = await startSignIn();
    if (result.ok) {
      // Top-level navigation, not a fetch: the portal has its own page and its own cookie, and the
      // code comes back to `/auth/callback` in this app's address bar. Keep `inFlight` latched so
      // a duplicate click or re-render cannot mint a second state token while navigating away.
      window.location.assign(result.url);
      return;
    }
    inFlight.current = false;
    setFailure(result.reason);
    setBusy(false);
  }, []);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        inFlight.current = false;
        setBusy(false);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (!shouldAutoStartSignIn(arrivedWith) || autoStarted.current || inFlight.current) {
      return;
    }
    autoStarted.current = true;
    void onStart();
  }, [arrivedWith, onStart]);

  return (
    <main
      className="grid h-full min-h-0 place-items-center overflow-y-auto bg-[var(--bg)] bg-[radial-gradient(900px_420px_at_50%_-10%,var(--glow),transparent_70%)] px-4 py-6 text-[var(--ink)]"
      data-testid="auth-signin"
    >
      <div className="w-full max-w-[420px] space-y-5">
        <div className="flex items-center justify-center gap-2.5">
          {usesBundledMark(brand) ? (
            <BrandMark size={32} alt="" className="h-9 w-9 rounded-control" />
          ) : logoSrc ? (
            <img src={logoSrc} alt="" className="h-9 w-9 rounded-control object-contain" />
          ) : null}
          <span
            className={`font-heading text-[22px] font-bold leading-none tracking-[var(--track-tight)] ${
              usesBundledMark(brand) ? "wordmark-nultron" : "text-[var(--ink)]"
            }`}
          >
            {productName}
          </span>
        </div>

        <Card as="section" className="rounded-sheet p-6 shadow-e2 sm:p-7">
          <h1 className="font-heading text-heading font-bold tracking-[var(--track-tight)] text-[var(--ink)]">
            {t("auth.signIn.title", { productName })}
          </h1>
          <p className="mt-2 text-control text-[var(--ink-2)]">
            {usesPassword ? t("auth.signIn.introPassword") : t("auth.signIn.intro")}
          </p>
          {reason ? (
            <p
              className="mt-4 rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3.5 py-2.5 text-control font-medium text-[var(--danger)]"
              role="alert"
              data-testid="auth-reason"
            >
              {authReasonMessage(reason)}
            </p>
          ) : null}
          <Button
            type="button"
            variant="primary"
            size="lg"
            block
            busy={busy}
            disabled={busy}
            className="mt-5"
            onClick={() => void onStart()}
            data-testid="auth-signin-start"
          >
            {busy ? t("auth.signIn.working") : usesPassword ? t("auth.signIn.actionPassword") : t("auth.signIn.action")}
          </Button>
        </Card>

        <p className="px-2 text-center text-label text-[var(--ink-3)]">
          {usesPassword ? t("auth.signIn.notePassword") : t("auth.signIn.noPassword")}
        </p>
      </div>
    </main>
  );
}
