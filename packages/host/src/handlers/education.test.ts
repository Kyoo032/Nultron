import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const { dataDir } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agentforge-education-handler-"));
  process.env.AGENTFORGE_DATA_DIR = dir;
  process.env.AGENTFORGE_RUNTIME = "stub";
  process.env.AGENTFORGE_SECRETS_KEY = "6c48af13e02d95b7ca6318fd4e7092a53f8a1c05d97e26b4084fa3c1e5d7290b";
  delete process.env.AGENTFORGE_SETTINGS_PATH;
  delete process.env.DATABASE_URL;
  return { dataDir: dir };
});

import type { TenantContext } from "@agentforge/core";
import { db, ensurePortalOwner, sql } from "@agentforge/db";
import "../entitlement-db";
import "../tenant-state-db";
import { saveSettings } from "../settings-store";
import { SPEND_QUOTA_EXCEEDED_CODE, resetSpendGuardState } from "../spend-guard";
import type { HostRequest } from "../types";
import { handlePostEducationExam } from "./education";

function request(body: unknown, tenant?: TenantContext): HostRequest {
  return {
    method: "POST",
    path: "/api/v1/education/exam",
    query: {},
    params: {},
    headers: {},
    body,
    workspaceId: tenant?.workspaceId,
    session: tenant
      ? {
          id: `sess-${tenant.userId}`,
          tenantId: tenant.tenantId,
          orgId: tenant.organizationId,
          userId: tenant.userId,
        }
      : undefined,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  process.env.AGENTFORGE_RUNTIME = "stub";
  delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
  delete process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD;
  resetSpendGuardState();
});

afterAll(() => {
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("education exam spend gate", () => {
  it("refuses before retrieval when the spend reservation cannot fit the cap", async () => {
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.01";
    process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD = "10";
    resetSpendGuardState();
    const result = await handlePostEducationExam(request({ topic: "rain" }));
    expect(result.type).toBe("json");
    expect(result.status).toBe(429);
    if (result.type === "json") {
      expect(result.body).toMatchObject({ error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day" } });
      expect(result.headers?.["Retry-After"]).toBeDefined();
    }
  });

  it("drafts a local quiz without calling the gateway when a desk has deferred key setup (needs_key)", async () => {
    vi.stubEnv("AGENTFORGE_RUNTIME", "ai");
    vi.stubEnv("AGENTFORGE_SERVER", "1");
    delete process.env.OPENAI_API_KEY;
    const tenant = await ensurePortalOwner(db, {
      tenantId: "tenant-edu-keyless",
      orgId: "org-edu-keyless",
      userId: "user-edu-keyless",
      role: "owner",
    });
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new Error("keyless quiz must never touch the gateway");
    }) as typeof fetch;
    try {
      saveSettings({ openaiApiKey: "" }, tenant);
      const result = await handlePostEducationExam(request({ topic: "photosynthesis" }, tenant));
      expect(result.type).toBe("json");
      expect(result.status).toBe(200);
      expect(fetches).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails closed with 403 gateway_blocked when a hosted desk has an unverified or invalid key", async () => {
    vi.stubEnv("AGENTFORGE_RUNTIME", "ai");
    vi.stubEnv("AGENTFORGE_SERVER", "1");
    const tenant = await ensurePortalOwner(db, {
      tenantId: "tenant-edu-unverified",
      orgId: "org-edu-unverified",
      userId: "user-edu-unverified",
      role: "owner",
    });
    saveSettings({ openaiApiKey: "sk-unverified-hosted-key-0001" }, tenant);
    const result = await handlePostEducationExam(request({ topic: "photosynthesis" }, tenant));
    expect(result.type).toBe("json");
    expect(result.status).toBe(403);
    if (result.type === "json") {
      expect(result.body).toMatchObject({ error: "gateway_blocked" });
    }
  });
});
