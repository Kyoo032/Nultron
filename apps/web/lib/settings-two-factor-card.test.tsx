import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { defaultStepUpMethod, stepUpMethods } from "@/components/action-step-up";
import {
  formatMfaSetupKey,
  mfaErrorCopy,
  parseMfaSetup,
  qrPathFromModules,
  qrViewBoxFromModules,
  SettingsTwoFactorCard,
  type MfaStatus,
} from "@/components/settings-two-factor-card";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { SESSIONS_OFF, SessionFixture, type SessionSnapshot } from "./session";

const SIGNED_IN: SessionSnapshot = {
  status: "signed-in",
  identity: { userId: "usr_mfa", orgId: "org_mfa", tenantId: "tnt_mfa", expiresAt: Date.UTC(2026, 11, 7) },
  reason: null,
  signInMode: "password",
};

function status(overrides: Partial<MfaStatus> = {}): MfaStatus {
  return {
    enabled: false,
    required: false,
    canEnroll: true,
    pending: false,
    signInMode: "password",
    recoveryCodesRemaining: 0,
    ...overrides,
  };
}

function render(value: SessionSnapshot, mfaStatus: MfaStatus | null = status()): string {
  return renderToStaticMarkup(
    <SessionFixture value={value}>
      <SettingsTwoFactorCard initialStatus={mfaStatus} />
    </SessionFixture>,
  );
}

afterEach(() => resetLocaleForTests());

describe("SettingsTwoFactorCard", () => {
  it("renders nothing where the deployment has no hosted signed-in session", () => {
    expect(render(SESSIONS_OFF)).toBe("");
    expect(render({ status: "signed-out", identity: null, reason: null })).toBe("");
  });

  it("renders Off status, the opt-in reassurance, and the expandable guide in English", () => {
    applyLocale("en");
    const markup = render(SIGNED_IN);
    expect(markup).toContain('data-testid="settings-mfa-card"');
    expect(markup).toContain('data-testid="settings-mfa-status"');
    expect(markup).toContain("Off");
    expect(markup).toContain("optional and off by default");
    expect(markup).toContain('data-testid="settings-mfa-guide"');
    expect(markup).toContain("Google Authenticator");
    expect(markup).toContain('data-testid="settings-mfa-start"');
    expect([...markup.matchAll(/settings\.mfa\.[\w.]+/g)]).toEqual([]);
  });

  it("renders the same card as natural Indonesian copy", () => {
    applyLocale("id");
    const markup = render(SIGNED_IN);
    expect(markup).toContain("Nonaktif");
    expect(markup).toContain("opsional dan nonaktif secara default");
    expect(markup).toContain("Panduan 2FA langkah demi langkah");
    expect(markup).toContain("Google Authenticator");
    expect([...markup.matchAll(/settings\.mfa\.[\w.]+/g)]).toEqual([]);
  });

  it("renders Enabled status with remaining recovery codes and a Turn off action", () => {
    applyLocale("en");
    const markup = render(SIGNED_IN, status({ enabled: true, canEnroll: false, recoveryCodesRemaining: 5 }));
    expect(markup).toContain("Enabled");
    expect(markup).toContain("5 recovery codes remaining");
    expect(markup).toContain('data-testid="settings-mfa-disable-open"');
    expect(markup).not.toContain('data-testid="settings-mfa-start"');
  });

  it("hides Turn off when organization policy requires 2FA", () => {
    applyLocale("en");
    const markup = render(SIGNED_IN, status({ enabled: true, required: true, canEnroll: false, recoveryCodesRemaining: 8 }));
    expect(markup).toContain("Required by policy");
    expect(markup).toContain("cannot be turned off");
    expect(markup).not.toContain('data-testid="settings-mfa-disable-open"');
  });

  it("uses PasswordInput with the preserved test ids on the setup and disable password fields", () => {
    applyLocale("en");
    const setup = renderToStaticMarkup(
      <SessionFixture value={SIGNED_IN}>
        <SettingsTwoFactorCard initialStatus={status()} initialStage="password" />
      </SessionFixture>,
    );
    expect(setup).toContain('data-testid="settings-mfa-password"');
    expect(setup).toContain('data-testid="settings-mfa-password-toggle"');
    expect(setup).toContain('type="password"');
    expect(setup).toContain('aria-label="Show password"');

    const disable = renderToStaticMarkup(
      <SessionFixture value={SIGNED_IN}>
        <SettingsTwoFactorCard initialStatus={status({ enabled: true, canEnroll: false })} initialStage="disable" />
      </SessionFixture>,
    );
    expect(disable).toContain('data-testid="settings-mfa-disable-password"');
    expect(disable).toContain('data-testid="settings-mfa-disable-password-toggle"');
  });

  it("hides the card for unenrolled code-mode users and avoids flashing opt-in copy while loading or policy-required", () => {
    applyLocale("en");
    expect(render({ ...SIGNED_IN, signInMode: undefined }, status({ signInMode: "code", enabled: false, canEnroll: false }))).toBe("");
    const loadingMarkup = render(SIGNED_IN, null);
    expect(loadingMarkup).not.toContain("optional and off by default");
    const requiredOffMarkup = render(SIGNED_IN, status({ enabled: false, required: true, canEnroll: true }));
    expect(requiredOffMarkup).not.toContain("optional and off by default");
    expect(mfaErrorCopy({ error: { code: "invalid_request" } })).toContain("Check the details");
    expect(mfaErrorCopy({ error: { code: "mfa_password_mode_only" } })).toContain("unavailable");
  });
});

