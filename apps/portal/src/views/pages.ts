/**
 * The screens.
 *
 *   sign-in (e-mail) -> enter code | enter invite code | no access / invite spent / too many attempts
 *        -> [approve a device] -> success | error
 *
 * Which of those follows the e-mail step is the portal's decision (`flows/sign-in.ts`), and the
 * page says so plainly: since 2026-10-01 the sign-in tells a person which situation they are in.
 *
 * Every screen is a `<form method="post">` with a hidden CSRF field and whatever the flow has to
 * carry forward. Nothing is stored in a URL that does not have to be: `state`, `client_id` and
 * `redirect_uri` ride in hidden fields across the posts rather than in the query string, so
 * they never reach a browser history entry or a `Referer` -- and they are **re-validated** on
 * every post regardless, because a hidden field is a field the user controls.
 *
 * The device details on the approve screen come from the `device_codes` row, never from the query.
 * `device-code-login.md` is explicit about that: the browser is a different party from the device,
 * and must not be able to restate what the device claimed.
 */
import type { FactorResult } from "../flows/totp";
import { qrMatrixToSvg } from "../security/qr";
import { formatSetupKey } from "../security/totp";
import { html, raw, type SafeHtml } from "./escape";
import type { PortalLocale, Translate } from "./i18n";
import { page, PORTAL_SCRIPT_PATH } from "./layout";

export interface ScreenBase {
  readonly locale: PortalLocale;
  readonly t: Translate;
}

/** Hidden inputs, escaped by the tag like everything else. */
function hiddenFields(fields: Readonly<Record<string, string>>): SafeHtml {
  return html`${Object.entries(fields).map(
    ([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`,
  )}`;
}

function errorLine(message: string | undefined): SafeHtml | string {
  return message ? html`<p class="bad">${message}</p>` : "";
}

/** Password-mode errors are asserted to assistive technology; the code-mode helper above is untouched. */
function passwordErrorLine(message: string | undefined): SafeHtml | string {
  return message ? html`<p class="bad" role="alert">${message}</p>` : "";
}

function noticeLine(message: string | undefined): SafeHtml | string {
  return message ? html`<p class="notice">${message}</p>` : "";
}

// ---------------------------------------------------------------------------
// Account banner: who the portal thinks is signed in on this browser
// ---------------------------------------------------------------------------

export interface AccountBanner {
  readonly email: string;
  readonly signOutAction: string;
  readonly csrfToken: string;
}

/** "You are signed in as ..." and the way out if that is the wrong person on a shared browser. */
function accountBanner(t: Translate, account: AccountBanner | undefined): SafeHtml | string {
  if (!account) {
    return "";
  }
  return html`<div class="account">
<p>${t("account.signedInAs", { email: account.email })}</p>
<form method="post" action="${account.signOutAction}">
${hiddenFields({ csrf_token: account.csrfToken })}
<button class="secondary" type="submit">${t("account.signOut")}</button>
</form>
</div>
`;
}

// ---------------------------------------------------------------------------
// The e-mail step
// ---------------------------------------------------------------------------

export interface SignInScreen extends ScreenBase {
  readonly action: string;
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
  readonly error?: string;
  readonly email?: string;
  /** The "Sign in with …" links (F8b): provider id + start URL, one per configured provider. */
  readonly sso?: readonly { readonly provider: string; readonly href: string }[];
}

/**
 * Step one: an e-mail address and nothing else. What happens next depends on who the address is --
 * the portal decides -- so the button says "Continue", not "Send code": a person who needs the
 * invite they were e-mailed must not be told a code is on its way.
 */
export function signInPage(screen: SignInScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("signIn.title"),
    footer: t("footer.note"),
    body: html`<h1>${t("signIn.title")}</h1>
<p class="lead">${t("signIn.intro")}</p>
${errorLine(screen.error)}
<form method="post" action="${screen.action}">
${hiddenFields({ ...screen.hidden, csrf_token: screen.csrfToken })}
<div class="field">
<label for="email">${t("signIn.emailLabel")}</label>
<input id="email" name="email" type="email" autocomplete="email" inputmode="email" required
 autofocus maxlength="254" value="${screen.email ?? ""}">
