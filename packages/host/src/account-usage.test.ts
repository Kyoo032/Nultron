import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_TENANT_ID, type TenantContext } from "@agentforge/core";
import { withAssignedGatewayEndpoint } from "./gateway-endpoint-scope";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-account-usage-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_SECRETS_KEY = "a".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;
delete process.env.AGENTFORGE_RUNTIME;

const {
  cachedPricingCatalog,
  clearPricingCache,
  clearThisKeyCache,
  loadAccountUsage,
  loadPricingCatalog,
  loadRangeUsage,
  quotaUsedPercent,
} = await import("./account-usage");

const tenant: TenantContext = {
  tenantId: LOCAL_TENANT_ID,
  organizationId: "org-acct",
  workspaceId: "ws-acct",
  userId: "user-acct",
  role: "owner",
};

describe("account-usage (SEC-07 key name strip & PRD-3 cold-cache pricing)", () => {
  beforeEach(() => {
    clearThisKeyCache();
    clearPricingCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearThisKeyCache();
    clearPricingCache();
  });

  afterAll(async () => {
    const { sql } = await import("@agentforge/db");
    sql.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("strips thisKey.data.name before returning on both loadAccountUsage and loadRangeUsage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/api/usage/token/")) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                name: "tester02-internal-token-name",
                total_granted: 1_000_000,
                total_used: 250_000,
                total_available: 750_000,
                unlimited_quota: false,
                expires_at: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/pricing")) {
          return new Response(
            JSON.stringify({
              data: [{ model_name: "gpt-5.6-sol", quota_type: 0, model_ratio: 1, completion_ratio: 2 }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const settings = { openaiApiKey: "sk-sec07-test-key-0123456789abcdef" };
    const account = await loadAccountUsage(settings, tenant);
    expect(account.thisKey.status).toBe("ok");
    if (account.thisKey.status === "ok") {
      expect("name" in account.thisKey.data).toBe(false);
      // DFIND-230: 0.5 used of 2.0 is reported as 25%, and no USD figure leaves the host.
      expect(account.thisKey.data).toEqual({ usedPercent: 25, unlimited: false });
      expect(JSON.stringify(account)).not.toMatch(/usedUsd|remainingUsd|"usd"|"display"/);
    }

    const range = await loadRangeUsage(settings, tenant, "day");
    expect(range.thisKey.status).toBe("ok");
    if (range.thisKey.status === "ok") {
      expect("name" in range.thisKey.data).toBe(false);
    }
  });

  it("refreshes pricing catalog on cold cache and coalesces concurrent callers", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        if (String(input).endsWith("/api/pricing")) {
          calls += 1;
          return new Response(
            JSON.stringify({
              data: [{ model_name: "suno_music", quota_type: 1, model_price: 0.08 }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const baseUrl = "https://api.tokotokenai.com/v1";
    expect(cachedPricingCatalog(baseUrl)).toBeNull();

    const [a, b] = await Promise.all([loadPricingCatalog(baseUrl), loadPricingCatalog(baseUrl)]);
    expect(calls).toBe(1);
    expect(a?.models[0]?.modelName).toBe("suno_music");
    expect(b).toBe(a);
    expect(cachedPricingCatalog(baseUrl)).toBe(a);
  });


  it("sends only the portal-issued key to an assigned endpoint, never the company key in settings", async () => {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url, authorization: headers.Authorization ?? null });
        if (url.endsWith("/api/usage/token/")) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                total_granted: 2_000_000,
                total_used: 500_000,
                total_available: 1_500_000,
                unlimited_quota: false,
                expires_at: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/pricing")) {
          return new Response(
            JSON.stringify({ data: [{ model_name: "gpt-test", quota_type: 0, model_ratio: 1 }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const endpoint = "https://assigned-gateway.example/v1";
    const usage = await withAssignedGatewayEndpoint(
      endpoint,
      () => loadAccountUsage({ openaiApiKey: "sk-company-key-must-never-cross" }, tenant),
      "sk-issued-for-assigned-endpoint",
    );

    expect(usage.thisKey.status).toBe("ok");
    const usageCalls = calls.filter((call) => call.url.endsWith("/api/usage/token/"));
    expect(usageCalls).toEqual([
      {
        url: "https://assigned-gateway.example/api/usage/token/",
        authorization: "Bearer sk-issued-for-assigned-endpoint",
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain("sk-company-key-must-never-cross");
    expect(calls.every((call) => call.url.startsWith("https://assigned-gateway.example/"))).toBe(true);
  });

  it("uses the portal-issued key on an assigned endpoint even when settings has no OpenAI key", async () => {
    const authorizations: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (String(input).endsWith("/api/usage/token/")) {
          authorizations.push(headers.Authorization ?? null);
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                total_granted: 2_000_000,
                total_used: 0,
                total_available: 2_000_000,
                unlimited_quota: false,
                expires_at: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (String(input).endsWith("/api/pricing")) {
          return new Response(
            JSON.stringify({ data: [{ model_name: "gpt-test", quota_type: 0, model_ratio: 1 }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const usage = await withAssignedGatewayEndpoint(
      "https://assigned-gateway.example/v1",
      () => loadAccountUsage({}, tenant),
      "sk-issued-without-settings-key",
    );

    expect(usage.thisKey.status).toBe("ok");
    expect(authorizations).toEqual(["Bearer sk-issued-without-settings-key"]);
  });
  it("keeps distinct gateway catalogs warm across alternating A -> B -> A loads without eviction", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        fetchedUrls.push(url);
        const model = url.includes("gateway-a.example") ? "model-a" : "model-b";
        return new Response(
          JSON.stringify({ data: [{ model_name: model, quota_type: 0, model_ratio: 1 }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const a = "https://gateway-a.example/v1";
    const b = "https://gateway-b.example/v1";
    const catA1 = await loadPricingCatalog(a, { allowStub: true });
    const catB1 = await loadPricingCatalog(b, { allowStub: true });
    const catA2 = await loadPricingCatalog(`${a}/`, { allowStub: true });

    expect(catA1?.models[0]?.modelName).toBe("model-a");
    expect(catB1?.models[0]?.modelName).toBe("model-b");
    expect(catA2).toBe(catA1);
    expect(fetchedUrls).toHaveLength(2);
    expect(cachedPricingCatalog(a)).toBe(catA1);
    expect(cachedPricingCatalog(b)).toBe(catB1);
  });
});

describe("quotaUsedPercent", () => {
  it("reports a percentage for a real allowance, including zero used of a positive quota", () => {
    expect(quotaUsedPercent(0, 2, false)).toBe(0);
    expect(quotaUsedPercent(0.5, 1.5, false)).toBe(25);
  });

  it("withholds the percentage when the capacity is zero, so no empty meter is drawn", () => {
    // A gateway reporting 0 used and 0 available is not "0% used" — there is no percentage.
    expect(quotaUsedPercent(0, 0, false)).toBeNull();
  });

  it("withholds it for an unlimited quota or a missing remaining figure", () => {
    expect(quotaUsedPercent(1, 5, true)).toBeNull();
    expect(quotaUsedPercent(1, null, false)).toBeNull();
  });
});
