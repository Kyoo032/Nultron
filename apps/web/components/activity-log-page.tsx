"use client";

import { useCallback, useEffect, useState } from "react";
import {
  auditExportUrl,
  loadAuditEvents,
  loadPortalAuthActivity,
  verifyAuditIntegrity,
  type AuditEvent,
  type AuditFilter,
  type AuditVerification,
  type PortalAuthActivity,
} from "@/lib/audit-client";
import { t } from "@/lib/i18n";
import { useSession } from "@/lib/session";
import { Badge, Button, Card, CardBody, CardHead, Chip, Field, Input, PageHeader, Select } from "@/components/ui";
import type { BadgeTone } from "@/components/ui";

export const EVENT_OPTIONS = [
  "auth.sign_in",
  "auth.sign_out",
  "role.change",
  "delegation.change",
  "api_key.create",
  "api_key.request",
  "api_key.revoke",
  "data_source.add",
  "data_source.change",
  "data_source.access",
  "tool.call",
  "approval.decision",
  "guardrail.decision",
  "limit.hit",
  "channel.trigger",
  "channel.connect",
  "channel.disconnect",
  "settings.change",
  "settings.reset",
  "security.notice",
  "gateway.key_rollback",
  "thread.delete",
  "knowledge.delete",
  "workspace.delete",
  "resource.delete",
  "audit.read",
  "audit.export",
  "audit.purge",
] as const;

const OUTCOME_OPTIONS = ["ok", "denied", "failed"] as const;

const TH =
  "sticky top-0 z-[1] border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2.5 text-left text-label font-bold whitespace-nowrap text-[var(--ink-3)]";
const TH_NUM = `${TH} text-right tabular-nums`;
const TD = "border-b border-[var(--line)] px-4 py-3 align-middle text-label text-[var(--ink-2)] group-last:border-b-0";
const TD_NUM = `${TD} text-right font-mono tabular-nums`;

function toEpochMs(value: string): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function formatAt(at: number): string {
  return new Date(at).toLocaleString();
}

function outcomeTone(outcome: string | null | undefined): BadgeTone {
  if (outcome === "ok") {
    return "ok";
  }
  if (outcome === "denied") {
    return "danger";
  }
  if (outcome === "failed") {
    return "warn";
  }
  return "neutral";
}

