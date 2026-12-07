/**
 * Strict SPA route allowlist shared by `apps/web/server.ts` and preview servers (SEC-08).
 *
 * Pure module with zero Node/host imports so it is safely importable from both server entrypoints
 * and renderer/unit tests. Any unknown path, dotfile, reserved prefix (`/api`, `/v1`, `/assets`,
 * `/brand`), traversal, or file-extension probe returns `false` so the server answers `404`
 * instead of serving `200 text/html` (`index.html`).
 */

export const VALID_DASHBOARD_STUDIOS: ReadonlySet<string> = new Set([
  "images",
  "videos",
  "edit",
  "music",
  "presentations",
  "documents",
  "market",
  "finance",
  "data",
  "legal",
  "research",
  "meeting",
  "education",
]);

export const EXACT_SPA_ROUTES: ReadonlySet<string> = new Set([
  "/",
  "/chat",
  "/agents",
  "/documents",
  "/research",
  "/finance",
  "/data",
  "/market",
  "/images",
  "/videos",
  "/music",
  "/edit",
  "/presentations",
  "/education",
  "/legal",
  "/meeting",
  "/dashboard",
  "/settings",
  "/usage",
  "/workspaces",
  "/team",
  "/knowledge",
  "/users",
  "/channels",
  "/customers",
  "/mcp",
  "/activity",
  "/data-sources",
  "/approvals",
  "/sign-in",
  "/auth/callback",
  "/pricing",
  "/workspace",
]);

const DOTFILE_PATTERN = /(^|\/)\./;
const RESERVED_PREFIX_PATTERNS: readonly RegExp[] = [
  /^\/api(?:\/|$)/i,
  /^\/v1(?:\/|$)/i,
  /^\/assets(?:\/|$)/i,
  /^\/brand(?:\/|$)/i,
];
const FILE_EXTENSION_PATTERN = /\.[a-z0-9]{1,10}$/i;
const ENCODED_DANGEROUS_PATTERN = /%(?:00|2e|2f|5c)/i;
const DASHBOARD_STUDIO_PATTERN = /^\/dashboard\/([a-z-]+)$/;
const STUDIO_WILDCARD_PATTERN = /^\/studio(?:\/[a-zA-Z0-9_-]+)*$/;
const AGENTS_WILDCARD_PATTERN = /^\/agents(?:\/[a-zA-Z0-9_-]+)*$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function failsHardRejects(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\") || hasControlChar(value)) {
    return true;
  }
  if (DOTFILE_PATTERN.test(value) || value.split("/").includes("..")) {
    return true;
  }
  for (const pattern of RESERVED_PREFIX_PATTERNS) {
    if (pattern.test(value)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` ONLY when `pathname` matches a real React Router SPA route in `apps/web/src/App.tsx`.
 * Rejects dotfiles, traversal, backslashes, reserved API/asset prefixes, file extensions, and unknown paths.
 */
export function isAllowedSpaPath(pathname: string): boolean {
  if (!pathname || typeof pathname !== "string") {
    return false;
  }
  const pathOnly = pathname.split("?")[0]?.split("#")[0] ?? "";
  if (failsHardRejects(pathOnly) || ENCODED_DANGEROUS_PATTERN.test(pathOnly)) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return false;
  }
  if (failsHardRejects(decoded)) {
    return false;
  }
  const trimmed = decoded.length > 1 ? decoded.replace(/\/+$/, "") : decoded;
  if (!trimmed || trimmed.includes("//") || FILE_EXTENSION_PATTERN.test(trimmed)) {
    return false;
  }
  if (EXACT_SPA_ROUTES.has(trimmed)) {
    return true;
  }
  const studioMatch = DASHBOARD_STUDIO_PATTERN.exec(trimmed);
  if (studioMatch) {
    return VALID_DASHBOARD_STUDIOS.has(studioMatch[1] ?? "");
  }
  if (STUDIO_WILDCARD_PATTERN.test(trimmed)) {
    return true;
  }
  if (AGENTS_WILDCARD_PATTERN.test(trimmed)) {
    return true;
  }
  return false;
}
