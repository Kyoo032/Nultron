import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { PasswordInput } from "@/components/password-input";
import { passwordErrorCopy, SettingsPasswordCard, submitPasswordChange } from "@/components/settings-password-card";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { SESSIONS_OFF, SessionFixture, type SessionSnapshot } from "./session";

const SIGNED_IN_PASSWORD: SessionSnapshot = {
  status: "signed-in",
  identity: { userId: "usr_pw", orgId: "org_pw", tenantId: "tnt_pw", expiresAt: Date.UTC(2026, 11, 7) },
  reason: null,
  signInMode: "password",
};

function render(value: SessionSnapshot, initialOpen = false): string {
  return renderToStaticMarkup(
    <SessionFixture value={value}>
      <SettingsPasswordCard initialOpen={initialOpen} />
    </SessionFixture>,
  );
}

afterEach(() => resetLocaleForTests());

describe("SettingsPasswordCard", () => {
  it("renders nothing outside a signed-in password-mode session", () => {
    expect(render(SESSIONS_OFF)).toBe("");
    expect(render({ status: "signed-out", identity: null, reason: null })).toBe("");
    expect(render({ ...SIGNED_IN_PASSWORD, signInMode: undefined })).toBe("");
  });

  it("is collapsed behind a Change password button by default", () => {
    applyLocale("en");
    const markup = render(SIGNED_IN_PASSWORD);
    expect(markup).toContain('data-testid="settings-password-card"');
    expect(markup).toContain('data-testid="settings-password-open"');
    expect(markup).toContain("Change password");
    expect(markup).not.toContain('data-testid="settings-password-current"');
  });

  it("renders the three password fields with accessible show toggles and no retained values", () => {
    applyLocale("en");
    const markup = render(SIGNED_IN_PASSWORD, true);
    for (const name of ["current", "new", "confirm"]) {
      expect(markup).toContain(`data-testid="settings-password-${name}"`);
      expect(markup).toContain(`data-testid="settings-password-${name}-toggle"`);
    }
    expect(markup).toContain('type="password"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('aria-label="Show password"');
    expect(markup).toContain("At least 12 characters, and not your username or email.");
    expect(markup).toContain('data-testid="settings-password-submit"');
    expect(markup).toContain('data-testid="settings-password-cancel"');
    expect(markup.match(/value=""/g)).toHaveLength(3);
    expect([...markup.matchAll(/settings\.password\.[\w.]+/g)]).toEqual([]);
  });

  it("renders the same card as natural Indonesian copy", () => {
    applyLocale("id");
    const markup = render(SIGNED_IN_PASSWORD, true);
    expect(markup).toContain("Kata sandi saat ini");
    expect(markup).toContain("Minimal 12 karakter");
    expect(markup).toContain('aria-label="Tampilkan kata sandi"');
    expect([...markup.matchAll(/settings\.password\.[\w.]+/g)]).toEqual([]);
  });

  it("submits exactly the three passwords and treats a 200 as success", async () => {
    const seen: Array<{ path: string; body: unknown }> = [];
    const result = await submitPasswordChange(
      { currentPassword: "current-secret", newPassword: "new-secret", confirmPassword: "new-secret" },
      async (path, init) => {
        seen.push({ path, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ changed: true }), { status: 200 });
      },
    );
    expect(result).toEqual({ kind: "success" });
    expect(seen).toEqual([{
      path: "/api/v1/settings/password",
      body: { currentPassword: "current-secret", newPassword: "new-secret", confirmPassword: "new-secret" },
    }]);
  });

  it("turns a refused response and a network failure into card error copy", async () => {
    applyLocale("en");
    const refused = await submitPasswordChange(
      { currentPassword: "wrong", newPassword: "new-secret", confirmPassword: "new-secret" },
      async () => new Response(JSON.stringify({ error: { code: "password_refused" } }), { status: 403 }),
    );
    expect(refused).toEqual({ kind: "error", message: "Your current password was not accepted." });
    const offline = await submitPasswordChange(
      { currentPassword: "wrong", newPassword: "new-secret", confirmPassword: "new-secret" },
      async () => {
        throw new Error("offline");
      },
    );
    expect(offline.kind).toBe("error");
    expect(offline.kind === "error" ? offline.message : "").toBe("Could not change your password. Try again in a moment.");
  });

  it("asks for the code field when the account has an authenticator, and sends the code", async () => {
    applyLocale("en");
    const seen: unknown[] = [];
    const asked = await submitPasswordChange(
      { currentPassword: "current-secret", newPassword: "new-secret", confirmPassword: "new-secret" },
      async () => new Response(JSON.stringify({ error: { code: "password_factor_required" } }), { status: 403 }),
    );
    expect(asked).toEqual({
      kind: "error",
      message: "Enter a code from your authenticator app, or a recovery code.",
      needsCode: true,
    });
    const sent = await submitPasswordChange(
      { currentPassword: "current-secret", newPassword: "new-secret", confirmPassword: "new-secret", code: "123456" },
      async (_path, init) => {
        seen.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ changed: true }), { status: 200 });
      },
    );
    expect(sent).toEqual({ kind: "success" });
    expect(seen).toEqual([{ currentPassword: "current-secret", newPassword: "new-secret", confirmPassword: "new-secret", code: "123456" }]);
  });

  it("maps every password error code to localized copy", () => {
    applyLocale("en");
    for (const code of [
      "password_too_short",
      "password_too_long",
      "password_control_characters",
      "password_mismatch",
      "password_same_as_username",
      "password_same_as_email",
      "password_same_as_current",
      "password_refused",
      "password_mode_only",
      "password_factor_required",
      "password_factor_refused",
      "session_required",
      "password_rate_limited",
      "password_busy",
      "portal_unavailable",
      "invalid_request",
      "password_invalid",
    ]) {
      const copy = passwordErrorCopy({ error: { code } });
      expect(copy, code).toBeTruthy();
      expect(copy, code).not.toContain("settings.password.");
    }
    expect(passwordErrorCopy({ error: { code: "password_refused" } })).toBe("Your current password was not accepted.");
    expect(passwordErrorCopy({ error: { code: "password_mismatch" } })).toBe("The two new passwords do not match.");
  });
});

describe("PasswordInput", () => {
  it("renders a password input with an accessible pressed-state toggle", () => {
    applyLocale("en");
    const markup = renderToStaticMarkup(<PasswordInput data-testid="secret" toggleTestId="secret-toggle" />);
    expect(markup).toContain('type="password"');
    expect(markup).toContain('data-testid="secret"');
    expect(markup).toContain('data-testid="secret-toggle"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('aria-label="Show password"');
  });
});