function PortalAuthFailures({ version }: { version: number }) {
  const [rows, setRows] = useState<PortalAuthActivity[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void loadPortalAuthActivity().then(
      (events) => {
        if (current) {
          setRows(events);
          setFailed(false);
        }
      },
      () => {
        if (current) {
          setRows(null);
          setFailed(true);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [version]);
  return (
    <Card as="section" className="mt-6 overflow-hidden" aria-labelledby="portal-auth-failures-title">
      <CardHead level={2} title={<span id="portal-auth-failures-title">{t("settings.activity.portalAuth.title")}</span>} />
      {failed ? (
        <CardBody>
          <p className="text-control text-[var(--ink-2)]" role="status">
            {t("settings.activity.portalAuth.unavailable")}
          </p>
        </CardBody>
      ) : rows?.length === 0 ? (
        <CardBody>
          <p className="text-control text-[var(--ink-2)]">{t("settings.activity.portalAuth.empty")}</p>
        </CardBody>
      ) : rows?.length ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-control">
            <thead>
              <tr>
                {(["at", "event", "target", "ip", "userAgent"] as const).map((column) => (
                  <th key={column} className={TH}>
                    {t(`settings.activity.columns.${column}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  className="group transition-colors hover:bg-[color-mix(in_srgb,var(--wash)_60%,transparent)]"
                >
                  <td className={`${TD} whitespace-nowrap font-mono tabular-nums text-[var(--ink-3)]`}>
                    {formatAt(Date.parse(row.at))}
                  </td>
                  <td className={`${TD} font-medium text-[var(--ink)]`}>
                    <Badge tone="danger" size="sm" dot>
                      {t(`settings.activity.portalAuth.events.${row.event}`)}
                    </Badge>
                  </td>
                  <td className={`${TD} font-mono`}>{row.targetId ?? "-"}</td>
                  <td className={`${TD} font-mono`}>{row.ip ?? "-"}</td>
                  <td className={TD}>{row.userAgent ?? "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Card>
  );
}

/**
 * F2 — the Activity Log: one page of the desk's audit trail, metadata only. The filters mirror the
 * API's (time, actor, agent, event type, outcome); "Verify integrity" re-walks the hash chain, and
 * the exports carry their SHA-256 manifest in a header beside the file.
 */
export function ActivityLogPage() {
  const session = useSession();
  const showRequestMetadata = session.identity?.role === "owner" || session.status === "unavailable";
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [filters, setFilters] = useState<AuditFilter>({});
  const [verification, setVerification] = useState<AuditVerification | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);

  const refresh = useCallback(() => {
    setCursor(null);
    setEvents([]);
    setVersion((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadAuditEvents(filters)
      .then((page) => {
        if (!cancelled) {
          setEvents(page.events);
          setCursor(page.nextCursor);
          setError(null);
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [filters, version]);

  const loadMore = useCallback(() => {
    if (cursor === null) {
      return;
    }
    setBusy(true);
    void loadAuditEvents(filters, cursor)
      .then((page) => {
        setEvents((rows) => [...rows, ...page.events]);
        setCursor(page.nextCursor);
        setError(null);
      })
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
      .finally(() => setBusy(false));
  }, [cursor, filters]);

  const verify = useCallback(() => {
    setBusy(true);
    setVerification(null);
    void verifyAuditIntegrity()
      .then(setVerification)
      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
      .finally(() => setBusy(false));
  }, []);

  const setFilter = (patch: Partial<AuditFilter>) => setFilters((current) => ({ ...current, ...patch }));

  return (
    <main
      className="mx-auto w-full max-w-page px-6 py-8 text-[var(--ink)]"
      data-testid="activity-log-page"
      data-mode="activity"
    >
      <PageHeader
        title={t("settings.activity.title")}
        description={<span data-testid="activity-log-intro">{t("settings.activity.intro")}</span>}
        actions={
          <>
            <Button type="button" variant="secondary" size="sm" data-testid="activity-verify" disabled={busy} onClick={verify}>
              {t("settings.activity.verify")}
            </Button>
            <a
              data-ui="button"
              data-variant="secondary"
              data-size="sm"
              data-testid="activity-export-csv"
              href={auditExportUrl("csv", filters)}
              download
            >
              {t("settings.activity.exportCsv")}
            </a>
            <a
              data-ui="button"
              data-variant="secondary"
              data-size="sm"
              data-testid="activity-export-jsonl"
              href={auditExportUrl("jsonl", filters)}
              download
            >
              {t("settings.activity.exportJsonl")}
            </a>
          </>
        }
      />

      {verification ? (
        <div className="mb-4">
          <Badge tone={verification.ok ? "ok" : "danger"} dot data-testid="activity-verify-result">
            {verification.ok
              ? t("settings.activity.verifyOk", { count: String(verification.checked) })
              : t("settings.activity.verifyBad", { seq: String(verification.firstBadSeq ?? "?") })}
          </Badge>
        </div>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label={t("settings.activity.filters.outcome")}>
        <Chip pressed={!filters.outcome} onClick={() => setFilter({ outcome: undefined })}>
          {t("settings.activity.filters.all")}
        </Chip>
        {OUTCOME_OPTIONS.map((outcome) => (
          <Chip
            key={outcome}
            pressed={filters.outcome === outcome}
            onClick={() => setFilter({ outcome: filters.outcome === outcome ? undefined : outcome })}
          >
            {t(`settings.activity.outcome.${outcome}`)}
          </Chip>
        ))}
      </div>

      <Card padded className="mb-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="activity-filters">
          <Field label={t("settings.activity.filters.from")}>
            <Input
              type="datetime-local"
              data-testid="activity-filter-from"
              onChange={(event) => setFilter({ from: toEpochMs(event.target.value) })}
            />
          </Field>
          <Field label={t("settings.activity.filters.to")}>
            <Input
              type="datetime-local"
              data-testid="activity-filter-to"
              onChange={(event) => setFilter({ to: toEpochMs(event.target.value) })}
            />
          </Field>
          <Field label={t("settings.activity.filters.actor")}>
            <Input
              type="text"
              data-testid="activity-filter-actor"
              onChange={(event) => setFilter({ actor: event.target.value || undefined })}
            />
          </Field>
          <Field label={t("settings.activity.filters.agent")}>
            <Input
              type="text"
              data-testid="activity-filter-agent"
              onChange={(event) => setFilter({ agent: event.target.value || undefined })}
            />
          </Field>
          <Field label={t("settings.activity.filters.event")}>
            <Select
              data-testid="activity-filter-event"
              value={filters.event ?? ""}
              onChange={(event) => setFilter({ event: event.target.value || undefined })}
            >
              <option value="">{t("settings.activity.filters.all")}</option>
              {EVENT_OPTIONS.map((event) => (
                <option key={event} value={event}>
                  {t(`settings.activity.events.${event}`)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("settings.activity.filters.outcome")}>
            <Select
              data-testid="activity-filter-outcome"
              value={filters.outcome ?? ""}
              onChange={(event) => setFilter({ outcome: event.target.value || undefined })}
            >
              <option value="">{t("settings.activity.filters.all")}</option>
              {OUTCOME_OPTIONS.map((outcome) => (
                <option key={outcome} value={outcome}>
                  {t(`settings.activity.outcome.${outcome}`)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="mt-4 flex justify-end">
          <Button type="button" variant="primary" size="sm" data-testid="activity-apply" onClick={refresh}>
            {t("settings.activity.apply")}
          </Button>
        </div>
      </Card>

      {error ? (
        <div
          role="alert"
          className="mb-4 rounded-card border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-4 py-3 text-control text-[var(--danger)]"
          data-testid="activity-load-error"
        >
          {error}
        </div>
      ) : null}

      <Card className="overflow-hidden" data-testid="activity-table">
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-control">
            <thead>
              <tr>
                <th className={TH}>{t("settings.activity.columns.at")}</th>
                <th className={TH}>{t("settings.activity.columns.event")}</th>
                <th className={TH}>{t("settings.activity.columns.actor")}</th>
                <th className={TH}>{t("settings.activity.columns.agent")}</th>
                <th className={TH}>{t("settings.activity.columns.outcome")}</th>
                <th className={TH}>{t("settings.activity.columns.target")}</th>
                <th className={TH_NUM}>{t("settings.activity.columns.duration")}</th>
                <th className={TH_NUM}>{t("settings.activity.columns.items")}</th>
                {showRequestMetadata ? <th className={TH}>{t("settings.activity.columns.ip")}</th> : null}
                {showRequestMetadata ? <th className={TH}>{t("settings.activity.columns.userAgent")}</th> : null}
              </tr>
            </thead>
            <tbody>
              {events.map((row) => (
                <tr
                  key={row.id}
                  className="group transition-colors hover:bg-[color-mix(in_srgb,var(--wash)_60%,transparent)]"
                >
                  <td className={`${TD} whitespace-nowrap font-mono tabular-nums text-[var(--ink-3)]`}>
                    {formatAt(row.at)}
                  </td>
                  <td className={`${TD} font-mono font-medium text-[var(--ink)]`}>{row.event}</td>
                  <td className={TD}>
                    {row.actor_kind}:{row.actor_id ?? "-"}
                  </td>
                  <td className={TD}>{row.agent_id ?? "-"}</td>
                  <td className={TD}>
                    {row.outcome ? (
                      <Badge tone={outcomeTone(row.outcome)} size="sm" dot={row.outcome !== "ok"}>
                        {row.outcome}
                      </Badge>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className={`${TD} font-mono`}>
                    {[row.target_kind, row.target_id].filter(Boolean).join(":") || "-"}
                  </td>
                  <td className={TD_NUM}>{row.duration_ms ?? "-"}</td>
                  <td className={TD_NUM}>{row.item_count ?? "-"}</td>
                  {showRequestMetadata ? <td className={`${TD} font-mono`}>{row.client_ip ?? "-"}</td> : null}
                  {showRequestMetadata ? <td className={TD}>{row.user_agent ?? "-"}</td> : null}
                </tr>
              ))}
              {events.length === 0 && !error ? (
                <tr>
                  <td
                    colSpan={showRequestMetadata ? 10 : 8}
                    className="px-4 py-8 text-center text-control text-[var(--ink-3)]"
                  >
                    {t("settings.activity.empty")}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </Card>

      {cursor !== null ? (
        <div className="mt-4">
          <Button type="button" variant="secondary" data-testid="activity-more" disabled={busy} onClick={loadMore}>
            {t("settings.activity.more")}
          </Button>
        </div>
      ) : null}

      {session.signInMode === "password" && session.identity?.role === "owner" ? (
        <PortalAuthFailures version={version} />
      ) : null}
    </main>
  );
}
