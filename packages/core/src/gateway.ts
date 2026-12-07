import {
  assignedGatewayEndpoint,
  assignedGatewayKey,
  gatewayUrlOverride,
  isPreviewGatewayEndpointMisconfigured,
  PINNED_GATEWAY_BASE_URL,
} from "./gateway/pinned";
import type { EnvLike } from "./server-mode";
export { assignedGatewayEndpoint, assignedGatewayKey, isPreviewGatewayEndpointMisconfigured };
import { assertAllowedEndpointUrl } from "./security/tls";

/** Toko Token OpenAI-compatible gateway. Public Nultron’s home inference path. */
export const GATEWAY_NAME = "Toko Token";
/** JSON object mapping endpoint URLs to the display names their assigned users see. */
export const GATEWAY_NAMES_ENV = "AGENTFORGE_GATEWAY_NAMES";
export const GATEWAY_HOST = "api.tokotokenai.com";
/** Pinned: see `gateway/pinned.ts`. Settings cannot change it. */
export const GATEWAY_BASE_URL = PINNED_GATEWAY_BASE_URL;
export const DEFAULT_PRODUCT_NAME = "Nultron";

function envTrim(name: string): string {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Packaged Kemenkeu AI / AIHub Metranet set these before host.cjs loads. Webdev leaves them unset. */
export function resolvedProductName(): string {
  return envTrim("AGENTFORGE_PRODUCT_NAME") || DEFAULT_PRODUCT_NAME;
}

function endpointKey(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * The display name configured for one assigned endpoint, or null when the map does not name it.
 * Malformed JSON, non-objects, blank names and non-string values are ignored rather than fatal:
 * this is operator branding metadata, never a gate.
 */
export function gatewayNameForEndpoint(
  endpoint?: string | null,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env[GATEWAY_NAMES_ENV];
  const asked = endpoint?.trim();
  if (!raw || !asked) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const wanted = endpointKey(asked);
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (endpointKey(key) !== wanted || typeof value !== "string") {
      continue;
    }
    const name = value.trim();
    return name ? name.slice(0, 80) : null;
  }
  return null;
}

export function resolvedGatewayName(endpoint?: string | null): string {
  return (
    gatewayNameForEndpoint(endpoint ?? assignedGatewayEndpoint()) || envTrim("AGENTFORGE_GATEWAY_NAME") || GATEWAY_NAME
  );
}

/**
 * The name of the default virtual agent: the brand's own character (owner, 2026-10-09). It is the
 * product's name unless the brand says otherwise, so the public product needs no setting, and a
 * white label whose character has its own name sets `AGENTFORGE_ASSISTANT_NAME` beside
 * `AGENTFORGE_PRODUCT_NAME`. No brand's character is named in this code.
 */
export function resolvedAssistantName(): string {
  return envTrim("AGENTFORGE_ASSISTANT_NAME") || resolvedProductName();
}

/**
 * The pinned gateway, unless an operator-assigned per-user endpoint or an allowed channel moves it.
 *
 * Resolution order:
 *   1. Per-user operator-assigned gateway endpoint (Nultron admin only, carried on the hosted
 *      portal session and bound to the request via `registerAssignedGatewayEndpointReader`).
 *   2. Packaged brand gateway (`AGENTFORGE_BRAND_GATEWAY_URL`) or dev/test hook
 *      (`AGENTFORGE_GATEWAY_URL`, ignored in packaged builds and production).
 *   3. `PINNED_GATEWAY_BASE_URL`.
 */
export function resolvedGatewayBaseUrl(env: EnvLike = process.env): string {
  return assignedGatewayEndpoint(env) ?? gatewayUrlOverride(env) ?? PINNED_GATEWAY_BASE_URL;
}

export function resolvedGatewayHost(): string {
  try {
    return new URL(resolvedGatewayBaseUrl()).host;
  } catch {
    return GATEWAY_HOST;
  }
}

function matchesLockedGateway(trimmed: string, baseUrl: string, host: string): boolean {
  const locked = stripTrailingSlash(baseUrl).toLowerCase();
  const lockedHost = host.toLowerCase();
  return (
    trimmed === locked ||
    trimmed === `https://${lockedHost}` ||
    trimmed === `https://${lockedHost}/` ||
    trimmed === `https://${lockedHost}/v1`
  );
}

export function isGatewayBaseUrl(raw?: string | null): boolean {
  const trimmed = raw?.trim().replace(/\/+$/, "").toLowerCase() ?? "";
  if (!trimmed) {
    return true;
  }
  if (matchesLockedGateway(trimmed, GATEWAY_BASE_URL, GATEWAY_HOST)) {
    return true;
  }
  const resolved = resolvedGatewayBaseUrl();
  if (resolved.toLowerCase() === GATEWAY_BASE_URL.toLowerCase()) {
    return false;
  }
  return matchesLockedGateway(trimmed, resolved, resolvedGatewayHost());
}

/** Origin for NewAPI paths like `/api/usage/token` and `/api/pricing` (strip `/v1`). */
export function gatewayOriginFromBaseUrl(raw?: string | null): string {
  const trimmed = (raw?.trim() || resolvedGatewayBaseUrl()).replace(/\/+$/, "");
  assertAllowedEndpointUrl(trimmed);
  const parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  let path = parsed.pathname.replace(/\/+$/, "");
  if (/\/v1beta$/i.test(path)) {
    path = path.slice(0, -"/v1beta".length);
  } else if (/\/v1$/i.test(path)) {
    path = path.slice(0, -"/v1".length);
  }
  parsed.pathname = path.length > 0 ? path : "/";
  parsed.search = "";
  parsed.hash = "";
  if (parsed.pathname === "/") {
    return `${parsed.protocol}//${parsed.host}`;
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
}

/** NewAPI quota units per US dollar (Toko Token / NewAPI default). */
export const QUOTA_PER_USD = 500_000;

/** Unknown group: do not guess Value (0.5) or Volc_intl (1.1). */
export const DEFAULT_GROUP_RATIO = 1;

export function quotaToUsd(quota: number, quotaPerUsd = QUOTA_PER_USD): number {
  if (!Number.isFinite(quota) || quotaPerUsd <= 0) {
    return 0;
  }
  return quota / quotaPerUsd;
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) {
    return "—";
  }
  const abs = Math.abs(value);
  if (abs !== 0 && abs < 0.01) {
    const digits = abs < 0.0001 ? 6 : 4;
    return `${value < 0 ? "-" : ""}$${abs.toFixed(digits)}`.replace(/0+$/, "").replace(/\.$/, "");
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}
