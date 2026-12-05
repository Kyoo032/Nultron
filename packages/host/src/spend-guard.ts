/**
 * SEC-05 — Unified generative rate limiting, daily/monthly spend quota circuit breaker,
 * spend-spike alerting, and high-cost (`>$1`) human confirmation gate.
 *
 * Active in BOTH `serverMode` (`AGENTFORGE_SERVER=1`) AND production preview desks
 * (`NODE_ENV === "production"`), and skipped in stub/dev runtimes unless explicitly configured
 * through env vars or options.
 *
 * Zero direct network calls: this module is imported across the generative stack (including
 * `job-regen.ts` and `usage-record.ts`), so Finance's static egress guard walks it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ApiError,
  estimateImageCost,
  estimateMusicCost,
  estimateVideoCost,
  findMediaListPrice,
  formatUsd,
  isServerMode,
  reportAuditEvent,
  resolvedGatewayBaseUrl,
  type AuditActorKind,
  type ChatModel,
  type EnvLike,
  type MediaAspect,
  type MediaPrice,
  type PricingCatalog,
  type TenantContext,
} from "@agentforge/core";
import { log } from "./log";
import { gatewayFlatPrice } from "./media-price";
import {
  RATE_LIMITED_CODE,
  RATE_LIMITED_MESSAGE,
  createRateLimiter,
  rateLimitHeaders,
  type BucketDecision,
  type RateLimiter,
} from "./rate-limit";
import { isApiKeyActor } from "./role-policy";
import { gatewaySpendKey, withGatewaySpendKey } from "./spend-identity";
import { spendUsageTotals, type UsageQuery, type UsageTotals } from "./tenant-usage";
import type { HostJsonResult, HostRequest } from "./types";

// ----------------------------------------------------------------------------- constants & env

export const SPEND_QUOTA_EXCEEDED_CODE = "spend_quota_exceeded";
export const COST_CONFIRMATION_REQUIRED_CODE = "cost_confirmation_required";

export const DEFAULT_GEN_TEXT_RPM = 30;
export const DEFAULT_GEN_TEXT_BURST = 10;
export const DEFAULT_GEN_MEDIA_RPM = 10;
export const DEFAULT_GEN_MEDIA_BURST = 4;

export const GEN_TEXT_RPM_ENV = "AGENTFORGE_GEN_TEXT_RPM";
export const GEN_TEXT_BURST_ENV = "AGENTFORGE_GEN_TEXT_BURST";
export const GEN_MEDIA_RPM_ENV = "AGENTFORGE_GEN_MEDIA_RPM";
export const GEN_MEDIA_BURST_ENV = "AGENTFORGE_GEN_MEDIA_BURST";
export const GENERATIVE_RATE_LIMIT_ENV = "AGENTFORGE_GENERATIVE_RATE_LIMIT";

export const DEFAULT_DAILY_SPEND_CAP_USD = 25;
export const DEFAULT_MONTHLY_SPEND_CAP_USD = 250;
export const DAILY_SPEND_CAP_ENV = "AGENTFORGE_DAILY_SPEND_CAP_USD";
export const MONTHLY_SPEND_CAP_ENV = "AGENTFORGE_MONTHLY_SPEND_CAP_USD";
export const DESK_DAILY_SPEND_CAP_ENV = "AGENTFORGE_DESK_DAILY_SPEND_CAP_USD";
export const DESK_MONTHLY_SPEND_CAP_ENV = "AGENTFORGE_DESK_MONTHLY_SPEND_CAP_USD";
export const KEY_DAILY_SPEND_CAP_ENV = "AGENTFORGE_KEY_DAILY_SPEND_CAP_USD";
export const KEY_MONTHLY_SPEND_CAP_ENV = "AGENTFORGE_KEY_MONTHLY_SPEND_CAP_USD";

/** Conservative reserve per call for unpriced / tiered models (e.g. `hy3`) so they cannot bypass caps. */
export const FALLBACK_UNPRICED_RESERVE_USD = 0.05;
export const FALLBACK_UNPRICED_RESERVE_MICROS = Math.round(FALLBACK_UNPRICED_RESERVE_USD * 1_000_000);

export const DEFAULT_HIGH_COST_CONFIRM_USD = 1.0;
export const HIGH_COST_CONFIRM_ENV = "AGENTFORGE_HIGH_COST_CONFIRM_USD";

export const SPEND_SPIKE_MIN_HOURLY_USD = 0;
export const SPEND_SPIKE_MULTIPLIER = 3;
export const SPEND_SPIKE_DEDUPE_MS = 24 * 60 * 60 * 1000;
export const SPEND_SPIKE_MIN_USD_ENV = "AGENTFORGE_SPEND_SPIKE_MIN_USD";

const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;
const MICROS_PER_USD = 1_000_000;
const MAX_SPIKE_DEDUPE_KEYS = 10_000;
const OFF_WORDS: ReadonlySet<string> = new Set(["off", "none", "unlimited", "disabled"]);

export type GenerativeBucket = "text" | "media";
export type SpendQuotaPeriod = "day" | "month";

export type CheaperAlternative = {
  readonly model: string;
  readonly estimatedUsd: number;
};

// ----------------------------------------------------------------------------- error envelope

