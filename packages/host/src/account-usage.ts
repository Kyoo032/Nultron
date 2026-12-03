import {
  asRunUsageRecord,
  buildUsageBuckets,
  fetchPricingCatalog,
  isServerMode,
  listUsageBucketFrames,
  loadThisKeyState,
  usageBucketKey,
  type PricingCatalog,
  type RunUsageRecord,
  type StoredSecrets,
  type ThisKeyState,
  type TimestampedRunUsage,
  resolveProviderKeys,
  type UsageRange,
} from "@agentforge/core";
import type { TenantContext } from "@agentforge/core";
import { createHash } from "node:crypto";
import { listDeskUsage, listTimedDeskUsage } from "./desk-usage";
import { listJobUsageRecords, listTimedJobUsage } from "./tenant-usage";
import { listRunUsage } from "./threads";

/**
 * Job, media and edit-agent spend used to be read out of `desk-usage.json` — one global file with
 * no tenant dimension. Since Phase 5 lane A it is read out of the tenant-scoped `tenant_usage`
 * ledger instead, and nothing writes the file any more.
 *
 * The file is still read here so a desktop that has been generating since before the migration
 * keeps the history it can already see. The two cannot double-count: every row written from now on
 * goes to the ledger and none to the file.
 *
 * Phase 3 lane D scopes that legacy read by tenant as well. The local tenant's path is the
 * pre-Phase-3 one, so a desktop's history is unchanged; any other tenant has no such file and gets
 * nothing, rather than the install's rows showing up on a hosted tenant's usage screen.
 *
 * Media rows (images, videos) are metered and priced in the ledger but do not appear on this
 * screen yet: a `RunUsageRecord` has nowhere to put an image or a second, and widening
 * `AccountUsagePayload` is account-screen work that lane A deliberately leaves open. See
 * docs/internal/web-phase5-lane-a.md.
 */
function deskRecords(tenant: TenantContext): RunUsageRecord[] {
  return [...listJobUsageRecords(tenant), ...legacyDeskUsage(tenant)];
}

/**
 * SR-163, review round. `desk-usage.json` is one file per tenant id, and on the hosted server the tenant is
 * the white-label partner every company sits under; the rows in it name no company. Nothing has written it
 * since the ledger landed, so on the server it holds nothing, and a file that arrived anyway (a restored
 * data dir, a copied desk volume) must not be shown to whichever company asks first. A desk keeps reading
 * it: that is its own history, from before the ledger.
 */
function legacyDeskUsage(tenant: TenantContext): RunUsageRecord[] {
  return isServerMode() ? [] : listDeskUsage(tenant.tenantId);
}

function legacyTimedDeskUsage(tenant: TenantContext): TimestampedRunUsage[] {
  return isServerMode() ? [] : listTimedDeskUsage(tenant.tenantId);
}

const PRICING_TTL_MS = 10 * 60 * 1000;
const THIS_KEY_TTL_MS = 2 * 60 * 1000;

const MAX_PRICING_CACHE_ENTRIES = 16;

const pricingCache = new Map<string, { at: number; catalog: PricingCatalog }>();
let thisKeyCache: { at: number; id: string; state: ThisKeyState } | null = null;

function normalizePricingCacheKey(baseURL: string | undefined): string {
  const trimmed = baseURL?.trim().replace(/\/+$/, "") || "";
  if (!trimmed) {
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) {
      break;
    }
    map.delete(oldest.value);
  }
  map.set(key, value);
}

/**
 * The gateway key travels on every call below, so the endpoint must be the pinned one and never the
 * owner-stored `openaiBaseUrl`: `resolveProviderKeys` is the single place that decides it.
 */
function gatewayBaseUrlFor(settings: StoredSecrets): string | undefined {
  return resolveProviderKeys(settings).openaiBaseUrl;
}

