import { describe, expect, it } from "vitest";
import { translator } from "./i18n";
import { changePasswordPage, passwordSignInPage } from "./pages";

const HIDDEN = {
  response_type: "code",
  client_id: "c",
  redirect_uri: "https://localhost:3443/auth/callback",
  state: "s",
};

/** Payloads a value on these screens could carry. Each contains one of `< > " '`. */
const INJECTIONS = [
  '"><script>alert(1)</script>',
  "</textarea><img src=x onerror=alert(1)>",
  "' onmouseover='alert(1)",
  "</style><svg/onload=alert(1)>",
];

function expectNoInjectedMarkup(markup: string, payload: string): void {
  expect(markup).not.toContain(payload);
  // The password screens may load exactly one first-party script; interpolation never adds another.
  const scripts = markup.match(/<script\b/g) ?? [];
  expect(scripts.length).toBeLessThanOrEqual(1);
  if (scripts.length === 1) {
    expect(markup).toContain('<script src="/assets/portal.js" defer></script>');
  }
  expect(markup).not.toContain("<textarea");
  // Every password toggle contributes exactly its two eye icons; interpolation must add no SVG.
  const expectedSvgs = (markup.match(/data-pw-toggle\b/g) ?? []).length * 2;
  expect(markup.match(/<svg\b/g) ?? []).toHaveLength(expectedSvgs);
  // The shell's brand mark is the one image, and one `</style>` closes the one stylesheet.
  expect(markup.split("<img")).toHaveLength(2);
  expect(markup.split("</style>")).toHaveLength(2);
}

describe("the password sign-in page", () => {
  const screen = (locale: "en" | "id", extra: Record<string, unknown> = {}) =>
    passwordSignInPage({
      locale,
      t: translator(locale, { passwordMode: true }),
      action: "/authorize/password",
      csrfToken: "csrf-fixed",
      hidden: HIDDEN,
      ...extra,
    });

  it("has a text field for the identifier and a password field, and the password field has no value", () => {
    const markup = screen("en", { identifier: "person.name" });
    expect(markup).toContain('id="identifier" name="identifier" type="text" autocomplete="username"');
    expect(markup).toMatch(/id="password" name="password" type="password" autocomplete="current-password"/);
    expect(markup).toContain('value="person.name"');
    const passwordInput = /<input id="password"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(passwordInput).not.toContain("value=");
    expect(passwordInput).toContain('maxlength="800"');
    expect(markup).toContain('name="csrf_token" value="csrf-fixed"');
    expect(markup).toContain("<footer>Never share your password with anyone.</footer>");
  });

  it("shows a refusal as an alert under the heading", () => {
    const markup = screen("en", { error: translator("en")("password.invalid") });
    expect(markup).toContain('<p class="bad" role="alert">That username or password is not right.');
  });

  it("marks the identifier or password invalid, focuses the password after a password refusal", () => {
    const badIdentifier = screen("en", { invalidField: "identifier", error: "x" });
    expect(badIdentifier).toMatch(/<input id="identifier"[^>]*aria-invalid="true"/);
    expect(badIdentifier).not.toMatch(/<input id="password"[^>]*aria-invalid="true"/);

    const badPassword = screen("en", { invalidField: "password", error: "x" });
    expect(badPassword).toMatch(/<input id="password"[^>]*autofocus aria-invalid="true"/);
    expect(badPassword).not.toMatch(/<input id="identifier"[^>]*aria-invalid="true"/);
  });

  it("loads the first-party toggle script and renders an accessible eye toggle", () => {
    const markup = screen("en");
    expect(markup).toContain('<script src="/assets/portal.js" defer></script>');
    expect(markup).toContain('class="pw-toggle" data-pw-toggle aria-controls="password" aria-pressed="false"');
    expect(markup).toContain('aria-label="Show password"');
    expect(markup).toContain('data-show-label="Show password"');
    expect(markup).toContain('data-hide-label="Hide password"');
    expect(markup).toContain('data-pw-icon="show"');
    expect(markup).toContain('data-pw-icon="hide" hidden');
  });

  it("does not load the password script on the second-factor challenge", () => {
    const markup = screen("en", { identifier: "nultron", mfaChallenge: "k1:challenge-token" });
    expect(markup).not.toContain("/assets/portal.js");
  });

  it("escapes the identifier it shows back, whatever it holds", () => {
    for (const payload of INJECTIONS) {
      expectNoInjectedMarkup(screen("en", { identifier: payload }), payload);
    }
  });

  it("is in Indonesian too, with no English left on the form", () => {
    const markup = screen("id");
    expect(markup).toContain('<html lang="id">');
    expect(markup).toContain("Nama pengguna atau email");
    expect(markup).toContain("Kata sandi");
    expect(markup).not.toContain("Username or e-mail");
    expect(markup).not.toMatch(/\{\w+\}/);
  });

  it("adds its own spacing to the shared stylesheet and does not replace it", () => {
    const markup = screen("en");
    expect(markup).toContain("label:not(:first-of-type){margin-top:1rem}");
    expect(markup).toContain("footer{margin:20px 0 0;font-size:12px;line-height:1.5;color:var(--text-3);text-align:center}label:not(");
  });

  it("renders a focused second-factor challenge without asking for the password again", () => {
    const en = screen("en", { identifier: "nultron", mfaChallenge: "k1:challenge-token" });
    expect(en).toContain("Two-factor authentication");
    expect(en).toContain("nultron");
    expect(en).not.toContain('id="password"');
    expect(en).toContain('name="mfa_challenge" value="k1:challenge-token"');
    expect(en).toMatch(/<input id="factor_code"[^>]*required autofocus>/);
    expect(en).toContain('name="restart" value="1"');

    const id = screen("id", { identifier: "nultron", mfaChallenge: "k1:challenge-token" });
    expect(id).toContain("Autentikasi dua faktor");
    expect(id).toContain("Gunakan akun lain");
    expect(id).not.toMatch(/\{\w+\}/);

    for (const payload of INJECTIONS) {
      expectNoInjectedMarkup(screen("en", { identifier: payload, mfaChallenge: "k1:challenge-token" }), payload);
    }
  });
});