/**
 * Structured refusal thrown by generative guards (`429 rate_limited`, `429 spend_quota_exceeded`,
 * `409 cost_confirmation_required`). Extends `ApiError` so non-HTTP callers (`streamJob`,
 * `handlers/runs.ts`, `voice/ask.ts`) still recognize its status/code, while HTTP handlers can
 * preserve its full payload and `RateLimit-*` / `Retry-After` headers via `spendGuardErrorResult`.
 */
export class SpendGuardError extends ApiError {
  readonly headers: Record<string, string>;
  readonly payload: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    status: number,
    options: {
      readonly headers?: Record<string, string>;
      readonly extra?: Record<string, unknown>;
    } = {},
  ) {
    super(code, message, status);
    this.name = "SpendGuardError";
    this.headers = { ...(options.headers ?? {}) };
    this.payload = {
      error: {
        code,
        message,
        ...(options.extra ?? {}),
      },
    };
  }
}

/** Format a `SpendGuardError` as a full `HostJsonResult` preserving structured fields & headers. */
export function spendGuardResponse(error: SpendGuardError): HostJsonResult {
  return {
    type: "json",
    status: error.status,
    body: error.payload,
    headers: Object.keys(error.headers).length > 0 ? { ...error.headers } : undefined,
  };
}

/** Convert an unknown error to a `HostJsonResult` if it is a `SpendGuardError`, else `null`. */
export function spendGuardErrorResult(error: unknown): HostJsonResult | null {
  return error instanceof SpendGuardError ? spendGuardResponse(error) : null;
}

// ----------------------------------------------------------------------------- activation & keys

function isStubRuntime(env: EnvLike): boolean {
  return (env.AGENTFORGE_RUNTIME ?? "").trim().toLowerCase() === "stub";
}

/** True on hosted Enterprise (`serverMode`) OR production preview desks (`NODE_ENV=production`), unless stub. */
export function isGenerativeGuardDefaultActive(env: EnvLike = process.env): boolean {
  if (isStubRuntime(env)) {
    return false;
  }
  return isServerMode(env) || env.NODE_ENV === "production";
}

function tenantKey(tenant: Pick<TenantContext, "tenantId" | "organizationId">): string {
  return `${tenant.tenantId}\0${tenant.organizationId}`;
}

function actorKindOf(tenant: TenantContext): AuditActorKind {
  return isApiKeyActor(tenant.userId) ? "api_key" : "user";
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

// ----------------------------------------------------------------------------- (a) generative RPM

export interface GenerativeRateConfig {
  readonly text: { readonly rpm: number; readonly burst: number };
  readonly media: { readonly rpm: number; readonly burst: number };
}

function parseBucketEnv(
  rpmRaw: string | undefined,
  burstRaw: string | undefined,
  defaultRpm: number,
  defaultBurst: number,
): { rpm: number; burst: number } {
  const rpmTrim = rpmRaw?.trim();
  const parsedRpm = rpmTrim ? Number(rpmTrim) : Number.NaN;
  const rpm = rpmTrim && Number.isFinite(parsedRpm) ? Math.max(0, Math.floor(parsedRpm)) : defaultRpm;
  const burstTrim = burstRaw?.trim();
  const parsedBurst = burstTrim ? Number(burstTrim) : Number.NaN;
  const rawBurst = burstTrim && Number.isFinite(parsedBurst) ? Math.max(1, Math.floor(parsedBurst)) : defaultBurst;
  return { rpm, burst: Math.max(1, Math.min(rawBurst, rpm || rawBurst)) };
}

export function generativeRateConfig(env: EnvLike = process.env): GenerativeRateConfig {
  return {
    text: parseBucketEnv(env[GEN_TEXT_RPM_ENV], env[GEN_TEXT_BURST_ENV], DEFAULT_GEN_TEXT_RPM, DEFAULT_GEN_TEXT_BURST),
    media: parseBucketEnv(
      env[GEN_MEDIA_RPM_ENV],
      env[GEN_MEDIA_BURST_ENV],
      DEFAULT_GEN_MEDIA_RPM,
      DEFAULT_GEN_MEDIA_BURST,
    ),
  };
}

function isRateLimitExplicitlyConfigured(env: EnvLike, bucket: GenerativeBucket): boolean {
  const flag = (env[GENERATIVE_RATE_LIMIT_ENV] ?? "").trim().toLowerCase();
  if (flag === "on" || flag === "1" || flag === "true") {
    return true;
  }
  const rpmVar = bucket === "media" ? env[GEN_MEDIA_RPM_ENV] : env[GEN_TEXT_RPM_ENV];
  return Boolean(rpmVar && rpmVar.trim().length > 0);
}

type GenerativeLimiters = {
  readonly config: GenerativeRateConfig;
  readonly text: RateLimiter;
  readonly media: RateLimiter;
};

let genLimiters: GenerativeLimiters | null = null;

function sameGenConfig(a: GenerativeRateConfig, b: GenerativeRateConfig): boolean {
  return (
    a.text.rpm === b.text.rpm &&
    a.text.burst === b.text.burst &&
    a.media.rpm === b.media.rpm &&
    a.media.burst === b.media.burst
  );
}

function genLimitersFor(env: EnvLike): GenerativeLimiters {
  const config = generativeRateConfig(env);
  if (genLimiters && sameGenConfig(genLimiters.config, config)) {
    return genLimiters;
  }
  genLimiters = {
    config,
    text: createRateLimiter(config.text),
    media: createRateLimiter(config.media),
  };
  return genLimiters;
}

export interface GenerativeRateCheckOptions {
  readonly env?: EnvLike;
  readonly nowMs?: number;
  readonly active?: boolean;
  /** Optional extra key discriminator (e.g., per API key). Defaults to tenant+org. */
  readonly keyId?: string;
}

export type GenerativeRateDecision =
  | {
      readonly allowed: true;
      readonly bucket: GenerativeBucket;
      readonly decision: BucketDecision;
      readonly headers: Record<string, string>;
    }
  | {
      readonly allowed: false;
      readonly bucket: GenerativeBucket;
      readonly decision: BucketDecision;
      readonly headers: Record<string, string>;
      readonly error: SpendGuardError;
    };

const OFF_RATE_DECISION: BucketDecision = {
  allowed: true,
  retryAfterSeconds: 0,
  limit: 0,
  remaining: 0,
  resetSeconds: 0,
};

/**
 * Tighter per-minute limiter for generative & media calls (`text`: 30 rpm / burst 10;
 * `media`: 10 rpm / burst 4). Active in serverMode AND `NODE_ENV === "production"`, and
 * opt-in testable via env or explicit `active`.
 */
export function checkGenerativeRateLimit(
  tenant: TenantContext,
  bucket: GenerativeBucket,
  options: GenerativeRateCheckOptions = {},
): GenerativeRateDecision {
  const env = options.env ?? process.env;
  const active =
    options.active !== undefined
      ? options.active
      : isRateLimitExplicitlyConfigured(env, bucket) || isGenerativeGuardDefaultActive(env);
  if (!active) {
    return { allowed: true, bucket, decision: OFF_RATE_DECISION, headers: {} };
  }
  const nowMs = options.nowMs ?? Date.now();
  const limiter = genLimitersFor(env)[bucket];
  const key = options.keyId ? `${tenantKey(tenant)}\0${options.keyId}\0${bucket}` : `${tenantKey(tenant)}\0${bucket}`;
  const decision = limiter.take(key, nowMs);
  const headers = rateLimitHeaders(decision);
  if (!decision.allowed) {
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "limit.hit",
      actorKind: actorKindOf(tenant),
      actorId: tenant.userId ?? null,
      outcome: "denied",
      rule: bucket === "media" ? "generative_media_rpm" : "generative_text_rpm",
    });
    const error = new SpendGuardError(RATE_LIMITED_CODE, RATE_LIMITED_MESSAGE, 429, {
      headers,
      extra: { retryAfterSeconds: decision.retryAfterSeconds, bucket },
    });
    return { allowed: false, bucket, decision, headers, error };
  }
  return { allowed: true, bucket, decision, headers };
}

