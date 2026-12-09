/**
 * The headless reply run (F5b): one inbound mail becomes a user turn on the mail thread's chat
 * thread, the run's answer becomes the mail's reply. Modelled on `voice/ask.ts` — same
 * `prepareChatRun` + `createRuntime` + `assistant.delta` collection — but the turns are stored:
 * both the mail's text and the answer go into the sealed message store (`insertMessage`), the one
 * place mail bodies may live (S1, 0030's comment).
 *
 * The run keeps what exists on this branch — RBAC and the desk's model through `prepareChatRun`,
 * the injection scan through `scanInjection` before the text reaches the model, the audit trail
 * through `reportAuditEvent`, the outbound guard around the runtime. F4's flags and F9's metering
 * attach where they already sit inside `prepareChatRun`/`recordChatRunUsage`.
 */
import {
  ApiError,
  DELEGATE_PER_TURN,
  DELEGATE_TOOL_KEY,
  attachedTextsOf,
  createOutboundGuard,
  createRuntime,
  hasNonTextUserPart,
  runOutboundGuarded,
  scanInjection,
  userTextOf,
  type ContentPart,
  type RunBudget,
  type RuntimeEvent,
  type TenantContext,
} from "@agentforge/core";
import { prepareChatImageHistory } from "../../chat-image-history";
import { requireGatewayAllowedFor } from "../../gateway-gate";
import { log } from "../../log";
import { chatHistoryFromRows, prepareChatRun } from "../../runs";
import { SERVER_BUSY, TOO_MANY_RUNS, admitRun } from "../../run-limits";
import { withRunContext } from "../../run-context";
import { currentAssignedGatewayEndpoint, currentAssignedGatewayKey, withAssignedGatewayEndpoint } from "../../gateway-endpoint-scope";
import { toolMediaModels } from "../../selectable-models";
import {
  SPEND_QUOTA_EXCEEDED_CODE,
  SpendGuardError,
  admitInternalGenerativeCall,
  withGenerativeGuardScope,
} from "../../spend-guard";
import { insertMessage, listMessages } from "../../threads";
import { withToolRun } from "../../tool-run-context";
import { recordChatRunUsage } from "../../usage-record";
import { withWorkerChannel } from "../../workers/worker-channel";

export type EmailRunResult =
  | { kind: "answered"; text: string }
  | {
      kind: "refused";
      reason: "injection" | "gateway_blocked" | "busy" | "spend_quota" | "failed";
      /** True once the inbound user turn was stored so a retry will not double-post the chat. */
      turnSaved?: boolean;
    };

/** A mail gets one read and an answer — voice's budget, minus the `delegate` tool (none is bound). */
const EMAIL_BUDGET: RunBudget = Object.freeze({
  maxSteps: 5,
  maxToolCalls: 6,
  perTool: Object.freeze({ [DELEGATE_TOOL_KEY]: DELEGATE_PER_TURN }),
});

const EMAIL_TIMEOUT_MS = 120_000;

/** A mail is a system-context user turn; its provenance is stated, its body stays the only content. */
const EMAIL_PROMPT_PREFIX =
  "The following turn arrived as an e-mail to this agent's address. Answer it as the reply to that e-mail — plain text, no markup the mail client would not render.\n\n";

// Replies on one chat thread run one at a time: two mails a single batch delivers into the
// same conversation must never see each other's turn inside their own prompt.
const threadReplyQueues = new Map<string, Promise<EmailRunResult>>();

export type EmailRunInput = {
  tenant: TenantContext;
  threadId: string;
  /** The sender's mail body, already size-capped by the webhook. */
  body: string;
  locale?: "en" | "id";
  /** Test seam: replaces `createRuntime` so tests can inspect `runtime.execute` inputs. */
  createRuntime?: typeof createRuntime;
};

export function runEmailReply(input: EmailRunInput): Promise<EmailRunResult> {
  const previous =
    threadReplyQueues.get(input.threadId) ?? Promise.resolve({ kind: "refused", reason: "failed" } as EmailRunResult);
  const next = previous.then(() => runEmailReplyInner(input));
  const tail = next.catch(() => ({ kind: "refused", reason: "failed" }) as EmailRunResult);
  threadReplyQueues.set(input.threadId, tail);
  void tail.finally(() => {
    // Drop the settled tail so the map grows only while replies are in flight; a newer mail's
    // tail is a different promise and stays.
    if (threadReplyQueues.get(input.threadId) === tail) {
      threadReplyQueues.delete(input.threadId);
    }
  });
  return next;
}

