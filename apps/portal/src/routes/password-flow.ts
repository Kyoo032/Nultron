/**
 * The two posts of the password sign-in, shared by `/authorize/*` and `/activate/*` so the two doors
 * cannot drift (`PORTAL_SIGNIN_MODE=password`).
 *
 *   POST .../password           a username or an address, and a password
 *   POST .../password/change    the current password, and a new one (when the credential says to)
 *
 * The decisions are `flows/password-sign-in.ts`'s. What is here is the translation to a page: which
 * screen, which status, which sentence -- and the budgets that stand in front of the work. They are
 * spent BEFORE the account is looked up, whatever the outcome, so a refusal says nothing about the
 * account: 20 posts per 15 minutes per source, 10 per identifier per source (a real account or not), on
 * top of the per-IP page budget the door has already spent. A source is an IPv4 address or an IPv6
 * /56 (`sourceBucket`), so a network that owns 2^72 addresses is one source. The identifier budget is
 * per source on purpose: shared by all sources it would let anyone spend a named person's budget.
 * Behind them, `503` when eight sign-ins are already deriving (`PasswordHasher.admit`).
 *
 * The routes keep what is theirs: the CSRF check and the client / device-code validation, and the
 * values every form of that flow carries forward (`spec.hidden`). Nothing here puts an identifier or a
 * password in a URL, a log line, an audit row or a page. The only value a page gets back is the
 * identifier, and only to save a retype.
 */
import { createHash } from "node:crypto";
import type { OidcSsoLink } from "./oidc";
import { changePasswordAndSignIn, normaliseIdentifier, signInWithPassword } from "../flows/password-sign-in";
import type { PortalRuntime } from "../flows/context";
import { checkPasswordFactor, type FactorResult } from "../flows/totp";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_RAW_MAX, type PasswordRefusal } from "../password/policy";
import { boundedField } from "../security/body";
import { sourceBucket } from "../security/client-ip";
import { htmlResponse } from "../security/headers";
import { openMfaChallenge, sealMfaChallenge } from "../security/totp";
import type { User } from "../store/types";
import type { PortalResponse } from "../server";
import { changePasswordPage, passwordSignInPage } from "../views/pages";
import { MAX_EMAIL_LENGTH } from "../flows/authorize";
import { ensureCsrf, limit, type RequestContext } from "./support";

export interface PasswordSpec {
  /** The OAuth client's tenant on `/authorize`, the pending device code's on `/activate`. */
  readonly requiredTenantId: string | null;
  readonly paths: { readonly password: string; readonly change: string };
  /** What every form of this flow carries forward: the OAuth parameters, or the `user_code`. */
  readonly hidden: Readonly<Record<string, string>>;
  /** Extra `form-action` origins -- the client's, on `/authorize` only (SR-20). */
  readonly formActionOrigins: readonly string[];
  /** The "Sign in with …" buttons (F8b), one per configured OIDC provider; absent when none are. */
  readonly sso?: readonly OidcSsoLink[];
}

type Fields = Readonly<Record<string, unknown>>;

/** What a step ends in: a person who is in, or a page to send back. */
export type PasswordStepResult =
  | { readonly kind: "signed_in"; readonly tenantId: string; readonly user: User; readonly mfa?: true }
  | { readonly kind: "response"; readonly response: PortalResponse };

function respond(
  csrf: { readonly cookie: string | undefined },
  spec: PasswordSpec,
  body: string,
  options: { readonly status?: number; readonly retryAfter?: number; readonly allowSelfScript?: boolean } = {},
): PortalResponse {
  return htmlResponse(body, {
    status: options.status ?? 200,
    cookie: csrf.cookie,
    formActionOrigins: spec.formActionOrigins,
    allowSelfScript: options.allowSelfScript,
    headers: options.retryAfter === undefined ? undefined : { "retry-after": String(options.retryAfter) },
  });
}

// ---------------------------------------------------------------------------
// The screens
// ---------------------------------------------------------------------------