// ----------------------------------------------------------------------------- (b) spend quota breaker

export interface SpendQuotaCapsMicros {
  /** Daily UTC spend cap in integer micros, or `null` when disabled. */
  readonly day: number | null;
  /** Monthly UTC spend cap in integer micros, or `null` when disabled. */
  readonly month: number | null;
}

function parseSpendCapUsd(raw: string | undefined, defaultWhenActive: number | null): number | null {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) {
    return defaultWhenActive;
  }
  if (OFF_WORDS.has(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return defaultWhenActive;
  }
  if (parsed <= 0) {
    return null;
  }
  return parsed;
}

export function spendQuotaCapsMicros(env: EnvLike = process.env, explicitActive?: boolean): SpendQuotaCapsMicros {
  const active = explicitActive !== undefined ? explicitActive : isGenerativeGuardDefaultActive(env);
  const dayUsd = parseSpendCapUsd(env[DAILY_SPEND_CAP_ENV], active ? DEFAULT_DAILY_SPEND_CAP_USD : null);
  const monthUsd = parseSpendCapUsd(env[MONTHLY_SPEND_CAP_ENV], active ? DEFAULT_MONTHLY_SPEND_CAP_USD : null);
  return {
    day: dayUsd === null ? null : Math.round(dayUsd * MICROS_PER_USD),
    month: monthUsd === null ? null : Math.round(monthUsd * MICROS_PER_USD),
  };
}

function scopedCaps(env: EnvLike, dayName: string, monthName: string, active?: boolean): SpendQuotaCapsMicros {
  return spendQuotaCapsMicros(
    { ...env, [DAILY_SPEND_CAP_ENV]: env[dayName], [MONTHLY_SPEND_CAP_ENV]: env[monthName] },
    active,
  );
}

/** In-flight reservations in integer micros, for each configured org, desk and gateway-key scope. */
const inFlightReservations = new Map<string, number>();

export function inFlightSpendMicros(
  tenant: Pick<TenantContext, "tenantId" | "organizationId">,
): number {
  return inFlightReservations.get(tenantKey(tenant)) ?? 0;
}

function utcDayWindow(nowMs: number): { start: number; end: number; retryAfterSeconds: number } {
  const date = new Date(nowMs);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const end = start + MS_PER_DAY;
  return { start, end, retryAfterSeconds: Math.max(1, Math.ceil((end - nowMs) / 1_000)) };
}

function utcMonthWindow(nowMs: number): { start: number; end: number; retryAfterSeconds: number } {
  const date = new Date(nowMs);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { start, end, retryAfterSeconds: Math.max(1, Math.ceil((end - nowMs) / 1_000)) };
}

