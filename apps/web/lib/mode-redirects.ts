import { redirectIfHiddenMode as redirectCoreIfHiddenMode, type ProductMode } from "@agentforge/core/product-modes";

/**
 * Web shell route parking. `/agents` is a live product surface in the unified agents shell, while the
 * retired custom-agent studio stays parked in core for hosts and legacy callers.
 */
export function redirectIfHiddenMode(path: string, visible: ProductMode[]): string | null {
  if (path === "/agents" || path.startsWith("/agents/")) {
    return null;
  }
  return redirectCoreIfHiddenMode(path, visible);
}
