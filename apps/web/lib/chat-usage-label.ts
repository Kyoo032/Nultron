import { t } from "./i18n";

/**
 * The chat chip's quota line: how much of the key's quota is used, as a whole percentage.
 * Never money (DFIND-230). `null` when there is no percentage to show.
 */
export function quotaUsageLabel(usedPercent: number | null | undefined): string | null {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) {
    return null;
  }
  const percent = Math.min(100, Math.max(0, Math.round(usedPercent)));
  return t("chat.usage.percentUsed", { percent });
}