</div>
<button type="submit">${t("signIn.submit")}</button>
</form>${ssoSection(screen)}`,
  });
}

/**
 * The SSO block the sign-in screens share (F8b): a separator line and one plain GET link per
 * configured provider, labelled by that provider's own locale key. Returns markup -- the pages
 * interpolate it inside `html`, so `SafeHtml` keeps it out of the `raw(...)` audit line.
 */
/** The provider's own mark, drawn inline so the page still has no script and no third-party fetch. */
function ssoIcon(provider: string): SafeHtml | "" {
  if (provider === "google") {
    return html`<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><path fill="#4285F4" d="M17.64 9.2045c0-.6381-.0573-1.2518-.1636-1.8409H9v3.4818h4.8436c-.2086 1.125-.8427 2.0782-1.7959 2.7164v2.2581h2.9086c1.7019-1.5668 2.6837-3.8741 2.6837-6.615z"/><path fill="#34A853" d="M9 18c2.43 0 4.4673-.806 5.9564-2.1805l-2.9086-2.2581c-.8059.54-1.8368.8595-3.0478.8595-2.3441 0-4.3282-1.5831-5.0359-3.7105H.9573v2.3318C2.4382 15.9832 5.4818 18 9 18z"/><path fill="#FBBC05" d="M3.9641 10.71c-.18-.54-.2823-1.1168-.2823-1.71s.1023-1.17.2823-1.71V4.9582H.9573C.3477 6.1732 0 7.5477 0 9c0 1.4523.3477 2.8268.9573 4.0418L3.9641 10.71z"/><path fill="#EA4335" d="M9 3.5795c1.3214 0 2.5077.4541 3.4405 1.346l2.5813-2.5814C13.4632.8918 11.426 0 9 0 5.4818 0 2.4382 2.0168.9573 4.9582L3.9641 7.29C4.6718 5.1627 6.6559 3.5795 9 3.5795z"/></svg>`;
  }
  if (provider === "microsoft") {
    return html`<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18"><rect x="1" y="1" width="7" height="7" fill="#F25022"/><rect x="10" y="1" width="7" height="7" fill="#7FBA00"/><rect x="1" y="10" width="7" height="7" fill="#00A4EF"/><rect x="10" y="10" width="7" height="7" fill="#FFB900"/></svg>`;
  }
  return "";
}

function ssoSection(screen: {
  readonly t: ScreenBase["t"];
  readonly sso?: readonly { readonly provider: string; readonly href: string }[];
}): SafeHtml | "" {
  const sso = screen.sso;
  if (!sso || sso.length === 0) {
    return "";
  }
  const { t } = screen;
  return html`
<div class="sso-divider"><span>${t("sso.divider")}</span></div>
${sso.map((link) => html`<a class="sso" href="${link.href}">${ssoIcon(link.provider)}<span>${t(`sso.${link.provider}`)}</span></a>`)}`;
}

// ---------------------------------------------------------------------------
// Password sign-in (PORTAL_SIGNIN_MODE=password): in place of the e-mail step and its second steps
// ---------------------------------------------------------------------------

/**
 * What the password screens add to the shared sheet: the hint line, the credential row, and the
 * authenticator setup / recovery-code panes. Code-mode screens never carry it (their bytes are pinned by
 * `routes/code-mode-unchanged.test.ts`).
 *
 * On a desktop (>= 640px) the two-factor screens widen to `main.wide` and lay out as two columns -- QR and
 * setup key beside the steps, code field and button; recovery codes beside the code field and button --
 * so a 1280x800 window shows the whole step without scrolling. Under 640px everything is one column with
 * 44px controls.
 */
