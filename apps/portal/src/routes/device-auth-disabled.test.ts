import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgent, startTestPortal, type PortalHarness } from "../testing/server";

let portal: PortalHarness;

beforeAll(async () => {
  portal = await startTestPortal({ config: { production: true } });
}, 180_000);

afterAll(async () => {
  await portal?.close();
});

describe("the retired device-code surface in production", () => {
  const https = { "x-forwarded-proto": "https" };

  it("answers 404 for device-code creation", async () => {
    const reply = await createAgent(portal.origin).postJson(
      "/auth/device/code",
      { install_id: "install-production-check", tenant_hint: "tenant" },
      { headers: https },
    );

    expect(reply.status).toBe(404);
  });

  it("answers 404 for device polling and every approval route", async () => {
    const agent = createAgent(portal.origin, { headers: https });

    for (const path of ["/auth/device/token", "/auth/device/approve"]) {
      const reply = await agent.postJson(path, {});
      expect(reply.status, path).toBe(404);
    }
    for (const path of ["/activate", "/activate/email", "/activate/verify"]) {
      const reply = await agent.postJson(path, {});
      expect(reply.status, path).toBe(404);
    }
    expect((await agent.get("/activate")).status).toBe(404);
  });
});
