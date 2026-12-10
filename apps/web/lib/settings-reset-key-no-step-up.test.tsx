// @vitest-environment happy-dom
/**
 * Owner ruling (2026-12-10 09:31 WIB): signing out of the gateway (clearing the gateway key) is the
 * confirm click only. On a hosted target with sessions it must not open the step-up dialog, and it
 * sends no proof fields to the host.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostCapabilities } from "@agentforge/core/capabilities";
import { HostCapabilitiesFixture } from "./host-capabilities";
import { applyLocale } from "./i18n";
import { SessionFixture, type SessionSnapshot } from "./session";

const calls: Array<{ path: string; body: unknown }> = [];

vi.mock("@/lib/api-client", () => ({
  isElectron: () => false,
  apiFetch: async (path: string, init?: RequestInit) => {
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ ok: true, scope: "key", gateway: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  },
  cancelReset: async () => ({ ok: true, resetPending: false }),
}));

const HOSTED = hostCapabilities({ AGENTFORGE_SERVER: "1" });

const OWNER: SessionSnapshot = {
  status: "signed-in",
  identity: { userId: "usr_1", orgId: "org_1", tenantId: "tnt_1", expiresAt: 0, role: "owner" },
  reason: null,
  signInMode: "password",
};

describe("Settings → Sign out of the gateway", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    calls.length = 0;
  });

  it("clears the key with the confirm click only: no step-up dialog, no proof in the request", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    expect(HOSTED.sessions).toBe(true);
    applyLocale("en");
    const showModal = vi.fn();
    HTMLDialogElement.prototype.showModal = showModal;
    const { SettingsResetCard } = await import("@/components/settings-reset-card");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <SessionFixture value={OWNER}>
            <HostCapabilitiesFixture capabilities={HOSTED}>
              <SettingsResetCard />
            </HostCapabilitiesFixture>
          </SessionFixture>
        </MemoryRouter>,
      );
    });

    const click = async (testId: string) => {
      const el = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
      if (!el) throw new Error(`${testId} is not rendered`);
      await act(async () => {
        el.click();
      });
    };
    await click("settings-reset-key");
    await click("settings-reset-key-submit");

    expect(showModal).not.toHaveBeenCalled();
    expect(host.querySelector("dialog[open]")).toBeNull();
    expect(calls).toEqual([{ path: "/api/v1/settings/reset", body: { scope: "key", confirmKeyReplace: true } }]);
    await act(async () => root.unmount());
  });
});