const MULTI_FIELD_STYLE = [
  "p.hint{margin:0;font-size:13px;line-height:20px;color:var(--ink-3)}",
  ".fields-row{display:grid;gap:12px;min-width:0}",
  ".mfa-grid{display:grid;gap:16px 24px;align-items:start;margin-top:4px}",
  ".mfa-pane{display:grid;gap:10px;align-content:start;min-width:0}",
  ".mfa-qr-pane{justify-items:center;text-align:center;padding:14px;border:1px solid var(--line);border-radius:var(--r-md);background:var(--wash)}",
  ".qr{display:inline-block;padding:8px;background:#fff;border-radius:var(--r-sm);line-height:0}",
  ".qr svg{display:block;width:152px;height:152px}",
  ".key-label{margin:0;font-size:13px;line-height:20px;color:var(--ink-3)}",
  ".manual-key{display:block;margin:0;font-family:var(--mono);font-size:15px;line-height:22px;letter-spacing:.06em;color:var(--ink);-webkit-user-select:all;user-select:all;overflow-wrap:anywhere}",
  ".mfa-note{margin:0;font-size:14px;line-height:20px;color:var(--ink-2)}",
  ".mfa-steps{display:grid;gap:8px;margin:0;padding:0;list-style:none;counter-reset:mfa-step}",
  ".mfa-steps li{counter-increment:mfa-step;display:grid;grid-template-columns:24px minmax(0,1fr);gap:10px;align-items:start;font-size:14px;line-height:20px;color:var(--ink-2)}",
  ".mfa-steps li::before{content:counter(mfa-step);display:grid;place-items:center;width:24px;height:24px;margin-top:-2px;border-radius:999px;background:var(--accent-soft);color:var(--accent-ink);font-size:13px;font-weight:700;line-height:1}",
  ".mfa-codes-pane .warn{margin:0}",
  ".recovery-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:2px 16px;margin:0;padding:8px 12px;list-style:none;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--wash)}",
  ".recovery-grid li{margin:0}",
  ".recovery-grid code{font-family:var(--mono);font-size:13px;line-height:22px;color:var(--ink);-webkit-user-select:all;user-select:all}",
  ".pw-wrap{position:relative;display:flex;align-items:center}",
  ".pw-wrap input{padding-right:42px}",
  ".pw-toggle{position:absolute;right:6px;width:32px;height:32px;min-height:32px;margin:0;padding:0;border:none;border-radius:var(--r-xs);background:transparent;color:var(--ink-3);box-shadow:none}",
  ".pw-toggle:hover{color:var(--ink);background:var(--wash)}",
  ".pw-toggle:active:not(:disabled){transform:none}",
  ".pw-toggle svg{width:18px;height:18px;display:block}",
  ".pw-toggle [hidden]{display:none}",
  "@media (min-width:640px){main.wide .fields-row{grid-auto-flow:column;grid-auto-columns:minmax(0,1fr)}.mfa-grid{grid-template-columns:15rem minmax(0,1fr)}.mfa-grid.mfa-codes{grid-template-columns:fit-content(31rem) minmax(11rem,1fr)}.recovery-grid{grid-template-columns:repeat(2,max-content)}}",
].join("");

/** The two factor states whose body is a two-column grid on a desktop, so the card widens to fit it. */
function wideFactor(factor: FactorResult | undefined): boolean {
  return factor?.kind === "factor_setup" || factor?.kind === "factor_enrolled";
}

export interface PasswordSignInScreen extends ScreenBase {
  /** `POST .../password`. */
  readonly action: string;
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
  /** Re-shown after a refusal so a typo costs one field, not two. The password never is. */
  readonly identifier?: string;
  readonly error?: string;
  readonly invalidField?: "identifier" | "password";
  readonly factor?: FactorResult;
  readonly factorAction?: "enroll" | "disable";
  /** Short-lived sealed token carrying a verified password step into the second-factor prompt. */
  readonly mfaChallenge?: string;
  /** The "Sign in with …" links (F8b): provider id + start URL, one per configured provider. */
  readonly sso?: readonly { readonly provider: string; readonly href: string }[];
}

function hiddenFactorAction(action?: "enroll" | "disable"): SafeHtml | "" {
  return action ? html`<input type="hidden" name="factor_action" value="${action}">` : "";
}

function factorCodeField(t: ScreenBase["t"], required: boolean, autofocus = false, hintKey = "mfa.codeHint"): SafeHtml {
  return html`<div class="field">
<label for="factor_code">${t("mfa.code")}</label>
<input id="factor_code" name="factor_code" type="text" autocomplete="one-time-code" maxlength="40"${required ? raw(" required") : raw("")}${autofocus ? raw(" autofocus") : raw("")}>
<p class="hint">${t(hintKey)}</p>
</div>`;
}

/**
 * The second-factor part of a password form, followed by its submit button. The button rides in here
 * because on the two wide states it belongs in the right-hand pane, next to the code it submits.
 */
