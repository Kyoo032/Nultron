"use client";

import { useState } from "react";
import type { ModelStatus } from "@agentforge/core/model-availability";
import type { ModelKind } from "@agentforge/core/gateway-catalog";
import { Button, Card, CardBody, CardHead } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";

/**
 * Which models this key can use, and why the others are missing.
 *
 * The pickers already show only what works; this card is where a person finds out why a model they
 * know of is not there. The host decides (`packages/host/src/model-availability.ts`): it learns from
 * real requests, and the renderer only displays what it was told. The list of models the key cannot
 * use is collapsed, because most days nobody needs it.
 */

export type ModelAvailabilityWire = {
  unavailable: Array<{
    id: string;
    kind: ModelKind;
    status: ModelStatus;
    reason: string;
    checkedAt: string | null;
  }>;
  kinds: Record<string, { offered: number }>;
};

/** The kinds the card counts, in the order a person thinks of them. */
const COUNTED_KINDS = ["chat", "image", "video", "speech", "music", "transcription"] as const;

/** Narrow an answer's `modelAvailability` (or `availability`) field. Anything unreadable is "nothing to show". */
export function availabilityFrom(value: unknown): ModelAvailabilityWire | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as { unavailable?: unknown; kinds?: unknown };
  const unavailable = Array.isArray(record.unavailable)
    ? record.unavailable.flatMap((row) => {
        const item = row as Partial<ModelAvailabilityWire["unavailable"][number]> | null;
        if (!item || typeof item.id !== "string" || typeof item.kind !== "string" || typeof item.status !== "string") {
          return [];
        }
        return [
          {
            id: item.id,
            kind: item.kind,
            status: item.status,
            reason: typeof item.reason === "string" ? item.reason : "",
            checkedAt: typeof item.checkedAt === "string" ? item.checkedAt : null,
          },
        ];
      })
    : [];
  const kinds: ModelAvailabilityWire["kinds"] = {};
  if (record.kinds && typeof record.kinds === "object") {
    for (const [kind, summary] of Object.entries(record.kinds as Record<string, unknown>)) {
      const offered = (summary as { offered?: unknown } | null)?.offered;
      if (typeof offered === "number" && Number.isFinite(offered)) {
        kinds[kind] = { offered };
      }
    }
  }
  return { unavailable, kinds };
}

/** The plain sentence for why one model is not offered. A model the key never listed says so; a learned refusal says what was learned. */
export function reasonKey(row: { status: ModelStatus; reason: string }): string {
  if (row.status === "not_on_key") {
    return row.reason === "not_listed" ? "settings.models.reason.not_listed" : "settings.models.reason.not_on_key";
  }
  if (row.status === "no_channel") {
    return "settings.models.reason.no_channel";
  }
  if (row.status === "account_blocked") {
    return "settings.models.reason.account_blocked";
  }
  if (row.status === "upstream_rejected") {
    return "settings.models.reason.upstream_rejected";
  }
  return "settings.models.reason.not_on_key";
}

const kindLabelKey = (kind: string) => `settings.models.kind.${kind}`;

export function SettingsModelsCard(props: {
  availability: ModelAvailabilityWire | null;
  /** Called with the fresh answer after "Check again". */
  onRefreshed: (next: ModelAvailabilityWire | null) => void;
  hasKey: boolean;
  /** SEC-07: hide the unavailable-models breakdown for non-admins in hosted mode. */
  mayChangeKey?: boolean;
}) {
  const { availability, onRefreshed, hasKey, mayChangeKey = true } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!hasKey || !availability) {
    return null;
  }

  async function refresh() {
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch("/api/v1/models", { method: "POST" });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        setError(t("settings.models.refreshFailed"));
        return;
      }
      onRefreshed(availabilityFrom((body as { availability?: unknown } | null)?.availability));
    } catch {
      setError(t("settings.models.refreshFailed"));
    } finally {
      setBusy(false);
    }
  }

  const grouped = new Map<string, ModelAvailabilityWire["unavailable"]>();
  for (const row of availability.unavailable) {
    grouped.set(row.kind, [...(grouped.get(row.kind) ?? []), row]);
  }

  return (
    <Card as="section" data-testid="settings-models">
      <CardHead
        level={2}
        title={t("settings.models.heading")}
        sub={t("settings.models.help")}
        actions={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            busy={busy}
            disabled={busy}
            onClick={() => void refresh()}
            data-testid="settings-models-refresh"
          >
            {busy ? t("settings.models.refreshing") : t("settings.models.refresh")}
          </Button>
        }
      />
      <CardBody className="space-y-3.5">
        <ul className="flex flex-wrap gap-2" data-testid="settings-models-counts">
          {COUNTED_KINDS.map((kind) => {
            const offered = availability.kinds[kind]?.offered;
            if (offered === undefined) {
              return null;
            }
            return (
              <li
                key={kind}
                className="rounded-chip border border-[var(--line)] bg-[var(--surface)] px-2.5 py-1 text-label font-medium text-[var(--ink-2)]"
                data-testid={`settings-models-count-${kind}`}
              >
                {t(kindLabelKey(kind))}:{" "}
                {offered > 0 ? t("settings.models.offered", { count: offered }) : t("settings.models.none")}
              </li>
            );
          })}
        </ul>

        {mayChangeKey ? (
          <details
            className="rounded-control border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5 text-control text-[var(--ink-2)]"
            data-testid="settings-models-unavailable"
          >
            <summary className="cursor-pointer select-none font-semibold text-[var(--ink)]">
              {t("settings.models.unavailableSummary", { count: availability.unavailable.length })}
            </summary>
            {availability.unavailable.length === 0 ? (
              <p className="mt-2 text-label text-[var(--ink-3)]">{t("settings.models.unavailableEmpty")}</p>
            ) : (
              <div className="mt-3 space-y-3 border-t border-[var(--line)] pt-3">
                {[...grouped.entries()].map(([kind, rows]) => (
                  <div key={kind}>
                    <h3 className="text-label font-bold uppercase tracking-[0.04em] text-[var(--ink-3)]">
                      {t(kindLabelKey(kind))}
                    </h3>
                    <ul className="mt-1.5 space-y-1.5">
                      {rows.map((row) => (
                        <li key={row.id} className="text-label" data-testid={`settings-models-row-${row.id}`}>
                          <span className="font-mono font-medium text-[var(--ink)]">{row.id}</span>
                          <span className="text-[var(--ink-3)]"> — {t(reasonKey(row))}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </details>
        ) : null}

        {error ? (
          <p
            className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3 py-2 text-label font-medium text-[var(--danger)]"
            role="alert"
            data-testid="settings-models-error"
          >
            {error}
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}
