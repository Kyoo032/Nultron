import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultStepUpMethod, stepUpMethods, useActionStepUp } from "@/components/action-step-up";
import { SessionFixture, type SessionSnapshot } from "./session";

const PASSWORD_SESSION: SessionSnapshot = {
  status: "signed-in",
  identity: { userId: "usr_step", orgId: "org_step", tenantId: "tnt_step", expiresAt: Date.UTC(2026, 11, 7) },
  reason: null,
  signInMode: "password",
};

const CODE_SESSION: SessionSnapshot = {
  status: "signed-in",
  identity: PASSWORD_SESSION.identity,
  reason: null,
};

function StepUpHarness() {
  const stepUp = useActionStepUp();
  return stepUp.dialog;
}

function render(session: SessionSnapshot): string {
  return renderToStaticMarkup(
    <SessionFixture value={session}>
      <StepUpHarness />
    </SessionFixture>,
  );
}

describe("useActionStepUp password proof", () => {
  it("uses PasswordInput with an accessible reveal toggle in password sign-in mode", () => {
    const markup = render(PASSWORD_SESSION);
    expect(markup).toContain('name="proof"');
    expect(markup).toContain('type="password"');
    expect(markup).toContain('autoComplete="current-password"');
    expect(markup).toContain('data-testid="action-proof-password-toggle"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('aria-label="Show password"');
  });

  it("keeps the six-code text proof outside password sign-in mode", () => {
    const markup = render(CODE_SESSION);
    expect(markup).toContain('type="text"');
    expect(markup).toContain('autoComplete="one-time-code"');
    expect(markup).toContain('inputMode="numeric"');
    expect(markup).not.toContain('data-testid="action-proof-password-toggle"');
  });
});

describe("step-up method choice", () => {
  it("offers password first on password sign-in and never offers it in code sign-in", () => {
    expect(stepUpMethods(true, false)).toEqual(["password"]);
    expect(stepUpMethods(true, true)).toEqual(["password", "totp"]);
    expect(stepUpMethods(false, false)).toEqual(["emailCode"]);
    expect(stepUpMethods(false, true)).toEqual(["totp"]);
    expect(defaultStepUpMethod(true, true)).toBe("password");
    expect(defaultStepUpMethod(false, true)).toBe("totp");
    expect(defaultStepUpMethod(false, false)).toBe("emailCode");
  });
});