function factorFieldsAndSubmit(
  t: ScreenBase["t"],
  factor: FactorResult | undefined,
  action: "enroll" | "disable" | undefined,
  submit: SafeHtml,
): SafeHtml {
  if (factor?.kind === "factor_setup") {
    const qrBlock = factor.qrModules.length > 0
      ? html`<div class="qr">${raw(qrMatrixToSvg(factor.qrModules, { label: t("mfa.qrLabel") }))}</div>`
      : "";
    return html`<section class="mfa-setup mfa-grid">
<div class="mfa-pane mfa-qr-pane">
${qrBlock}
<p class="key-label">${t("mfa.manualKeyLabel")}</p>
<code class="manual-key">${formatSetupKey(factor.setupKey)}</code>
</div>
<div class="mfa-pane">
<p class="mfa-note">${t("mfa.setup")}</p>
<ol class="mfa-steps">
<li>${t("mfa.setupStep1")}</li>
<li>${t("mfa.setupStep2")}</li>
<li>${t("mfa.setupStep3")}</li>
</ol>
<input type="hidden" name="factor_action" value="enroll">
${factorCodeField(t, true, false, "mfa.setupCodeHint")}
${submit}
</div>
</section>`;
  }
  if (factor?.kind === "factor_enrolled") {
    return html`<section class="mfa-grid mfa-codes">
<div class="mfa-pane mfa-codes-pane">
<p class="warn">${t("mfa.recovery")}</p><ul class="recovery-grid">${factor.recoveryCodes.map((value) => html`<li><code>${value}</code></li>`)}</ul>
</div>
<div class="mfa-pane">
${factorCodeField(t, true)}
${submit}
</div>
</section>`;
  }
  if (!factor && !action) {
    return submit;
  }
  const required = factor?.kind === "factor_required" || factor?.kind === "factor_invalid";
  return html`${hiddenFactorAction(action)}${factorCodeField(t, required)}
${submit}`;
}


const EYE_SHOW = raw(`<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" data-pw-icon="show"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`);
const EYE_HIDE = raw(`<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" data-pw-icon="hide" hidden><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.3 17.3 0 0 1-2.16 3.19"/><path d="M6.61 6.61A17.7 17.7 0 0 0 2 12s3.5 7 10 7a10.5 10.5 0 0 0 3.8-.72"/><path d="m2 2 20 20"/></svg>`);

function passwordInput(
  t: ScreenBase["t"],
  input: {
    readonly id: string;
    readonly name: string;
    readonly autocomplete: "current-password" | "new-password";
    readonly autofocus?: boolean;
    readonly invalid?: boolean;
    readonly minLength?: number;
  },
): SafeHtml {
  return html`<div class="pw-wrap">
<input id="${input.id}" name="${input.name}" type="password" autocomplete="${input.autocomplete}" required${input.autofocus ? raw(" autofocus") : raw("")}${input.invalid ? raw(' aria-invalid="true"') : raw("")}${input.minLength === undefined ? raw("") : raw(` minlength="${input.minLength}"`)} maxlength="800">
<button type="button" class="pw-toggle" data-pw-toggle aria-controls="${input.id}" aria-pressed="false" aria-label="${t("password.show")}" data-show-label="${t("password.show")}" data-hide-label="${t("password.hide")}">${EYE_SHOW}${EYE_HIDE}</button>
</div>`;
}

/**
 * The one screen: a username (or the e-mail address on record) and a password. There is no "send me a
 * code" and no "use a different e-mail": a refusal re-renders this page with the sentence for the
 * field that failed (identifier, password, lock or disabled account). The password field is never given a `value`.
 */
