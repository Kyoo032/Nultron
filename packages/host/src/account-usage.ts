import {
  asRunUsageRecord,
  buildUsageBuckets,
  estimateDeskByModel,
  estimateDeskUsd,
  fetchPricingCatalog,
  formatUsd,
  isServerMode,
  listUsageBucketFrames,
  loadThisKeyState,
  summarizeUsageDesk,
  usageBucketKey,
  type DeskModelSpend,
  type PricingCatalog,
  type RunUsageRecord,
  type StoredSecrets,
  type ThisKeyState,
  type TimestampedRunUsage,
  type UsageBucket,
  redactSecrets,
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

let pricingCache: { at: number; baseURL: string; catalog: PricingCatalog } | null = null;
let thisKeyCache: { at: number; id: string; state: ThisKeyState } | null = null;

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
 * SEC-07: never expose the gateway key's internal label (`thisKey.data.name`) on `/api/v1/settings`
 * or `/api/v1/usage`. Zero UI consumers read it, and it leaks operator/tenant naming metadata.
 */
function stripThisKeyName(state: ThisKeyState): ThisKeyState {
  if (state.status !== "ok") {
    return state;
  }
  const { name: _dropped, ...safeData } = state.data;
  return { status: "ok", data: safeData };
}

async function thisKeyFor(settings: StoredSecrets): Promise<ThisKeyState> {
  const baseURL = gatewayBaseUrlFor(settings);
  const id = thisKeyCacheId(baseURL, settings.openaiApiKey);
  if (thisKeyCache && thisKeyCache.id === id && Date.now() - thisKeyCache.at < THIS_KEY_TTL_MS) {
    return thisKeyCache.state;
  }
  const state = stripThisKeyName(
    await loadThisKeyState({
      baseURL,
      apiKey: settings.openaiApiKey,
    }),
  );
  thisKeyCache = { at: Date.now(), id, state };
  return state;
}

export type DeskModelSpendPayload = {
  model: string;
  usd: number;
  display: string;
  runCount: number;
  inputTokens: number;
  outputTokens: number;
  unknown: boolean;
};

export type AccountUsagePayload = {
  thisKey: ThisKeyState;
  desk: {
    usd: number;
    display: string;
    unknownCount: number;
    pricedCount: number;
    byModel: DeskModelSpendPayload[];
    error?: string;
  };
};

export type RangeUsagePayload = {
  range: UsageRange;
  thisKey: ThisKeyState;
  desk: {
    usd: number;
    display: string;
    unknownCount: number;
    pricedCount: number;
    modelCount: number;
    byModel: DeskModelSpendPayload[];
    error?: string;
  };
  buckets: UsageBucket[];
};

function serializeByModel(rows: DeskModelSpend[]): DeskModelSpendPayload[] {
  return rows.map((row) => ({
    model: row.model,
    usd: row.usd,
    display: row.usd > 0 ? formatUsd(row.usd) : row.unknown ? "—" : formatUsd(0),
    runCount: row.runCount,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    unknown: row.unknown,
  }));
}

/** A failed pricing fetch is remembered too, so an offline desk pays the timeout once, not per request. */
const PRICING_FAIL_TTL_MS = 2 * 60 * 1000;
let pricingFailure: { at: number; baseURL: string; error: unknown } | null = null;
const pricingInFlight = new Map<string, Promise<PricingCatalog | null>>();

export function clearPricingCache(): void {
  pricingCache = null;
  pricingFailure = null;
  pricingInFlight.clear();
}

async function pricingFor(baseURL: string | undefined): Promise<PricingCatalog> {
  const key = baseURL?.trim() || "";
  if (pricingCache && pricingCache.baseURL === key && Date.now() - pricingCache.at < PRICING_TTL_MS) {
    return pricingCache.catalog;
  }
  if (pricingFailure && pricingFailure.baseURL === key && Date.now() - pricingFailure.at < PRICING_FAIL_TTL_MS) {
    throw pricingFailure.error;
  }
  try {
    const catalog = await fetchPricingCatalog({ baseURL });
    pricingCache = { at: Date.now(), baseURL: key, catalog };
    pricingFailure = null;
    return catalog;
  } catch (error) {
    pricingFailure = { at: Date.now(), baseURL: key, error };
    throw error;
  }
}

/**
 * Catalog already in memory, or null. Never fetches: synchronous metering paths call this and must
 * not block on network I/O.
 */
export function cachedPricingCatalog(baseURL: string | undefined): PricingCatalog | null {
  const key = baseURL?.trim() || "";
  if (pricingCache && pricingCache.baseURL === key && Date.now() - pricingCache.at < PRICING_TTL_MS) {
    return pricingCache.catalog;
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
  const key = baseURL?.trim() || "";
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
  const records = [...fromRuns, ...deskRecords(tenant)];
  const unknownCount = records.length;
  return {
    thisKey: settings.openaiApiKey
      ? { status: "error", message: "This-key spend updates after you generate." }
      : { status: "needs_key" },
    desk: {
      usd: 0,
      display: formatUsd(0),
      unknownCount,
      pricedCount: 0,
      byModel: [],
    },
  };
}

export async function loadAccountUsage(settings: StoredSecrets, tenant: TenantContext): Promise<AccountUsagePayload> {
  // With a key both gateway calls are needed; start pricing alongside this-key so an offline desk pays
  // one timeout, not two in a row (this sits on GET /settings, which the app shell waits for).
  const pricingEarly = settings.openaiApiKey
    ? pricingFor(gatewayBaseUrlFor(settings)).then(
        (catalog) => ({ catalog, error: null as unknown }),
        (error: unknown) => ({ catalog: null, error }),
      )
    : null;
  const [thisKey, runRows] = await Promise.all([thisKeyFor(settings), listRunUsage(tenant)]);
  const fromRuns: RunUsageRecord[] = [];
  for (const row of runRows) {
    const record = asRunUsageRecord(row.usage);
    if (record) {
      fromRuns.push(record);
    }
  }
  const records = [...fromRuns, ...deskRecords(tenant)];

  if (!settings.openaiApiKey && records.length === 0) {
    return {
      thisKey,
      desk: {
        usd: 0,
        display: formatUsd(0),
        unknownCount: 0,
        pricedCount: 0,
        byModel: [],
      },
    };
  }

  try {
    const early = pricingEarly ? await pricingEarly : null;
    if (early?.error) {
      throw early.error;
    }
    const catalog = early?.catalog ?? (await pricingFor(gatewayBaseUrlFor(settings)));
    const desk = estimateDeskUsd(records, catalog);
    return {
      thisKey,
      desk: {
        usd: desk.usd,
        display: formatUsd(desk.usd),
        unknownCount: desk.unknownCount,
        pricedCount: desk.pricedCount,
        byModel: serializeByModel(estimateDeskByModel(records, catalog)),
      },
    };
  } catch (error) {
    return {
      thisKey,
      desk: {
        usd: 0,
        display: formatUsd(0),
        unknownCount: 0,
        pricedCount: 0,
        byModel: [],
        error: error instanceof Error ? error.message : "Could not load gateway prices",
      },
    };
  }
}

function emptyBuckets(range: UsageRange, now: Date): UsageBucket[] {
  return listUsageBucketFrames(range, now).map((frame) => ({
    key: frame.key,
    label: frame.label,
    usd: 0,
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

/** Timestamped SQLite runs, plus tenant ledger rows and any legacy desk-usage.json rows. */
export async function loadRangeUsage(
  settings: StoredSecrets,
  tenant: TenantContext,
  range: UsageRange,
  now = new Date(),
): Promise<RangeUsagePayload> {
  const [thisKey, runRows] = await Promise.all([thisKeyFor(settings), listRunUsage(tenant)]);
  const timed = [...timedRunsInRange(runRows, range, now), ...timedDeskInRange(tenant, range, now)];

  if (!settings.openaiApiKey && timed.length === 0) {
    return {
      range,
      thisKey,
      desk: {
        usd: 0,
        display: formatUsd(0),
        unknownCount: 0,
        pricedCount: 0,
        modelCount: 0,
        byModel: [],
      },
      buckets: emptyBuckets(range, now),
    };
  }

  let catalog: PricingCatalog | null = null;
  let pricingError: string | undefined;
  try {
    catalog = await pricingFor(gatewayBaseUrlFor(settings));
  } catch (error) {
    pricingError = redactSecrets(error instanceof Error ? error.message : "Could not load gateway prices");
  }

  const desk = summarizeUsageDesk(timed, catalog);
  return {
    range,
    thisKey,
    desk: {
      usd: desk.usd,
      display: formatUsd(desk.usd),
      unknownCount: desk.unknownCount,
      pricedCount: desk.pricedCount,
      modelCount: desk.modelCount,
      byModel: serializeByModel(desk.byModel),
      ...(pricingError ? { error: pricingError } : {}),
    },
    buckets: buildUsageBuckets(timed, range, catalog, now),
  };
}
