"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { DEFAULT_MCP_POLICY, type McpAccessMode, type McpConnectorId } from "@agentforge/core/mcp";
import { t } from "@/lib/i18n";
import {
  McpError,
  disconnectMcpConnector,
  loadMcpConnectors,
  saveMcpConnector,
  testMcpConnector,
  type McpBoundaryRulesView,
  type McpConnectorMutationPayload,
  type McpConnectorTestPayload,
  type McpConnectorView,
} from "@/lib/mcp-client";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardFoot,
  CardHead,
  Field,
  IconTile,
  Input,
  List,
  ListRow,
  PageHeader,
  Skeleton,
  Switch,
} from "@/components/ui";

export type McpConnectorDraft = {
  readonly endpointUrl: string;
  readonly token: string;
  readonly accessMode: McpAccessMode;
  readonly allowSubagents: boolean;
  /** Text while editing. It becomes the policy's integer at the save boundary. */
  readonly maxCallsPerTurn: string;
};

export type McpConnectorDrafts = Record<McpConnectorId, McpConnectorDraft>;

export type McpPageLoadState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "ready";
      readonly connectors: readonly McpConnectorView[];
      readonly boundaries: McpBoundaryRulesView;
    };

export type McpActionKind = "save" | "test" | "disconnect";
export type McpActionState = { readonly connectorId: McpConnectorId; readonly kind: McpActionKind } | null;
export type McpFeedback = {
  readonly connectorId: McpConnectorId;
  readonly kind: "error" | "notice";
  readonly text: string;
} | null;

const ACTION_ERROR_KEYS: Record<McpActionKind, string> = {
  save: "mcp.errors.save",
  test: "mcp.errors.test",
  disconnect: "mcp.errors.disconnect",
};

const BOUNDARY_ITEMS = [
  {
    testId: "mcp-boundary-read-only",
    titleKey: "mcp.boundaries.readOnlyTitle",
    bodyKey: "mcp.boundaries.readOnlyBody",
    icon: "check" as const,
  },
  {
    testId: "mcp-boundary-sandbox",
    titleKey: "mcp.boundaries.sandboxTitle",
    bodyKey: "mcp.boundaries.sandboxBody",
    icon: "shield" as const,
  },
  {
    testId: "mcp-boundary-subagents",
    titleKey: "mcp.boundaries.subagentsTitle",
    bodyKey: "mcp.boundaries.subagentsBody",
    icon: "team" as const,
  },
  {
    testId: "mcp-boundary-scan",
    titleKey: "mcp.boundaries.scanTitle",
    bodyKey: "mcp.boundaries.scanBody",
    icon: "scan" as const,
  },
] as const;

const ACCESS_OPTIONS: readonly {
  value: McpAccessMode;
  slug: string;
  titleKey: string;
  helpKey: string;
}[] = [
  {
    value: "read_only",
    slug: "read-only",
    titleKey: "mcp.connector.readOnly",
    helpKey: "mcp.connector.readOnlyHelp",
  },
  {
    value: "disabled",
    slug: "disabled",
    titleKey: "mcp.connector.disabled",
    helpKey: "mcp.connector.disabledHelp",
  },
];

function ConnectorIcon({ id }: { id: McpConnectorId }) {
  if (id === "gmail") {
    return (
      <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m4 7 8 6 8-6" />
      </svg>
    );
  }
  if (id === "google_drive") {
    return (
      <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      </svg>
    );
  }
  if (id === "onedrive") {
    return (
      <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M7 18h10a4 4 0 0 0 .8-7.92A5.5 5.5 0 0 0 7.2 8.7 3.8 3.8 0 0 0 7 18Z" />
      </svg>
    );
  }
  return (
    <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M5 4h11l3 3v13H5V4Z" />
      <path d="M9 11h6M9 15h4" />
    </svg>
  );
}