export function passwordSignInPage(screen: PasswordSignInScreen): string {
  const { t } = screen;
  if (screen.mfaChallenge) {
    const carried = { ...screen.hidden, csrf_token: screen.csrfToken };
    return page({
      locale: screen.locale,
      product: t("product"),
      title: t("mfa.stepTitle"),
      footer: t("footer.note"),
      extraStyle: MULTI_FIELD_STYLE,
      body: html`<h1>${t("mfa.stepTitle")}</h1>
<p class="lead">${t("mfa.requiredPrompt", { identifier: screen.identifier ?? "" })}</p>
${errorLine(screen.error)}
<form method="post" action="${screen.action}">
${hiddenFields({ ...carried, identifier: screen.identifier ?? "", mfa_challenge: screen.mfaChallenge })}
${factorCodeField(t, true, true)}
<button type="submit">${t("password.submit")}</button>
</form>
<form method="post" action="${screen.action}">
${hiddenFields({ ...carried, restart: "1" })}
<button class="secondary" type="submit">${t("mfa.backToSignIn")}</button>
</form>`,
    });
  }
  const focusPassword = screen.invalidField === "password" || Boolean(screen.factor && screen.identifier);
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("password.title"),
    footer: t("footer.note"),
    extraStyle: MULTI_FIELD_STYLE,
    wide: wideFactor(screen.factor),
    scriptSrc: PORTAL_SCRIPT_PATH,
    body: html`<h1>${t("password.title")}</h1>
<p class="lead">${t("password.intro")}</p>
${passwordErrorLine(screen.error)}
<form method="post" action="${screen.action}">
${hiddenFields({ ...screen.hidden, csrf_token: screen.csrfToken })}
<div class="fields-row">
<div class="field">
<label for="identifier">${t("password.identifierLabel")}</label>
<input id="identifier" name="identifier" type="text" autocomplete="username" autocapitalize="none"
 spellcheck="false" required${focusPassword ? raw("") : raw(" autofocus")}${screen.invalidField === "identifier" ? raw(' aria-invalid="true"') : raw("")} maxlength="254" value="${screen.identifier ?? ""}">
</div>
<div class="field">
<label for="password">${t("password.passwordLabel")}</label>
${passwordInput(t, { id: "password", name: "password", autocomplete: "current-password", autofocus: focusPassword, invalid: screen.invalidField === "password" })}
</div>
</div>
${factorFieldsAndSubmit(t, screen.factor, screen.factorAction, html`<button type="submit">${t("password.submit")}</button>`)}
</form>${ssoSection(screen)}`,
  });
}

export interface ChangePasswordScreen extends ScreenBase {
  /** `POST .../password/change`. */
  readonly action: string;
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
  /** Carried in a hidden field: the person is not asked for it twice. */
  readonly identifier: string;
  readonly minLength: number;
  readonly error?: string;
  readonly invalidField?: "current_password";
  readonly factor?: FactorResult;
  readonly factorAction?: "enroll";
}

/**
 * The forced change. It asks for the current (temporary) password again, so the post stands on its own
 * and nothing between the two screens needs to be trusted; none of the three values is ever echoed.
 */
export function changePasswordPage(screen: ChangePasswordScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("change.title"),
    footer: t("footer.note"),
    extraStyle: MULTI_FIELD_STYLE,
    wide: wideFactor(screen.factor),
    scriptSrc: PORTAL_SCRIPT_PATH,
    body: html`<h1>${t("change.title")}</h1>
<p class="lead">${t("change.lead")}</p>
${passwordErrorLine(screen.error)}
<form method="post" action="${screen.action}">
${hiddenFields({ ...screen.hidden, csrf_token: screen.csrfToken, identifier: screen.identifier })}
<div class="fields-row">
<div class="field">
<label for="current_password">${t("change.currentLabel")}</label>
${passwordInput(t, { id: "current_password", name: "current_password", autocomplete: "current-password", autofocus: true, invalid: screen.invalidField === "current_password" })}
</div>
<div class="field">
<label for="new_password">${t("change.newLabel")}</label>
${passwordInput(t, { id: "new_password", name: "new_password", autocomplete: "new-password", minLength: screen.minLength })}
</div>
<div class="field">
<label for="confirm_password">${t("change.confirmLabel")}</label>
${passwordInput(t, { id: "confirm_password", name: "confirm_password", autocomplete: "new-password", minLength: screen.minLength })}
</div>
</div>
<p class="hint">${t("change.hint", { min: screen.minLength })}</p>
${factorFieldsAndSubmit(t, screen.factor, screen.factorAction, html`<button type="submit">${t("change.submit")}</button>`)}
</form>`,
  });
}

// ---------------------------------------------------------------------------
// The second steps: a sign-in code for a member, an invite code for an invitee
// ---------------------------------------------------------------------------

