"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CHANNEL_CAPS, type ChannelMessage, type ChannelRecord } from "@agentforge/core/channels";
import {
  ChannelError,
  NOT_CONNECTED_CODE,
  addChannel,
  connectTelegramBot,
  disconnectTelegramBot,
  loadChannelMessages,
  loadChannels,
  pollTelegram,
  removeChannel,
  sendToChannel,
  type ChannelBotStatus,
} from "@/lib/channels-client";
import {
  addEmailAllowlistEntry,
  createEmailChannel,
  loadEmailAllowlist,
  loadEmailChannels,
  removeEmailAllowlistEntry,
  removeEmailChannel,
  type EmailAllowlistEntry,
  type EmailChannel,
} from "@/lib/email-channels-client";
import { fetchUnifiedAgents, unifiedAgentDisplayName, type UnifiedAgentView } from "@/lib/unified-agents";
import { t } from "@/lib/i18n";
import { Link } from "@/lib/nav";
import { assistantNameOf, useProductBrand } from "@/lib/product-brand";
import { useMayDeleteDesk } from "@/lib/desk-delete-access";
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
  Select,
  Textarea,
} from "@/components/ui";
import { ModeIcon } from "@/components/mode-icons";

const NO_BOT: ChannelBotStatus = {
  connected: false,
  username: null,
  name: null,
  connectedAt: null,
  fingerprint: null,
  pinnedOrigin: true,
};

const TH =
  "sticky top-0 z-[1] border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2.5 text-left text-label font-bold whitespace-nowrap text-[var(--ink-3)]";
