import { rmSync } from "node:fs";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAuditWriter,
  type AgentRuntime,
  type AuditEventInput,
  type PricingCatalog,
  type TenantContext,
} from "@agentforge/core";
import { ensureSchema } from "@agentforge/db/ensure-schema";
import { createUsageStore, setUsageStoreForTests, type UsageStore } from "./tenant-usage";
import { withAssignedGatewayEndpoint } from "./gateway-endpoint-scope";
import { gatewaySpendKey } from "./spend-identity";
import {
  COST_CONFIRMATION_REQUIRED_CODE,
  DEFAULT_GEN_MEDIA_BURST,
  DEFAULT_GEN_TEXT_BURST,
  FALLBACK_UNPRICED_RESERVE_MICROS,
  SPEND_QUOTA_EXCEEDED_CODE,
  SpendGuardError,
  admitGenerativeSpend,
  admitInternalGenerativeCall,
  checkGenerativeRateLimit,
  checkSpendSpike,
  enforceGenerativeRouteGuard,
  estimateStudioJobCostUsd,
  findCheaperMediaAlternative,
  inFlightSpendMicros,
  requireHighCostConfirmation,
  resetSpendGuardState,
  withGenerativeGuardScope,
} from "./spend-guard";

const { runDataDir, runtimeHook } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agentforge-spend-guard-runs-"));
  process.env.AGENTFORGE_DATA_DIR = dir;
  process.env.AGENTFORGE_RUNTIME = "stub";
  process.env.AGENTFORGE_SECRETS_KEY = "c".repeat(64);
  delete process.env.AGENTFORGE_SETTINGS_PATH;
  delete process.env.DATABASE_URL;
  return {
    runDataDir: dir,
    runtimeHook: { current: null as (() => AgentRuntime) | null },
  };
});

vi.mock("@agentforge/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agentforge/core")>();
  return {
    ...actual,
    createRuntime: (...args: Parameters<typeof actual.createRuntime>) =>
      runtimeHook.current ? runtimeHook.current() : actual.createRuntime(...args),
  };
});

const tenant: TenantContext = {
  tenantId: "tenant-sec05",
  organizationId: "org-sec05",
  workspaceId: "ws-sec05",
  userId: "user-sec05",
  role: "owner",
};

const PROD_ENV = { NODE_ENV: "production" } as const;
const SERVER_ENV = { AGENTFORGE_SERVER: "1" } as const;
const STUB_ENV = { AGENTFORGE_SERVER: "1", AGENTFORGE_RUNTIME: "stub" } as const;

