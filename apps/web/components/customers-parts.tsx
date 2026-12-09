"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { INBOX_CAPS, WHATSAPP_WEBHOOK_PATH } from "@agentforge/core/inbox";
import {
  callbackUrl,
  contactLabel,
  deliveryKey,
  formatPhone,
  initialsOf,
  replyTime,
  stampLabel,
  windowState,
} from "@/lib/customers-format";
import type {
  ConversationFilter,
  ConversationState,
  CustomerConversation,
  CustomerMessage,
  InboxSummary,
  WhatsAppConnection,
} from "@/lib/customers-client";
import { t } from "@/lib/i18n";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardBody,
  CardHead,
  Chip,
  EmptyState,
  Field,
  Input,
  SearchInput,
  StatCard,
  Textarea,
} from "@/components/ui";
import type { BadgeTone } from "@/components/ui";

/* ------------------------------------------------------------------------------------ Today */

/** The start of the owner's day: four v3 StatCard metrics showing what is waiting and how today is going. */
export function TodayStrip({ summary }: { summary: InboxSummary | null }) {
  const reply = summary ? replyTime(summary.medianFirstReplySeconds) : null;
  const dash = "–";
  const needsYouHot = (summary?.needsYou ?? 0) > 0;

  return (
    <section className="grid grid-cols-2 gap-4 lg:grid-cols-4" data-testid="customers-today">
      <StatCard
        label={t("customers.today.needsYou")}
        value={summary ? String(summary.needsYou) : dash}
        data-testid="customers-stat-needs-you"
        data-hot={needsYouHot ? "true" : "false"}
        className={needsYouHot ? "border-[var(--warn-fill)]/50" : undefined}
      />
      <StatCard
        label={t("customers.today.withYou")}
        value={summary ? String(summary.withYou) : dash}
        data-testid="customers-stat-with-you"
        data-hot="false"
      />
      <StatCard
        label={t("customers.today.received")}
        value={summary ? String(summary.receivedToday) : dash}
        foot={
          <span data-testid="customers-stat-sent" data-hot="false">
            {t("customers.today.sent")}: {summary ? String(summary.sentToday) : dash}
          </span>
        }
        data-testid="customers-stat-received"
        data-hot="false"
      />
      <StatCard
        label={t("customers.today.firstReply")}
        value={
          reply
            ? t(`customers.today.${reply.unit}`, { value: reply.value })
            : summary
              ? t("customers.today.noReplyYet")
              : dash
        }
        data-testid="customers-stat-first-reply"
        data-hot="false"
      />
    </section>
  );
}

/* ---------------------------------------------------------------------------------- Connect */