function effectiveSpendMicros(totals: UsageTotals): number {
  return Math.max(0, totals.costUsdMicros) + Math.max(0, totals.unpricedCount) * FALLBACK_UNPRICED_RESERVE_MICROS;
}

export interface AdmitSpendOptions {
  /** Known estimated run cost in USD; falls back to `$0.05` conservative reserve when omitted/null. */
  readonly estimatedUsd?: number | null;
  readonly env?: EnvLike;
  readonly nowMs?: number;
  readonly active?: boolean;
  /** Injectable ledger query seam for unit tests. Defaults to `tenantUsageTotals`. */
  readonly totalsFor?: (tenant: TenantContext, query: UsageQuery) => UsageTotals;
}

export type SpendAdmissionResult =
  | { readonly allowed: true; readonly release: () => void; readonly reservedMicros: number }
  | {
      readonly allowed: false;
      readonly period: SpendQuotaPeriod;
      readonly retryAfterSeconds: number;
      readonly headers: Record<string, string>;
      readonly error: SpendGuardError;
    };

function buildSpendQuotaRefusal(
  tenant: TenantContext,
  period: SpendQuotaPeriod,
  retryAfterSeconds: number,
  scope: "org" | "desk" | "key",
): Extract<SpendAdmissionResult, { allowed: false }> {
  reportAuditEvent({
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    event: "limit.hit",
    actorKind: actorKindOf(tenant),
    actorId: tenant.userId ?? null,
    outcome: "denied",
    rule: `${scope === "org" ? "" : `${scope}_`}${period === "day" ? "daily" : "monthly"}_spend_quota`,
  });
  // DFIND-230: the customer is never quoted a dollar cap. The cap stays in the operator's
  // environment; the refusal says which window is full and when it reopens.
  const label = period === "day" ? "daily" : "monthly";
  const message = `This desk has reached its ${label} usage limit. Wait for the next UTC ${period} or ask an admin to raise the limit.`;
  const headers = { "Retry-After": String(retryAfterSeconds) };
  const error = new SpendGuardError(SPEND_QUOTA_EXCEEDED_CODE, message, 429, {
    headers,
    extra: { period, retryAfterSeconds },
  });
  return { allowed: false, period, retryAfterSeconds, headers, error };
}

/**
 * Daily & monthly UTC spend quota circuit breaker with in-flight reservation tracking.
 *
 * Counts priced spend from `tenant_usage`, plus `$0.05` conservative reserve for every unpriced
 * call in the window, plus all active in-flight reservations for this desk so concurrent bursts
 * cannot slip past the cap.
 */
function admitGenerativeSpendMicros(
  tenant: TenantContext,
  reserveMicros: number,
  options: Omit<AdmitSpendOptions, "estimatedUsd"> = {},
): SpendAdmissionResult {
  const env = options.env ?? process.env;
  const deskCaps = scopedCaps(env, DESK_DAILY_SPEND_CAP_ENV, DESK_MONTHLY_SPEND_CAP_ENV, options.active);
  const keyCaps = scopedCaps(env, KEY_DAILY_SPEND_CAP_ENV, KEY_MONTHLY_SPEND_CAP_ENV, options.active);
  const org = tenantKey(tenant);
  const key = keyCaps.day !== null || keyCaps.month !== null ? gatewaySpendKey(tenant) : null;
  const scopes = [
    { kind: "org", id: org, caps: spendQuotaCapsMicros(env, options.active), query: {} },
    { kind: "desk", id: `${org}\0desk\0${tenant.workspaceId}`, caps: deskCaps, query: { workspaceId: tenant.workspaceId } },
    ...(key === null ? [] : [{ kind: "key" as const, id: `${org}\0key\0${key}`, caps: keyCaps, query: { gatewayKeyScope: key } }]),
  ] as const;
  const enabled = scopes.filter(({ caps }) => caps.day !== null || caps.month !== null);
  if (!enabled.length) return { allowed: true, release: () => undefined, reservedMicros: 0 };
  const nowMs = options.nowMs ?? Date.now();
  const readTotals = options.totalsFor ?? spendUsageTotals;
  const needed = Math.max(0, Math.round(reserveMicros));
  const windows = { day: utcDayWindow(nowMs), month: utcMonthWindow(nowMs) };
  for (const { kind, id, caps, query } of enabled) {
    const inFlight = inFlightReservations.get(id) ?? 0;
    for (const period of ["day", "month"] as const) {
      const cap = caps[period];
      if (cap === null) continue;
      const { start, end, retryAfterSeconds } = windows[period];
      if (effectiveSpendMicros(readTotals(tenant, { ...query, from: start, to: end })) + inFlight + needed > cap) {
        return buildSpendQuotaRefusal(tenant, period, retryAfterSeconds, kind);
      }
    }
  }

  if (needed === 0) {
    return { allowed: true, release: () => undefined, reservedMicros: 0 };
  }
  for (const { id } of enabled) inFlightReservations.set(id, (inFlightReservations.get(id) ?? 0) + needed);
  let released = false;
  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    for (const { id } of enabled) {
      const remaining = (inFlightReservations.get(id) ?? 0) - needed;
      if (remaining > 0) inFlightReservations.set(id, remaining);
      else inFlightReservations.delete(id);
    }
  };
  return { allowed: true, release, reservedMicros: needed };
}