describe("spend-guard (SEC-05)", () => {
  let db: Database.Database;
  let store: UsageStore;
  let auditEvents: AuditEventInput[];

  beforeEach(() => {
    resetSpendGuardState();
    db = new Database(":memory:");
    ensureSchema(db);
    store = createUsageStore(db);
    setUsageStoreForTests(store);
    auditEvents = [];
    installAuditWriter((event) => {
      auditEvents.push(event);
    });
  });

  afterEach(() => {
    installAuditWriter(null);
    setUsageStoreForTests(null);
    db.close();
    resetSpendGuardState();
  });

  describe("(a) generative RPM limiter", () => {
    it("enforces tighter text (burst 10) and media (burst 4) buckets in BOTH serverMode and NODE_ENV=production", () => {
      for (const env of [SERVER_ENV, PROD_ENV]) {
        resetSpendGuardState();
        for (let i = 0; i < DEFAULT_GEN_MEDIA_BURST; i += 1) {
          const ok = checkGenerativeRateLimit(tenant, "media", { env, nowMs: 1_000 });
          expect(ok.allowed).toBe(true);
          expect(ok.headers["RateLimit-Limit"]).toBe(String(DEFAULT_GEN_MEDIA_BURST));
          expect(ok.headers["RateLimit-Remaining"]).toBe(String(DEFAULT_GEN_MEDIA_BURST - 1 - i));
          expect(Number(ok.headers["RateLimit-Reset"])).toBeGreaterThanOrEqual(1);
          expect(ok.headers["Retry-After"]).toBeUndefined();
        }
        const denied = checkGenerativeRateLimit(tenant, "media", { env, nowMs: 1_000 });
        expect(denied.allowed).toBe(false);
        if (!denied.allowed) {
          expect(denied.error).toBeInstanceOf(SpendGuardError);
          expect(denied.error.status).toBe(429);
          expect(denied.error.code).toBe("rate_limited");
        }
        expect(denied.headers["RateLimit-Limit"]).toBe(String(DEFAULT_GEN_MEDIA_BURST));
        expect(denied.headers["RateLimit-Remaining"]).toBe("0");
        expect(Number(denied.headers["Retry-After"])).toBeGreaterThanOrEqual(1);

        // Text bucket is independent of media bucket.
        for (let i = 0; i < DEFAULT_GEN_TEXT_BURST; i += 1) {
          expect(checkGenerativeRateLimit(tenant, "text", { env, nowMs: 1_000 }).allowed).toBe(true);
        }
        expect(checkGenerativeRateLimit(tenant, "text", { env, nowMs: 1_000 }).allowed).toBe(false);
      }

      expect(auditEvents.filter((e) => e.event === "limit.hit" && e.rule === "generative_media_rpm")).toHaveLength(2);
      expect(auditEvents.filter((e) => e.event === "limit.hit" && e.rule === "generative_text_rpm")).toHaveLength(2);
    });

    it("records actorKind='api_key' for apikey-* service tenants and 'user' for human users on limit.hit events", () => {
      const apiKeyTenant: TenantContext = { ...tenant, userId: "apikey-key_abc123" };
      const nonPrefixTenant: TenantContext = { ...tenant, userId: "apikey:legacy-not-valid" };
      const rpmEnv = { AGENTFORGE_GENERATIVE_RATE_LIMIT: "on", AGENTFORGE_GEN_TEXT_RPM: "1", AGENTFORGE_GEN_TEXT_BURST: "1" };

      // 1. Generative RPM denial for API-key actor.
      expect(checkGenerativeRateLimit(apiKeyTenant, "text", { env: rpmEnv, nowMs: 1_000, keyId: "k1" }).allowed).toBe(true);
      expect(checkGenerativeRateLimit(apiKeyTenant, "text", { env: rpmEnv, nowMs: 1_000, keyId: "k1" }).allowed).toBe(false);

      // 2. Spend quota denial for API-key actor.
      const spendDenied = admitGenerativeSpend(apiKeyTenant, {
        env: { AGENTFORGE_DAILY_SPEND_CAP_USD: "0.01" },
        nowMs: Date.UTC(2026, 10, 30, 12, 0, 0),
        estimatedUsd: 0.5,
      });
      expect(spendDenied.allowed).toBe(false);

      // 3. High-cost confirmation denial for API-key actor.
      const costDenied = requireHighCostConfirmation({
        tenant: apiKeyTenant,
        model: "veo_3_1",
        estimatedUsd: 2,
        body: { prompt: "hi" },
        env: {},
      });
      expect(costDenied.confirmed).toBe(false);

      const apiEvents = auditEvents.filter((e) => e.actorId === "apikey-key_abc123" && e.event === "limit.hit");
      expect(apiEvents.map((e) => e.rule)).toEqual([
        "generative_text_rpm",
        "daily_spend_quota",
        "high_cost_confirmation",
      ]);
      expect(apiEvents.every((e) => e.actorKind === "api_key")).toBe(true);

      // Non-`apikey-` user IDs remain classified as "user".
      admitGenerativeSpend(nonPrefixTenant, {
        env: { AGENTFORGE_DAILY_SPEND_CAP_USD: "0.01" },
        nowMs: Date.UTC(2026, 10, 30, 12, 0, 0),
        estimatedUsd: 0.5,
      });
      const nonPrefixEvent = auditEvents.find((e) => e.actorId === "apikey:legacy-not-valid");
      expect(nonPrefixEvent?.actorKind).toBe("user");
    });

    it("skips in stub/dev unless explicitly opted in", () => {
      for (let i = 0; i < 20; i += 1) {
        const res = checkGenerativeRateLimit(tenant, "media", { env: STUB_ENV, nowMs: 0 });
        expect(res.allowed).toBe(true);
        expect(res.headers).toEqual({});
      }
      // Opt-in via env works even when stub runtime is set.
      const optInEnv = { ...STUB_ENV, AGENTFORGE_GEN_MEDIA_RPM: "2", AGENTFORGE_GEN_MEDIA_BURST: "2" };
      expect(checkGenerativeRateLimit(tenant, "media", { env: optInEnv, nowMs: 0 }).allowed).toBe(true);
      expect(checkGenerativeRateLimit(tenant, "media", { env: optInEnv, nowMs: 0 }).allowed).toBe(true);
      expect(checkGenerativeRateLimit(tenant, "media", { env: optInEnv, nowMs: 0 }).allowed).toBe(false);
    });
  });

  describe("(b) daily and monthly spend quota circuit breaker", () => {
    const nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);

    it("tracks in-flight reservations so concurrent bursts cannot slip past the daily cap", () => {
      const env = { AGENTFORGE_DAILY_SPEND_CAP_USD: "1.00", AGENTFORGE_MONTHLY_SPEND_CAP_USD: "10.00" };
      const a = admitGenerativeSpend(tenant, { env, nowMs, estimatedUsd: 0.6 });
      expect(a.allowed).toBe(true);
      expect(inFlightSpendMicros(tenant)).toBe(600_000);

      // Concurrent request pushing in-flight total to $1.20 > $1.00 must be blocked!
      const b = admitGenerativeSpend(tenant, { env, nowMs, estimatedUsd: 0.6 });
      expect(b.allowed).toBe(false);
      if (!b.allowed) {
        expect(b.period).toBe("day");
        expect(b.retryAfterSeconds).toBe(12 * 3600);
        expect(b.error.status).toBe(429);
        expect(b.error.code).toBe(SPEND_QUOTA_EXCEEDED_CODE);
        expect(b.error.payload).toMatchObject({
          error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day", retryAfterSeconds: 12 * 3600 },
        });
        expect(b.headers["Retry-After"]).toBe(String(12 * 3600));
        // DFIND-230: the customer is told which window is full, never a dollar cap.
        const told = JSON.stringify(b.error.payload);
        expect(told).toContain("daily usage limit");
        expect(told).not.toMatch(/\$|\bUSD\b|1\.00/);
      }
      expect(auditEvents.some((e) => e.event === "limit.hit" && e.rule === "daily_spend_quota")).toBe(true);

      // Releasing the first reservation frees capacity (idempotent release).
      if (a.allowed) {
        a.release();
        a.release();
      }
      expect(inFlightSpendMicros(tenant)).toBe(0);
      const c = admitGenerativeSpend(tenant, { env, nowMs, estimatedUsd: 0.6 });
      expect(c.allowed).toBe(true);
      if (c.allowed) {
        c.release();
      }
    });

    it("applies $0.05 conservative fallback reserve to unpriced models so they cannot bypass the breaker", () => {
      const env = { AGENTFORGE_DAILY_SPEND_CAP_USD: "0.10", AGENTFORGE_MONTHLY_SPEND_CAP_USD: "0" };
      // Two unpriced calls already recorded in the ledger today (= $0.10 conservative reserve).
      const totalsFor = () => ({
        costUsdMicros: 0,
        pricedCount: 0,
        unpricedCount: 2,
        unpricedByReason: { model_not_in_catalog: 2 as const },
      });
      const denied = admitGenerativeSpend(tenant, { env, nowMs, estimatedUsd: null, totalsFor });
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) {
        expect(denied.period).toBe("day");
      }

      // Fresh ledger: an unpriced call reserves FALLBACK_UNPRICED_RESERVE_MICROS ($0.05).
      const ok = admitGenerativeSpend(tenant, {
        env,
        nowMs,
        estimatedUsd: null,
        totalsFor: () => ({ costUsdMicros: 0, pricedCount: 0, unpricedCount: 0, unpricedByReason: {} }),
      });
      expect(ok.allowed).toBe(true);
      if (ok.allowed) {
        expect(ok.reservedMicros).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
        ok.release();
      }
    });

    it("enforces the monthly cap independently of the daily cap and allows disabling with 0", () => {
      const env = { AGENTFORGE_DAILY_SPEND_CAP_USD: "50", AGENTFORGE_MONTHLY_SPEND_CAP_USD: "100" };
      const dayStart = Date.UTC(2026, 10, 30, 0, 0, 0);
      const totalsFor = (_t: TenantContext, query: { from?: number }) => {
        if (query.from === dayStart) {
          return { costUsdMicros: 1_000_000, pricedCount: 1, unpricedCount: 0, unpricedByReason: {} };
        }
        return { costUsdMicros: 100_000_000, pricedCount: 50, unpricedCount: 0, unpricedByReason: {} };
      };
      const denied = admitGenerativeSpend(tenant, { env, nowMs, estimatedUsd: 0.5, totalsFor });
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) {
        expect(denied.period).toBe("month");
        expect(denied.error.payload).toMatchObject({ error: { period: "month" } });
      }
      expect(auditEvents.some((e) => e.event === "limit.hit" && e.rule === "monthly_spend_quota")).toBe(true);

      // Explicitly disabling both caps with 0 admits cleanly.
      const disabled = admitGenerativeSpend(tenant, {
        env: { AGENTFORGE_DAILY_SPEND_CAP_USD: "0", AGENTFORGE_MONTHLY_SPEND_CAP_USD: "0" },
        nowMs,
        estimatedUsd: 500,
        totalsFor,
      });
      expect(disabled.allowed).toBe(true);
    });

    it("sums in-flight reservations across concurrent API-key and browser actors", () => {
      const env = { AGENTFORGE_DAILY_SPEND_CAP_USD: "1.00", AGENTFORGE_MONTHLY_SPEND_CAP_USD: "250" };
      const emptyTotals = () => ({ costUsdMicros: 0, pricedCount: 0, unpricedCount: 0, unpricedByReason: {} });

      // API key call reserves $0.60 against the desk's $1.00 cap.
      const apiCall = admitGenerativeSpend({ ...tenant, userId: "apikey-fixture-1" }, {
        env,
        nowMs,
        estimatedUsd: 0.6,
        totalsFor: emptyTotals,
      });
      expect(apiCall.allowed).toBe(true);
      expect(inFlightSpendMicros(tenant)).toBe(600_000);

      // Concurrent browser call (no keyId) for $0.50 must see the API key's $0.60 and hit the $1.00 desk cap.
      const browserCall = admitGenerativeSpend(tenant, {
        env,
        nowMs,
        estimatedUsd: 0.5,
        totalsFor: emptyTotals,
      });
      expect(browserCall.allowed).toBe(false);
      if (!browserCall.allowed) {
        expect(browserCall.period).toBe("day");
      }

      // A second API key on the same desk must also sum against the same desk-wide in-flight total.
      const otherKeyCall = admitGenerativeSpend({ ...tenant, userId: "apikey-fixture-2" }, {
        env,
        nowMs,
        estimatedUsd: 0.5,
        totalsFor: emptyTotals,
      });
      expect(otherKeyCall.allowed).toBe(false);

      // Once the first call finishes, the browser call is admitted cleanly.
      if (apiCall.allowed) {
        apiCall.release();
      }
      expect(inFlightSpendMicros(tenant)).toBe(0);
      const retry = admitGenerativeSpend(tenant, {
        env,
        nowMs,
        estimatedUsd: 0.5,
        totalsFor: emptyTotals,
      });
      expect(retry.allowed).toBe(true);
      if (retry.allowed) {
        expect(inFlightSpendMicros(tenant)).toBe(500_000);
        retry.release();
      }
      expect(inFlightSpendMicros(tenant)).toBe(0);
    });

    it("applies each key, desk and org cap to its own settled and in-flight spend", () => {
      const now = Date.now();
      const otherDesk = { ...tenant, workspaceId: "desk-other" };
      const endpoint = "https://gateway.example.test/v1";
      const withKey = <T>(key: string, fn: () => T) => withAssignedGatewayEndpoint(endpoint, fn, key);
      const keyA = "gateway-fixture-a";
      const keyB = "gateway-fixture-b";
      const env = {
        AGENTFORGE_DAILY_SPEND_CAP_USD: "2",
        AGENTFORGE_DESK_DAILY_SPEND_CAP_USD: "1",
        AGENTFORGE_KEY_MONTHLY_SPEND_CAP_USD: "0.75",
      };
      const options = { env, nowMs: now + 100, estimatedUsd: 0.5 };
      db.pragma("foreign_keys = OFF");
      withKey(keyA, () => store.record(tenant, {
        mode: "chat", model: "fixture", unit: "tokens", quantity: 1,
        inputTokens: 1, outputTokens: 0, costUsdMicros: 300_000,
      }, null, gatewaySpendKey(tenant)));
      const underOtherDeskKey = withKey(keyA, () => admitGenerativeSpend(otherDesk, options));
      expect(underOtherDeskKey).toMatchObject({ allowed: false, period: "month" });
      const reserved = withKey(keyB, () => admitGenerativeSpend(tenant, options));
      expect(reserved.allowed).toBe(true);
      const deskDenied = withKey("gateway-fixture-c", () => admitGenerativeSpend(tenant, options));
      expect(deskDenied).toMatchObject({ allowed: false, period: "day" });
      const keyDenied = withKey(keyB, () => admitGenerativeSpend(otherDesk, options));
      expect(keyDenied).toMatchObject({ allowed: false, period: "month" });
      const orgDenied = withKey("gateway-fixture-c", () => admitGenerativeSpend(otherDesk, {
        ...options, env: { ...env, AGENTFORGE_DAILY_SPEND_CAP_USD: "1.25" },
      }));
      expect(orgDenied).toMatchObject({ allowed: false, period: "day" });
      if (reserved.allowed) reserved.release();
      const released = withKey(keyB, () => admitGenerativeSpend(otherDesk, options));
      expect(released.allowed).toBe(true);
      if (released.allowed) released.release();
      expect(auditEvents.map(({ rule }) => rule)).toEqual([
        "key_monthly_spend_quota", "desk_daily_spend_quota", "key_monthly_spend_quota", "daily_spend_quota",
      ]);
    });
  });

  describe("(c) spend-spike alert", () => {
    const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
    const MS_HOUR = 3_600_000;

    function totalsFromHours(lastHourUsd: number, priorHoursUsd: readonly number[]) {
      return (_t: TenantContext, query: { from?: number; to?: number }) => {
        if (query.from === T0 - MS_HOUR + 1) {
          return {
            costUsdMicros: Math.round(lastHourUsd * 1_000_000),
            pricedCount: lastHourUsd > 0 ? 1 : 0,
            unpricedCount: 0,
            unpricedByReason: {},
          };
        }
        for (let hour = 1; hour <= 24; hour += 1) {
          if (query.from === T0 - (hour + 1) * MS_HOUR + 1) {
            const usd = priorHoursUsd[hour - 1] ?? 0;
            return {
              costUsdMicros: Math.round(usd * 1_000_000),
              pricedCount: usd > 0 ? 1 : 0,
              unpricedCount: 0,
              unpricedByReason: {},
            };
          }
        }
        return { costUsdMicros: 0, pricedCount: 0, unpricedCount: 0, unpricedByReason: {} };
      };
    }

    it("ignores tiny spend below the $1.00 floor so $0.01 -> $0.05 never spams alerts", async () => {
      const sendNotice = vi.fn(async () => true);
      const res = await checkSpendSpike(tenant, {
        nowMs: T0,
        minFloorUsd: 1,
        totalsFor: totalsFromHours(0.05, Array(24).fill(0.01)),
        sendNotice,
      });
      expect(res.alerted).toBe(false);
      expect(res.reason).toBe("below_floor");
      expect(sendNotice).not.toHaveBeenCalled();
      expect(auditEvents).toHaveLength(0);
    });

    it("alerts once per desk per 24h when the current rate is over 3x the past 24-hour median", async () => {
      const sendNotice = vi.fn(async () => true);
      const totalsFor = totalsFromHours(3.5, [...Array(12).fill(0.5), ...Array(12).fill(1.5)]);
      const first = await checkSpendSpike(tenant, {
        nowMs: T0,
        totalsFor,
        sendNotice,
      });
      expect(first).toEqual({ alerted: true, reason: "spike", lastHourUsd: 3.5, median24hUsd: 1 });
      expect(sendNotice).toHaveBeenCalledTimes(1);
      expect(sendNotice).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: tenant.workspaceId, kind: "spend_spike" }),
      );
      expect(auditEvents).toContainEqual(
        expect.objectContaining({
          tenantId: tenant.tenantId,
          orgId: tenant.organizationId,
          event: "limit.hit",
          rule: "spend_spike",
        }),
      );

      // Deduped within 24h.
      const second = await checkSpendSpike(tenant, {
        nowMs: T0 + 3600_000,
        totalsFor,
        sendNotice,
      });
      expect(second.alerted).toBe(false);
      expect(second.reason).toBe("deduped");
      expect(sendNotice).toHaveBeenCalledTimes(1);
    });

    it("does not alert at exactly 3x the 24-hour median", async () => {
      const sendNotice = vi.fn(async () => true);
      const res = await checkSpendSpike(tenant, {
        nowMs: T0,
        totalsFor: totalsFromHours(3, Array(24).fill(1)),
        sendNotice,
      });
      expect(res.alerted).toBe(false);
      expect(res.reason).toBe("within_baseline");
      expect(sendNotice).not.toHaveBeenCalled();
    });
  });

  describe("(d) >$1 high-cost human confirmation gate", () => {
    it("returns 409 cost_confirmation_required with cheaperAlternative when estimatedUsd > $1 and unconfirmed", () => {
      const estimatedUsd = estimateStudioJobCostUsd({ kind: "video", model: "veo_3_1", seconds: 5, resolution: "720p" });
      expect(estimatedUsd).toBe(2);
      if (estimatedUsd === null) {
        throw new Error("expected estimatedUsd");
      }

      const cheaper = findCheaperMediaAlternative(
        { kind: "video", model: "veo_3_1", seconds: 5, resolution: "720p" },
        estimatedUsd,
        [{ id: "veo_3_1" }, { id: "seedance-2.0-fast" }, { id: "veo-3.1-lite" }],
      );
      expect(cheaper).toEqual({ model: "veo-3.1-lite", estimatedUsd: 0.25 });

      const denied = requireHighCostConfirmation({
        tenant,
        model: "veo_3_1",
        estimatedUsd,
        body: { prompt: "ocean waves", model: "veo_3_1", seconds: 5 },
        cheaperAlternative: cheaper,
        env: {},
      });
      expect(denied.confirmed).toBe(false);
      if (!denied.confirmed) {
        expect(denied.error.status).toBe(409);
        expect(denied.error.code).toBe(COST_CONFIRMATION_REQUIRED_CODE);
        expect(denied.error.payload).toEqual({
          error: {
            code: COST_CONFIRMATION_REQUIRED_CODE,
            message: expect.stringContaining("confirmCost: true"),
            estimatedUsd: 2,
            thresholdUsd: 1,
            model: "veo_3_1",
            cheaperAlternative: { model: "veo-3.1-lite", estimatedUsd: 0.25 },
          },
        });
      }
      expect(auditEvents.some((e) => e.event === "limit.hit" && e.rule === "high_cost_confirmation")).toBe(true);

      // Resending with confirmCost: true proceeds cleanly.
      const allowed = requireHighCostConfirmation({
        tenant,
        model: "veo_3_1",
        estimatedUsd,
        body: { prompt: "ocean waves", model: "veo_3_1", seconds: 5, confirmCost: true },
        cheaperAlternative: cheaper,
        env: {},
      });
      expect(allowed.confirmed).toBe(true);
    });

    it("skips confirmation in stub runtime by default and allows jobs at or below $1.00", () => {
      const stub = requireHighCostConfirmation({
        tenant,
        model: "veo_3_1",
        estimatedUsd: 5.0,
        body: { prompt: "hi" },
        env: { AGENTFORGE_RUNTIME: "stub" },
      });
      expect(stub.confirmed).toBe(true);

      const cheap = requireHighCostConfirmation({
        tenant,
        model: "seedance-2.0-fast",
        estimatedUsd: 0.6,
        body: { prompt: "hi" },
        env: {},
      });
      expect(cheap.confirmed).toBe(true);
    });

    it("prices music tracks from gatewayFlatPrice for high-cost estimation", () => {
      const catalog: PricingCatalog = {
        models: [{ modelName: "suno_music", quotaType: 1, modelRatio: 0, completionRatio: 0, modelPrice: 1.5 }],
        groupRatio: {},
      };
      expect(estimateStudioJobCostUsd({ kind: "music", model: "suno_music", catalog })).toBe(1.5);
    });
  });

  describe("(e) unified enforceGenerativeRouteGuard & nested scope deduplication", () => {
    it("combines RPM headers, high-cost gate, and spend quota in one reusable guard", () => {
      const env = {
        NODE_ENV: "production",
        AGENTFORGE_GEN_MEDIA_RPM: "10",
        AGENTFORGE_GEN_MEDIA_BURST: "4",
        AGENTFORGE_DAILY_SPEND_CAP_USD: "25",
      };
      const blocked = enforceGenerativeRouteGuard(
        { method: "POST", path: "/api/v1/videos", body: { prompt: "storm" }, headers: {} },
        tenant,
        {
          env,
          nowMs: 1_000,
          highCost: { model: "veo_3_1", estimatedUsd: 2.0, cheaperAlternative: { model: "veo-3.1-lite", estimatedUsd: 0.25 } },
        },
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.response.status).toBe(409);
        expect(blocked.response.headers?.["RateLimit-Limit"]).toBe("4");
        expect(blocked.response.headers?.["RateLimit-Remaining"]).toBe("3");
      }

      const admitted = enforceGenerativeRouteGuard(
        { method: "POST", path: "/api/v1/videos", body: { prompt: "storm", confirmCost: true }, headers: {} },
        tenant,
        {
          env,
          nowMs: 1_000,
          highCost: { model: "veo_3_1", estimatedUsd: 2.0, cheaperAlternative: null },
        },
      );
      expect(admitted.ok).toBe(true);
      if (admitted.ok) {
        expect(admitted.headers["RateLimit-Remaining"]).toBe("2");
        expect(inFlightSpendMicros(tenant)).toBe(2_000_000);
        // Inner calls inside the route scope must NOT double-burn RPM tokens or double-reserve outer credit.
        withGenerativeGuardScope(
          tenant,
          admitted.bucket,
          () => {
            const innerRelease = admitInternalGenerativeCall(tenant, { env, nowMs: 1_000 });
            expect(inFlightSpendMicros(tenant)).toBe(2_000_000);
            innerRelease();
          },
          { reservedMicros: admitted.reservedMicros },
        );
        admitted.release();
        expect(inFlightSpendMicros(tenant)).toBe(0);
      }
    });

    it("lets the first child claim outer route credit without double-reserving while still charging concurrent siblings", () => {
      const tightEnv = {
        NODE_ENV: "production",
        AGENTFORGE_DAILY_SPEND_CAP_USD: "0.08",
        AGENTFORGE_MONTHLY_SPEND_CAP_USD: "10",
      };
      const nowMs = Date.UTC(2026, 11, 3, 10, 0, 0);
      const outer = enforceGenerativeRouteGuard(
        { method: "POST", path: "/api/v1/documents/regenerate", body: {}, headers: {} },
        tenant,
        { env: tightEnv, nowMs },
      );
      expect(outer.ok).toBe(true);
      if (outer.ok) {
        expect(outer.reservedMicros).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
        expect(inFlightSpendMicros(tenant)).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
        withGenerativeGuardScope(
          tenant,
          outer.bucket,
          () => {
            // First child claims outer's $0.05 credit instead of double-reserving $0.10 > $0.08.
            const first = admitInternalGenerativeCall(tenant, { env: tightEnv, nowMs });
            expect(inFlightSpendMicros(tenant)).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
            // A concurrent second child has no outer credit left and exceeds the $0.08 cap.
            expect(() => admitInternalGenerativeCall(tenant, { env: tightEnv, nowMs })).toThrow(SpendGuardError);
            first();
            // After the first child releases, a sequential child can reuse outer credit cleanly.
            const second = admitInternalGenerativeCall(tenant, { env: tightEnv, nowMs });
            expect(inFlightSpendMicros(tenant)).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
            second();
          },
          { reservedMicros: outer.reservedMicros },
        );
        outer.release();
        expect(inFlightSpendMicros(tenant)).toBe(0);
      }
    });
  });

  describe("(f) runs.ts startModalityRun guard scope & early-setup leak freedom", () => {
    let liveTenant: TenantContext;
    let threadId = "";
    let startModalityRun: typeof import("./runs").startModalityRun;

    beforeAll(async () => {
      const { getTenant, agentService } = await import("./tenant");
      const { createThread } = await import("./threads");
      ({ startModalityRun } = await import("./runs"));
      liveTenant = await getTenant();
      const { agent: chatAgent } = await agentService.ensureDefaultChat(liveTenant);
      const thread = await createThread(liveTenant, chatAgent.id, "SEC-05 test");
      if (!thread) {
        throw new Error("expected thread creation to succeed");
      }
      threadId = thread.id;
    });

    afterEach(() => {
      runtimeHook.current = null;
      delete process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT;
      delete process.env.AGENTFORGE_GEN_TEXT_RPM;
      delete process.env.AGENTFORGE_GEN_TEXT_BURST;
      delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
    });

    afterAll(async () => {
      const { sql } = await import("@agentforge/db");
      sql.close();
      rmSync(runDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    it("propagates withGenerativeGuardScope into work so nested sub-calls do not double-charge RPM while reserving nested spend", async () => {
      process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT = "on";
      process.env.AGENTFORGE_GEN_TEXT_RPM = "60";
      process.env.AGENTFORGE_GEN_TEXT_BURST = "1";
      process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "1.00";

      let sawInFlightBeforeInner = -1;
      let sawInFlightDuringInner = -1;
      runtimeHook.current = () => ({
        async execute(input) {
          sawInFlightBeforeInner = inFlightSpendMicros(liveTenant);
          // Simulates Chat delegating inline to a specialist harness (`job-regen.ts`).
          // With burst=1 already spent by `startModalityRun`, this would throw 429 and double-reserve
          // if `work` were not wrapped in `withGenerativeGuardScope`.
          const releaseInner = admitInternalGenerativeCall(liveTenant, { bucket: "text" });
          try {
            sawInFlightDuringInner = inFlightSpendMicros(liveTenant);
          } finally {
            releaseInner();
          }
          await input.onEvent({ type: "assistant.delta", text: "Done." });
          await input.onEvent({ type: "run.completed", runId: input.runId });
        },
      });

      const frames: string[] = [];
      for await (const frame of startModalityRun({
        tenant: liveTenant,
        threadId,
        modality: "text",
        body: { content: "delegate this" },
      })) {
        frames.push(frame);
      }

      expect(frames.some((f) => f.includes("Done."))).toBe(true);
      expect(sawInFlightBeforeInner).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
      expect(sawInFlightDuringInner).toBe(FALLBACK_UNPRICED_RESERVE_MICROS * 2);
      expect(inFlightSpendMicros(liveTenant)).toBe(0);
    });

    it("admits Chat reply before Knowledge retrieval so local-vector rebuilds cannot consume the last RPM token or spend budget", async () => {
      const { sql } = await import("@agentforge/db");
      const { stubEmbed } = await import("@agentforge/core");
      const { saveSettings } = await import("./settings-store");
      const { runGatewayCheck } = await import("./gateway-gate");
      const { putKnowledgeModels } = await import("./knowledge");
      const { STUB_EMBED_MODEL, resetEmbedCircuit } = await import("./knowledge-embed");
      const { sealVectorBody } = await import("./knowledge-vector-seal");

      const previousRuntime = process.env.AGENTFORGE_RUNTIME;
      const previousFetch = globalThis.fetch;
      const stubSourceId = `src-chat-cap-${crypto.randomUUID()}`;
      process.env.AGENTFORGE_RUNTIME = "ai";
      process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT = "on";
      process.env.AGENTFORGE_GEN_TEXT_RPM = "60";
      process.env.AGENTFORGE_GEN_TEXT_BURST = "1";
      process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.06";
      saveSettings({ openaiApiKey: "sk-test-chat-admit-0001" }, liveTenant);
      resetEmbedCircuit();
      resetSpendGuardState();
      putKnowledgeModels(liveTenant, {
        embeddingModel: "text-embedding-3-large",
        brainModel: "gpt-5.6-luna",
        verifierModel: "deepseek-v4-flash",
      });

      let embeddingCalls = 0;
      globalThis.fetch = (async (input, init) => {
        if (String(input).includes("/models")) {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        embeddingCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [];
        return new Response(
          JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [0, 1, 0] })) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        const gate = await runGatewayCheck({ openaiApiKey: "sk-test-chat-admit-0001" }, { tenant: liveTenant });
        expect(gate.allowed).toBe(true);

        const createdAt = Date.now();
        sql
          .prepare(
            `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at)
             VALUES (?, ?, 'Local stub note', 'Paste', 'Indexed', 1, NULL, ?)`,
          )
          .run(stubSourceId, liveTenant.workspaceId, createdAt);
        sql
          .prepare("INSERT INTO knowledge_chunks (source_id, workspace_id, body) VALUES (?, ?, ?)")
          .run(stubSourceId, liveTenant.workspaceId, "quarterly budget outlook handbook");
        sql
          .prepare(
            `INSERT INTO knowledge_vectors (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
             VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            liveTenant.workspaceId,
            stubSourceId,
            sealVectorBody("quarterly budget outlook handbook"),
            JSON.stringify(stubEmbed("quarterly budget outlook handbook")),
            STUB_EMBED_MODEL,
            createdAt,
          );

        let embeddingCallsBeforeReply = -1;
        runtimeHook.current = () => ({
          async execute(input) {
            embeddingCallsBeforeReply = embeddingCalls;
            await input.onEvent({ type: "assistant.delta", text: "Answered without 429." });
            await input.onEvent({ type: "run.completed", runId: input.runId });
          },
        });

        const frames: string[] = [];
        for await (const frame of startModalityRun({
          tenant: liveTenant,
          threadId,
          modality: "text",
          body: { content: "What is the quarterly budget outlook?" },
        })) {
          frames.push(frame);
        }

        expect(frames.some((f) => f.includes("Answered without 429."))).toBe(true);
        // With only $0.06 cap and $0.05 reserved for the Chat reply, optional retrieval rebuild fell back cleanly (0 calls).
        expect(embeddingCallsBeforeReply).toBe(0);
        const stillStub = sql
          .prepare("SELECT model FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
          .get(liveTenant.workspaceId, stubSourceId) as { model: string } | undefined;
        expect(stillStub?.model).toBe(STUB_EMBED_MODEL);
        expect(inFlightSpendMicros(liveTenant)).toBe(0);
      } finally {
        saveSettings({ openaiApiKey: "" }, liveTenant);
        globalThis.fetch = previousFetch;
        if (previousRuntime === undefined) {
          delete process.env.AGENTFORGE_RUNTIME;
        } else {
          process.env.AGENTFORGE_RUNTIME = previousRuntime;
        }
        resetEmbedCircuit();
        sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?").run(liveTenant.workspaceId, stubSourceId);
        sql.prepare("DELETE FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ?").run(liveTenant.workspaceId, stubSourceId);
        sql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ? AND id = ?").run(liveTenant.workspaceId, stubSourceId);
        sql.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").run(liveTenant.tenantId);
      }
    });

    it("nested internal calls take incremental reservations and cannot pass the daily cap", () => {
      const env = { AGENTFORGE_DAILY_SPEND_CAP_USD: "1.00", AGENTFORGE_MONTHLY_SPEND_CAP_USD: "10.00" };
      const nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
      resetSpendGuardState();
      withGenerativeGuardScope(tenant, "text", () => {
        const outerRelease = admitInternalGenerativeCall(tenant, { env, nowMs, estimatedUsd: 0.6 });
        expect(inFlightSpendMicros(tenant)).toBe(600_000);
        expect(() => admitInternalGenerativeCall(tenant, { env, nowMs, estimatedUsd: 0.5 })).toThrow(SpendGuardError);
        const innerRelease = admitInternalGenerativeCall(tenant, { env, nowMs, estimatedUsd: 0.4 });
        expect(inFlightSpendMicros(tenant)).toBe(1_000_000);
        innerRelease();
        expect(inFlightSpendMicros(tenant)).toBe(600_000);
        outerRelease();
      });
      expect(inFlightSpendMicros(tenant)).toBe(0);
    });

    it("releases the in-flight spend reservation if synchronous setup throws before work starts", async () => {
      process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT = "on";
      process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "1.00";

      const throwingSignal = {
        aborted: false,
        addEventListener() {
          throw new Error("setup_boom");
        },
        removeEventListener() {
          // noop
        },
      } as unknown as AbortSignal;

      await expect(
        (async () => {
          for await (const _frame of startModalityRun({
            tenant: liveTenant,
            threadId,
            modality: "text",
            body: { content: "hi" },
            abortSignal: throwingSignal,
          })) {
            // unreachable
          }
        })(),
      ).rejects.toThrow("setup_boom");

      expect(inFlightSpendMicros(liveTenant)).toBe(0);
    });

    it("preserves 429 Retry-After, RateLimit headers, and structured JSON across runs, finance, market, and open-slide handlers", async () => {
      const { handleRun } = await import("./handlers/runs");
      const {
        handlePostFinance,
        handlePostFinanceParse,
        handlePostFinanceRegen,
        handlePostFinanceStream,
      } = await import("./handlers/finance");
      const { handlePostMarket, handlePostMarketRegen, handlePostMarketStream } = await import("./handlers/market");
      const { handlePostOpenSlide, handlePostOpenSlideStream } = await import("./handlers/open-slide");

      const makeReq = (path: string, body: unknown, params: Record<string, string> = {}) => ({
        method: "POST",
        path,
        query: {},
        params,
        headers: {},
        body,
      });

      const assertQuota429 = (result: Awaited<ReturnType<typeof handleRun>>, label: string) => {
        expect(result.type, `${label} must return JSON 429, not stream`).toBe("json");
        expect(result.status, `${label} status`).toBe(429);
        if (result.type === "json") {
          expect(result.body, `${label} body`).toMatchObject({
            error: {
              code: SPEND_QUOTA_EXCEEDED_CODE,
              period: "day",
              retryAfterSeconds: expect.any(Number),
            },
          });
          expect(Number(result.headers?.["Retry-After"]), `${label} Retry-After`).toBeGreaterThanOrEqual(1);
        }
      };

      // 1. Spend quota 429 on every route (including streaming routes BEFORE returning HTTP 200 SSE).
      process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.01";
      resetSpendGuardState();

      assertQuota429(
        await handleRun(makeReq(`/api/v1/threads/${threadId}/runs/text`, { content: "hi" }, { threadId }), "text"),
        "handleRun(text)",
      );
      assertQuota429(
        await handlePostFinance(makeReq("/api/v1/finance", { prompt: "Q3 margin" })),
        "handlePostFinance",
      );
      assertQuota429(
        await handlePostFinanceStream(makeReq("/api/v1/finance/stream", { prompt: "Q3 margin" })),
        "handlePostFinanceStream",
      );
      assertQuota429(
        await handlePostFinanceParse(makeReq("/api/v1/finance/parse", { figures: "Revenue 100" })),
        "handlePostFinanceParse",
      );
      assertQuota429(
        await handlePostFinanceRegen(makeReq("/api/v1/finance/regenerate", { prompt: "Rewrite" })),
        "handlePostFinanceRegen",
      );
      assertQuota429(
        await handlePostMarket(makeReq("/api/v1/market", { prompt: "MU watch", tickers: ["MU"] })),
        "handlePostMarket",
      );
      assertQuota429(
        await handlePostMarketStream(makeReq("/api/v1/market/stream", { prompt: "MU watch", tickers: ["MU"] })),
        "handlePostMarketStream",
      );
      assertQuota429(
        await handlePostMarketRegen(makeReq("/api/v1/market/regenerate", { section: 0 })),
        "handlePostMarketRegen",
      );
      assertQuota429(
        await handlePostOpenSlide(makeReq("/api/v1/presentations/open-slide", { prompt: "Q4 board deck" })),
        "handlePostOpenSlide",
      );
      assertQuota429(
        await handlePostOpenSlideStream(makeReq("/api/v1/presentations/open-slide/stream", { prompt: "Q4 board deck" })),
        "handlePostOpenSlideStream",
      );
      expect(inFlightSpendMicros(liveTenant)).toBe(0);

      // 2. Generative RPM 429 on handleRun preserves RateLimit-* and Retry-After headers.
      delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
      process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT = "on";
      process.env.AGENTFORGE_GEN_TEXT_RPM = "1";
      process.env.AGENTFORGE_GEN_TEXT_BURST = "1";
      resetSpendGuardState();
      // Exhaust the single text RPM token.
      expect(checkGenerativeRateLimit(liveTenant, "text", { env: process.env }).allowed).toBe(true);
      const rpmHit = await handleRun(
        makeReq(`/api/v1/threads/${threadId}/runs/text`, { content: "second" }, { threadId }),
        "text",
      );
      expect(rpmHit.type).toBe("json");
      expect(rpmHit.status).toBe(429);
      if (rpmHit.type === "json") {
        expect(rpmHit.body).toMatchObject({ error: { code: "rate_limited" } });
        expect(Number(rpmHit.headers?.["Retry-After"])).toBeGreaterThanOrEqual(1);
        expect(rpmHit.headers?.["RateLimit-Limit"]).toBe("1");
        expect(rpmHit.headers?.["RateLimit-Remaining"]).toBe("0");
      }
      expect(inFlightSpendMicros(liveTenant)).toBe(0);
    });

    it("does not double-reserve spend on handlePostDocuments or handlePostKnowledgeMap when daily headroom is between one and two fallback reserves", async () => {
      const { clearPricingCache } = await import("./account-usage");
      const { handlePostDocuments } = await import("./handlers/jobs");
      const { handlePostKnowledgeMap } = await import("./handlers/knowledge");
      const { indexKnowledgeSource } = await import("./knowledge");
      const { saveSettings } = await import("./settings-store");

      const prevRuntime = process.env.AGENTFORGE_RUNTIME;
      const originalFetch = globalThis.fetch;
      process.env.AGENTFORGE_RUNTIME = "ai";
      saveSettings({ openaiApiKey: "sk-test-spend-doc-0001" }, liveTenant);
      clearPricingCache();

      let embedFetches = 0;
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/api/pricing")) {
          // Deliberately fail pricing fetch so no cached embedding price is available.
          return new Response("unavailable", { status: 503 });
        }
        embedFetches += 1;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [];
        return new Response(
          JSON.stringify({
            model: "text-embedding-3-small",
            data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
            usage: { prompt_tokens: 10, total_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        // $0.08 daily cap sits strictly between one ($0.05) and two ($0.10) fallback reserves.
        process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.08";
        delete process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD;
        resetSpendGuardState();

        let docInFlightDuringModel = -1;
        runtimeHook.current = () => ({
          async execute(input) {
            docInFlightDuringModel = inFlightSpendMicros(liveTenant);
            await input.onEvent({
              type: "assistant.delta",
              text: JSON.stringify({
                title: "Vendor Renewal Policy",
                sections: [
                  {
                    heading: "Owners review vendor terms quarterly",
                    body: "Every recurring vendor contract is reviewed thirty days before renewal.\n\nThe desk owner confirms pricing and termination terms before signing.",
                  },
                ],
              }),
            });
            await input.onEvent({ type: "run.completed", runId: input.runId });
          },
        });

        const docRes = await handlePostDocuments({
          method: "POST",
          path: "/api/v1/documents",
          query: {},
          params: {},
          headers: {},
          body: { prompt: "Draft a short vendor policy memo" },
        });
        expect(docRes.type).toBe("json");
        expect(docRes.status).toBe(200);
        expect(docInFlightDuringModel).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
        expect(inFlightSpendMicros(liveTenant)).toBe(0);

        // Clear any stub-mode Chat cards left in liveTenant.workspaceId by earlier tests in this
        // describe block so this assertion tests an already-indexed live source with zero stale cards.
        const { sql: hostSql } = await import("@agentforge/db");
        hostSql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(liveTenant.workspaceId);
        hostSql.prepare("DELETE FROM knowledge_chunks WHERE workspace_id = ?").run(liveTenant.workspaceId);
        hostSql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ?").run(liveTenant.workspaceId);

        const sourceId = `src-map-cap-${crypto.randomUUID()}`;
        await indexKnowledgeSource(liveTenant, {
          id: sourceId,
          name: "Vendor memo",
          type: "Paste",
          text: "Quarterly vendor renewal timeline and risk register.",
        });
        db.prepare("DELETE FROM tenant_usage").run();
        clearPricingCache();
        resetSpendGuardState();
        const embedFetchesBeforeMap = embedFetches;

        let mapInFlightDuringModel = -1;
        runtimeHook.current = () => ({
          async execute(input) {
            mapInFlightDuringModel = inFlightSpendMicros(liveTenant);
            await input.onEvent({
              type: "assistant.delta",
              text: JSON.stringify({
                overview: "Vendor renewal timeline and risk register.",
                topics: [{ name: "Vendor Renewals", summary: "Renewal cadence.", sourceIds: [sourceId] }],
                gaps: [],
              }),
            });
            await input.onEvent({ type: "run.completed", runId: input.runId });
          },
        });

        const mapRes = await handlePostKnowledgeMap({
          method: "POST",
          path: "/api/v1/knowledge/map",
          query: {},
          params: {},
          headers: {},
          body: {},
        });
        expect(mapRes.type).toBe("json");
        expect(mapRes.status).toBe(200);
        // Already-indexed source must NOT be redundantly re-embedded during Knowledge Map build.
        expect(embedFetches - embedFetchesBeforeMap).toBe(0);
        expect(mapInFlightDuringModel).toBe(FALLBACK_UNPRICED_RESERVE_MICROS);
        expect(inFlightSpendMicros(liveTenant)).toBe(0);

        // One-batch remaining budget after reserving a Chat reply ($0.05 under $0.11 cap):
        // question embedding runs BEFORE live migration so local stub-fnv-32 vectors stay intact
        // and searchable in both BuiltinKnowledgeBackend.retrieve and searchVectors, and an empty
        // workspace makes zero paid /embeddings requests.
        const {
          STUB_EMBED_MODEL,
          countVectorsForModel,
          embedQuery,
          searchVectors,
        } = await import("./knowledge-embed");
        const { SqliteBuiltinBackend } = await import("./knowledge/backends/builtin");
        const { sealVectorBody } = await import("./knowledge-vector-seal");
        const { getKnowledgeModels } = await import("./knowledge");

        hostSql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(liveTenant.workspaceId);
        hostSql.prepare("DELETE FROM knowledge_chunks WHERE workspace_id = ?").run(liveTenant.workspaceId);
        hostSql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ?").run(liveTenant.workspaceId);
        db.prepare("DELETE FROM tenant_usage").run();
        clearPricingCache();
        resetSpendGuardState();
        process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.11";
        const models = getKnowledgeModels(liveTenant);
        const backend = new SqliteBuiltinBackend();

        const fetchesBeforeEmpty = embedFetches;
        const emptyResult = await searchVectors(liveTenant, "aurora compliance checklist", models);
        expect(emptyResult.hits).toEqual([]);
        expect(embedFetches - fetchesBeforeEmpty).toBe(0);

        const stubSourceId = `src-stub-budget-${crypto.randomUUID()}`;
        const passage = "Aurora compliance checklist requires quarterly archive verification.";
        const now = Date.now();
        hostSql
          .prepare(
            `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at)
             VALUES (?, ?, ?, 'Paste', 'Indexed', 1, NULL, ?)`,
          )
          .run(stubSourceId, liveTenant.workspaceId, "Aurora Policy", now);
        hostSql
          .prepare("INSERT INTO knowledge_chunks (source_id, workspace_id, body) VALUES (?, ?, ?)")
          .run(stubSourceId, liveTenant.workspaceId, passage);
        hostSql
          .prepare(
            `INSERT INTO knowledge_vectors (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            liveTenant.workspaceId,
            stubSourceId,
            0,
            sealVectorBody(passage),
            JSON.stringify((await embedQuery(passage, STUB_EMBED_MODEL)).vector),
            STUB_EMBED_MODEL,
            now,
          );

        const replyGuard = enforceGenerativeRouteGuard(
          { method: "POST", path: "/api/v1/threads/t/runs", body: {}, headers: {} },
          liveTenant,
        );
        expect(replyGuard.ok).toBe(true);
        if (replyGuard.ok) {
          try {
            await withGenerativeGuardScope(
              liveTenant,
              replyGuard.bucket,
              async () => {
                const retrieved = await backend.retrieve(liveTenant, "aurora compliance checklist", {
                  limit: 3,
                });
                expect(retrieved.vectorModel).toBe(STUB_EMBED_MODEL);
                expect(retrieved.chunks.some((chunk) => chunk.sourceId === stubSourceId)).toBe(true);
                expect(countVectorsForModel(liveTenant, STUB_EMBED_MODEL)).toBe(1);

                // Reset recorded usage so `searchVectors` also exercises the exact one-batch headroom.
                db.prepare("DELETE FROM tenant_usage").run();
                const direct = await searchVectors(liveTenant, "aurora compliance checklist", models, 3);
                expect(direct.model).toBe(STUB_EMBED_MODEL);
                expect(direct.hits.some((hit) => hit.sourceId === stubSourceId)).toBe(true);
                expect(countVectorsForModel(liveTenant, STUB_EMBED_MODEL)).toBe(1);
              },
              { reservedMicros: 0 },
            );
          } finally {
            replyGuard.release();
          }
        }
      } finally {
        clearPricingCache();
        globalThis.fetch = originalFetch;
        runtimeHook.current = null;
        if (prevRuntime === undefined) {
          delete process.env.AGENTFORGE_RUNTIME;
        } else {
          process.env.AGENTFORGE_RUNTIME = prevRuntime;
        }
      }
    });
  });
});
