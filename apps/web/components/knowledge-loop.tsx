"use client";

import { Fragment, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { labeled } from "@/lib/ui-copy";
import {
  type HealthTile,
  type VerifiedTone,
  healthTiles,
  shouldShowByType,
  verifiedTone,
} from "@/lib/knowledge-health";
import {
  type LoopGraphCounts,
  type LoopSource,
  type LoopVerified,
  countSourcesByType,
  loopStageCounts,
} from "@/lib/knowledge-loop";

import { Badge, Button, Card, CardBody, CardHead } from "@/components/ui";
import type { BadgeTone } from "@/components/ui";

function formatVerifiedCopy(verified: LoopVerified, now = Date.now()): string {
  if (!verified || typeof verified !== "object") {
    return t("knowledge.loop.verified.none");
  }
  const at = verified.at;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) {
    return t("knowledge.loop.verified.unknown");
  }
  const elapsed = now - at;
  if (elapsed < 45_000) {
    return t("knowledge.loop.verified.justNow");
  }
  if (elapsed < 3_600_000) {
    return t("knowledge.loop.verified.minutesAgo", { count: Math.floor(elapsed / 60_000) });
  }
  if (elapsed < 86_400_000) {
    return t("knowledge.loop.verified.hoursAgo", { count: Math.floor(elapsed / 3_600_000) });
  }
  return t("knowledge.loop.verified.daysAgo", { count: Math.floor(elapsed / 86_400_000) });
}

type Props = {
  sources: readonly LoopSource[];
  /** Injected chunks counted by the host. Absent on older hosts; the tile then reads 0. */
  retrievals?: number | null;
  /** Graph size from `GET /api/v1/knowledge`. Absent on older hosts. */
  graph?: LoopGraphCounts;
  /** Last planted-fact self-check. Absent on older hosts; the pill then reads "never". */
  verified?: LoopVerified;
  /** The page's reload path, called after a self-check so every tile refreshes together. */
  onRefresh?: () => void | Promise<void>;
};

const BADGE_TONE: Record<VerifiedTone, BadgeTone> = {
  pass: "ok",
  fail: "danger",
  stale: "warn",
  never: "neutral",
};

const TILE_LABEL: Record<HealthTile["key"], string> = {
  work: "knowledge.loop.workCards",
  manual: "knowledge.loop.addedByHand",
  indexed: "knowledge.loop.indexed",
  retrieved: "knowledge.loop.retrieved",
  failed: "knowledge.loop.failed",
};

/** Sub-line under each tile. The Saved total and the chunk count live here. */
function tileSub(tile: HealthTile): string {
  if (tile.key === "manual") {
    return t("knowledge.loop.sub.saved", { count: tile.sub });
  }
  if (tile.key === "indexed") {
    return t(tile.sub === 1 ? "knowledge.loop.sub.chunksOne" : "knowledge.loop.sub.chunks", { count: tile.sub });
  }
  if (tile.key === "retrieved") {
    return t("knowledge.loop.sub.retrieved");
  }
  if (tile.key === "failed") {
    return t("knowledge.loop.sub.failed");
  }
  return t("knowledge.loop.sub.work");
}

/**
 * Knowledge health: four stat tiles (work cards, added by hand, indexed, retrieved), a Verified
 * pill with the self-check button, and — only when there is a mix — one muted by-type line.
 * This replaced the six-box pipeline drawing; the stage testids ride on the tiles they became,
 * and the graph size moved to the map panel header.
 */