export function passwordEntryResponse(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  options: {
    readonly identifier?: string;
    readonly error?: string;
    readonly status?: number;
    readonly retryAfter?: number;
    readonly factor?: FactorResult;
    readonly factorAction?: "enroll" | "disable";
    readonly mfaChallenge?: string;
    readonly invalidField?: "identifier" | "password";
  } = {},
): PortalResponse {
  const csrf = ensureCsrf(runtime, context);
  return respond(
    csrf,
    spec,
    passwordSignInPage({
      locale: context.locale,
      t: context.t,
      action: spec.paths.password,
      csrfToken: csrf.token,
      hidden: spec.hidden,
      identifier: options.identifier,
      error: options.error,
      sso: spec.sso,
      factor: options.factor,
      factorAction: options.factorAction,
      mfaChallenge: options.mfaChallenge,
      invalidField: options.invalidField,
    }),
    { status: options.status, retryAfter: options.retryAfter, allowSelfScript: !options.mfaChallenge },
  );
}

function changeEntryResponse(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  options: {
    readonly identifier: string;
    readonly error?: string;
    readonly status?: number;
    readonly retryAfter?: number;
    readonly factor?: FactorResult;
    readonly factorAction?: "enroll";
    readonly invalidField?: "current_password";
  },
): PortalResponse {
  const csrf = ensureCsrf(runtime, context);
  return respond(
    csrf,
    spec,
    changePasswordPage({
      locale: context.locale,
      t: context.t,
      action: spec.paths.change,
      csrfToken: csrf.token,
      hidden: spec.hidden,
      identifier: options.identifier,
      minLength: PASSWORD_MIN_LENGTH,
      error: options.error,
      factor: options.factor,
      factorAction: options.factorAction,
      invalidField: options.invalidField,
    }),
    { status: options.status, retryAfter: options.retryAfter, allowSelfScript: true },
  );
}

/**
 * The change screen for a person who has just proved their password and then turned out to owe a new one:
 * the credential was flagged (`reset-password`) after the password check and before the sign-in ended, so
 * the end of the sign-in (`completeSignIn`, `signedInOnActivate`) found `must_change` and issued nothing.
 * The same screen the forced change opens on, with the identifier typed back and no error: the person did
 * nothing wrong.
 */
export function changeRequiredResponse(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  fields: Fields,
): PortalResponse {
  return changeEntryResponse(runtime, context, spec, {
    identifier: boundedField(fields, "identifier", MAX_EMAIL_LENGTH) ?? "",
  });
}

function refusalCopy(context: RequestContext, reason: PasswordRefusal): string {
  return context.t(`change.refusal.${reason}`, { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH });
}

// ---------------------------------------------------------------------------
// The budgets
// ---------------------------------------------------------------------------

/**
 * Where a request comes from, for everything the password sign-in counts: an IPv4 address as it is, an
 * IPv6 address as its /56 (`sourceBucket`). The password routes only -- `context.ipKey`, which the
 * e-mailed-code limits count, is still the whole address.
 */
function sourceOf(context: RequestContext): string {
  return sourceBucket(context.ip);
}

/** How long, in seconds, a person who was told "busy" is asked to wait. */
const BUSY_RETRY_AFTER_SECONDS = 2;

/** Short-lived window for finishing a second-factor step without re-entering the password. */
const MFA_CHALLENGE_TTL_MS = 5 * 60_000;

function challengeBinding(runtime: PortalRuntime, context: RequestContext, spec: PasswordSpec): string {
  const entries = Object.entries(spec.hidden).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const csrfDigest = createHash("sha256")
    .update(context.cookies[runtime.cookies.csrf] ?? "")
    .digest("hex");
  return JSON.stringify([spec.paths.password, spec.requiredTenantId ?? "", entries, csrfDigest]);
}

/**
 * Counted before the work, whatever the outcome, and independent of the account existing.
 *
 * **Both budgets are per source.** The one per identifier is per identifier AND source: a budget that
 * every source shares is a way to spend a named person's budget for them, and the answer to the next
 * thing they type from their own address would be "too many attempts" (`429`) whatever the lock said.
 * What the account itself allows is the lock's, in the database, and it is the same for every source.
 */