const TD = "border-b border-[var(--line)] px-4 py-3 align-middle text-control text-[var(--ink-2)] group-last:border-b-0";

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ChannelError) {
    return error.code === NOT_CONNECTED_CODE ? t("channels.errors.notConnected") : error.message;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

function whenLabel(at: number): string {
  return new Date(at).toLocaleString();
}

function BotCard({
  bot,
  busy,
  onConnect,
  onDisconnect,
}: {
  bot: ChannelBotStatus;
  busy: boolean;
  onConnect: (token: string) => void;
  onDisconnect: () => void;
}) {
  const [token, setToken] = useState("");

  return (
    <Card as="section" data-testid="channels-bot-card">
      <CardHead
        level={2}
        title={t("channels.bot.label")}
        sub={bot.connected ? undefined : t("channels.bot.intro")}
        actions={
          <Badge tone={bot.connected ? "ok" : "neutral"} dot={bot.connected} size="sm">
            {bot.connected ? t("channels.list.statusLive") : t("channels.list.statusNeedsBot")}
          </Badge>
        }
      />
      <CardBody>
        {bot.connected ? (
          <div className="space-y-3">
            <p className="text-control font-medium text-[var(--ink)]" data-testid="channels-bot-status">
              {t("channels.bot.connected", { username: bot.username ?? "" })}
            </p>
            <p className="font-mono text-label text-[var(--ink-3)] [overflow-wrap:anywhere]" data-testid="channels-bot-fingerprint">
              {bot.fingerprint ?? ""}
            </p>
            <div className="border-t border-[var(--line)] pt-3">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                tone="danger"
                disabled={busy}
                data-testid="channels-bot-disconnect"
                onClick={onDisconnect}
              >
                {t("channels.bot.disconnect")}
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-3"
            data-testid="channels-bot-form"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              const trimmed = token.trim();
              if (trimmed) {
                onConnect(trimmed);
                setToken("");
              }
            }}
          >
            <p className="sr-only" data-testid="channels-bot-status">
              {t("channels.bot.intro")}
            </p>
            <Field label={t("channels.bot.label")}>
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("channels.bot.placeholder")}
                aria-label={t("channels.bot.label")}
                value={token}
                data-testid="channels-bot-token"
                onChange={(event) => setToken(event.target.value)}
              />
            </Field>
            <Button type="submit" variant="primary" disabled={busy} data-testid="channels-bot-connect">
              {t("channels.bot.connect")}
            </Button>
          </form>
        )}
        {bot.pinnedOrigin ? null : (
          <p className="mt-3 rounded-control bg-[var(--warn-soft)] px-3 py-2 text-label text-[var(--warn)]" data-testid="channels-sandbox-note">
            {t("channels.bot.sandbox")}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

function Conversation({ messages }: { messages: ChannelMessage[] }) {
  if (messages.length === 0) {
    return (
      <p className="text-control text-[var(--ink-3)]" data-testid="channels-conversation-empty">
        {t("channels.conversation.empty")}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-2.5" data-testid="channels-conversation">
      {messages.map((message) => (
        <li
          key={message.id}
          className={`rounded-control border px-3.5 py-2.5 ${
            message.direction === "out"
              ? "border-[var(--accent)]/25 bg-[var(--accent-soft)]/50"
              : "border-[var(--line)] bg-[var(--surface)]"
          }`}
          data-testid="channels-message"
          data-direction={message.direction}
        >
          <p className="text-label text-[var(--ink-3)]">
            {message.direction === "out"
              ? t("channels.conversation.sentBy", { author: message.author })
              : t("channels.conversation.receivedFrom", { author: message.author })}
            {" · "}
            <span className="font-mono tabular-nums">{whenLabel(message.at)}</span>
          </p>
          <p className="mt-1 whitespace-pre-wrap text-control text-[var(--ink)] [overflow-wrap:anywhere]">
            {message.text}
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * The email channel card (F5b): one address per agent, the sender allowlist below it. Inbound mail
 * reaches the desk through the provider's signed webhook — nothing to connect here.
 */
function EmailCard({
  agents,
  busy,
  onError,
  onChange,
}: {
  agents: UnifiedAgentView[];
  busy: boolean;
  onError: (message: string) => void;
  onChange: () => void;
}) {
  const [channels, setChannels] = useState<EmailChannel[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [entries, setEntries] = useState<EmailAllowlistEntry[]>([]);
  const [address, setAddress] = useState("");
  const [agentId, setAgentId] = useState("");
  const [policy, setPolicy] = useState<"ignore" | "refuse">("ignore");
  const [pattern, setPattern] = useState("");
  // Mutations are administer-gated host-side; members see the same card with the controls off.
  const canAdminister = useMayDeleteDesk();
  const assistantName = assistantNameOf(useProductBrand());

  const refresh = useCallback(async () => {
    try {
      const rows = await loadEmailChannels();
      setChannels(rows);
      setSelectedId((current) => (current && rows.some((row) => row.id === current) ? current : (rows[0]?.id ?? null)));
    } catch (caught) {
      onError(errorText(caught, t("channels.email.errors.load")));
    }
  }, [onError]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!selectedId) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    void loadEmailAllowlist(selectedId)
      .then((rows) => {
        if (!cancelled) {
          setEntries(rows);
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          onError(errorText(caught, t("channels.email.errors.load")));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, onError]);

  const selected = channels.find((row) => row.id === selectedId) ?? null;
  const hiredAgents = agents;

  return (
    <Card as="section" data-testid="channels-email-card">
      <CardHead level={2} title={t("channels.email.label")} sub={t("channels.email.intro")} />
      <CardBody className="space-y-4">
        <form
          className="grid grid-cols-1 gap-3 md:grid-cols-2"
          data-testid="channels-email-add-form"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            const value = address.trim();
            if (!agentId) {
              return;
            }
            void (async () => {
              try {
                const created = await createEmailChannel({ address: value, agentId, unknownSenderPolicy: policy });
                setAddress("");
                setSelectedId(created.id);
                await refresh();
                onChange();
              } catch (caught) {
                onError(errorText(caught, t("channels.email.errors.add")));
              }
            })();
          }}
        >
          <Input
            type="email"
            placeholder={t("channels.email.addressPlaceholder")}
            aria-label={t("channels.email.addressAria")}
            value={address}
            data-testid="channels-email-address"
            disabled={!canAdminister}
            onChange={(event) => setAddress(event.target.value)}
          />
          <Select
            value={agentId}
            aria-label={t("channels.email.agentAria")}
            data-testid="channels-email-agent"
            disabled={!canAdminister}
            onChange={(event) => setAgentId(event.target.value)}
          >
            <option value="">{t("channels.email.agentPlaceholder")}</option>
            {hiredAgents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {unifiedAgentDisplayName(agent, assistantName)}
              </option>
            ))}
          </Select>
          <Select
            value={policy}
            aria-label={t("channels.email.policyAria")}
            data-testid="channels-email-policy"
            disabled={!canAdminister}
            onChange={(event) => setPolicy(event.target.value === "refuse" ? "refuse" : "ignore")}
          >
            <option value="ignore">{t("channels.email.policyIgnore")}</option>
            <option value="refuse">{t("channels.email.policyRefuse")}</option>
          </Select>
          <div className="flex items-center md:justify-end">
            <Button
              type="submit"
              variant="secondary"
              disabled={busy || !agentId || !canAdminister}
              data-testid="channels-email-add"
            >
              {t("channels.email.add")}
            </Button>
          </div>
        </form>

        {channels.length === 0 ? (
          <p className="text-control text-[var(--ink-3)]" data-testid="channels-email-empty">
            {t("channels.email.empty")}
          </p>
        ) : (
          <List data-testid="channels-email-list">
            {channels.map((channel) => (
              <ListRow
                key={channel.id}
                current={channel.id === selectedId}
                title={channel.address}
                sub={t(`channels.email.policy.${channel.unknownSenderPolicy}`)}
                onSelect={() => setSelectedId(channel.id)}
                data-testid="channels-email-item"
                aria-pressed={channel.id === selectedId}
                actions={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    tone="danger"
                    disabled={busy || !canAdminister}
                    data-testid="channels-email-remove"
                    aria-label={t("channels.email.remove")}
                    onClick={() =>
                      void (async () => {
                        try {
                          await removeEmailChannel(channel.id);
                          if (channel.id === selectedId) {
                            setSelectedId(null);
                          }
                          await refresh();
                          onChange();
                        } catch (caught) {
                          onError(errorText(caught, t("channels.email.errors.remove")));
                        }
                      })()
                    }
                  >
                    {t("channels.email.remove")}
                  </Button>
                }
              />
            ))}
          </List>
        )}

        {selected ? (
          <div className="border-t border-[var(--line)] pt-4" data-testid="channels-email-allowlist">
            <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
              {t("channels.email.allowlistLabel")}
            </p>
            <form
              className="mt-2 flex gap-2"
              data-testid="channels-email-allowlist-form"
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                const value = pattern.trim();
                if (!value) {
                  return;
                }
                void (async () => {
                  try {
                    await addEmailAllowlistEntry(selected.id, value);
                    setPattern("");
                    setEntries(await loadEmailAllowlist(selected.id));
                    await refresh();
                  } catch (caught) {
                    onError(errorText(caught, t("channels.email.errors.allowlist")));
                  }
                })();
              }}
            >
              <Input
                className="min-w-0 flex-1"
                placeholder={t("channels.email.allowlistPlaceholder")}
                aria-label={t("channels.email.allowlistAria")}
                value={pattern}
                data-testid="channels-email-pattern"
                disabled={!canAdminister}
                onChange={(event) => setPattern(event.target.value)}
              />
              <Button
                type="submit"
                variant="secondary"
                disabled={busy || !canAdminister}
                data-testid="channels-email-allowlist-add"
              >
                {t("channels.email.allowlistAdd")}
              </Button>
            </form>
            <p className="mt-2 text-label text-[var(--ink-3)]">{t("channels.email.allowlistHint")}</p>
            {entries.length === 0 ? (
              <p className="mt-2 text-control text-[var(--ink-3)]" data-testid="channels-email-allowlist-empty">
                {t("channels.email.allowlistEmpty")}
              </p>
            ) : (
              <List className="mt-2" data-testid="channels-email-allowlist-list">
                {entries.map((entry) => (
                  <ListRow
                    key={entry.id}
                    title={<span className="font-mono">{entry.pattern}</span>}
                    actions={
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        tone="danger"
                        disabled={busy || !canAdminister}
                        data-testid="channels-email-allowlist-remove"
                        aria-label={t("channels.email.allowlistRemove")}
                        onClick={() =>
                          void (async () => {
                            try {
                              await removeEmailAllowlistEntry(selected.id, entry.id);
                              setEntries(await loadEmailAllowlist(selected.id));
                              await refresh();
                            } catch (caught) {
                              onError(errorText(caught, t("channels.email.errors.allowlist")));
                            }
                          })()
                        }
                      >
                        {t("channels.email.allowlistRemove")}
                      </Button>
                    }
                  />
                ))}
              </List>
            )}
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}

export function ChannelsPage() {
  const [bot, setBot] = useState<ChannelBotStatus>(NO_BOT);
  const [agents, setAgents] = useState<UnifiedAgentView[]>([]);
  const [channels, setChannels] = useState<ChannelRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChannelMessage[]>([]);
  const [target, setTarget] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const selected = channels.find((row) => row.id === selectedId) ?? null;

  const refresh = useCallback(async () => {
    try {
      const payload = await loadChannels();
      setBot(payload.bot ?? NO_BOT);
      setChannels(payload.channels ?? []);
      setAgents(await fetchUnifiedAgents().then((response) => [...response.agents]).catch(() => []));
      setSelectedId((current) => {
        const rows = payload.channels ?? [];
        if (current && rows.some((row) => row.id === current)) {
          return current;
        }
        return rows[0]?.id ?? null;
      });
    } catch (caught) {
      setError(errorText(caught, t("channels.errors.load")));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!selectedId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    void loadChannelMessages(selectedId)
      .then((rows) => {
        if (!cancelled) {
          setMessages(rows);
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(errorText(caught, t("channels.errors.load")));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  /** Every mutating press goes through here: one busy flag, one error line, one refresh. */
  const run = useCallback(async (action: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      setError(errorText(caught, fallback));
    } finally {
      setBusy(false);
    }
  }, []);

  const reloadMessages = useCallback(async (channelId: string) => {
    setMessages(await loadChannelMessages(channelId));
  }, []);

  const liveCount = bot.connected ? channels.length : 0;

  return (
    <main
      className="mx-auto w-full max-w-page px-6 py-8 text-[var(--ink)]"
      data-testid="channels-page"
      data-mode="channels"
    >
      <PageHeader
        title={t("channels.title")}
        description={<span data-testid="channels-intro">{t("channels.intro")}</span>}
        actions={
          <Badge tone={liveCount > 0 ? "ok" : "neutral"} live={liveCount > 0}>
            {t("channels.bot.liveCount", { count: liveCount })}
          </Badge>
        }
      />

      {error ? (
        <div
          role="alert"
          className="mb-4 rounded-card border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-4 py-3 text-control text-[var(--danger)]"
          data-testid="channels-error"
        >
          {error}
        </div>
      ) : null}
      {notice ? (
        <div
          role="status"
          className="mb-4 rounded-card border border-[var(--line)] bg-[var(--surface)] px-4 py-3 text-control text-[var(--ink-2)]"
          data-testid="channels-notice"
        >
          {notice}
        </div>
      ) : null}

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card as="section" className="overflow-hidden">
            <CardHead
              level={2}
              title={t("channels.list.label")}
              sub={t("channels.list.hint", { max: CHANNEL_CAPS.maxPerWorkspace })}
            />
            <CardBody className="pb-3">
              <form
                className="flex gap-2"
                data-testid="channels-add-form"
                onSubmit={(event: FormEvent) => {
                  event.preventDefault();
                  const value = target.trim();
                  if (!value) {
                    return;
                  }
                  void run(async () => {
                    const created = await addChannel(value);
                    setTarget("");
                    setSelectedId(created.id);
                    await refresh();
                  }, t("channels.errors.add"));
                }}
              >
                <Input
                  className="min-w-0 flex-1"
                  placeholder={t("channels.list.placeholder")}
                  aria-label={t("channels.list.addAria")}
                  value={target}
                  data-testid="channels-add-target"
                  onChange={(event) => setTarget(event.target.value)}
                />
                <Button type="submit" variant="secondary" disabled={busy} data-testid="channels-add-submit">
                  {t("channels.list.add")}
                </Button>
              </form>
            </CardBody>

            {channels.length === 0 ? (
              <CardBody className="pt-0">
                <p className="text-control text-[var(--ink-3)]" data-testid="channels-empty">
                  {t("channels.list.empty")}
                </p>
              </CardBody>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-separate border-spacing-0 text-control" data-testid="channels-list">
                  <thead>
                    <tr>
                      <th className={TH}>{t("channels.list.columns.channel")}</th>
                      <th className={TH}>{t("channels.list.columns.kind")}</th>
                      <th className={TH}>{t("channels.list.columns.status")}</th>
                      <th className={TH} />
                    </tr>
                  </thead>
                  <tbody>
                    {channels.map((channel) => {
                      const active = channel.id === selectedId;
                      return (
                        <tr
                          key={channel.id}
                          aria-selected={active}
                          className={`group transition-colors ${
                            active
                              ? "bg-[color-mix(in_srgb,var(--accent-soft)_70%,transparent)]"
                              : "hover:bg-[color-mix(in_srgb,var(--wash)_60%,transparent)]"
                          }`}
                        >
                          <td className={`${TD} text-[var(--ink)]`}>
                            <button
                              type="button"
                              className="flex min-w-0 items-center gap-3 text-left"
                              data-testid="channels-item"
                              data-on={active ? "true" : "false"}
                              aria-pressed={active}
                              onClick={() => setSelectedId(channel.id)}
                            >
                              <IconTile size="sm">
                                <ModeIcon name="channels" size={14} />
                              </IconTile>
                              <span className="min-w-0">
                                <span className="block truncate font-semibold text-[var(--ink)]">{channel.title}</span>
                                <span className="block truncate font-mono text-label text-[var(--ink-3)]">
                                  {channel.chatTarget}
                                </span>
                              </span>
                            </button>
                          </td>
                          <td className={TD}>{t(`channels.chatType.${channel.chatType}`)}</td>
                          <td className={TD}>
                            <Badge tone={bot.connected ? "ok" : "warn"} dot={bot.connected} size="sm">
                              {bot.connected ? t("channels.list.statusLive") : t("channels.list.statusNeedsBot")}
                            </Badge>
                          </td>
                          <td className={`${TD} text-right`}>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              tone="danger"
                              disabled={busy}
                              data-testid="channels-remove"
                              aria-label={t("channels.list.remove")}
                              onClick={() =>
                                void run(async () => {
                                  await removeChannel(channel.id);
                                  if (channel.id === selectedId) {
                                    setSelectedId(null);
                                  }
                                  await refresh();
                                }, t("channels.errors.remove"))
                              }
                            >
                              {t("channels.list.remove")}
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card as="section">
            {selected ? (
              <>
                <CardHead
                  level={2}
                  title={<span data-testid="channels-selected">{selected.title}</span>}
                  sub={`${t(`channels.chatType.${selected.chatType}`)} · ${selected.chatTarget}`}
                  actions={
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy || !bot.connected}
                      data-testid="channels-poll"
                      onClick={() =>
                        void run(async () => {
                          const result = await pollTelegram();
                          await reloadMessages(selected.id);
                          await refresh();
                          setNotice(
                            result.unmatched > 0
                              ? t("channels.poll.someUnmatched", {
                                  received: result.received,
                                  unmatched: result.unmatched,
                                })
                              : t("channels.poll.done", { received: result.received }),
                          );
                        }, t("channels.errors.poll"))
                      }
                    >
                      {t("channels.poll.check")}
                    </Button>
                  }
                />
                <CardBody className="space-y-4">
                  <Conversation messages={messages} />
                  <form
                    data-testid="channels-composer"
                    onSubmit={(event: FormEvent) => {
                      event.preventDefault();
                      const text = draft.trim();
                      if (!text) {
                        return;
                      }
                      void run(async () => {
                        await sendToChannel(selected.id, text);
                        setDraft("");
                        await reloadMessages(selected.id);
                        await refresh();
                      }, t("channels.errors.send"));
                    }}
                  >
                    <Textarea
                      rows={3}
                      maxLength={CHANNEL_CAPS.maxTextChars}
                      placeholder={t("channels.composer.placeholder")}
                      aria-label={t("channels.composer.aria")}
                      value={draft}
                      data-testid="channels-composer-text"
                      onChange={(event) => setDraft(event.target.value)}
                    />
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <Button
                        type="submit"
                        variant={bot.connected ? "primary" : "secondary"}
                        disabled={busy || !bot.connected}
                        data-testid="channels-send"
                      >
                        {t("channels.composer.send")}
                      </Button>
                      {bot.connected ? null : (
                        <span className="text-label text-[var(--ink-3)]" data-testid="channels-needs-bot">
                          {t("channels.errors.notConnected")}
                        </span>
                      )}
                    </div>
                  </form>
                </CardBody>
              </>
            ) : (
              <CardBody>
                <p className="text-control text-[var(--ink-3)]" data-testid="channels-none-selected">
                  {t("channels.conversation.none")}
                </p>
              </CardBody>
            )}
          </Card>

          <EmailCard agents={agents} busy={busy} onError={setError} onChange={() => void refresh()} />
        </div>

        <aside className="flex min-w-0 flex-col gap-4">
          <BotCard
            bot={bot}
            busy={busy}
            onConnect={(token) =>
              void run(async () => {
                setBot(await connectTelegramBot(token));
                await refresh();
              }, t("channels.errors.connect"))
            }
            onDisconnect={() =>
              void run(async () => {
                setBot(await disconnectTelegramBot());
                await refresh();
              }, t("channels.errors.disconnect"))
            }
          />

          <Card as="section" padded className="bg-[var(--surface)]" data-testid="channels-privacy">
            <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
              {t("channels.privacyLabel")}
            </p>
            <p className="mt-2 text-control text-[var(--ink-2)]">{t("channels.privacy")}</p>
          </Card>

          <Card as="section">
            <CardHead level={2} title={t("channels.whatsapp.label")} sub={t("channels.whatsapp.intro")} />
            <CardFoot>
              <Link
                href="/customers"
                data-ui="button"
                data-variant="secondary"
                data-block=""
              >
                {t("channels.whatsapp.open")}
              </Link>
            </CardFoot>
          </Card>
        </aside>
      </div>
    </main>
  );
}