export function KnowledgeLoop({ sources, retrievals, graph, verified, onRefresh }: Props) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const counts = countSourcesByType(sources);
  const tiles = healthTiles({ sources, retrievals, graph, verified });
  const stages = loopStageCounts({ sources, retrievals, graph, verified });
  const verifiedStage = stages[stages.length - 1];
  const tone = verifiedTone(verified);

  async function runSelfCheck() {
    if (checking) {
      return;
    }
    setChecking(true);
    setCheckError(null);
    try {
      const res = await apiFetch("/api/v1/knowledge/verify", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setCheckError(data?.error?.message ?? t("knowledge.errors.selfCheck"));
        return;
      }
      await onRefresh?.();
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : t("knowledge.errors.selfCheck"));
    } finally {
      setChecking(false);
    }
  }

  return (
    <Card as="section" data-testid="knowledge-loop" aria-label={t("knowledge.loop.aria")}>
      <CardHead
        level={2}
        title={t("knowledge.loop.label")}
        sub={t("knowledge.loop.intro")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              tone={BADGE_TONE[tone]}
              dot
              size="sm"
              data-testid={`knowledge-loop-stage-${verifiedStage?.stage ?? "Verified"}`}
              data-value={verifiedStage?.value ?? 0}
              data-state={verifiedStage?.state ?? "idle"}
            >
              <span
                title={verified?.detail || undefined}
                data-testid="knowledge-loop-verified"
                data-state={verifiedStage?.state ?? "idle"}
                data-tone={tone}
              >
                {t("knowledge.loop.verifiedLine", {
                  label: verifiedStage
                    ? labeled(`knowledge.loop.verified.${verifiedStage.label}`, verifiedStage.label)
                    : t("knowledge.loop.verified.never"),
                  detail: formatVerifiedCopy(verified),
                })}
              </span>
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              busy={checking}
              disabled={checking}
              onClick={() => void runSelfCheck()}
              data-testid="knowledge-loop-verify"
            >
              {checking ? t("knowledge.loop.checking") : t("knowledge.loop.runCheck")}
            </Button>
          </div>
        }
      />

      <CardBody>
        {checkError ? (
          <p
            className="mb-3 rounded-control bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]"
            data-testid="knowledge-loop-verify-error"
          >
            {checkError}
          </p>
        ) : null}

        <dl
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
          data-testid="knowledge-loop-summary"
          aria-label={t("knowledge.loop.tilesAria")}
        >
          {tiles.map((tile) => (
            <StatTile key={tile.key} tile={tile} />
          ))}
        </dl>

        {counts.length === 0 ? (
          <p className="mt-3 text-label text-[var(--ink-3)]" data-testid="knowledge-loop-empty">
            {t("knowledge.loop.empty")}
          </p>
        ) : null}

        {shouldShowByType(counts) ? (
          <p
            className="mt-3 text-label text-[var(--ink-3)]"
            data-testid="knowledge-loop-counts"
            aria-label={t("knowledge.loop.byTypeAria")}
          >
            {`${t("knowledge.loop.byType")}: `}
            {counts.map((row, index) => (
              <Fragment key={row.type}>
                {index > 0 ? <span aria-hidden> · </span> : null}
                <span
                  data-testid={`knowledge-loop-count-${row.type}`}
                  data-count={row.total}
                  title={t("knowledge.loop.countTitle", {
                    indexed: row.indexed,
                    failed: row.failed,
                    chunks: row.chunks,
                  })}
                >
                  {`${labeled(`knowledge.sourceType.${row.type}`, row.type)} `}
                  <span className="font-mono tabular-nums text-[var(--ink-2)]">{row.total}</span>
                </span>
              </Fragment>
            ))}
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}

/**
 * One compact surface panel tile (max two boxes deep: panel inside card, not a nested card).
 * The root carries the loop stage it replaced (testid, `data-value`, `data-state`); the number
 * carries the summary testid the old counters row used.
 */
function StatTile({ tile }: { tile: HealthTile }) {
  return (
    <div
      className="rounded-control border border-[var(--line)] bg-[var(--wash)] px-4 py-3"
      data-testid={tile.stage ? `knowledge-loop-stage-${tile.stage}` : undefined}
      data-value={tile.stageValue}
      data-state={tile.stageState}
    >
      <dt className="text-label font-semibold text-[var(--ink-2)]">{t(TILE_LABEL[tile.key])}</dt>
      <dd
        className="mt-1 text-heading font-bold leading-tight tracking-[var(--track-tight)] tabular-nums text-[var(--ink)]"
        style={tile.danger ? { color: "var(--danger)" } : undefined}
        data-testid={`knowledge-loop-${tile.key}`}
        data-value={tile.value}
      >
        {tile.value}
      </dd>
      <p
        className="mt-1 text-label text-[var(--ink-3)]"
        data-testid={tile.key === "indexed" ? "knowledge-loop-chunks" : undefined}
        data-value={tile.key === "indexed" ? tile.sub : undefined}
      >
        {tileSub(tile)}
      </p>
    </div>
  );
}