function passwordStepAllowed(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  identifier: string,
): { readonly ok: boolean; readonly retryAfter: number } {
  const { limiters } = runtime;
  const source = sourceOf(context);
  return limit(
    [limiters.passwordAttemptIp, source],
    [
      limiters.passwordAttemptIdentifier,
      `${spec.requiredTenantId ?? "-"}|${normaliseIdentifier(identifier) ?? identifier}|${source}`,
    ],
  );
}

/**
 * Second-factor challenge budget: charged only after an AEAD-authenticated `mfa_challenge` verifies,
 * using its own source bucket (`mfaChallengeIp`) and identifier namespace so two-step 2FA logins do
 * not consume a second slot from `passwordAttemptIp` and halve office sign-in capacity.
 */
function mfaChallengeAllowed(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  identifier: string,
): { readonly ok: boolean; readonly retryAfter: number } {
  const { limiters } = runtime;
  const source = sourceOf(context);
  return limit(
    [limiters.mfaChallengeIp, source],
    [
      limiters.passwordAttemptIdentifier,
      `mfa-challenge|${spec.requiredTenantId ?? "-"}|${normaliseIdentifier(identifier) ?? identifier}|${source}`,
    ],
  );
}

/**
 * The password exactly as typed. Not trimmed, because a space may be part of a password, and not
 * `stringField`, which trims. Anything that is not a non-empty string is absent.
 */
function passwordField(fields: Fields, name: string): string | null {
  const value = fields[name];
  return typeof value === "string" && value !== "" && value.length <= PASSWORD_RAW_MAX ? value : null;
}

function factorInput(context: RequestContext, fields: Fields, allowDisable: boolean) {
  const action = fields.factor_action;
  return {
    code: boundedField(fields, "factor_code", 40) ?? "",
    action: action === "enroll" || (allowDisable && action === "disable") ? action as "enroll" | "disable" : undefined,
    ip: context.ip,
    userAgent: context.userAgent,
  };
}

function factorResponse(context: RequestContext, factor: FactorResult) {
  return {
    factor,
    status: factor.kind === "factor_invalid" ? 400 : factor.kind === "factor_disable_forbidden" ? 403 : 200,
    error: factor.kind === "factor_invalid" ? context.t("mfa.invalid")
      : factor.kind === "factor_disable_forbidden" ? context.t("mfa.required") : undefined,
  };
}

function logAuthRefusal(runtime: PortalRuntime, context: RequestContext, outcome: string): void {
  runtime.log.warn("portal_password_auth_refused", {
    outcome,
    ip: context.ip,
    userAgent: context.userAgent,
    at: runtime.clock.now().toISOString(),
  });
}

function passwordRefusalCopy(
  context: RequestContext,
  reason: "unknown_identifier" | "wrong_password" | "account_locked" | "account_inactive",
): { readonly error: string; readonly invalidField: "identifier" | "password" } {
  switch (reason) {
    case "unknown_identifier":
      return { error: context.t("password.unknownIdentifier"), invalidField: "identifier" };
    case "wrong_password":
      return { error: context.t("password.wrongPassword"), invalidField: "password" };
    case "account_locked":
      return { error: context.t("password.locked"), invalidField: "password" };
    case "account_inactive":
      return { error: context.t("password.inactive"), invalidField: "identifier" };
  }
}

// ---------------------------------------------------------------------------
// The two posts
// ---------------------------------------------------------------------------