function BoundaryIcon({ kind }: { kind: (typeof BOUNDARY_ITEMS)[number]["icon"] }) {
  if (kind === "check") {
    return (
      <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="m5 12 5 5 9-10" />
      </svg>
    );
  }
  if (kind === "shield") {
    return (
      <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      </svg>
    );
  }
  if (kind === "team") {
    return (
      <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle cx="9" cy="8" r="3" />
        <path d="M3 19c0-3 2.7-5 6-5s6 2 6 5" />
        <circle cx="17" cy="9" r="2.5" />
        <path d="M17 14c2.3 0 4 1.4 4 4" />
      </svg>
    );
  }
  return (
    <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function defaultDraft(): McpConnectorDraft {
  return {
    endpointUrl: "",
    token: "",
    accessMode: DEFAULT_MCP_POLICY.accessMode,
    allowSubagents: DEFAULT_MCP_POLICY.allowSubagents,
    maxCallsPerTurn: String(DEFAULT_MCP_POLICY.maxCallsPerTurn),
  };
}

export function draftFromConnector(connector: McpConnectorView): McpConnectorDraft {
  return {
    endpointUrl: connector.endpointUrl ?? "",
    token: "",
    accessMode: connector.policy.accessMode,
    allowSubagents: connector.policy.allowSubagents,
    maxCallsPerTurn: String(connector.policy.maxCallsPerTurn),
  };
}

export function draftsFromConnectors(connectors: readonly McpConnectorView[]): McpConnectorDrafts {
  const drafts: McpConnectorDrafts = {
    gmail: defaultDraft(),
    google_drive: defaultDraft(),
    onedrive: defaultDraft(),
    notion: defaultDraft(),
  };
  for (const connector of connectors) {
    drafts[connector.id] = draftFromConnector(connector);
  }
  return drafts;
}

/** The integer the number input represents, or null while the draft cannot be saved. */
export function mcpMaxCallsValue(value: string): number | null {
  if (!value.trim()) {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : null;
}

function errorText(error: unknown, fallbackKey: string): string {
  return error instanceof McpError && error.message ? error.message : t(fallbackKey);
}

function BoundaryCard({ boundaries }: { boundaries: McpBoundaryRulesView }) {
  return (
    <Card as="section" className="mt-6" data-testid="mcp-boundaries">
      <CardHead level={2} title={t("mcp.boundaries.title")} sub={t("mcp.boundaries.intro")} />
      <List className="mt-2">
        {BOUNDARY_ITEMS.map((item) => (
          <ListRow
            key={item.testId}
            data-testid={item.testId}
            lead={
              <IconTile size="sm">
                <BoundaryIcon kind={item.icon} />
              </IconTile>
            }
            title={t(item.titleKey)}
            sub={t(item.bodyKey)}
          />
        ))}
      </List>
      <CardFoot>
        <p className="text-label font-medium text-[var(--ink-3)]" data-testid="mcp-boundary-limits">
          {t("mcp.boundaries.limits", {
            maxCalls: boundaries.maxCallsPerTurn,
            subagentMaxCalls: boundaries.subagentMaxCallsPerTurn,
          })}
        </p>
      </CardFoot>
    </Card>
  );
}

function ConnectorHeader({ connector }: { connector: McpConnectorView }) {
  const meta = [
    connector.endpointHost ? t("mcp.connector.endpointHost", { host: connector.endpointHost }) : null,
    connector.connectedAt ? t("mcp.connector.connectedAt", { date: new Date(connector.connectedAt).toLocaleString() }) : null,
  ].filter(Boolean);

  return (
    <div className="flex items-center gap-3">
      <IconTile size="lg">
        <ConnectorIcon id={connector.id} />
      </IconTile>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-body font-bold tracking-[-0.005em] text-[var(--ink)]">{connector.label}</h3>
          <Badge
            tone={connector.connected ? "ok" : "neutral"}
            dot={connector.connected}
            size="sm"
            data-testid={`mcp-status-${connector.id}`}
          >
            {connector.connected ? t("mcp.connector.statusConnected") : t("mcp.connector.statusDisconnected")}
          </Badge>
        </div>
        {meta.length > 0 ? (
          <p className="mt-1 truncate text-label text-[var(--ink-3)]">{meta.join(" · ")}</p>
        ) : null}
      </div>
    </div>
  );
}

function ConnectorActions({ connector }: { connector: McpConnectorView }) {
  const actions =
    connector.discoveredTools.length > 0
      ? { kind: "discovered" as const, items: connector.discoveredTools }
      : { kind: "allowlisted" as const, items: connector.allowedActions };

  return (
    <div className="mt-4" data-testid={`mcp-actions-${connector.id}`} data-source={actions.kind}>
      <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
        {t("mcp.connector.actions")}
      </p>
      {actions.items.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {actions.items.map((action) => (
            <li
              key={action}
              className="rounded-chip border border-[var(--line)] bg-[var(--surface)] px-2.5 py-0.5 font-mono text-label text-[var(--ink-2)]"
            >
              {action}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-label text-[var(--ink-3)]">{t("mcp.connector.noActions")}</p>
      )}
      <p className="mt-2 text-label text-[var(--ink-3)]">
        {actions.kind === "discovered" ? t("mcp.connector.actionsDiscovered") : t("mcp.connector.actionsAllowlisted")}
      </p>
    </div>
  );
}

function ConnectorCard({
  connector,
  draft,
  action,
  feedback,
  onDraftChange,
  onSave,
  onTest,
  onDisconnect,
}: {
  connector: McpConnectorView;
  draft: McpConnectorDraft;
  action: McpActionState;
  feedback: McpFeedback;
  onDraftChange: (connectorId: McpConnectorId, patch: Partial<McpConnectorDraft>) => void;
  onSave: (connectorId: McpConnectorId) => void;
  onTest: (connectorId: McpConnectorId) => void;
  onDisconnect: (connectorId: McpConnectorId) => void;
}) {
  const busy = action !== null;
  const busyKind = action && action.connectorId === connector.id ? action.kind : null;
  const maxCalls = mcpMaxCallsValue(draft.maxCallsPerTurn);
  const needsToken = !connector.connected;
  const canSave =
    !busy && draft.endpointUrl.trim().length > 0 && maxCalls !== null && (!needsToken || draft.token.trim().length > 0);
  const canDisconnect = connector.connected || connector.endpointUrl !== null;
  const cardFeedback = feedback?.connectorId === connector.id ? feedback : null;
  const endpointId = `mcp-${connector.id}-endpoint`;
  const tokenId = `mcp-${connector.id}-token`;
  const maxCallsId = `mcp-${connector.id}-max-calls`;
  const accessName = `mcp-${connector.id}-access`;

  return (
    <Card
      as="article"
      className="flex flex-col"
      data-testid={`mcp-connector-${connector.id}`}
      data-connected={connector.connected ? "true" : "false"}
    >
      <form
        className="flex flex-1 flex-col"
        data-testid={`mcp-form-${connector.id}`}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (canSave) {
            onSave(connector.id);
          }
        }}
      >
        <CardBody className="flex-1">
          <ConnectorHeader connector={connector} />

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Field label={t("mcp.connector.endpoint")} hint={t("mcp.connector.endpointHelp")} htmlFor={endpointId}>
              <Input
                id={endpointId}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder={connector.defaultEndpointHint || t("mcp.connector.endpointPlaceholder")}
                value={draft.endpointUrl}
                disabled={busy}
                data-testid={`mcp-endpoint-${connector.id}`}
                onChange={(event) => onDraftChange(connector.id, { endpointUrl: event.target.value })}
              />
            </Field>

            <Field
              label={t("mcp.connector.token")}
              hint={
                <>
                  {t("mcp.connector.tokenHelp")}
                  {connector.connected && connector.fingerprint ? (
                    <span
                      className="mt-1 block font-mono font-medium text-[var(--ink-2)]"
                      data-testid={`mcp-fingerprint-${connector.id}`}
                    >
                      {t("mcp.connector.fingerprint", { fingerprint: connector.fingerprint })}
                    </span>
                  ) : null}
                </>
              }
              htmlFor={tokenId}
            >
              <Input
                id={tokenId}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  connector.connected ? t("mcp.connector.tokenSavedPlaceholder") : t("mcp.connector.tokenPlaceholder")
                }
                value={draft.token}
                disabled={busy}
                data-testid={`mcp-token-${connector.id}`}
                onChange={(event) => onDraftChange(connector.id, { token: event.target.value })}
              />
            </Field>
          </div>

          <fieldset className="mt-4">
            <legend className="text-control font-semibold text-[var(--ink)]">{t("mcp.connector.accessMode")}</legend>
            <div className="mt-2 grid gap-2 sm:grid-cols-2" data-testid={`mcp-access-${connector.id}`}>
              {ACCESS_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-control border p-3 transition-colors ${
                    draft.accessMode === option.value
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]/50"
                      : "border-[var(--line)] bg-[var(--surface)]"
                  }`}
                >
                  <input
                    type="radio"
                    className="mt-1"
                    name={accessName}
                    value={option.value}
                    checked={draft.accessMode === option.value}
                    disabled={busy}
                    data-testid={`mcp-access-${option.slug}-${connector.id}`}
                    onChange={() => onDraftChange(connector.id, { accessMode: option.value })}
                  />
                  <span>
                    <span className="block text-control font-semibold text-[var(--ink)]">{t(option.titleKey)}</span>
                    <span className="mt-0.5 block text-label text-[var(--ink-2)]">{t(option.helpKey)}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="mt-4 grid gap-4 md:grid-cols-[1fr_180px] md:items-start">
            <div data-testid={`mcp-subagents-label-${connector.id}`}>
              <Switch
                checked={draft.allowSubagents}
                disabled={busy}
                data-testid={`mcp-subagents-${connector.id}`}
                onCheckedChange={(checked) => onDraftChange(connector.id, { allowSubagents: checked })}
                label={t("mcp.connector.allowSubagents")}
              />
              <p className="mt-1.5 text-label text-[var(--ink-3)]">{t("mcp.connector.allowSubagentsHelp")}</p>
            </div>

            <Field
              label={t("mcp.connector.maxCallsPerTurn")}
              hint={t("mcp.connector.maxCallsHelp")}
              htmlFor={maxCallsId}
            >
              <Input
                id={maxCallsId}
                type="number"
                min={1}
                max={10}
                step={1}
                inputMode="numeric"
                value={draft.maxCallsPerTurn}
                disabled={busy}
                data-testid={`mcp-max-calls-${connector.id}`}
                onChange={(event) => onDraftChange(connector.id, { maxCallsPerTurn: event.target.value })}
              />
            </Field>
          </div>

          <ConnectorActions connector={connector} />

          {cardFeedback ? (
            <p
              className={`mt-4 rounded-control px-3 py-2 text-control ${
                cardFeedback.kind === "error"
                  ? "bg-[var(--danger-soft)] text-[var(--danger)]"
                  : "bg-[var(--ok-soft)] text-[var(--ok)]"
              }`}
              role={cardFeedback.kind === "error" ? "alert" : undefined}
              data-testid={`mcp-feedback-${connector.id}`}
            >
              {cardFeedback.text}
            </p>
          ) : null}
        </CardBody>

        <CardFoot className="mt-auto flex-wrap justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              busy={busyKind === "save"}
              disabled={!canSave}
              data-testid={`mcp-save-${connector.id}`}
            >
              {busyKind === "save"
                ? t("mcp.connector.saving")
                : connector.connected
                  ? t("mcp.connector.save")
                  : t("mcp.connector.connect")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              busy={busyKind === "test"}
              disabled={busy || !connector.connected}
              data-testid={`mcp-test-${connector.id}`}
              onClick={() => onTest(connector.id)}
            >
              {busyKind === "test" ? t("mcp.connector.testing") : t("mcp.connector.test")}
            </Button>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            tone="danger"
            busy={busyKind === "disconnect"}
            disabled={busy || !canDisconnect}
            data-testid={`mcp-disconnect-${connector.id}`}
            onClick={() => onDisconnect(connector.id)}
          >
            {busyKind === "disconnect" ? t("mcp.connector.disconnecting") : t("mcp.connector.disconnect")}
          </Button>
        </CardFoot>
      </form>
    </Card>
  );
}

export type McpPageViewProps = {
  state: McpPageLoadState;
  drafts: McpConnectorDrafts;
  action: McpActionState;
  feedback: McpFeedback;
  onDraftChange: (connectorId: McpConnectorId, patch: Partial<McpConnectorDraft>) => void;
  onSave: (connectorId: McpConnectorId) => void;
  onTest: (connectorId: McpConnectorId) => void;
  onDisconnect: (connectorId: McpConnectorId) => void;
};

/** The MCP settings page as a pure function of its props. The container below owns every fetch and mutation. */
export function McpPageView({
  state,
  drafts,
  action,
  feedback,
  onDraftChange,
  onSave,
  onTest,
  onDisconnect,
}: McpPageViewProps) {
  const connectedCount = state.status === "ready" ? state.connectors.filter((c) => c.connected).length : 0;

  const header = (
    <PageHeader
      title={t("mcp.title")}
      description={<span data-testid="mcp-intro">{t("mcp.intro")}</span>}
      actions={
        state.status === "ready" ? (
          <Badge tone={connectedCount > 0 ? "ok" : "neutral"} live={connectedCount > 0}>
            {t("mcp.connectedCount", { count: connectedCount })}
          </Badge>
        ) : null
      }
    />
  );

  if (state.status !== "ready") {
    return (
      <main
        className="mx-auto w-full max-w-page px-6 py-8 text-[var(--ink)]"
        data-testid="mcp-page"
        aria-busy={state.status === "loading" ? true : undefined}
      >
        {header}
        <Card padded>
          {state.status === "loading" ? <Skeleton height={48} className="mb-3" /> : null}
          <p
            className={`text-control ${state.status === "failed" ? "text-[var(--danger)]" : "text-[var(--ink-2)]"}`}
            role={state.status === "failed" ? "alert" : undefined}
            data-testid="mcp-page-status"
          >
            {state.status === "failed" ? state.message : t("mcp.loading")}
          </p>
        </Card>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-page px-6 py-8 text-[var(--ink)]" data-testid="mcp-page">
      {header}
      <div className="grid gap-5 xl:grid-cols-2" data-testid="mcp-connectors">
        {state.connectors.map((connector) => (
          <ConnectorCard
            key={connector.id}
            connector={connector}
            draft={drafts[connector.id]}
            action={action}
            feedback={feedback}
            onDraftChange={onDraftChange}
            onSave={onSave}
            onTest={onTest}
            onDisconnect={onDisconnect}
          />
        ))}
      </div>
      <BoundaryCard boundaries={state.boundaries} />
    </main>
  );
}

export function McpPage() {
  const [state, setState] = useState<McpPageLoadState>({ status: "loading" });
  const [drafts, setDrafts] = useState<McpConnectorDrafts>(() => draftsFromConnectors([]));
  const [action, setAction] = useState<McpActionState>(null);
  const [feedback, setFeedback] = useState<McpFeedback>(null);
  const actionRef = useRef<McpActionState>(null);
  const setBusyAction = useCallback((next: McpActionState) => {
    actionRef.current = next;
    setAction(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadMcpConnectors()
      .then((payload) => {
        if (cancelled) {
          return;
        }
        setState({ status: "ready", connectors: payload.connectors, boundaries: payload.boundaries });
        setDrafts(draftsFromConnectors(payload.connectors));
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setState({ status: "failed", message: errorText(caught, "mcp.errors.load") });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const applyConnector = useCallback((payload: McpConnectorMutationPayload | McpConnectorTestPayload) => {
    setState((current) => {
      if (current.status !== "ready") {
        return current;
      }
      return {
        ...current,
        boundaries: payload.boundaries,
        connectors: current.connectors.map((connector) =>
          connector.id === payload.connector.id ? payload.connector : connector,
        ),
      };
    });
  }, []);

  const runAction = useCallback(
    (
      connectorId: McpConnectorId,
      kind: McpActionKind,
      operation: () => Promise<McpConnectorMutationPayload | McpConnectorTestPayload>,
    ) => {
      if (actionRef.current) {
        return;
      }
      setBusyAction({ connectorId, kind });
      setFeedback(null);
      void operation()
        .then((payload) => {
          applyConnector(payload);
          if (kind !== "test") {
            setDrafts((current) => ({ ...current, [connectorId]: draftFromConnector(payload.connector) }));
          }
          const text =
            kind === "test" && "safeTools" in payload
              ? t("mcp.connector.testOk", { label: payload.connector.label, count: payload.safeTools.length })
              : kind === "disconnect"
                ? t("mcp.connector.disconnectOk", { label: payload.connector.label })
                : t("mcp.connector.saveOk", { label: payload.connector.label });
          setFeedback({ connectorId, kind: "notice", text });
        })
        .catch((caught: unknown) => {
          setFeedback({ connectorId, kind: "error", text: errorText(caught, ACTION_ERROR_KEYS[kind]) });
        })
        .finally(() => {
          setBusyAction(null);
        });
    },
    [applyConnector, setBusyAction],
  );

  const changeDraft = useCallback((connectorId: McpConnectorId, patch: Partial<McpConnectorDraft>) => {
    setDrafts((current) => ({ ...current, [connectorId]: { ...current[connectorId], ...patch } }));
  }, []);

  const save = useCallback(
    (connectorId: McpConnectorId) => {
      const draft = drafts[connectorId];
      const maxCallsPerTurn = mcpMaxCallsValue(draft.maxCallsPerTurn);
      const connector = state.status === "ready" ? state.connectors.find((row) => row.id === connectorId) : undefined;
      const token = draft.token.trim();
      const needsToken = connector ? !connector.connected : true;
      if (!draft.endpointUrl.trim() || maxCallsPerTurn === null || (needsToken && token.length === 0)) {
        setFeedback({ connectorId, kind: "error", text: t("mcp.errors.invalidInput") });
        return;
      }
      const endpointUrl = draft.endpointUrl.trim();
      const endpointChanged = connector ? endpointUrl !== (connector.endpointUrl ?? "") : true;
      const verify = !connector?.connected || endpointChanged || token.length > 0;
      runAction(connectorId, "save", () =>
        saveMcpConnector(connectorId, {
          endpointUrl,
          ...(token ? { token } : {}),
          policy: {
            accessMode: draft.accessMode,
            allowSubagents: draft.allowSubagents,
            maxCallsPerTurn,
          },
          verify,
        }),
      );
    },
    [drafts, runAction, state],
  );

  const test = useCallback(
    (connectorId: McpConnectorId) => {
      runAction(connectorId, "test", () => testMcpConnector(connectorId));
    },
    [runAction],
  );

  const disconnect = useCallback(
    (connectorId: McpConnectorId) => {
      runAction(connectorId, "disconnect", () => disconnectMcpConnector(connectorId));
    },
    [runAction],
  );

  return (
    <McpPageView
      state={state}
      drafts={drafts}
      action={action}
      feedback={feedback}
      onDraftChange={changeDraft}
      onSave={save}
      onTest={test}
      onDisconnect={disconnect}
    />
  );
}