export function ConnectCard({
  connection,
  busy,
  error = null,
  onConnect,
  onDisconnect,
}: {
  connection: WhatsAppConnection;
  busy: boolean;
  /** Why the last connect or disconnect failed, shown inside the card. */
  error?: string | null;
  onConnect: (phoneNumberId: string, accessToken: string) => void;
  onDisconnect: () => void;
}) {
  const [phoneNumberId, setPhoneNumberId] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [copied, setCopied] = useState(false);
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const url = callbackUrl(origin, WHATSAPP_WEBHOOK_PATH);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard permission: the URL is on screen to select by hand.
    }
  }

  return (
    <Card as="section" data-testid="customers-connect-card">
      <CardHead
        level={2}
        title={t("customers.connect.label")}
        sub={connection.connected ? undefined : t("customers.connect.intro")}
        actions={
          <Badge tone={connection.connected ? "ok" : "neutral"} dot={connection.connected} size="sm">
            {connection.connected ? t("customers.connect.statusConnected") : t("customers.connect.statusDisconnected")}
          </Badge>
        }
      />
      <CardBody className="space-y-4">
        {connection.connected ? (
          <div className="space-y-2">
            <p className="text-control font-medium text-[var(--ink)]" data-testid="customers-connect-status">
              {t("customers.connect.connected", { phone: connection.displayPhone ?? "" })}
              {connection.verifiedName ? ` · ${connection.verifiedName}` : ""}
            </p>
            <p
              className="font-mono text-label text-[var(--ink-3)] [overflow-wrap:anywhere]"
              data-testid="customers-connect-fingerprint"
            >
              {connection.fingerprint ?? ""}
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                tone="danger"
                disabled={busy}
                data-testid="customers-disconnect"
                onClick={onDisconnect}
              >
                {t("customers.connect.disconnect")}
              </Button>
              <span className="text-label text-[var(--ink-3)]">{t("customers.connect.disconnectNote")}</span>
            </div>
          </div>
        ) : (
          <form
            className="grid gap-4 md:grid-cols-2"
            data-testid="customers-connect-form"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              const id = phoneNumberId.trim();
              const token = accessToken.trim();
              if (id && token) {
                onConnect(id, token);
                setAccessToken("");
              }
            }}
          >
            <Field label={t("customers.connect.phoneNumberId")}>
              <Input
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("customers.connect.phoneNumberIdPlaceholder")}
                value={phoneNumberId}
                data-testid="customers-phone-number-id"
                onChange={(event) => setPhoneNumberId(event.target.value)}
              />
            </Field>
            <Field label={t("customers.connect.accessToken")}>
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={t("customers.connect.accessTokenPlaceholder")}
                value={accessToken}
                data-testid="customers-access-token"
                onChange={(event) => setAccessToken(event.target.value)}
              />
            </Field>
            <div className="md:col-span-2">
              <Button type="submit" variant="secondary" disabled={busy} data-testid="customers-connect">
                {t("customers.connect.connect")}
              </Button>
            </div>
          </form>
        )}

        {error ? (
          <p
            className="rounded-control bg-[var(--danger-soft)] px-3 py-2 text-control text-[var(--danger)]"
            role="alert"
            data-testid="customers-connect-error"
          >
            {error}
          </p>
        ) : null}

        {/* The URL Meta calls. Shown before and after connecting: Meta needs it set up once either way. */}
        <details className="rounded-control border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5" data-testid="customers-callback">
          <summary className="cursor-pointer select-none text-label font-semibold text-[var(--ink-2)]">
            {t("customers.connect.callbackLabel")}
          </summary>
          <div className="mt-2.5 flex items-center gap-2">
            <code
              className="min-w-0 flex-1 rounded-chip bg-[var(--card)] px-2.5 py-1.5 font-mono text-label text-[var(--ink)] [overflow-wrap:anywhere]"
              data-testid="customers-callback-url"
            >
              {url}
            </code>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void copy()}
              data-testid="customers-callback-copy"
            >
              {copied ? t("customers.connect.copied") : t("customers.connect.copy")}
            </Button>
          </div>
          <p className="mt-2 text-label text-[var(--ink-3)]">{t("customers.connect.callbackHint")}</p>
        </details>

        {connection.webhookReady ? null : (
          <p
            className="rounded-control bg-[var(--warn-soft)] px-3 py-2 text-label text-[var(--warn)]"
            data-testid="customers-not-ready"
          >
            {t("customers.connect.notReady")}
          </p>
        )}
        {connection.pinnedOrigin ? null : (
          <p
            className="rounded-control bg-[var(--warn-soft)] px-3 py-2 text-label text-[var(--warn)]"
            data-testid="customers-sandbox-note"
          >
            {t("customers.connect.sandbox")}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

/* ----------------------------------------------------------------------------------- List */

const FILTERS: ConversationFilter[] = ["all", "needs_you", "with_you", "closed"];

function stateBadgeTone(state: ConversationState): BadgeTone {
  if (state === "needs_you") {
    return "warn";
  }
  if (state === "with_you") {
    return "accent";
  }
  if (state === "closed") {
    return "ok";
  }
  return "neutral";
}

export function ConversationList({
  conversations,
  selectedId,
  filter,
  query,
  now,
  onFilter,
  onQuery,
  onSelect,
}: {
  conversations: CustomerConversation[];
  selectedId: string | null;
  filter: ConversationFilter;
  query: string;
  now: number;
  onFilter: (filter: ConversationFilter) => void;
  onQuery: (query: string) => void;
  onSelect: (conversationId: string) => void;
}) {
  const filtered = filter !== "all" || query.trim() !== "";
  return (
    <Card as="section" className="overflow-hidden" data-testid="customers-list-panel">
      <CardHead level={2} title={t("customers.list.title")} />
      <CardBody className="space-y-3 pb-3">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("customers.title")}>
          {FILTERS.map((id) => (
            <Chip
              key={id}
              pressed={filter === id}
              data-testid={`customers-filter-${id}`}
              onClick={() => onFilter(id)}
            >
              {t(`customers.filters.${id}`)}
            </Chip>
          ))}
        </div>
        <SearchInput
          maxLength={80}
          placeholder={t("customers.list.search")}
          aria-label={t("customers.list.search")}
          value={query}
          data-testid="customers-search"
          onChange={(event) => onQuery(event.target.value)}
        />
      </CardBody>

      {conversations.length === 0 ? (
        <CardBody className="pt-0">
          <p className="text-control text-[var(--ink-3)]" data-testid="customers-empty">
            {filtered ? t("customers.list.emptyFiltered") : t("customers.list.empty")}
          </p>
        </CardBody>
      ) : (
        <ul
          className="flex max-h-[460px] flex-col gap-1 overflow-y-auto px-2 pb-2 lg:max-h-[580px]"
          data-testid="customers-list"
        >
          {conversations.map((conversation) => {
            const active = conversation.id === selectedId;
            return (
              <li key={conversation.id}>
                <button
                  type="button"
                  className={`flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-left transition-colors ${
                    active ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--wash)]"
                  }`}
                  data-testid="customers-item"
                  data-on={active ? "true" : "false"}
                  data-state={conversation.state}
                  aria-pressed={active}
                  onClick={() => onSelect(conversation.id)}
                >
                  <Avatar
                    initials={initialsOf(conversation)}
                    ink={active}
                    status={conversation.state === "needs_you" ? "away" : undefined}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-control font-semibold text-[var(--ink)]">
                        {contactLabel(conversation)}
                      </span>
                      <span className="shrink-0 font-mono text-label tabular-nums text-[var(--ink-3)]">
                        {stampLabel(conversation.lastMessageAt, now)}
                      </span>
                    </span>
                    <span className="mt-0.5 flex items-center justify-between gap-2">
                      <span className="truncate text-label text-[var(--ink-2)]">
                        {conversation.lastMessageDirection === "out"
                          ? t("customers.list.you", { text: conversation.lastMessagePreview })
                          : conversation.lastMessagePreview}
                      </span>
                      {conversation.unreadCount > 0 ? (
                        <Badge tone="warn" size="sm" data-testid="customers-unread">
                          {t("customers.list.unread", { count: conversation.unreadCount })}
                        </Badge>
                      ) : null}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/* ----------------------------------------------------------------------------------- Thread */

function Bubble({ message, now }: { message: CustomerMessage; now: number }) {
  const mine = message.direction === "out";
  const key = deliveryKey(message);
  return (
    <li
      className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
      data-testid="customers-message"
      data-direction={message.direction}
      data-delivery={message.delivery ?? ""}
    >
      <div
        className={`max-w-[85%] rounded-card px-3.5 py-2.5 ${
          mine
            ? "rounded-br-[6px] bg-[var(--bubble)] text-[var(--on-bubble)]"
            : "rounded-bl-[6px] border border-[var(--line)] bg-[var(--surface)] text-[var(--ink)]"
        }`}
      >
        <p className="whitespace-pre-wrap text-control [overflow-wrap:anywhere]">{message.text}</p>
      </div>
      <p className="mt-1 text-label text-[var(--ink-3)]">
        {mine ? t("customers.thread.fromYou") : t("customers.thread.fromCustomer")}
        {" · "}
        <span className="font-mono tabular-nums">{stampLabel(message.at, now)}</span>
        {key ? (
          <span data-testid="customers-delivery" data-failed={message.delivery === "failed" ? "true" : "false"}>
            {" · "}
            {t(key)}
          </span>
        ) : null}
      </p>
      {message.delivery === "failed" && message.deliveryError ? (
        <p
          className="mt-0.5 text-label text-[var(--danger)] [overflow-wrap:anywhere]"
          data-testid="customers-delivery-error"
        >
          {message.deliveryError}
        </p>
      ) : null}
    </li>
  );
}

/**
 * Messages are kept with no time limit and go only when a customer asks, so erasing is a deliberate
 * two-step act. It sits at the foot of the thread, away from the buttons the owner presses all day, and
 * the host refuses anyone but the desk's owner (the refusal shows in the thread's error line).
 */
function EraseControl({ name, busy, onErase }: { name: string; busy: boolean; onErase: () => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="border-t border-[var(--line)] px-5 py-3" data-testid="customers-erase">
      {confirming ? (
        <div role="alertdialog" aria-label={t("customers.thread.erase.button")} data-testid="customers-erase-confirm">
          <p className="text-control text-[var(--ink)] [overflow-wrap:anywhere]">
            {t("customers.thread.erase.confirm", { name })}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              tone="danger"
              disabled={busy}
              data-testid="customers-erase-yes"
              onClick={() => {
                setConfirming(false);
                onErase();
              }}
            >
              {t("customers.thread.erase.yes")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="customers-erase-no"
              onClick={() => setConfirming(false)}
            >
              {t("customers.thread.erase.no")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            tone="danger"
            disabled={busy}
            data-testid="customers-erase-button"
            onClick={() => setConfirming(true)}
          >
            {t("customers.thread.erase.button")}
          </Button>
          <span className="text-label text-[var(--ink-3)]">{t("customers.thread.erase.note")}</span>
        </div>
      )}
    </div>
  );
}

export function ThreadPane({
  conversation,
  messages,
  now,
  draft,
  busy,
  error = null,
  canSend,
  onDraft,
  onSend,
  onState,
  onErase,
}: {
  conversation: CustomerConversation | null;
  messages: CustomerMessage[];
  now: number;
  draft: string;
  busy: boolean;
  /** Why the last reply or state change failed, shown above the composer. */
  error?: string | null;
  /** False when no number is connected: the owner can read but not reply. */
  canSend: boolean;
  onDraft: (text: string) => void;
  onSend: () => void;
  onState: (state: Exclude<ConversationState, "auto">) => void;
  /** Erase this customer and every message. Asked for only after the owner confirms. */
  onErase: () => void;
}) {
  const logRef = useRef<HTMLUListElement | null>(null);
  const latest = messages.length;

  // Keep the newest message in view as the thread grows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the conversation id re-scrolls when the owner opens another thread of the same length; the body reads no id
  useEffect(() => {
    const node = logRef.current;
    if (node && latest > 0) {
      node.scrollTop = node.scrollHeight;
    }
  }, [latest, conversation?.id]);

  if (!conversation) {
    return (
      <Card as="section" data-testid="customers-thread">
        <EmptyState
          title={<span data-testid="customers-none-selected">{t("customers.thread.none")}</span>}
        />
      </Card>
    );
  }

  const replyWindow = windowState(conversation.window, now);
  const closed = conversation.state === "closed";
  const canReply = canSend && replyWindow.kind === "open";

  return (
    <Card as="section" className="flex flex-col" data-testid="customers-thread" data-state={conversation.state}>
      <CardHead
        level={2}
        title={
          <span className="flex items-center gap-2.5">
            <Avatar initials={initialsOf(conversation)} size="sm" ink />
            <span className="truncate" data-testid="customers-selected">
              {contactLabel(conversation)}
            </span>
          </span>
        }
        sub={`${formatPhone(conversation.contactId)} · ${t(`customers.thread.states.${conversation.state}`)}`}
        actions={
          <div className="flex items-center gap-2">
            <Badge tone={stateBadgeTone(conversation.state)} size="sm">
              {t(`customers.thread.states.${conversation.state}`)}
            </Badge>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              data-testid="customers-toggle-done"
              onClick={() => onState(closed ? "with_you" : "closed")}
            >
              {closed ? t("customers.thread.reopen") : t("customers.thread.done")}
            </Button>
          </div>
        }
      />

      <CardBody className="flex-1 space-y-4">
        {messages.length === 0 ? (
          <p className="text-control text-[var(--ink-3)]" data-testid="customers-thread-empty">
            {t("customers.thread.empty")}
          </p>
        ) : (
          <ul
            ref={logRef}
            className="flex max-h-[460px] flex-col gap-3 overflow-y-auto pr-1"
            role="log"
            aria-live="polite"
            data-testid="customers-messages"
          >
            {messages.map((message) => (
              <Bubble key={message.id} message={message} now={now} />
            ))}
          </ul>
        )}

        <div className="border-t border-[var(--line)] pt-4">
          <p className="text-label text-[var(--ink-3)]" data-testid="customers-window-note" data-window={replyWindow.kind}>
            {replyWindow.kind === "open"
              ? replyWindow.hours > 0
                ? t("customers.window.open", { hours: replyWindow.hours, minutes: replyWindow.minutes })
                : t("customers.window.openMinutes", { minutes: replyWindow.minutes })
              : t(`customers.window.${replyWindow.kind}`)}
          </p>

          {error ? (
            <p
              className="mt-2 rounded-control bg-[var(--danger-soft)] px-3 py-2 text-control text-[var(--danger)]"
              role="alert"
              data-testid="customers-error"
            >
              {error}
            </p>
          ) : null}

          <form
            className="mt-3"
            data-testid="customers-composer"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              if (canReply && draft.trim()) {
                onSend();
              }
            }}
          >
            <Textarea
              rows={3}
              maxLength={INBOX_CAPS.maxTextChars}
              placeholder={t("customers.composer.placeholder")}
              aria-label={t("customers.composer.aria")}
              value={draft}
              disabled={!canReply}
              data-testid="customers-composer-text"
              onChange={(event) => onDraft(event.target.value)}
            />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              {canSend ? (
                <span />
              ) : (
                <span className="text-label text-[var(--ink-3)]" data-testid="customers-needs-number">
                  {t("customers.errors.notConnected")}
                </span>
              )}
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !canReply || !draft.trim()}
                data-testid="customers-send"
              >
                {t("customers.composer.send")}
              </Button>
            </div>
          </form>
        </div>
      </CardBody>

      {/* Keyed by the conversation, so a half-answered "are you sure" never carries to another customer. */}
      <EraseControl key={conversation.id} name={contactLabel(conversation)} busy={busy} onErase={onErase} />
    </Card>
  );
}
