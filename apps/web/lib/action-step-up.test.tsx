// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultStepUpMethod, stepUpMethods, useActionStepUp } from "@/components/action-step-up";
import { SessionFixture, type SessionSnapshot } from "./session";

// The step-up probe must never reach a network in a unit test.
vi.mock("@/lib/api-client", () => ({
  apiFetch: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
}));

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

describe("useActionStepUp password visibility reset", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("reopens the prompt with the password hidden after a revealed prompt is cancelled", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // The test DOM does not implement the dialog modal machinery; the open attribute is all this test needs.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.open = true;
      // A real dialog focuses its first focusable control on showModal; the regression this pins is
      // that a key remount must not steal that focus right back.
      this.querySelector("input")?.focus();
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.open = false;
    };
    let ask: ((action: "data_reset") => Promise<unknown>) | null = null;
    function Harness() {
      const stepUp = useActionStepUp();
      ask = stepUp.ask as (action: "data_reset") => Promise<unknown>;
      return stepUp.dialog;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <SessionFixture value={PASSWORD_SESSION}>
          <Harness />
        </SessionFixture>,
      );
    });

    let first: Promise<unknown> = Promise.resolve(null);
    await act(async () => {
      first = ask!("data_reset");
    });
    const input = document.querySelector('input[name="proof"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe("password");
    // showModal focused the field, and no key remount dropped that focus afterwards.
    expect(document.activeElement).toBe(input);

    const toggle = document.querySelector('[data-testid="action-proof-password-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    expect((document.querySelector('input[name="proof"]') as HTMLInputElement).type).toBe("text");

    const cancel = [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(
      (button) => button.type === "button" && !button.hasAttribute("data-testid"),
    );
    expect(cancel).toBeDefined();
    await act(async () => {
      cancel!.click();
    });
    await act(async () => {
      await first;
    });

    await act(async () => {
      void ask!("data_reset");
    });
    const reopened = document.querySelector('input[name="proof"]') as HTMLInputElement;
    expect(reopened.type).toBe("password");
    expect(document.activeElement).toBe(reopened);
    expect(
      reopened.closest("span")?.querySelector('[data-testid="action-proof-password-toggle"]')?.getAttribute("aria-pressed"),
    ).toBe("false");
  }, 10_000);
});
