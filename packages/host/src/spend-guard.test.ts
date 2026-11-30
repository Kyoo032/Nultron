import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAuditWriter,
  type AuditEventInput,
  type PricingCatalog,
  type TenantContext,
} from "@agentforge/core";
import { ensureSchema } from "@agentforge/db/ensure-schema";
import type { EmailChannelRow } from "./channels/email/store";
import { createUsageStore, setUsageStoreForTests, type UsageStore } from "./tenant-usage";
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
  });

  describe("(c) spend-spike alert", () => {
    const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
    const MS_DAY = 86_400_000;
    const channel: EmailChannelRow = {
      id: "ch-1",
      workspaceId: tenant.workspaceId,
      agentId: "agent-1",
      address: "desk@example.com",
      unknownSenderPolicy: "ignore",
      status: "active",
      createdAt: T0,
    };

    function totalsFromDays(last24hUsd: number, prior7DaysUsd: readonly number[]) {
      return (_t: TenantContext, query: { from?: number; to?: number }) => {
        if (query.from === T0 - MS_DAY) {
          return {
            costUsdMicros: Math.round(last24hUsd * 1_000_000),
            pricedCount: last24hUsd > 0 ? 1 : 0,
            unpricedCount: 0,
            unpricedByReason: {},
          };
        }
        for (let day = 1; day <= 7; day += 1) {
          if (query.from === T0 - (day + 1) * MS_DAY) {
            const usd = prior7DaysUsd[day - 1] ?? 0;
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
        totalsFor: totalsFromDays(0.05, [0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01]),
        resolveChannel: () => channel,
        sendNotice,
      });
      expect(res.alerted).toBe(false);
      expect(res.reason).toBe("below_floor");
      expect(sendNotice).not.toHaveBeenCalled();
      expect(auditEvents).toHaveLength(0);
    });

    it("alerts once per 24h when last24h > 3 * median7d and notifies owner with quota_warning", async () => {
      const sendNotice = vi.fn(async () => true);
      // Median of [0.5, 0.8, 1.0, 1.0, 1.0, 1.2, 2.0] is $1.00; $3.50 > 3 * $1.00 triggers spike!
      const totalsFor = totalsFromDays(3.5, [0.5, 0.8, 1.0, 1.0, 1.0, 1.2, 2.0]);
      const first = await checkSpendSpike(tenant, {
        nowMs: T0,
        totalsFor,
        resolveChannel: () => channel,
        sendNotice,
      });
      expect(first).toEqual({ alerted: true, reason: "spike", last24hUsd: 3.5, median7dUsd: 1 });
      expect(sendNotice).toHaveBeenCalledTimes(1);
      expect(sendNotice).toHaveBeenCalledWith(
        expect.objectContaining({ channel, kind: "quota_warning" }),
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
        resolveChannel: () => channel,
        sendNotice,
      });
      expect(second.alerted).toBe(false);
      expect(second.reason).toBe("deduped");
      expect(sendNotice).toHaveBeenCalledTimes(1);
    });

    it("does not alert when spend is within 3x of the 7-day median", async () => {
      const sendNotice = vi.fn(async () => true);
      const res = await checkSpendSpike(tenant, {
        nowMs: T0,
        totalsFor: totalsFromDays(2.5, [1, 1, 1, 1, 1, 1, 1]),
        resolveChannel: () => channel,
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
        // Inner calls inside the route scope must NOT double-burn RPM tokens.
        withGenerativeGuardScope(tenant, admitted.bucket, () => {
          const innerRelease = admitInternalGenerativeCall(tenant, { env, nowMs: 1_000 });
          innerRelease();
        });
        admitted.release();
        expect(inFlightSpendMicros(tenant)).toBe(0);
      }
    });
  });
});
