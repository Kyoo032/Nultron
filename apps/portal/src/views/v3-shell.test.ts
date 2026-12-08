/**
 * The v3 "Brand line" shell (`docs/internal/ui-haul/v3/design-system.md`), held as invariants rather than
 * pixels:
 *
 *   - **No inline script, ever.** The CSP is `script-src 'none'`, relaxed to `script-src 'self'` only on
 *     the password screens so the show/hide helper `/assets/portal.js` can load (SR-165). That one
 *     same-origin tag is the whole allowance: any other `<script>`, an inline handler or a `javascript:`
 *     URL would be broken at best. Every screen, both locales, the two-factor screens included.
 *   - **The palette.** The exact v3 tokens in both schemes, measured contrast at the floors the system
 *     promises, and no violet, lavender or pink anywhere in the rendered document.
 *   - **Readable type.** Nothing under 13px; inputs at 16px so iOS never zooms into a field.
 *   - **No scrolling for the two-factor setup.** The setup and recovery-code states widen the card and
 *     split into a two-column grid on a desktop instead of growing tall; every other screen keeps the
 *     narrow card.
 */
import { describe, expect, it } from "vitest";
import type { FactorResult } from "../flows/totp";
import { translator, type PortalLocale } from "./i18n";
import {
  approvePage,
  changePasswordPage,
  enterCodePage,
  errorPage,
  inviteCodePage,
  outcomePage,
  passwordSignInPage,
  signInPage,
  statePage,
  userCodePage,
} from "./pages";

const HIDDEN = { response_type: "code", client_id: "c", redirect_uri: "https://localhost:3443/auth/callback", state: "s" };

/** A real-sized QR matrix (25x25, alternating) -- the view only draws it. */
const QR = Array.from({ length: 25 }, (_, y) => Array.from({ length: 25 }, (_, x) => ((x + y) % 2 ? "1" : "0")).join(""));
const SETUP: FactorResult = { kind: "factor_setup", setupKey: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", otpauthUri: "otpauth://x", qrModules: QR };
const ENROLLED: FactorResult = {
  kind: "factor_enrolled",
  recoveryCodes: Array.from({ length: 8 }, (_, i) => `a1b2-c3d4-e5f6-0718-293a-4b5${i}`),
};
const SSO = [
  { provider: "google", href: "/auth/oidc/google/start?state=s" },
  { provider: "microsoft", href: "/auth/oidc/microsoft/start?state=s" },
];

function everyScreen(locale: PortalLocale): Array<{ label: string; html: string }> {
  const t = translator(locale);
  const tp = translator(locale, { passwordMode: true });
  const base = { locale, t } as const;
  const pw = { locale, t: tp, action: "/authorize/password", csrfToken: "tok", hidden: HIDDEN } as const;
  const change = { locale, t: tp, action: "/authorize/password/change", csrfToken: "tok", hidden: HIDDEN, identifier: "owner", minLength: 12 } as const;
  const account = { email: "owner@example.test", signOutAction: "/logout", csrfToken: "tok" };
  return [
    { label: "signIn", html: signInPage({ ...base, action: "/authorize/email", csrfToken: "tok", hidden: HIDDEN, sso: SSO, error: t("signIn.emailMissing") }) },
    {
      label: "enterCode",
      html: enterCodePage({
        ...base, action: "/authorize/verify", resendAction: "/authorize/email", restartAction: "/authorize/email", csrfToken: "tok",
        hidden: HIDDEN, email: "a@example.test", lead: t("sent.body", { email: "a@example.test", minutes: 10 }), notice: t("sent.cooldown", { minutes: 1 }),
      }),
    },
    {
      label: "invite",
      html: inviteCodePage({
        ...base, action: "/authorize/invite", resendAction: "/authorize/invite/resend", restartAction: "/authorize/email", csrfToken: "tok",
        hidden: HIDDEN, email: "a@example.test",
      }),
    },
    { label: "state", html: statePage({ ...base, title: t("state.noAccess.title"), message: t("state.noAccess.body"), restartAction: "/authorize/email", csrfToken: "tok", hidden: HIDDEN }) },
    { label: "userCode", html: userCodePage({ ...base, action: "/activate", account }) },
    { label: "approve", html: approvePage({ ...base, action: "/auth/device/approve", csrfToken: "tok", userCode: "K7M4-PQ9T", platform: "Windows", deviceLabel: "Windows device", account }) },
    { label: "outcome", html: outcomePage({ ...base, title: t("success.title"), message: t("success.body", { product: t("product") }) }) },
    { label: "error", html: errorPage({ ...base, message: t("error.generic") }) },
    { label: "password", html: passwordSignInPage({ ...pw, sso: SSO, error: tp("password.invalid") }) },
    { label: "passwordChallenge", html: passwordSignInPage({ ...pw, identifier: "owner", mfaChallenge: "k1:challenge" }) },
    { label: "passwordRequired", html: passwordSignInPage({ ...pw, identifier: "owner", factor: { kind: "factor_required" } }) },
    { label: "passwordSetup", html: passwordSignInPage({ ...pw, identifier: "owner", factor: SETUP }) },
    { label: "passwordEnrolled", html: passwordSignInPage({ ...pw, identifier: "owner", factor: ENROLLED }) },
    { label: "change", html: changePasswordPage({ ...change, error: tp("change.missing") }) },
    { label: "changeSetup", html: changePasswordPage({ ...change, factor: SETUP }) },
    { label: "changeEnrolled", html: changePasswordPage({ ...change, factor: ENROLLED }) },
  ];
}

const ALL = (["en", "id"] as const).flatMap((locale) => everyScreen(locale).map((s) => ({ ...s, label: `${s.label}(${locale})` })));
const styleOf = (markup: string): string => /<style>([\s\S]*?)<\/style>/.exec(markup)?.[1] ?? "";
const STYLE = styleOf(ALL[0].html);

/** The custom properties declared in the light `:root` block and in the dark one. */
function tokens(scheme: "light" | "dark"): Record<string, string> {
  const block =
    scheme === "light"
      ? /(?:^|\})\s*:root\{([^}]*)\}/.exec(STYLE)?.[1]
      : /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(STYLE)?.[1];
  const out: Record<string, string> = {};
  for (const [, name, value] of (block ?? "").matchAll(/(--[\w-]+):([^;]+)/g)) out[name] = value.trim();
  return out;
}

function rgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Hue in degrees and HSL saturation, for the violet / lavender / pink ban. */
function hueSat([r, g, b]: [number, number, number]): { hue: number; sat: number } {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  if (d === 0) return { hue: 0, sat: 0 };
  const l = (max + min) / 2;
  const sat = d / (1 - Math.abs(2 * l - 1));
  let hue = max === rn ? ((gn - bn) / d) % 6 : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
  hue *= 60;
  return { hue: hue < 0 ? hue + 360 : hue, sat };
}

describe("the v3 shell", () => {
  it("has no inline script or handler and no javascript: URL; password pages load only same-origin portal.js", () => {
    for (const { label, html } of ALL) {
      const withoutHelper = html.replaceAll('<script src="/assets/portal.js" defer></script>', "");
      expect(withoutHelper, label).not.toMatch(/<script/i);
      expect(withoutHelper, label).not.toMatch(/\son[a-z]+\s*=/i);
      expect(withoutHelper, label).not.toMatch(/javascript:/i);
    }
  });

  it("declares the exact v3 tokens in light and in dark", () => {
    expect(tokens("light")).toMatchObject({
      "--bg": "#f4f6fa", "--surface": "#eaf0f7", "--card": "#ffffff", "--wash": "#e2e9f3", "--line": "#d0dae8", "--line-strong": "#aebcd0",
      "--ink": "#0a0f1c", "--ink-2": "#202a3d", "--ink-3": "#414e66", "--accent": "#1559ff", "--accent-hover": "#0f47e0", "--accent-ink": "#0a3bc4",
      "--accent-soft": "#e6eeff", "--on-accent": "#ffffff", "--danger": "#b8321a", "--danger-soft": "#ffeae6", "--ok": "#0a7353", "--ok-soft": "#def4ee",
      "--warn": "#8a5300", "--warn-soft": "#fff4e0", "--r-sm": "10px", "--r-lg": "20px",
    });
    expect(tokens("dark")).toMatchObject({
      "--bg": "#090e1a", "--surface": "#0f172a", "--card": "#162138", "--wash": "#1c2841", "--line": "#2e3e60", "--line-strong": "#445882",
      "--ink": "#f8faff", "--ink-2": "#dae2f1", "--ink-3": "#a8b5ce", "--accent": "#2f64ff", "--accent-hover": "#3468ff", "--accent-ink": "#92bbff",
      "--accent-soft": "#172952", "--on-accent": "#ffffff", "--danger": "#ff8a72", "--danger-soft": "#3a1f1a",
    });
    expect(STYLE).toContain('font-family:"Plus Jakarta Sans";font-style:normal;font-weight:400 800;font-display:swap;src:url("/assets/plus-jakarta-sans.woff2")');
    expect(STYLE).toContain("input::placeholder{color:var(--ink-3);opacity:1;font-weight:450}");
    expect(STYLE).not.toMatch(/(?:^|\n)body\{[^}]*-webkit-font-smoothing:antialiased/);
    expect(STYLE).toContain("@media (prefers-color-scheme:dark){body{-webkit-font-smoothing:antialiased}}");
  });

  it("meets the contrast floors in both schemes", () => {
    for (const scheme of ["light", "dark"] as const) {
      const k = tokens(scheme);
      for (const surface of ["--bg", "--card", "--surface"]) {
        expect(contrast(k["--ink"], k[surface]), `${scheme} ink on ${surface}`).toBeGreaterThanOrEqual(14);
        expect(contrast(k["--ink-2"], k[surface]), `${scheme} ink-2 on ${surface}`).toBeGreaterThanOrEqual(7);
        expect(contrast(k["--ink-3"], k[surface]), `${scheme} ink-3 on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(k["--on-accent"], k["--accent"]), `${scheme} button label`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(k["--on-accent"], k["--accent-hover"]), `${scheme} button hover label`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(k["--danger"], k["--danger-soft"]), `${scheme} error line`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(k["--ink"], k["--warn-soft"]), `${scheme} warning`).toBeGreaterThanOrEqual(7);
      expect(contrast(k["--accent-ink"], k["--accent-soft"]), `${scheme} step number`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("uses no violet, lavender or pink, and one soft blue glow for a backdrop", () => {
    for (const { label, html } of ALL) {
      const colours = [
        ...[...html.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)].map(([hex]) => rgb(hex)),
        ...[...html.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)/g)].map(([, r, g, b]) => [Number(r), Number(g), Number(b)] as [number, number, number]),
      ];
      for (const colour of colours) {
        const { hue, sat } = hueSat(colour);
        // 235-345 is everything from lavender through violet and magenta to pink. Greys are exempt.
        expect(sat < 0.12 || hue < 235 || hue > 345, `${label}: rgb(${colour.join(",")}) hue ${hue.toFixed(0)}`).toBe(true);
      }
      expect(html, label).not.toMatch(/violet|lavender|pink|magenta|cyan/i);
    }
    expect(STYLE).toContain("background:radial-gradient(900px 420px at 50% -10%,var(--glow),transparent 70%),var(--bg)");
    expect(STYLE.match(/radial-gradient/g)).toHaveLength(1);
    // The one linear gradient is the primary button's, and it has no chunky bottom lip.
    expect(STYLE.match(/linear-gradient/g)).toHaveLength(1);
    expect(STYLE).toContain("linear-gradient(180deg,var(--accent),color-mix(in srgb,var(--accent) 88%,#000))");
    expect(STYLE).not.toMatch(/box-shadow:0 3px 0/);
  });

  it("sets nothing under 13px and keeps inputs at 16px", () => {
    for (const { label, html } of ALL) {
      const sizes = [...styleOf(html).matchAll(/font-size:([\d.]+)(px|rem|em)/g)];
      expect(sizes.length, label).toBeGreaterThan(0);
      for (const [decl, value, unit] of sizes) {
        expect(unit, `${label}: ${decl}`).toBe("px");
        expect(Number(value), `${label}: ${decl}`).toBeGreaterThanOrEqual(13);
      }
    }
    expect(STYLE).toMatch(/(?:^|\n)input\{[^}]*font-size:16px/);
    expect(STYLE).toMatch(/(?:^|\n)body\{[^}]*font:16px\/1\.5 var\(--font\)/);
    expect(STYLE).toMatch(/(?:^|\n)footer\{[^}]*font-size:13px/);
  });

  it("groups each label with its field and puts paired actions side by side", () => {
    const byLabel = Object.fromEntries(everyScreen("en").map((screen) => [screen.label, screen]));
    const { signIn, enterCode, invite, userCode, approve } = byLabel;
    expect(signIn.html).toMatch(/<div class="field">\n<label for="email">[^<]*<\/label>\n<input id="email"/);
    expect(userCode.html).toMatch(/<div class="field">\n<label for="user_code">/);
    for (const screen of [enterCode, invite]) {
      expect(screen.html.match(/<div class="actions-row">[\s\S]*?<\/div>/)?.[0].match(/<form /g), screen.label).toHaveLength(2);
    }
    const row = approve.html.match(/<div class="actions-row">[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(row).toContain('name="decision" value="approve"');
    expect(row).toContain('name="decision" value="deny"');
    expect(STYLE).toContain(".actions-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))");
    expect(STYLE).toContain("@media (max-width:479px){.actions-row{grid-template-columns:minmax(0,1fr)}}");
  });

  it("widens the authenticator setup into a two-column grid: QR and key beside the steps, code and button", () => {
    for (const markup of [
      passwordSignInPage({ locale: "en", t: translator("en", { passwordMode: true }), action: "/authorize/password", csrfToken: "tok", hidden: HIDDEN, identifier: "owner", factor: SETUP }),
      changePasswordPage({ locale: "en", t: translator("en"), action: "/authorize/password/change", csrfToken: "tok", hidden: HIDDEN, identifier: "owner", minLength: 12, factor: SETUP }),
    ]) {
      expect(markup).toContain('<main class="wide">');
      const grid = /<section class="mfa-setup mfa-grid">([\s\S]*?)<\/section>/.exec(markup)?.[1] ?? "";
      const [left, right] = grid.split('<div class="mfa-pane">');
      expect(left).toContain('<div class="mfa-pane mfa-qr-pane">');
      expect(left).toContain('<div class="qr"><svg');
      expect(left).toMatch(/<code class="manual-key">JBSW Y3DP/);
      expect(right).toContain('<ol class="mfa-steps">');
      expect(right).toContain('<input type="hidden" name="factor_action" value="enroll">');
      expect(right).toMatch(/<input id="factor_code" name="factor_code" type="text" autocomplete="one-time-code" maxlength="40" required>/);
      expect(right).toMatch(/<button type="submit">[^<]+<\/button>\n<\/div>\n?$/);
      // One submit for the whole form, inside the grid.
      expect(markup.match(/<button type="submit">/g)).toHaveLength(1);
    }
    const style = styleOf(passwordSignInPage({ locale: "en", t: translator("en"), action: "/a", csrfToken: "t", hidden: HIDDEN, factor: SETUP }));
    expect(style).toContain("main.wide{width:min(100%,760px)}");
    expect(style).toContain("@media (min-width:640px){main.wide .fields-row{grid-auto-flow:column;grid-auto-columns:minmax(0,1fr)}.mfa-grid{grid-template-columns:15rem minmax(0,1fr)}");
  });

  it("lays the recovery codes beside the code field on the wide card", () => {
    const markup = passwordSignInPage({ locale: "en", t: translator("en", { passwordMode: true }), action: "/a", csrfToken: "t", hidden: HIDDEN, identifier: "owner", factor: ENROLLED });
    expect(markup).toContain('<main class="wide">');
    const grid = /<section class="mfa-grid mfa-codes">([\s\S]*?)<\/section>/.exec(markup)?.[1] ?? "";
    const [left, right] = grid.split('<div class="mfa-pane">');
    expect(left).toContain('<p class="warn">');
    expect(left.match(/<li><code>/g)).toHaveLength(8);
    expect(right).toContain('<input id="factor_code"');
    expect(right).toContain('<button type="submit">');
    expect(styleOf(markup)).toContain(".recovery-grid{grid-template-columns:repeat(2,max-content)}");
  });

  it("keeps the narrow card on every other screen", () => {
    for (const { label, html } of ALL) {
      const wide = /(?:Setup|Enrolled)\(/.test(label);
      expect(html.includes('<main class="wide">'), label).toBe(wide);
      expect(html.includes("<main>"), label).toBe(!wide);
    }
  });
});