/** The two ways out every second-step screen offers: ask again, or start over with another address. */
interface FollowUp {
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
  readonly email: string;
  readonly resendAction: string;
  readonly resendLabel: string;
  /** Sent with the resend form, so the e-mail step can tell "send a new code" from a first request. */
  readonly resendField?: Readonly<Record<string, string>>;
  readonly restartAction: string;
  readonly restartLabel: string;
}

function followUpForms(follow: FollowUp): SafeHtml {
  const carried = { ...follow.hidden, csrf_token: follow.csrfToken };
  return html`<div class="actions-row">
<form method="post" action="${follow.resendAction}">
${hiddenFields({ ...carried, email: follow.email, ...(follow.resendField ?? {}) })}
<button class="secondary" type="submit">${follow.resendLabel}</button>
</form>
<form method="post" action="${follow.restartAction}">
${hiddenFields({ ...carried, restart: "1" })}
<button class="secondary" type="submit">${follow.restartLabel}</button>
</form>
</div>`;
}

export interface EnterCodeScreen extends ScreenBase {
  /** `POST .../verify`. */
  readonly action: string;
  /** The e-mail step again; with `resend=1` it is "send me a new code". */
  readonly resendAction: string;
  readonly restartAction: string;
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
  readonly email: string;
  /** The sentence under the heading: where the code went, or why none did. Already translated. */
  readonly lead: string;
  readonly error?: string;
  readonly notice?: string;
}

/**
 * Step two for a member: the six-digit code. It names the address (the lead) now -- the sign-in
 * tells a person which situation they are in, SR-30 -- and offers the two ways out: a new code, or
 * another address.
 */
export function enterCodePage(screen: EnterCodeScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("sent.title"),
    footer: t("footer.note"),
    body: html`<h1>${t("sent.title")}</h1>
<p class="lead">${screen.lead}</p>
${noticeLine(screen.notice)}
${errorLine(screen.error)}
<form method="post" action="${screen.action}">
${hiddenFields({ ...screen.hidden, csrf_token: screen.csrfToken, email: screen.email })}
<div class="field">
<label for="code">${t("sent.codeLabel")}</label>
<input id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6"
 autocomplete="one-time-code" required autofocus>
</div>
<button type="submit">${t("sent.submit")}</button>
</form>
${followUpForms({
  csrfToken: screen.csrfToken,
  hidden: screen.hidden,
  email: screen.email,
  resendAction: screen.resendAction,
  resendLabel: t("sent.resend"),
  resendField: { resend: "1" },
  restartAction: screen.restartAction,
  restartLabel: t("state.restart"),
})}`,
  });
}

export interface InviteCodeScreen extends ScreenBase {
  /** `POST .../invite`. */
  readonly action: string;
  /** `POST .../invite/resend`. */
  readonly resendAction: string;
  readonly restartAction: string;
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
  readonly email: string;
  readonly error?: string;
  readonly notice?: string;
}

/**
 * Step two for an invitee: the invite code they were e-mailed. No sign-in code has been sent yet --
 * that follows a valid invite, so the inbox is still proved. The code is never echoed back.
 */
export function inviteCodePage(screen: InviteCodeScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("invite.title"),
    footer: t("footer.note"),
    body: html`<h1>${t("invite.title")}</h1>
<p class="lead">${t("invite.lead", { email: screen.email })}</p>
${noticeLine(screen.notice)}
${errorLine(screen.error)}
<form method="post" action="${screen.action}">
${hiddenFields({ ...screen.hidden, csrf_token: screen.csrfToken, email: screen.email })}
<div class="field">
<label for="invite_code">${t("invite.label")}</label>
<input id="invite_code" name="invite_code" type="text" autocomplete="off" autocapitalize="characters"
 spellcheck="false" required autofocus maxlength="64">
</div>
<button type="submit">${t("invite.submit")}</button>
</form>
${followUpForms({
  csrfToken: screen.csrfToken,
  hidden: screen.hidden,
  email: screen.email,
  resendAction: screen.resendAction,
  resendLabel: t("invite.resend"),
  restartAction: screen.restartAction,
  restartLabel: t("state.restart"),
})}`,
  });
}