describe("locally rendered QR helpers", () => {
  it("builds one crisp dark SVG path and a quiet-zone viewBox from qrModules", () => {
    const modules = ["101", "010", "101"];
    expect(qrPathFromModules(modules)).toBe("M4,4h1v1h-1zM6,4h1v1h-1zM5,5h1v1h-1zM4,6h1v1h-1zM6,6h1v1h-1z");
    expect(qrViewBoxFromModules(modules)).toBe("0 0 11 11");
    expect(qrPathFromModules(["10", "01", "00"])).toBe("");
    expect(qrPathFromModules(["1x"])).toBe("");
  });

  it("formats a manual setup key in copyable groups", () => {
    expect(formatMfaSetupKey("ABCDEF234567")).toBe("ABCD EF23 4567");
  });

  it("accepts manual-only setup responses with empty qrModules while rejecting non-string rows", () => {
    const manualOnly = parseMfaSetup({
      setupKey: "ABCDEF234567",
      formattedSetupKey: "ABCD EF23 4567",
      otpauthUri: "otpauth://totp/Nultron:long@example.test?secret=ABCDEF234567",
      issuer: "Nultron",
      accountName: "long@example.test",
      qrModules: [],
      expiresAt: "2026-12-07T00:10:00.000Z",
    });
    expect(manualOnly).not.toBeNull();
    expect(manualOnly?.setupKey).toBe("ABCDEF234567");
    expect(manualOnly?.qrModules).toEqual([]);
    expect(qrPathFromModules(manualOnly?.qrModules ?? [])).toBe("");

    expect(
      parseMfaSetup({
        setupKey: "ABCDEF234567",
        qrModules: ["101", 42],
      }),
    ).toBeNull();
  });
});

describe("action step-up authenticator decluttering", () => {
  it("offers only password when password sign-in has no enabled 2FA", () => {
    expect(stepUpMethods(true, false)).toEqual(["password"]);
    expect(stepUpMethods(true, false)).not.toContain("totp");
    expect(defaultStepUpMethod(true, false)).toBe("password");
  });

  it("offers only email code when code sign-in has no enabled 2FA", () => {
    expect(stepUpMethods(false, false)).toEqual(["emailCode"]);
    expect(stepUpMethods(false, false)).not.toContain("totp");
    expect(defaultStepUpMethod(false, false)).toBe("emailCode");
  });

  it("shows authenticator code when 2FA is enabled and restricts code mode to authenticator only", () => {
    expect(stepUpMethods(true, true)).toEqual(["password", "totp"]);
    expect(stepUpMethods(false, true)).toEqual(["totp"]);
    expect(defaultStepUpMethod(false, true)).toBe("totp");
    expect(defaultStepUpMethod(true, true)).toBe("password");
  });
});