function thisKeyCacheId(baseURL: string | undefined, apiKey: string | undefined): string {
  const key = apiKey?.trim() ?? "";
  const url = baseURL?.trim() ?? "";
  if (!key) {
    return `${url}::needs_key`;
  }
  return `${url}::${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

export function clearThisKeyCache(): void {
  thisKeyCache = null;
}

/**
 * What a customer may be told about the gateway key's quota (DFIND-230): how much of it is used, as
 * a whole percentage, and nothing in money. Token quota is never shown as dollars (Rizky,
 * 2026-11-26 11:27 WIB), so the USD figures the gateway reports stay on the host.
 *
 * SEC-07 is kept by construction: the key's internal label (`name`) is not copied either.
 */
export type CustomerThisKeyState =
  | { status: "needs_key" }
  | { status: "ok"; data: { usedPercent: number | null; unlimited: boolean } }
  | Extract<ThisKeyState, { status: "error" }>;

/** Whole per cent of the key's quota used, 0–100; `null` when the gateway reports no limit to divide by. */
export function quotaUsedPercent(used: number, remaining: number | null, unlimited: boolean): number | null {
  if (unlimited || remaining === null || !Number.isFinite(remaining)) {
    return null;
  }
  const spent = Number.isFinite(used) ? Math.max(0, used) : 0;
  const total = spent + Math.max(0, remaining);
  // Zero capacity is not a measurement: a gateway that reports 0 used and 0 available has an
  // undefined percentage, and "0% used" would draw an empty meter on a key with no room left.
  if (total <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((spent / total) * 100)));
}

export function customerThisKey(state: ThisKeyState): CustomerThisKeyState {
  if (state.status !== "ok") {
    return state;
  }
  const { usedUsd, remainingUsd, unlimited } = state.data;
  return { status: "ok", data: { usedPercent: quotaUsedPercent(usedUsd, remainingUsd, unlimited), unlimited } };
}

async function thisKeyFor(settings: StoredSecrets): Promise<CustomerThisKeyState> {
  const providerKeys = resolveProviderKeys(settings);
  const baseURL = providerKeys.openaiBaseUrl;
  const apiKey = providerKeys.openai;
  const id = thisKeyCacheId(baseURL, apiKey);
  if (thisKeyCache && thisKeyCache.id === id && Date.now() - thisKeyCache.at < THIS_KEY_TTL_MS) {
    return customerThisKey(thisKeyCache.state);
  }
  const state = await loadThisKeyState({
    baseURL,
    apiKey,
  });
  thisKeyCache = { at: Date.now(), id, state };
  return customerThisKey(state);
}

/** One model's token use on this desk. Tokens only: usage is never shown to a customer in money (DFIND-230). */
export type DeskModelTokensPayload = {
  model: string;
  runCount: number;
  inputTokens: number;
  outputTokens: number;
};

export type DeskTokensPayload = {
  runCount: number;
  modelCount: number;
  inputTokens: number;
  outputTokens: number;
  byModel: DeskModelTokensPayload[];
};

export type AccountUsagePayload = {
  thisKey: CustomerThisKeyState;
  desk: DeskTokensPayload;
};

export type UsageBucketTokens = {
  key: string;
  label: string;
  models: DeskModelTokensPayload[];
};

export type RangeUsagePayload = {
  range: UsageRange;
  thisKey: CustomerThisKeyState;
  desk: DeskTokensPayload;
  buckets: UsageBucketTokens[];
};

function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Per-model token totals, heaviest first, and the desk totals over them. Needs no price catalog. */
export function deskTokens(records: readonly RunUsageRecord[]): DeskTokensPayload {
  const groups = new Map<string, DeskModelTokensPayload>();
  for (const record of records) {
    const row = groups.get(record.model) ?? { model: record.model, runCount: 0, inputTokens: 0, outputTokens: 0 };
    row.runCount += 1;
    row.inputTokens += tokenCount(record.inputTokens);
    row.outputTokens += tokenCount(record.outputTokens);
    groups.set(record.model, row);
  }
  const byModel = [...groups.values()].sort(
    (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || a.model.localeCompare(b.model),
  );
  return {
    runCount: byModel.reduce((sum, row) => sum + row.runCount, 0),
    modelCount: byModel.length,
    inputTokens: byModel.reduce((sum, row) => sum + row.inputTokens, 0),
    outputTokens: byModel.reduce((sum, row) => sum + row.outputTokens, 0),
    byModel,
  };
}

/** A failed pricing fetch is remembered per gateway too, so an offline desk pays the timeout once, not per request. */
const PRICING_FAIL_TTL_MS = 2 * 60 * 1000;
const pricingFailure = new Map<string, { at: number; error: unknown }>();
const pricingInFlight = new Map<string, Promise<PricingCatalog | null>>();

export function clearPricingCache(): void {
  pricingCache.clear();
  pricingFailure.clear();
  pricingInFlight.clear();
}

async function pricingFor(baseURL: string | undefined): Promise<PricingCatalog> {
  const key = normalizePricingCacheKey(baseURL);
  const now = Date.now();
  const cached = pricingCache.get(key);
  if (cached && now - cached.at < PRICING_TTL_MS) {
    return cached.catalog;
  }
  const failed = pricingFailure.get(key);
  if (failed && now - failed.at < PRICING_FAIL_TTL_MS) {
    throw failed.error;
  }
  try {
    const catalog = await fetchPricingCatalog({ baseURL });
    setBoundedMap(pricingCache, key, { at: Date.now(), catalog }, MAX_PRICING_CACHE_ENTRIES);
    pricingFailure.delete(key);
    return catalog;
  } catch (error) {
    setBoundedMap(pricingFailure, key, { at: Date.now(), error }, MAX_PRICING_CACHE_ENTRIES);
    throw error;
  }
}

/**
 * Catalog already in memory for `baseURL`, or null. Never fetches: synchronous metering paths call
 * this and must not block on network I/O.
 */
export function cachedPricingCatalog(baseURL: string | undefined): PricingCatalog | null {
  const key = normalizePricingCacheKey(baseURL);
  const cached = pricingCache.get(key);
  if (cached && Date.now() - cached.at < PRICING_TTL_MS) {
    return cached.catalog;
  }
  return null;
}

/**
 * PRD-3: return the cached gateway pricing catalog, or perform one coalesced refresh on a cold
 * cache instead of silently returning `null`. Skips network in stub runtime unless `allowStub` is
 * set, and fails soft (`null`) if the gateway is unreachable.
 */
export async function loadPricingCatalog(
  baseURL: string | undefined,
  options?: { readonly allowStub?: boolean },
): Promise<PricingCatalog | null> {
  const hit = cachedPricingCatalog(baseURL);
  if (hit) {
    return hit;
  }
  if (process.env.AGENTFORGE_RUNTIME === "stub" && !options?.allowStub) {
    return null;
  }
  const key = normalizePricingCacheKey(baseURL);
  const pending = pricingInFlight.get(key);
  if (pending) {
    return pending;
  }
  const request = pricingFor(baseURL)
    .then((catalog) => catalog)
    .catch(() => null)
    .finally(() => {
      pricingInFlight.delete(key);
    });
  pricingInFlight.set(key, request);
  return request;
}

export async function loadLocalAccountUsage(
  settings: StoredSecrets,
  tenant: TenantContext,
): Promise<AccountUsagePayload> {
  const runRows = await listRunUsage(tenant);
  const fromRuns: RunUsageRecord[] = [];
  for (const row of runRows) {
    const record = asRunUsageRecord(row.usage);
    if (record) {
      fromRuns.push(record);
    }
  }
  return {
    thisKey: resolveProviderKeys(settings).openai
      ? { status: "error", message: "This-key usage updates after you generate." }
      : { status: "needs_key" },
    desk: deskTokens([...fromRuns, ...deskRecords(tenant)]),
  };
}

export async function loadAccountUsage(settings: StoredSecrets, tenant: TenantContext): Promise<AccountUsagePayload> {
  // The price catalog is no longer shown here, but loading it keeps `cachedPricingCatalog` warm for
  // the metering hot path (`usage-record.ts`). Started alongside this-key so an offline desk pays one
  // timeout, not two in a row (this sits on GET /settings, which the app shell waits for).
  const pricingEarly = resolveProviderKeys(settings).openai
    ? pricingFor(gatewayBaseUrlFor(settings)).catch(() => null)
    : null;
  const [thisKey, runRows] = await Promise.all([thisKeyFor(settings), listRunUsage(tenant)]);
  const fromRuns: RunUsageRecord[] = [];
  for (const row of runRows) {
    const record = asRunUsageRecord(row.usage);
    if (record) {
      fromRuns.push(record);
    }
  }
  if (pricingEarly) {
    await pricingEarly;
  }
  return { thisKey, desk: deskTokens([...fromRuns, ...deskRecords(tenant)]) };
}

function emptyBuckets(range: UsageRange, now: Date): UsageBucketTokens[] {
  return listUsageBucketFrames(range, now).map((frame) => ({
    key: frame.key,
    label: frame.label,
    models: [],
  }));
}

function timedDeskInRange(tenant: TenantContext, range: UsageRange, now: Date): TimestampedRunUsage[] {
  const keySet = new Set(listUsageBucketFrames(range, now).map((frame) => frame.key));
  const timed: TimestampedRunUsage[] = [];
  for (const row of [...listTimedJobUsage(tenant), ...legacyTimedDeskUsage(tenant)]) {
    if (!keySet.has(usageBucketKey(row.startedAt, range))) {
      continue;
    }
    timed.push(row);
  }
  return timed;
}

function timedRunsInRange(
  rows: Array<{ usage: unknown; startedAt: Date | null }>,
  range: UsageRange,
  now: Date,
): TimestampedRunUsage[] {
  const keySet = new Set(listUsageBucketFrames(range, now).map((frame) => frame.key));
  const timed: TimestampedRunUsage[] = [];
  for (const row of rows) {
    if (!row.startedAt) {
      continue;
    }
    const record = asRunUsageRecord(row.usage);
    if (!record) {
      continue;
    }
    const startedAt = row.startedAt instanceof Date ? row.startedAt : new Date(row.startedAt);
    if (Number.isNaN(startedAt.getTime())) {
      continue;
    }
    if (!keySet.has(usageBucketKey(startedAt, range))) {
      continue;
    }
    timed.push({ ...record, startedAt });
  }
  return timed;
}

/** Timestamped SQLite runs, plus tenant ledger rows and any legacy desk-usage.json rows. Tokens only. */
export async function loadRangeUsage(
  settings: StoredSecrets,
  tenant: TenantContext,
  range: UsageRange,
  now = new Date(),
): Promise<RangeUsagePayload> {
  const [thisKey, runRows] = await Promise.all([thisKeyFor(settings), listRunUsage(tenant)]);
  const timed = [...timedRunsInRange(runRows, range, now), ...timedDeskInRange(tenant, range, now)];

  if (!resolveProviderKeys(settings).openai && timed.length === 0) {
    return { range, thisKey, desk: deskTokens([]), buckets: emptyBuckets(range, now) };
  }

  // Not shown, but kept warm for metering (see `loadAccountUsage`).
  if (resolveProviderKeys(settings).openai) {
    await pricingFor(gatewayBaseUrlFor(settings)).catch(() => null);
  }

  return {
    range,
    thisKey,
    desk: deskTokens(timed),
    // Bucketing ignores prices; the catalog argument only fills the USD figures dropped below.
    buckets: buildUsageBuckets(timed, range, null, now).map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      models: bucket.models.map((row) => ({
        model: row.model,
        runCount: row.runCount,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
      })),
    })),
  };
}