/** `POST .../password`: identify, verify, and either a session to issue, the change screen, or a refusal. */
export async function handlePasswordStep(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  fields: Fields,
): Promise<PasswordStepResult> {
  if (fields.restart === "1") {
    return { kind: "response", response: passwordEntryResponse(runtime, context, spec) };
  }
  const identifier = boundedField(fields, "identifier", MAX_EMAIL_LENGTH);
  const password = passwordField(fields, "password");
  const mfaChallenge = boundedField(fields, "mfa_challenge", 2048);
  const factor = factorInput(context, fields, true);

  if (password === null && mfaChallenge !== null) {
    return handleMfaChallengeStep(runtime, context, spec, mfaChallenge, factor.code);
  }
  if (identifier === null || password === null) {
    logAuthRefusal(runtime, context, "missing");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: identifier ?? undefined,
        error: context.t("password.missing"),
        status: 400,
      }),
    };
  }
  const allowed = passwordStepAllowed(runtime, context, spec, identifier);
  if (!allowed.ok) {
    logAuthRefusal(runtime, context, "rate_limited");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier,
        error: context.t("password.rateLimited"),
        status: 429,
        retryAfter: allowed.retryAfter,
      }),
    };
  }

  let verifiedAccount: { readonly user: User; readonly passwordHash: Buffer } | null = null;
  const state = await signInWithPassword(runtime, {
    identifier,
    password,
    requiredTenantId: spec.requiredTenantId,
    ip: context.ip,
    userAgent: context.userAgent,
    source: sourceOf(context),
  }, async (user, passwordHash) => {
    const result = await checkPasswordFactor(runtime, user, { ...factor, passwordHash });
    if (result && result !== "proved" && result.kind === "factor_required" && factor.action === undefined) {
      verifiedAccount = { user, passwordHash };
    }
    return result;
  });
  switch (state.kind) {
    case "factor_setup":
    case "factor_invalid":
    case "factor_required":
    case "factor_enrolled":
    case "factor_disable_forbidden": {
      if (state.kind === "factor_invalid" || state.kind === "factor_disable_forbidden") {
        logAuthRefusal(runtime, context, state.kind);
      }
      const nextChallenge =
        state.kind === "factor_required" && verifiedAccount !== null
          ? await (async () => {
              const verified = verifiedAccount as { readonly user: User; readonly passwordHash: Buffer };
              const sessionVersion = await runtime.store.tx(verified.user.tenantId, (ops) =>
                ops.webSessions.version(verified.user.id),
              );
              return sealMfaChallenge(
                {
                  tenantId: verified.user.tenantId,
                  userId: verified.user.id,
                  identifier,
                  passwordHash: verified.passwordHash,
                  sessionVersion,
                  expiresAt: runtime.clock.now().getTime() + MFA_CHALLENGE_TTL_MS,
                },
                runtime.keys.current,
                challengeBinding(runtime, context, spec),
              );
            })()
          : undefined;
      return { kind: "response", response: passwordEntryResponse(runtime, context, spec, {
        identifier, ...factorResponse(context, state), factorAction: factor.action, mfaChallenge: nextChallenge,
      }) };
    }
    case "signed_in":
      return state;
    case "change_required":
      return { kind: "response", response: changeEntryResponse(runtime, context, spec, { identifier }) };
    case "busy":
      logAuthRefusal(runtime, context, state.kind);
      return {
        kind: "response",
        response: passwordEntryResponse(runtime, context, spec, {
          identifier,
          error: context.t("password.busy"),
          status: 503,
          retryAfter: BUSY_RETRY_AFTER_SECONDS,
        }),
      };
    case "sso_required":
      logAuthRefusal(runtime, context, state.kind);
      // `orgs.sso_required`: password is off for non-owners. Named, not the one refusal -- the
      // org's policy is the answer, and saying so sends them to the button on this page.
      return {
        kind: "response",
        response: passwordEntryResponse(runtime, context, spec, {
          identifier,
          error: context.t("password.ssoRequired"),
          status: 403,
        }),
      };
    case "refused": {
      logAuthRefusal(runtime, context, state.reason);
      const copy = passwordRefusalCopy(context, state.reason);
      return {
        kind: "response",
        response: passwordEntryResponse(runtime, context, spec, {
          identifier,
          error: copy.error,
          invalidField: copy.invalidField,
          status: 400,
        }),
      };
    }
    default: {
      const unhandled: never = state;
      return unhandled;
    }
  }
}