export function admitGenerativeSpend(
  tenant: TenantContext,
  options: AdmitSpendOptions = {},
): SpendAdmissionResult {
  const reserveMicros =
    typeof options.estimatedUsd === "number" && Number.isFinite(options.estimatedUsd) && options.estimatedUsd > 0
      ? Math.max(1, Math.round(options.estimatedUsd * MICROS_PER_USD))
      : FALLBACK_UNPRICED_RESERVE_MICROS;
  return admitGenerativeSpendMicros(tenant, reserveMicros, options);
}

// ----------------------------------------------------------------------------- (c) spend-spike alert

const spikeAlertedAt = new Map<string, number>();

export interface SpendSpikeOptions {
  readonly nowMs?: number;
  readonly env?: EnvLike;
  readonly minFloorUsd?: number;
  readonly multiplier?: number;
  readonly totalsFor?: (tenant: TenantContext, query: UsageQuery) => UsageTotals;
  readonly sendNotice?: (input: {
    workspaceId: string;
    kind: "spend_spike";
    detail: string;
  }) => Promise<boolean>;
}

export interface SpendSpikeResult {
  readonly alerted: boolean;
  readonly reason: "spike" | "below_floor" | "within_baseline" | "deduped";
  readonly lastHourUsd: number;
  readonly median24hUsd: number;
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : (((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function recordSpikeDedupe(key: string, nowMs: number): void {
  spikeAlertedAt.delete(key);
  spikeAlertedAt.set(key, nowMs);
  while (spikeAlertedAt.size > MAX_SPIKE_DEDUPE_KEYS) {
    const oldest = spikeAlertedAt.keys().next();
    if (oldest.done) {
      break;
    }
    spikeAlertedAt.delete(oldest.value);
  }
}

/**
 * Compare the latest hour's spend with the median of the preceding 24 one-hour buckets.
 */
export async function checkSpendSpike(
  tenant: TenantContext,
  options: SpendSpikeOptions = {},
): Promise<SpendSpikeResult> {
  const nowMs = options.nowMs ?? Date.now();
  const env = options.env ?? process.env;
  const key = `${tenantKey(tenant)}\0${tenant.workspaceId}`;
  const previousAlert = spikeAlertedAt.get(key);
  if (previousAlert !== undefined && nowMs - previousAlert < SPEND_SPIKE_DEDUPE_MS) {
    return { alerted: false, reason: "deduped", lastHourUsd: 0, median24hUsd: 0 };
  }

  const rawFloor = env[SPEND_SPIKE_MIN_USD_ENV]?.trim();
  const parsedFloor = rawFloor ? Number(rawFloor) : Number.NaN;
  const minFloorUsd =
    options.minFloorUsd ?? (Number.isFinite(parsedFloor) && parsedFloor >= 0 ? parsedFloor : SPEND_SPIKE_MIN_HOURLY_USD);
  const multiplier = options.multiplier ?? SPEND_SPIKE_MULTIPLIER;
  const readTotals = options.totalsFor ?? spendUsageTotals;
  const totalsFor = (from: number, to: number) =>
    effectiveSpendMicros(readTotals(tenant, { workspaceId: tenant.workspaceId, from, to })) / MICROS_PER_USD;
  const currentStart = nowMs - MS_PER_HOUR + 1;
  const lastHourUsd = totalsFor(currentStart, nowMs + 1);

  if (lastHourUsd < minFloorUsd) {
    return { alerted: false, reason: "below_floor", lastHourUsd, median24hUsd: 0 };
  }

  const baseline: number[] = [];
  for (let hour = 1; hour <= 24; hour += 1) {
    const from = currentStart - hour * MS_PER_HOUR;
    baseline.push(totalsFor(from, from + MS_PER_HOUR));
  }
  const median24hUsd = medianOf(baseline);

  if (!(lastHourUsd > multiplier * median24hUsd)) {
    return { alerted: false, reason: "within_baseline", lastHourUsd, median24hUsd };
  }

  recordSpikeDedupe(key, nowMs);
  reportAuditEvent({
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    event: "limit.hit",
    actorKind: "system",
    actorId: tenant.userId ?? null,
    outcome: "ok",
    rule: "spend_spike",
  });
  log.warn("spend_spike_detected", {
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    lastHourUsd,
    median24hUsd,
  });

  try {
    // DFIND-230: the owner notice names the ratio, never a dollar figure; the amounts stay in the log above.
    const detail = `Desk spend in the last hour exceeded ${multiplier}x its median hourly spend over the preceding 24 hours.`;
    if (options.sendNotice) {
      await options.sendNotice({ workspaceId: tenant.workspaceId, kind: "spend_spike", detail });
    } else {
      const { notifySecurityOwner } = await import("./channels/security-notices");
      await notifySecurityOwner(tenant, "spend_spike", detail, env);
    }
  } catch {
    // Owner notice failures must never disrupt metering.
  }

  return { alerted: true, reason: "spike", lastHourUsd, median24hUsd };
}

// ----------------------------------------------------------------------------- (d) >$1 high-cost gate

export function highCostConfirmThresholdUsd(env: EnvLike = process.env, explicitThreshold?: number | null): number | null {
  if (explicitThreshold !== undefined) {
    return explicitThreshold !== null && Number.isFinite(explicitThreshold) && explicitThreshold > 0
      ? explicitThreshold
      : null;
  }
  const raw = env[HIGH_COST_CONFIRM_ENV]?.trim().toLowerCase();
  if (raw) {
    if (OFF_WORDS.has(raw)) {
      return null;
    }
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed > 0 ? parsed : null;
    }
  }
  if (isStubRuntime(env)) {
    return null;
  }
  return DEFAULT_HIGH_COST_CONFIRM_USD;
}

export function readConfirmCost(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return false;
  }
  return (body as { confirmCost?: unknown }).confirmCost === true;
}

function resolveMediaPriceForEstimate(
  modelId: string,
  kind: "image" | "video" | "music",
  catalog: PricingCatalog | null,
  baseURL?: string,
): MediaPrice | null {
  const listed = findMediaListPrice(modelId);
  if (kind === "video") {
    return listed && listed.unit === "second" ? listed : null;
  }
  const unit = kind === "music" ? "track" : "image";
  if (listed && listed.source !== "estimate") {
    return listed;
  }
  if (catalog) {
    try {
      const flat = gatewayFlatPrice(catalog, modelId, unit, baseURL ?? resolvedGatewayBaseUrl());
      if (flat) {
        return flat;
      }
    } catch {
      // Fall back to listed estimate if gateway base URL cannot resolve.
    }
  }
  return listed;
}

export type MediaCostEstimateInput =
  | {
      readonly kind: "image";
      readonly model: string;
      readonly count?: number;
      readonly aspect?: MediaAspect;
      readonly quality?: "low" | "medium" | "high";
      readonly catalog?: PricingCatalog | null;
      readonly baseURL?: string;
    }
  | {
      readonly kind: "video";
      readonly model: string;
      readonly seconds: number;
      readonly resolution?: "480p" | "720p" | "1080p" | "4k";
      readonly catalog?: PricingCatalog | null;
      readonly baseURL?: string;
    }
  | {
      readonly kind: "music";
      readonly model: string;
      readonly count?: number;
      readonly catalog?: PricingCatalog | null;
      readonly baseURL?: string;
    };

export function estimateStudioJobCostUsd(input: MediaCostEstimateInput): number | null {
  const price = resolveMediaPriceForEstimate(input.model, input.kind, input.catalog ?? null, input.baseURL);
  if (!price) {
    return null;
  }
  if (input.kind === "image") {
    const usd = estimateImageCost(price, {
      count: input.count ?? 1,
      ...(input.aspect ? { aspect: input.aspect } : {}),
      ...(input.quality ? { quality: input.quality } : {}),
    }).usd;
    return Number.isFinite(usd) && usd > 0 ? roundUsd(usd) : null;
  }
  if (input.kind === "video") {
    const usd = estimateVideoCost(price, {
      seconds: input.seconds,
      ...(input.resolution ? { resolution: input.resolution } : {}),
    }).usd;
    return Number.isFinite(usd) && usd > 0 ? roundUsd(usd) : null;
  }
  const usd = estimateMusicCost(price, { count: input.count ?? 1 }).usd;
  return Number.isFinite(usd) && usd > 0 ? roundUsd(usd) : null;
}

export function findCheaperMediaAlternative(
  input: MediaCostEstimateInput,
  estimatedUsd: number,
  offeredModels: readonly Pick<ChatModel, "id">[],
): CheaperAlternative | null {
  const currentLower = input.model.trim().toLowerCase();
  let best: CheaperAlternative | null = null;
  for (const candidate of offeredModels) {
    const id = candidate.id.trim();
    if (!id || id.toLowerCase() === currentLower) {
      continue;
    }
    const candidateUsd = estimateStudioJobCostUsd({ ...input, model: id });
    if (candidateUsd === null || !(candidateUsd < estimatedUsd)) {
      continue;
    }
    if (!best || candidateUsd < best.estimatedUsd) {
      best = { model: id, estimatedUsd: candidateUsd };
    }
  }
  return best;
}

export interface HighCostCheckInput {
  readonly tenant: TenantContext;
  readonly model: string;
  readonly estimatedUsd: number | null;
  readonly body: unknown;
  readonly cheaperAlternative?: CheaperAlternative | null;
  readonly env?: EnvLike;
  readonly thresholdUsd?: number | null;
  readonly headers?: Record<string, string>;
}

export type HighCostCheckResult =
  | { readonly confirmed: true; readonly estimatedUsd: number | null; readonly thresholdUsd: number | null }
  | { readonly confirmed: false; readonly error: SpendGuardError };

/**
 * `>$1` human confirmation gate for expensive direct Studio jobs (`POST /api/v1/videos`,
 * `/images`, `/music`, `/edit/projects/:id/generate`). Returns `409 cost_confirmation_required`
 * with structured cost metadata unless the request body carries `confirmCost: true`.
 */
export function requireHighCostConfirmation(input: HighCostCheckInput): HighCostCheckResult {
  const thresholdUsd = highCostConfirmThresholdUsd(input.env ?? process.env, input.thresholdUsd);
  const estimatedUsd =
    typeof input.estimatedUsd === "number" && Number.isFinite(input.estimatedUsd) && input.estimatedUsd > 0
      ? roundUsd(input.estimatedUsd)
      : null;
  if (thresholdUsd === null || estimatedUsd === null || !(estimatedUsd > thresholdUsd)) {
    return { confirmed: true, estimatedUsd, thresholdUsd };
  }
  if (readConfirmCost(input.body)) {
    return { confirmed: true, estimatedUsd, thresholdUsd };
  }
  reportAuditEvent({
    tenantId: input.tenant.tenantId,
    orgId: input.tenant.organizationId,
    event: "limit.hit",
    actorKind: actorKindOf(input.tenant),
    actorId: input.tenant.userId ?? null,
    outcome: "denied",
    rule: "high_cost_confirmation",
  });
  const cheaperAlternative = input.cheaperAlternative ?? null;
  const message = `Estimated cost (${formatUsd(estimatedUsd)}) exceeds the ${formatUsd(thresholdUsd)} confirmation threshold for ${input.model}. Resend with confirmCost: true to proceed.`;
  const error = new SpendGuardError(COST_CONFIRMATION_REQUIRED_CODE, message, 409, {
    headers: input.headers,
    extra: {
      estimatedUsd,
      thresholdUsd: roundUsd(thresholdUsd),
      model: input.model,
      cheaperAlternative,
    },
  });
  return { confirmed: false, error };
}

// ----------------------------------------------------------------------------- (e) unified guard & scope

type GuardScope = {
  readonly tenantKey: string;
  readonly workspaceId: string;
  readonly gatewayKey: string | null;
  readonly bucket: GenerativeBucket;
  /** Unclaimed outer reservation micros that a first nested child call may reuse without double-reserving. */
  availableOuterMicros: number;
};

const guardScope = new AsyncLocalStorage<GuardScope>();

function matchingGuard(tenant: TenantContext): GuardScope | undefined {
  const outer = guardScope.getStore();
  return outer && outer.tenantKey === tenantKey(tenant) && outer.workspaceId === tenant.workspaceId
    && outer.gatewayKey === gatewaySpendKey(tenant) ? outer : undefined;
}

export function withGenerativeGuardScope<T>(
  tenant: TenantContext,
  bucket: GenerativeBucket,
  fn: () => T,
  options: { readonly reservedMicros?: number } = {},
): T {
  const initial =
    typeof options.reservedMicros === "number" && Number.isFinite(options.reservedMicros) && options.reservedMicros > 0
      ? Math.round(options.reservedMicros)
      : 0;
  return withGatewaySpendKey(tenant, () => guardScope.run({
    tenantKey: tenantKey(tenant),
    workspaceId: tenant.workspaceId,
    gatewayKey: gatewaySpendKey(tenant),
    bucket,
    availableOuterMicros: initial,
  }, fn));
}

export function inferGenerativeBucket(path: string): GenerativeBucket {
  const normalized = path.split("?")[0]?.toLowerCase() ?? "";
  if (
    normalized === "/api/v1/images" ||
    normalized === "/api/v1/videos" ||
    normalized === "/api/v1/music" ||
    /^\/api\/v1\/edit\/projects\/[^/]+\/generate$/.test(normalized)
  ) {
    return "media";
  }
  return "text";
}

export interface GenerativeRouteGuardOptions {
  readonly bucket?: GenerativeBucket;
  readonly estimatedUsd?: number | null;
  readonly highCost?: Omit<HighCostCheckInput, "tenant" | "body" | "headers">;
  readonly env?: EnvLike;
  readonly nowMs?: number;
  readonly active?: boolean;
  readonly keyId?: string;
}

export type GenerativeRouteGuardResult =
  | { readonly ok: false; readonly response: HostJsonResult }
  | {
      readonly ok: true;
      readonly bucket: GenerativeBucket;
      readonly headers: Record<string, string>;
      readonly release: () => void;
      readonly reservedMicros: number;
    };

/**
 * Reusable HTTP-route guard combining generative RPM throttling, optional `>$1` high-cost
 * confirmation, and daily/monthly spend-quota reservation.
 *
 * Designed so both owned handlers and post-merge `router.ts` / `handlers/knowledge.ts` can wire it
 * in a few lines without duplicating policy.
 */
export function enforceGenerativeRouteGuard(
  request: Pick<HostRequest, "method" | "path" | "body" | "headers">,
  tenant: TenantContext,
  options: GenerativeRouteGuardOptions = {},
): GenerativeRouteGuardResult {
  const bucket = options.bucket ?? inferGenerativeBucket(request.path);
  const rate = checkGenerativeRateLimit(tenant, bucket, {
    env: options.env,
    nowMs: options.nowMs,
    active: options.active,
    keyId: options.keyId,
  });
  if (!rate.allowed) {
    return { ok: false, response: spendGuardResponse(rate.error) };
  }

  if (options.highCost) {
    const confirm = requireHighCostConfirmation({
      tenant,
      body: request.body,
      model: options.highCost.model,
      estimatedUsd: options.highCost.estimatedUsd,
      cheaperAlternative: options.highCost.cheaperAlternative,
      env: options.highCost.env ?? options.env,
      thresholdUsd: options.highCost.thresholdUsd,
      headers: rate.headers,
    });
    if (!confirm.confirmed) {
      return { ok: false, response: spendGuardResponse(confirm.error) };
    }
  }

  const spend = admitGenerativeSpend(tenant, {
    estimatedUsd: options.estimatedUsd ?? options.highCost?.estimatedUsd,
    env: options.env,
    nowMs: options.nowMs,
    active: options.active,
  });
  if (!spend.allowed) {
    const mergedHeaders = { ...rate.headers, ...spend.headers };
    const response: HostJsonResult = {
      type: "json",
      status: spend.error.status,
      body: spend.error.payload,
      headers: mergedHeaders,
    };
    return { ok: false, response };
  }

  return { ok: true, bucket, headers: rate.headers, release: spend.release, reservedMicros: spend.reservedMicros };
}

/**
 * Internal entrypoint guard for `runs.ts`, `job-regen.ts`, `team-propose.ts`, and `voice/ask.ts`.
 *
 * When already inside an outer route's `withGenerativeGuardScope` for the same tenant, avoids
 * burning a second RPM token on multi-step sub-calls, reuses any unclaimed outer reservation
 * credit before adding incremental in-flight spend (so a single guarded call is never
 * double-reserved while concurrent or higher-cost nested calls still reserve their delta), and
 * always checks daily/monthly caps. When called directly (bypassing owned HTTP handlers),
 * enforces BOTH generative RPM AND spend quota reservation.
 */
export function admitInternalGenerativeCall(
  tenant: TenantContext,
  options: {
    readonly bucket?: GenerativeBucket;
    readonly estimatedUsd?: number | null;
    readonly env?: EnvLike;
    readonly nowMs?: number;
    readonly active?: boolean;
  } = {},
): () => void {
  const outer = matchingGuard(tenant);
  if (outer) {
    const env = options.env ?? process.env;
    const reserveMicros =
      typeof options.estimatedUsd === "number" && Number.isFinite(options.estimatedUsd) && options.estimatedUsd > 0
        ? Math.max(1, Math.round(options.estimatedUsd * MICROS_PER_USD))
        : FALLBACK_UNPRICED_RESERVE_MICROS;
    const claimedOuter = Math.min(reserveMicros, Math.max(0, outer.availableOuterMicros));
    const extraMicros = reserveMicros - claimedOuter;
    const spend = admitGenerativeSpendMicros(tenant, extraMicros, {
      env,
      nowMs: options.nowMs,
      active: options.active,
    });
    if (!spend.allowed) {
      throw spend.error;
    }
    outer.availableOuterMicros -= claimedOuter;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      outer.availableOuterMicros += claimedOuter;
      spend.release();
    };
  }
  const bucket = options.bucket ?? "text";
  const rate = checkGenerativeRateLimit(tenant, bucket, {
    env: options.env,
    nowMs: options.nowMs,
    active: options.active,
  });
  if (!rate.allowed && rate.error) {
    throw rate.error;
  }
  const spend = admitGenerativeSpend(tenant, {
    estimatedUsd: options.estimatedUsd,
    env: options.env,
    nowMs: options.nowMs,
    active: options.active,
  });
  if (!spend.allowed) {
    throw spend.error;
  }
  return spend.release;
}

/**
 * Run `fn` inside a generative guard scope for `tenant` so multi-batch internal loops
 * (such as lazy stale-vector migration) check the generative rate limit once rather than burning
 * an RPM token on every batch, while still enforcing daily/monthly spend caps per batch via
 * `admitInternalGenerativeCall`.
 *
 * If already inside an outer guard scope for the same tenant, reuses it unchanged (preserving
 * any unclaimed `availableOuterMicros`). Otherwise checks the rate limit up front and opens a
 * fresh scope with `reservedMicros: 0` so each nested batch reserves its own spend.
 */
export function withInternalGenerativeRateScope<T>(
  tenant: TenantContext,
  bucket: GenerativeBucket,
  fn: () => T,
  options: { readonly env?: EnvLike; readonly nowMs?: number; readonly active?: boolean } = {},
): T {
  if (matchingGuard(tenant)) {
    return fn();
  }
  const rate = checkGenerativeRateLimit(tenant, bucket, {
    env: options.env,
    nowMs: options.nowMs,
    active: options.active,
  });
  if (!rate.allowed && rate.error) {
    throw rate.error;
  }
  return withGenerativeGuardScope(tenant, bucket, fn, { reservedMicros: 0 });
}

/**
 * Spend-cap-only admission for internal helper calls such as query embeddings (`embedQuery`).
 *
 * When already inside an outer `withGenerativeGuardScope` for `tenant`, delegates to
 * `admitInternalGenerativeCall` so it reuses any unclaimed outer reservation while enforcing the
 * live daily/monthly cap. Outside a guard scope, checks daily/monthly spend caps without consuming
 * a generative RPM token (no-op when no spend cap is configured).
 */
export function admitGenerativeSpendOnly(
  tenant: TenantContext,
  options: {
    readonly estimatedUsd?: number | null;
    readonly env?: EnvLike;
    readonly nowMs?: number;
    readonly active?: boolean;
  } = {},
): () => void {
  const outer = matchingGuard(tenant);
  if (outer) {
    return admitInternalGenerativeCall(tenant, { bucket: outer.bucket, ...options });
  }
  const spend = admitGenerativeSpend(tenant, options);
  if (!spend.allowed) {
    throw spend.error;
  }
  return spend.release;
}

/** Test hook: clears all in-memory RPM buckets, in-flight reservations, and spike dedupe stamps. */
export function resetSpendGuardState(): void {
  genLimiters = null;
  inFlightReservations.clear();
  spikeAlertedAt.clear();
}
