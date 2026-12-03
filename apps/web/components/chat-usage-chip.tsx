"use client";

import { useEffect, useState } from "react";
import { findTier } from "@agentforge/core/plans";
import { Link } from "@/lib/nav";
import { readSettings } from "@/lib/settings-read";
import { useHostCapabilities } from "@/lib/host-capabilities";
import { t } from "@/lib/i18n";
import { parseGatewayGate } from "@/lib/gateway-gate";
import { fetchAccountPlan, type AccountPlan } from "@/lib/plans-api";
import { quotaUsageLabel } from "@/lib/chat-usage-label";

type ThisKeyUsage =
  | { status: "needs_key" }
  | {
      status: "ok";
      data: {
        usedPercent?: number | null;
        unlimited?: boolean;
      };
    }
  | { status: "error"; message: string };

type SettingsUsage = {
  thisKey?: ThisKeyUsage;
};

/**
 * The hosted plan line: the package name, its seats when it has a cap, and — the number the quota
 * ruling is about (DFIND-230) — how much of this month's bundled token quota is used, as a
 * percentage. The percentage comes before the seat count because it is the quota the customer
 * actually watches; the plan name alone hid it in Chat (Devin Review on #314).
 */
/**
 * Where the hosted plan line sends the customer. The licence quota lives on the Settings plan
 * card (`account-plan-quota`); `/usage` meters the gateway key, a different quota with a different
 * period, so the licence number must not link there (Devin Review on #316).
 */
export function hostedPlanHref(): string {
  return "/settings";
}

export function planLabel(plan: AccountPlan): string | null {
  const tier = plan.tierId ? findTier(plan.tierId) : null;
  const name = tier ? t(tier.nameKey) : null;
  if (!name) return null;
  if (plan.quotaUsedPercent !== null) {
    return t("chat.usage.planQuota", { plan: name, percent: plan.quotaUsedPercent });
  }
  if (plan.seatCap !== null) {
    return t("chat.usage.planSeats", { plan: name, used: plan.seatsInUse, cap: plan.seatCap });
  }
  return t("chat.usage.planName", { plan: name });
}

export function ChatUsageChip() {
  const { plans } = useHostCapabilities();
  const [label, setLabel] = useState<string | null>(null);
  const [title, setTitle] = useState<string | undefined>(undefined);
  const [href, setHref] = useState("/usage");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (plans) {
          const plan = await fetchAccountPlan();
          if (!cancelled && plan?.enforced) {
            const next = planLabel(plan);
            if (next) {
              setLabel(next);
              setTitle(undefined);
              setHref(hostedPlanHref());
              return;
            }
          }
        }
        // Shared with the shell's gate read and the other Chat readers: one round trip per load.
        const answer = await readSettings();
        if (!answer.ok || !answer.body) {
          if (!cancelled) setLabel(t("chat.usage.error"));
          return;
        }
        const payload = answer.body as {
          usage?: SettingsUsage;
          gateway?: unknown;
          error?: { message?: string };
        };
        if (cancelled) return;
        if (payload.error) {
          setLabel(t("chat.usage.error"));
          setTitle(payload.error.message);
          setHref("/usage");
          return;
        }
        if (!payload.usage?.thisKey) {
          setLabel(null);
          setHref("/usage");
          return;
        }
        const thisKey = payload.usage.thisKey;
        const gate = parseGatewayGate(payload.gateway);
        if (thisKey.status === "needs_key" && gate?.status === "stub") {
          setLabel(null);
          setTitle(undefined);
          setHref("/usage");
          return;
        }
        if (thisKey.status === "needs_key") {
          setLabel(t("chat.usage.connectKey"));
          setTitle(undefined);
          setHref("/settings");
          return;
        }
        if (thisKey.status === "error") {
          setLabel(t("chat.usage.error"));
          setTitle(thisKey.message);
          setHref("/usage");
          return;
        }
        setHref("/usage");
        if (thisKey.data.unlimited) {
          setLabel(t("chat.usage.unlimited"));
          setTitle(undefined);
          return;
        }
        setLabel(quotaUsageLabel(thisKey.data.usedPercent));
        setTitle(undefined);
      } catch {
        if (!cancelled) setLabel(t("chat.usage.error"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [plans]);

  return (
    <Link
      href={href}
      className="chip wash max-w-full whitespace-nowrap"
      data-testid="chat-usage"
      title={title ?? label ?? undefined}
      style={label === null ? { display: "none" } : undefined}
    >
      <span className="min-w-0 truncate">{label}</span>
    </Link>
  );
}