async function handleMfaChallengeStep(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  token: string,
  code: string,
): Promise<PasswordStepResult> {
  const now = runtime.clock.now().getTime();
  const challenge = openMfaChallenge(token, runtime.keys, challengeBinding(runtime, context, spec), now);
  if (!challenge || (spec.requiredTenantId !== null && spec.requiredTenantId !== challenge.tenantId)) {
    logAuthRefusal(runtime, context, "mfa_challenge_invalid");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        error: context.t("error.expiredForm"),
        status: 400,
      }),
    };
  }
  const allowed = mfaChallengeAllowed(runtime, context, spec, challenge.identifier);
  if (!allowed.ok) {
    logAuthRefusal(runtime, context, "rate_limited");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: challenge.identifier,
        error: context.t("password.rateLimited"),
        status: 429,
        retryAfter: allowed.retryAfter,
        factor: { kind: "factor_required" },
        mfaChallenge: token,
      }),
    };
  }
  if (!code) {
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: challenge.identifier,
        error: context.t("mfa.codeRequired"),
        status: 400,
        factor: { kind: "factor_required" },
        mfaChallenge: token,
      }),
    };
  }

  const live = await runtime.store.tx(challenge.tenantId, async (ops) => {
    const user = await ops.users.findById(challenge.userId);
    if (!user || user.status !== "active") return { kind: "invalid" as const };
    const org = await ops.orgs.findById(user.orgId);
    if (org?.ssoRequired === true && user.role !== "owner") return { kind: "sso_required" as const };
    const currentVersion = await ops.webSessions.version(user.id);
    if (currentVersion !== challenge.sessionVersion) return { kind: "expired" as const };
    const credential = await ops.credentials.findByUserId(user.id);
    if (!credential) return { kind: "invalid" as const };
    if (credential.lockedUntil !== null && Date.parse(credential.lockedUntil) > now) {
      return { kind: "invalid" as const };
    }
    if (credential.mustChange) return { kind: "change_required" as const };
    if (!(await ops.credentials.matchesStoredHash(user.id, challenge.passwordHash, false))) {
      return { kind: "expired" as const };
    }
    return { kind: "ok" as const, user };
  });
  if (live.kind === "sso_required") {
    logAuthRefusal(runtime, context, "sso_required");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: challenge.identifier,
        error: context.t("password.ssoRequired"),
        status: 403,
      }),
    };
  }
  if (live.kind === "change_required") {
    return { kind: "response", response: changeEntryResponse(runtime, context, spec, { identifier: challenge.identifier }) };
  }
  if (live.kind !== "ok") {
    logAuthRefusal(runtime, context, "mfa_challenge_invalid");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: challenge.identifier,
        error: live.kind === "expired" ? context.t("error.expiredForm") : context.t("password.invalid"),
        status: 400,
      }),
    };
  }

  const outcome = await checkPasswordFactor(runtime, live.user, {
    code,
    ip: context.ip,
    userAgent: context.userAgent,
    passwordHash: challenge.passwordHash,
  });
  if (outcome === "proved") {
    const versionStillLive = await runtime.store.tx(challenge.tenantId, async (ops) =>
      (await ops.webSessions.version(live.user.id)) === challenge.sessionVersion,
    );
    if (!versionStillLive) {
      logAuthRefusal(runtime, context, "mfa_challenge_invalid");
      return {
        kind: "response",
        response: passwordEntryResponse(runtime, context, spec, {
          identifier: challenge.identifier,
          error: context.t("error.expiredForm"),
          status: 400,
        }),
      };
    }
    return { kind: "signed_in", tenantId: challenge.tenantId, user: live.user, mfa: true };
  }
  if (outcome === null) {
    // Fail closed if 2FA was concurrently disabled while this challenge was in flight.
    logAuthRefusal(runtime, context, "mfa_challenge_invalid");
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: challenge.identifier,
        error: context.t("error.expiredForm"),
        status: 400,
      }),
    };
  }
  if (outcome.kind === "factor_invalid") {
    logAuthRefusal(runtime, context, outcome.kind);
    const hashStillValid = await runtime.store.tx(challenge.tenantId, (ops) =>
      ops.credentials.matchesStoredHash(live.user.id, challenge.passwordHash, false),
    );
    if (!hashStillValid) {
      return {
        kind: "response",
        response: passwordEntryResponse(runtime, context, spec, {
          identifier: challenge.identifier,
          error: context.t("error.expiredForm"),
          status: 400,
        }),
      };
    }
    return {
      kind: "response",
      response: passwordEntryResponse(runtime, context, spec, {
        identifier: challenge.identifier,
        ...factorResponse(context, outcome),
        mfaChallenge: token,
      }),
    };
  }
  return {
    kind: "response",
    response: passwordEntryResponse(runtime, context, spec, {
      identifier: challenge.identifier,
      ...factorResponse(context, outcome),
      mfaChallenge: outcome.kind === "factor_required" ? token : undefined,
    }),
  };
}