describe("the change-password page", () => {
  const screen = (locale: "en" | "id", extra: Record<string, unknown> = {}) =>
    changePasswordPage({
      locale,
      t: translator(locale),
      action: "/authorize/password/change",
      csrfToken: "csrf-fixed",
      hidden: HIDDEN,
      identifier: "person.name",
      minLength: 12,
      ...extra,
    });

  it("asks for the current password and the new one twice, and carries the identifier hidden", () => {
    const markup = screen("en");
    expect(markup).toContain('name="identifier" value="person.name"');
    for (const name of ["current_password", "new_password", "confirm_password"]) {
      const input = new RegExp(`<input id="${name}"[^>]*>`).exec(markup)?.[0] ?? "";
      expect(input, name).toContain('type="password"');
      expect(input, name).not.toContain("value=");
    }
    expect(markup).toMatch(/id="new_password"[^>]*autocomplete="new-password"[^>]*minlength="12"/);
    expect(markup).toContain("At least 12 characters, and not your username or e-mail.");
  });

  it("escapes the identifier it carries", () => {
    for (const payload of INJECTIONS) {
      expectNoInjectedMarkup(screen("en", { identifier: payload }), payload);
    }
  });

  it("is in Indonesian too", () => {
    const markup = screen("id");
    expect(markup).toContain("Pilih kata sandi baru");
    expect(markup).toContain("Minimal 12 karakter");
    expect(markup).toContain('aria-label="Tampilkan kata sandi"');
    expect(markup).not.toMatch(/\{\w+\}/);
  });

  it("gives all three secrets a toggle and marks only the current password invalid", () => {
    const markup = screen("en", { invalidField: "current_password", error: "x" });
    expect(markup).toContain('<script src="/assets/portal.js" defer></script>');
    for (const name of ["current_password", "new_password", "confirm_password"]) {
      expect(markup).toContain(`data-pw-toggle aria-controls="${name}"`);
    }
    expect(markup).toMatch(/<input id="current_password"[^>]*autofocus aria-invalid="true"/);
    expect(markup).not.toMatch(/<input id="new_password"[^>]*aria-invalid="true"/);
    expect(markup).not.toMatch(/<input id="confirm_password"[^>]*aria-invalid="true"/);
  });
});