async function runEmailReplyInner(input: EmailRunInput): Promise<EmailRunResult> {
  const { tenant, threadId, body } = input;
  const locale: "en" | "id" = input.locale ?? "en";

  const scan = scanInjection(body);
  if (scan) {
    return { kind: "refused", reason: "injection" };
  }

  try {
    requireGatewayAllowedFor(tenant);
  } catch {
    return { kind: "refused", reason: "gateway_blocked" };
  }

  let releaseSpend: (() => void) | null = null;
  let releaseRun: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let turnSaved = false;

  try {
    // SEC-05: enforce generative RPM and daily/monthly spend caps on inbound email runs too.
    try {
      releaseSpend = admitInternalGenerativeCall(tenant, { bucket: "text" });
    } catch (error) {
      if (error instanceof SpendGuardError) {
        return {
          kind: "refused",
          reason: error.code === SPEND_QUOTA_EXCEEDED_CODE ? "spend_quota" : "busy",
        };
      }
      log.warn("email_spend_guard_failed", { detail: error instanceof Error ? error.name : "unknown" });
      return { kind: "refused", reason: "failed" };
    }

    // SR-138: `admitRun` throws `too_many_runs`/`server_busy` when saturated; keeping it inside
    // `try` ensures saturation resolves cleanly to `{ kind: "refused", reason: "busy" }` and
    // releases the spend reservation in `finally` so the provider can retry.
    try {
      releaseRun = admitRun(tenant);
    } catch (error) {
      if (error instanceof ApiError && (error.code === TOO_MANY_RUNS || error.code === SERVER_BUSY)) {
        return { kind: "refused", reason: "busy" };
      }
      log.warn("email_run_admit_failed", { detail: error instanceof Error ? error.name : "unknown" });
      return { kind: "refused", reason: "failed" };
    }

    const run = new AbortController();
    timer = setTimeout(() => run.abort(new Error("email_run_timeout")), EMAIL_TIMEOUT_MS);
    const stopped = new Promise<"stopped">((resolve) =>
      run.signal.addEventListener("abort", () => resolve("stopped"), { once: true }),
    );

    // The inbound mail is stored first — the user's turn — even when the run then refuses, so the
    // thread reads like the mailbox did. Content is sealed by insertMessage.
    const userParts: ContentPart[] = [{ type: "text", text: body }];
    const storedUser = await insertMessage(tenant, threadId, "user", userParts);
    turnSaved = true;

    const runId = `email-${crypto.randomUUID()}`;
    const state = { answer: "", failed: false, usageRecorded: false };
    const buildRuntime = input.createRuntime ?? createRuntime;

    const job = (async (): Promise<void> => {
      const prepared = await prepareChatRun({
        tenant,
        threadId,
        modality: "text",
        body: { content: EMAIL_PROMPT_PREFIX + body, reasoningEffort: "low" },
        protectSpendDuringKnowledge: true,
        locale,
      });
      const rows = await listMessages(tenant, threadId);
      // Keep only the turns that existed when this mail was stored: a same-batch mail can land
      // between the insert and the read, and must not answer into the first mail's prompt.
      const history = await prepareChatImageHistory(
        tenant,
        [
          ...chatHistoryFromRows(
            rows.filter((row) => row.id !== storedUser?.id && row.createdAt <= (storedUser?.createdAt ?? 0)),
          ),
          { role: "user" as const, parts: prepared.userParts },
        ],
        { model: prepared.version.model, locale },
      );
      const runtime = buildRuntime(prepared.settings, toolMediaModels(tenant));
      const outbound = createOutboundGuard({
        userText: userTextOf(history),
        privateText: [...prepared.knowledge.privateText, ...attachedTextsOf(history)],
        figuresOnlyText: [prepared.pastHint],
        tainted: hasNonTextUserPart(history),
        locale,
      });
      const onEvent = (event: RuntimeEvent) => {
        if (event.type === "assistant.delta") {
          state.answer += event.text;
        } else if (event.type === "run.completed") {
          state.usageRecorded = true;
          try {
            recordChatRunUsage(tenant, runId, true, (event.usage as Record<string, unknown> | undefined) ?? null);
          } catch {
            // The ledger never fails the reply.
          }
        }
      };
      await withGenerativeGuardScope(tenant, "text", () =>
        withAssignedGatewayEndpoint(
          tenant.gatewayEndpoint ?? currentAssignedGatewayEndpoint(),
          () =>
            withToolRun({ runId, mode: prepared.agentPolicy ? prepared.agentPolicy.agent.id : "chat" }, () =>
            withRunContext({ threadId: prepared.thread.id, agentId: prepared.thread.agentId, locale }, () =>
              runOutboundGuarded(outbound, () =>
                withWorkerChannel({ emit: () => undefined, signal: run.signal }, () =>
                  runtime.execute({
                    tenant,
                    runId,
                    modality: "text",
                    version: prepared.version,
                    bindings: prepared.bindings,
                    budget: EMAIL_BUDGET,
                    history,
                    mediaPermission: prepared.mediaPermission,
                    thinking: prepared.thinkingEnabled,
                    reasoningEffort: prepared.reasoningEffort,
                    reasoningEffortExplicit: prepared.reasoningEffortExplicit,
                    wire: prepared.wire,
                    locale,
                    signal: run.signal,
                    // Inbound email text is external/untrusted by definition (F6 Layer 2).
                    untrusted: true,
                    onEvent,
                  }),
                ),
              ),
            ),
          ),
          tenant.gatewayEndpoint != null ? (tenant.gatewayEndpointKey ?? null) : currentAssignedGatewayKey(),
        ),
      );
    })();

    await Promise.race([job, stopped]).catch(() => {
      state.failed = true;
    });
    const text = state.answer.trim();
    if (!text || state.failed || run.signal.aborted) {
      return { kind: "refused", reason: "failed", turnSaved };
    }
    // The answer is stored as the thread's assistant turn — the sealed store again — before it is mailed.
    await insertMessage(tenant, threadId, "assistant", [{ type: "text", text }]);
    return { kind: "answered", text };
  } catch (error) {
    log.warn("email_run_failed", { detail: error instanceof Error ? error.name : "unknown" });
    return { kind: "refused", reason: "failed", turnSaved };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    releaseRun?.();
    releaseSpend?.();
  }
}
