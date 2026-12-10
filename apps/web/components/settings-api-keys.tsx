"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, CardBody, CardHead, Input } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";

/**
 * F5a — the desk's API keys, under Settings → Advanced.
 *
 * The card does the whole lifecycle the session routes allow: list (prefix + last four,
 * last used), create (name, agent scope, optional expiry and rate limit), revoke, rotate.
 * The raw key is shown exactly once — in the banner under the create/rotate it just came
 * back from — with a copy button and a warning that it will never be shown again
 * (AC-5a.1); after that the row only ever renders the hash-derived display fields.
 */

type ApiKeySummary = {
  id: string;
  name: string;
  prefix: string;
  last4: string;
  allowedAgents: string[];
  rateLimitRpm: number | null;
  status: "active" | "revoked";
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
};

function fmt(ts: number | null): string {
  return ts ? new Date(ts).toLocaleString() : "—";
}

export function SettingsApiKeysCard() {
  const [keys, setKeys] = useState<ApiKeySummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [agents, setAgents] = useState("*");
  const [expiresDays, setExpiresDays] = useState("");
  const [rpm, setRpm] = useState("");
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch("/api/v1/api-keys");
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { apiKeys?: ApiKeySummary[] };
      setKeys(body.apiKeys ?? []);
      setError(null);
    } catch {
      setError(t("settings.apiKeys.failed"));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      const allowedAgents =
        agents.trim() === "*"
          ? ["*"]
          : agents
              .split(",")
              .map((a) => a.trim())
              .filter(Boolean);
      const res = await apiFetch("/api/v1/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          allowedAgents,
          rateLimitRpm: rpm ? Number(rpm) : null,
          expiresInDays: expiresDays ? Number(expiresDays) : null,
        }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { key: string };
      setShownKey(body.key);
      setCopied(false);
      setName("");
      await load();
    } catch {
      setError(t("settings.apiKeys.createFailed"));
    } finally {
      setBusy(false);
    }
  };

  const act = async (id: string, action: "revoke" | "rotate") => {
    setBusy(true);
    try {
      const res = await apiFetch(`/api/v1/api-keys/${id}/${action}`, { method: "POST" });
      if (!res.ok) throw new Error(String(res.status));
      if (action === "rotate") {
        const body = (await res.json()) as { key: string };
        setShownKey(body.key);
        setCopied(false);
      }
      await load();
    } catch {
      setError(t("settings.apiKeys.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" data-testid="settings-api-keys">
      <CardHead level={2} title={t("settings.apiKeys.heading")} sub={t("settings.apiKeys.help")} />
      <CardBody className="space-y-4">
        {error ? (
          <p
            className="rounded-control border border-[color-mix(in_srgb,var(--danger)_35%,var(--line))] bg-[var(--danger-soft)] px-3 py-2 text-label font-medium text-[var(--danger)]"
            role="alert"
          >
            {error}
          </p>
        ) : null}

        {shownKey ? (
          <div
            className="rounded-control border border-[color-mix(in_srgb,var(--accent)_40%,var(--line))] bg-[var(--accent-soft)] p-3.5"
            data-testid="api-key-shown-once"
          >
            <p className="text-control font-semibold text-[var(--ink)]">{t("settings.apiKeys.shownOnce")}</p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-chip border border-[var(--line)] bg-[var(--card)] px-2.5 py-1.5 font-mono text-label text-[var(--ink)]">
                {shownKey}
              </code>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  void navigator.clipboard.writeText(shownKey).then(() => setCopied(true));
                }}
              >
                {copied ? t("settings.apiKeys.copied") : t("settings.apiKeys.copy")}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="space-y-3 rounded-control border border-[var(--line)] bg-[var(--surface)] p-3.5">
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Input
              aria-label={t("settings.apiKeys.namePlaceholder")}
              placeholder={t("settings.apiKeys.namePlaceholder")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="api-key-name"
            />
            <Input
              aria-label={t("settings.apiKeys.agentsPlaceholder")}
              placeholder={t("settings.apiKeys.agentsPlaceholder")}
              value={agents}
              onChange={(e) => setAgents(e.target.value)}
              data-testid="api-key-agents"
            />
            <Input
              aria-label={t("settings.apiKeys.expiresPlaceholder")}
              placeholder={t("settings.apiKeys.expiresPlaceholder")}
              value={expiresDays}
              onChange={(e) => setExpiresDays(e.target.value)}
              inputMode="numeric"
            />
            <Input
              aria-label={t("settings.apiKeys.rpmPlaceholder")}
              placeholder={t("settings.apiKeys.rpmPlaceholder")}
              value={rpm}
              onChange={(e) => setRpm(e.target.value)}
              inputMode="numeric"
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            busy={busy}
            disabled={busy || !name.trim()}
            onClick={() => void create()}
            data-testid="api-key-create"
          >
            {t("settings.apiKeys.create")}
          </Button>
        </div>

        <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]" data-testid="api-key-list">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-3 last:pb-0">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate text-control font-semibold text-[var(--ink)]">{k.name}</p>
                  <code className="font-mono text-label text-[var(--ink-3)]">
                    {k.prefix}…{k.last4}
                  </code>
                  {k.status === "revoked" ? <Badge tone="neutral" size="sm">{t("settings.apiKeys.revoked")}</Badge> : null}
                </div>
                {k.status !== "revoked" ? (
                  <p className="mt-0.5 text-label text-[var(--ink-3)]">
                    {t("settings.apiKeys.lastUsed")}: {fmt(k.lastUsedAt)} · {t("settings.apiKeys.expires")}:{" "}
                    {fmt(k.expiresAt)}
                  </p>
                ) : null}
              </div>
              {k.status === "active" ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void act(k.id, "rotate")}>
                    {t("settings.apiKeys.rotate")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    tone="danger"
                    size="sm"
                    disabled={busy}
                    onClick={() => void act(k.id, "revoke")}
                  >
                    {t("settings.apiKeys.revoke")}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
          {keys.length === 0 ? (
            <li className="pt-3 text-control text-[var(--ink-3)]">{t("settings.apiKeys.empty")}</li>
          ) : null}
        </ul>
      </CardBody>
    </Card>
  );
}