export interface StateScreen extends ScreenBase {
  readonly title: string;
  readonly message: string;
  readonly restartAction: string;
  readonly csrfToken: string;
  readonly hidden: Readonly<Record<string, string>>;
}

/**
 * The dead ends -- no access yet, the invite is spent, too many attempts. Each says what is true and
 * who can change it, and offers the one thing the person can do alone: try another address.
 */
export function statePage(screen: StateScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: screen.title,
    footer: t("footer.note"),
    body: html`<h1>${screen.title}</h1>
<p class="lead">${screen.message}</p>
<form method="post" action="${screen.restartAction}">
${hiddenFields({ ...screen.hidden, csrf_token: screen.csrfToken, restart: "1" })}
<button class="secondary" type="submit">${t("state.restart")}</button>
</form>`,
  });
}

// ---------------------------------------------------------------------------
// The device-code screens
// ---------------------------------------------------------------------------

export interface UserCodeScreen extends ScreenBase {
  readonly action: string;
  readonly userCode?: string;
  readonly error?: string;
  readonly account?: AccountBanner;
}

/** `GET /activate` with no usable `?code=`: ask for the code shown on the device. */
export function userCodePage(screen: UserCodeScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("approve.title"),
    footer: t("footer.note"),
    body: html`${accountBanner(t, screen.account)}<h1>${t("approve.title")}</h1>
<p class="lead">${t("approve.codeIntro")}</p>
${errorLine(screen.error)}
<form method="get" action="${screen.action}">
<div class="field">
<label for="user_code">${t("approve.codeLabel")}</label>
<input id="user_code" name="code" type="text" maxlength="9" autocomplete="off"
 spellcheck="false" required autofocus value="${screen.userCode ?? ""}">
</div>
<button type="submit">${t("approve.codeSubmit")}</button>
</form>`,
  });
}

export interface ApproveScreen extends ScreenBase {
  readonly action: string;
  readonly csrfToken: string;
  /** From the `device_codes` row -- displayed `XXXX-XXXX`. */
  readonly userCode: string;
  /** From the row's `platform` column, already mapped to a copy key. */
  readonly platform: string;
  readonly deviceLabel: string | null;
  readonly account?: AccountBanner;
}

export function approvePage(screen: ApproveScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: t("approve.title"),
    footer: t("footer.note"),
    body: html`${accountBanner(t, screen.account)}<h1>${t("approve.title")}</h1>
<p class="lead">${t("approve.intro")}</p>
<dl>
<dt>${t("approve.userCode")}</dt><dd class="code">${screen.userCode}</dd>
<dt>${t("approve.platform")}</dt><dd>${screen.platform}</dd>
${screen.deviceLabel ? html`<dt>${t("approve.device")}</dt><dd>${screen.deviceLabel}</dd>` : ""}
</dl>
<p class="warn">${t("approve.warning")}</p>
<div class="actions-row">
<form method="post" action="${screen.action}">
${hiddenFields({ csrf_token: screen.csrfToken, user_code: screen.userCode, decision: "approve" })}
<button type="submit">${t("approve.approve")}</button>
</form>
<form method="post" action="${screen.action}">
${hiddenFields({ csrf_token: screen.csrfToken, user_code: screen.userCode, decision: "deny" })}
<button class="secondary" type="submit">${t("approve.deny")}</button>
</form>
</div>`,
  });
}

export interface OutcomeScreen extends ScreenBase {
  readonly title: string;
  readonly message: string;
}

/** Approved, denied, signed in, and every neutral refusal. One shape, no CTA to get wrong. */
export function outcomePage(screen: OutcomeScreen): string {
  const { t } = screen;
  return page({
    locale: screen.locale,
    product: t("product"),
    title: screen.title,
    footer: t("footer.note"),
    body: html`<h1>${screen.title}</h1>
<p class="lead">${screen.message}</p>`,
  });
}

/**
 * The one error page. It carries a sentence and nothing else -- no request id, no client id, no
 * `state`, no hint about whether the failure was the client's or the user's.
 */
export function errorPage(screen: ScreenBase & { readonly message: string }): string {
  return outcomePage({
    locale: screen.locale,
    t: screen.t,
    title: screen.t("error.title"),
    message: screen.message,
  });
}
