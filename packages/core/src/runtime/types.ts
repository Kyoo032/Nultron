import type { ContentPart } from "../content/types";
import type { GatewayFailure } from "../gateway-http-copy";
import type { InputModality, TenantContext } from "../tenancy/types";
import type { AgentVersionRecord, ToolBindingRecord } from "../agents/service";
import type { AppLocale } from "../locale";
import type { JobMode } from "../models/mode-defaults";
import type { ReasoningEffort } from "../models/reasoning-effort";
import type { RunBudget } from "../harness/spec";
import type { JobEvent } from "../jobs/job-events";
import type { ChatWire } from "./chat-wire";
import type { MediaPermissionPolicy } from "./media-permission";
import type { StreamWatchdogLimits } from "./stream-watchdog";

export type RunUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
};

export type RuntimeEvent =
  | { type: "run.started"; runId: string }
  | { type: "run.probing"; model: string; attempt: number; attempts: number; message: string }
  | { type: "assistant.delta"; text: string }
  | { type: "assistant.thinking"; text: string; replace?: boolean }
  | { type: "tool.started"; toolKey: string; input: unknown }
  | { type: "tool.completed"; toolKey: string; output: unknown }
  /**
   * Tester code: one progress event of the harness a worker tool is running (`chat-workers-spec.md`,
   * section 3). The host sends it, never the runtime. A caller that does not care ignores it.
   */
  | { type: "tool.progress"; toolKey: string; job: JobEvent }
  /**
   * `failure` is what the gateway actually answered, for deciding whether another model is worth a try
   * (`isModelBlockedGatewayFailure`). Build the event with `runFailedEvent`: it keeps `failure`
   * non-enumerable, so a spread or a serialised frame never carries the raw upstream body to a screen.
   */
  | { type: "run.failed"; message: string; failure?: GatewayFailure }
  /**
   * The tool loop used all `steps` model calls it was allowed and the last one asked for tools, so no
   * closing answer followed. Sent once, just before `run.completed`. A caller that does not care ignores it.
   */
  | { type: "run.step_limit"; steps: number }
  /**
   * A model call failed after at least one tool had completed. The turn is kept, because a completed
   * tool's side effects must not be lost or run again, so the run still ends in `run.completed`; this
   * says why no answer followed (`message` is the failure, already in the run's language). Sent once,
   * just before `run.completed`, never together with `run.failed`. A caller that does not care ignores it.
   */
  | { type: "run.interrupted"; message: string }
  /**
   * The model the turn asked for could not be reached before it said anything, so the host ran the same
   * turn once on `to`. `message` is the sentence for the person, already in the run's language. Sent
   * once, right before the retry. A caller that does not care ignores it. A turn that chose a tier
   * sends the message alone: the screen never learns which model a tier ran (model tiers spec, section 5).
   */
  | { type: "run.model_fallback"; from: string; to: string; message: string }
  | { type: "run.model_fallback"; message: string; from?: undefined; to?: undefined }
  | { type: "run.completed"; runId: string; usage?: RunUsage };

export type AgentRuntime = {
  execute(input: {
    tenant: TenantContext;
    runId: string;
    modality: InputModality;
    version: AgentVersionRecord;
    bindings: ToolBindingRecord[];
    history: Array<{ role: "user" | "assistant"; parts: ContentPart[] }>;
    /** When false, skip reasoning events (stub) and prefer reasoningEffort none (live). Default true. */
    thinking?: boolean;
    /** None skips reasoning. Default medium when omitted. */
    reasoningEffort?: ReasoningEffort;
    /**
     * Whether the person picked `reasoningEffort` (or turned Thinking off), as the host parsed it from
     * the request. Left out, a level passed here counts as chosen and nothing at all does not. It only
     * matters for a model the policy table does not know, which is sent no effort unless it was chosen.
     */
    reasoningEffortExplicit?: boolean;
    /**
     * Per-send POST path on the saved Endpoint URL.
     * `auto` keeps today's family pick (GPT-5 → Responses, else Completions).
     */
    wire?: ChatWire;
    /**
     * Per-run stream watchdog limits, merged over the model defaults (a value
     * below the default is ignored). For long-prefill jobs that sit quiet
     * before the first token.
     */
    streamWatchdog?: Partial<StreamWatchdogLimits>;
    /**
     * Boot UI locale. Chat stub replies and live system instructions follow this.
     * Default English when omitted.
     */
    locale?: AppLocale;
    /**
     * Set by the job runner (Finance, Documents, Market, ...). Jobs ask for strict JSON over
     * figures the host already computed, so a thinking model is told not to think. Chat leaves
     * this unset and keeps its own Thinking control.
     */
    jobMode?: JobMode;
    /**
     * The caller's cancel. Once it fires, the request in flight is aborted, no retry or further
     * contact attempt starts, and `execute` rejects with the signal's reason; no `run.failed` is
     * sent, because a cancel is not a model failure. A call the gateway had already finished may
     * still complete (so its usage is recorded). Omitted, the run behaves exactly as before.
     */
    signal?: AbortSignal;
    /**
     * Model steps and tool calls this run may spend. A tool call past `maxToolCalls`, or past that
     * tool's `perTool` ceiling, returns a `{ ok: false, reason: "budget" }` refusal to the model instead
     * of running, and a retry inside `execute` does not reset the count. Omitted, the run keeps 6 steps
     * and no tool-call cap.
     */
    budget?: RunBudget;
    /**
     * Asks the person before a model starts paid media (SR-167). With `ask` true, `image_generate` and
     * `video_generate` return a `permission` refusal instead of running, unless `grants` holds a request
     * with the same arguments. Omitted, every call runs, as the studios need.
     */
    mediaPermission?: MediaPermissionPolicy;
    /**
     * What the egress guard (SR-112) is built from, when the caller knows better than the history does.
     * Left out, the guard reads the person's own messages from `history` and starts untainted, as for
     * Chat. A delegated run passes the person's words from the conversation that asked for it, and
     * starts tainted: its only user message is a task a model wrote (`agents/delegation.ts`).
     */
    egress?: { userText: readonly string[]; tainted?: boolean };
    /**
     * Propagates spotlight taint (`F6 B4`) into child runs (such as delegated subagent runs) when
     * the parent run has already read untrusted content.
     */
    untrusted?: boolean;
    onEvent: (event: RuntimeEvent) => Promise<void> | void;
  }): Promise<void>;
};