/** `POST .../password/change`: the current password again, a new one, and a session when it holds. */
export async function handleChangeStep(
  runtime: PortalRuntime,
  context: RequestContext,
  spec: PasswordSpec,
  fields: Fields,
): Promise<PasswordStepResult> {
  const identifier = boundedField(fields, "identifier", MAX_EMAIL_LENGTH);
  if (identifier === null) {
    logAuthRefusal(runtime, context, "missing");
    return { kind: "response", response: passwordEntryResponse(runtime, context, spec, { status: 400 }) };
  }
  const currentPassword = passwordField(fields, "current_password");
  const newPassword = passwordField(fields, "new_password");
  const confirmPassword = passwordField(fields, "confirm_password");
  if (currentPassword === null || newPassword === null || confirmPassword === null) {
    logAuthRefusal(runtime, context, "missing");
    return {
      kind: "response",
      response: changeEntryResponse(runtime, context, spec, {
        identifier,
        error: context.t("change.missing"),
        status: 400,
      }),
    };
  }
  const allowed = passwordStepAllowed(runtime, context, spec, identifier);
  if (!allowed.ok) {
    logAuthRefusal(runtime, context, "rate_limited");
    return {
      kind: "response",
      response: changeEntryResponse(runtime, context, spec, {
        identifier,
        error: context.t("password.rateLimited"),
        status: 429,
        retryAfter: allowed.retryAfter,
      }),
    };
  }

  const factor = factorInput(context, fields, false);
  const outcome = await changePasswordAndSignIn(runtime, {
    identifier,
    currentPassword,
    newPassword,
    confirmPassword,
    requiredTenantId: spec.requiredTenantId,
    ip: context.ip,
    userAgent: context.userAgent,
    source: sourceOf(context),
  }, (user, passwordHash) => checkPasswordFactor(runtime, user, { ...factor, passwordHash }));
  switch (outcome.kind) {
    case "factor_setup":
    case "factor_invalid":
    case "factor_required":
    case "factor_enrolled":
    case "factor_disable_forbidden":
      if (outcome.kind === "factor_invalid" || outcome.kind === "factor_disable_forbidden") {
        logAuthRefusal(runtime, context, outcome.kind);
      }
      return { kind: "response", response: changeEntryResponse(runtime, context, spec, {
        identifier, ...factorResponse(context, outcome), factorAction: factor.action === "enroll" ? factor.action : undefined,
      }) };
    case "signed_in":
      return outcome;
    case "busy":
      logAuthRefusal(runtime, context, outcome.kind);
      return {
        kind: "response",
        response: changeEntryResponse(runtime, context, spec, {
          identifier,
          error: context.t("password.busy"),
          status: 503,
          retryAfter: BUSY_RETRY_AFTER_SECONDS,
        }),
      };
    case "refused":
      logAuthRefusal(runtime, context, outcome.reason);
      return {
        kind: "response",
        response: changeEntryResponse(runtime, context, spec, {
          identifier,
          error: refusalCopy(context, outcome.reason),
          status: 400,
        }),
      };
    case "invalid":
      logAuthRefusal(runtime, context, outcome.kind);
      return {
        kind: "response",
        response: changeEntryResponse(runtime, context, spec, {
          identifier,
          error: context.t("change.wrongCurrent"),
          invalidField: "current_password",
          status: 400,
        }),
      };
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}
