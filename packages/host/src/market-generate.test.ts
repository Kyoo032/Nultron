import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, createOutboundGuard, wrappingKeyFromSecret, type TenantContext } from "@agentforge/core";
import { UNVERIFIED_MARKER } from "@agentforge/core/finance";
import type { JobEvent, JobStepEvent } from "@agentforge/core/jobs";
import {
  ADVICE_MARKER,
  DEFAULT_MARKET_SPECIALIST,
  MARKET_DISCLAIMER,
  MARKET_SPECIALISTS,
  MARKET_SPECIALIST_META,
  assertNoAdvice,
  buildWatchSystemPrompt,
  harnessFor,
  packetToPromptBlock,
  specialistSystemRules,
  type MarketWatchPacket,
} from "@agentforge/core/market";
import { ensureSchema } from "@agentforge/db/ensure-schema";
import { createArtifactStore, type ArtifactStore } from "./artifacts";
import { listSelectableModels } from "./selectable-models";
import { WORK_CARD_BODY_MAX, renderWorkCard, type WorkCard } from "./work-cards";
import { FIXTURE_NOW, packet as packetFixture, tickerMu } from "./market/__fixtures__/watch";
import { SECTION_REWRITE_RULES } from "./market-briefing-build";
import {
  DRAFTING_HEARTBEAT_MS,
  MARKET_STREAM_WATCHDOG,
  MARKET_TOOL_BINDINGS,
  MARKET_WATCHDOG_IDLE_MS,
  MARKET_WATCHDOG_TTFB_MS,
  MARKET_WEB_TOOL_BINDINGS,
  USER_INSTRUCTION_HEADING,
  generateMarketBriefing,
  marketOutbound,
  regenerateBriefingSection,
  toolKeysFor,
  withClientAbort,
  type AskOptions,
  type MarketGenerateDeps,
} from "./market-generate";

const KEY = wrappingKeyFromSecret("b".repeat(64));
const tenant: TenantContext = {
  tenantId: "local-tenant",
  organizationId: "org",
  workspaceId: "ws-1",
  userId: "local",
  role: "owner",
};
const now = () => FIXTURE_NOW;

const DRAFT = {
  title: "Memory names lead the open",
  sections: [
    { heading: "TL;DR + confidence", body: "MU at 1000.26, pre-market 1004.1 (-1.22%). Confidence medium." },
    { heading: "Macro now", body: "ES 6612.25, VIX 15.12. The 10Y sits at 4.21%." },
    { heading: "Signals at the open", body: "Above SMA50 902.4. Beli sekarang sebelum open." },
  ],
};

const REQUEST = {
  prompt: "Pre-market briefing please",
  tickers: ["mu", "BBCA"],
  language: "en" as const,
  maxChars: 5000,
};

describe("generateMarketBriefing", () => {
  let db: Database.Database;
  let artifacts: ArtifactStore;
  let asked: AskOptions[];
  let events: JobEvent[];
  let built: Array<{ request: unknown; signal: AbortSignal | undefined }>;
  let ingested: WorkCard[];

  beforeEach(() => {
    db = new Database(":memory:");
    ensureSchema(db);
    artifacts = createArtifactStore(db, () => KEY);
    asked = [];
    events = [];
    built = [];
    ingested = [];
    vi.stubEnv("AGENTFORGE_RUNTIME", "ai");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close();
  });

  function deps(
    overrides: Partial<MarketGenerateDeps> & { packet?: MarketWatchPacket; failures?: string[] } = {},
  ): MarketGenerateDeps {
    const { packet, failures, ...rest } = overrides;
    return {
      db: () => db,
      now,
      artifacts: () => artifacts,
      webReady: () => false,
      // The Knowledge Base is its own store; capture the card instead of indexing into it here.
      ingest: async (_tenant, card) => {
        ingested.push(card);
        return { status: "skipped", reason: "test" };
      },
      buildPacket: async (_db, request, opts) => {
        built.push({ request, signal: opts?.signal });
        for (const phase of ["resolving", "quotes", "technicals", "charts", "news", "macro"] as const) {
          opts?.onProgress?.(phase, phase === "resolving" ? "Resolving tickers" : `${phase} done`);
        }
        return { packet: packet ?? packetFixture(), failures: failures ?? [] };
      },
      ask: async (options) => {
        asked.push(options);
        return JSON.stringify(DRAFT);
      },
      ...rest,
    };
  }

  const emit = (event: JobEvent) => {
    events.push(event);
  };

  it("validates the body before the runtime: a malformed payload is a 400 even on the stub", async () => {
    vi.stubEnv("AGENTFORGE_RUNTIME", "stub");
    const error = await generateMarketBriefing(tenant, { nope: true }, emit, undefined, deps()).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "invalid_request", status: 400 });
    expect(built).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("refuses a sound request with 503 runtime_stub when no gateway key is saved", async () => {
    vi.stubEnv("AGENTFORGE_RUNTIME", "stub");
    const error = await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps()).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "runtime_stub", status: 503 });
    expect(built).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("rejects a malformed request with 400 naming the field", async () => {
    const error = await generateMarketBriefing(tenant, { prompt: "x" }, emit, undefined, deps()).catch((e) => e);
    expect(error).toMatchObject({ code: "invalid_request", status: 400 });
    expect(String(error.message)).toContain("tickers");
    const tooMany = await generateMarketBriefing(
      tenant,
      { prompt: "x", tickers: new Array(16).fill("MU") },
      emit,
      undefined,
      deps(),
    ).catch((e) => e);
    expect(tooMany).toMatchObject({ code: "invalid_request", status: 400 });
    const notObject = await generateMarketBriefing(tenant, "text", emit, undefined, deps()).catch((e) => e);
    expect(notObject).toMatchObject({ code: "invalid_request", status: 400 });
  });

  it("runs every phase, prompts with the packet block and the user's instruction, guards, and saves a briefing artifact", async () => {
    const result = await generateMarketBriefing(
      tenant,
      { ...REQUEST, positionContext: "MU target 1100" },
      emit,
      undefined,
      deps(),
    );

    expect(
      events.filter((event) => event.type === "job.phase").map((event) => (event as { phase: string }).phase),
    ).toEqual([
      "resolving",
      "quotes",
      "technicals",
      "charts",
      "news",
      "macro",
      "drafting",
      "verifying",
      "repairing",
      "verifying",
      "saving",
    ]);
    expect(events).toContainEqual({ type: "job.phase", phase: "resolving", label: "Resolving tickers" });
    expect(events).toContainEqual({ type: "job.phase", phase: "drafting", label: "Drafting the briefing" });
    expect(events).toContainEqual({
      type: "job.phase",
      phase: "verifying",
      label: "Checking every figure and sentence",
    });
    expect(events).toContainEqual({ type: "job.step", phase: "quotes", label: "quotes done" });
    // The one figure rewrite is the Market spec's one repair round, announced like every mode's.
    expect(events.filter((event) => event.type === "job.round")).toEqual([
      { type: "job.round", round: 1, total: 1, label: "Rewriting a figure the packet does not have" },
    ]);

    expect(built[0]?.request).toMatchObject({
      tickers: ["mu", "BBCA"],
      language: "en",
      maxChars: 5000,
      positionContext: "MU target 1100",
    });
    expect(asked.map((call) => call.versionId)).toEqual(["market-briefing", "market-figure-repair"]);
    const ask = asked[0] as AskOptions;
    const packet = result.briefing.packet;
    expect(ask.systemPrompt).toBe(
      buildWatchSystemPrompt({ language: "en", maxChars: 5000, clockNote: packet.clock.note }),
    );
    expect(ask.prompt).toBe(
      `${packetToPromptBlock(packet)}\n\n${USER_INSTRUCTION_HEADING}\nPre-market briefing please`,
    );
    expect(ask.toolKeys).toEqual(toolKeysFor(DEFAULT_MARKET_SPECIALIST, false));
    expect(ask.toolKeys).toEqual(["market_quotes", "market_history", "market_technical", "market_news", "calculator"]);
    expect(ask.agentId).toBe("market");
    expect(ask.streamWatchdog).toEqual({ ttfbMs: MARKET_WATCHDOG_TTFB_MS, idleMs: MARKET_WATCHDOG_IDLE_MS });
    expect(ask.streamWatchdog).toEqual(MARKET_STREAM_WATCHDOG);
    expect(MARKET_STREAM_WATCHDOG).toEqual({ ttfbMs: 180_000, idleMs: 150_000 });

    expect(result.briefing.title).toBe("Memory names lead the open");
    expect(result.briefing.language).toBe("en");
    expect(result.briefing.sections[1]?.body).toBe(`ES 6612.25, VIX 15.12. The 10Y sits at ${UNVERIFIED_MARKER}.`);
    expect(result.briefing.sections[2]?.body).toBe(`Above SMA50 902.4. ${ADVICE_MARKER}`);
    expect(result.briefing.disclaimer).toBe(MARKET_DISCLAIMER);
    expect(result.briefing.guardedSections).toBe(1);
    expect(result.briefing.packet.positionContext).toBe("");
    expect(result.guard).toEqual({ flagged: [{ section: 1, text: "4.21%" }], total: 1, adviceReplaced: 1 });
    expect(result.failures).toEqual([]);
    expect(() => assertNoAdvice(result.briefing.sections)).not.toThrow();
    expect(result.markdown).toContain("# Memory names lead the open");
    expect(result.markdown).toContain("## Watchlist data");

    expect(result.artifactId).not.toBeNull();
    const saved = artifacts.get(tenant, result.artifactId as string);
    expect(saved).toMatchObject({
      mode: "market",
      kind: "briefing",
      title: "Memory names lead the open",
      mime: "text/markdown",
    });
    expect(saved?.meta).toMatchObject({
      tickers: ["MU", "BBCA.JK"],
      language: "en",
      flagged: 1,
      adviceReplaced: 1,
      usSession: "pre",
    });
    expect(saved?.body).toBe(result.markdown);
    expect(events).toContainEqual({
      type: "job.step",
      phase: "verifying",
      label: "1 unverified figure(s) removed; 1 directive sentence(s) removed",
    });
  });

  // M1: Market was the only analyst desk that saved an artifact and wrote no work card, so a
  // briefing reached Chat only if the user noticed the "Send to Knowledge Base" button.
  it("writes the briefing's work card automatically, keyed on the saved artifact", async () => {
    const result = await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps());

    expect(result.artifactId).not.toBeNull();
    expect(ingested).toHaveLength(1);
    const card = ingested[0] as WorkCard;
    expect(card).toMatchObject({
      type: "Market",
      origin: { kind: "artifact", id: result.artifactId as string },
      title: "Memory names lead the open",
      prompt: "Pre-market briefing please",
      pointer: `artifact:${result.artifactId as string}`,
    });
    // Same body the artifact holds, so a Chat retrieval quotes the briefing the user downloaded.
    expect(card.body).toBe(result.markdown);
    expect(card.model).toBe(asked[0]?.model);
  });

  it("caps the indexed card at the shared work-card budget", async () => {
    const result = await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps());
    const card = ingested[0] as WorkCard;
    expect(renderWorkCard(card).length).toBeLessThanOrEqual(WORK_CARD_BODY_MAX);
  });

  it("does not index anything when the artifact could not be saved", async () => {
    const failing: ArtifactStore = {
      ...artifacts,
      create: () => {
        throw new ApiError("internal_error", "disk full", 500);
      },
    };
    const result = await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps({ artifacts: () => failing }));
    expect(result.artifactId).toBeNull();
    expect(ingested).toEqual([]);
  });

  it("keeps the briefing when the Knowledge Base write fails", async () => {
    const result = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({ ingest: async () => ({ status: "skipped", reason: "lookup_failed" }) }),
    );
    expect(result.artifactId).not.toBeNull();
    expect(result.markdown).toContain("# Memory names lead the open");
  });

  it("binds web_search and web_fetch only when a search backend is ready", async () => {
    await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps({ webReady: () => true }));
    expect(asked[0]?.toolKeys).toEqual([...toolKeysFor(DEFAULT_MARKET_SPECIALIST, false), ...MARKET_WEB_TOOL_BINDINGS]);
  });

  it("hands its job run the question as the person's text, so a search for its subject goes out (review H3)", async () => {
    const prompt = "Pre-market briefing on memory chip makers and Indonesian banks";
    await generateMarketBriefing(tenant, { ...REQUEST, prompt }, emit, undefined, deps({ webReady: () => true }));

    const ask = asked[0] as AskOptions;
    expect(ask.outbound).toEqual({ userText: [prompt], privateText: [] });
    const query = "memory chip makers and Indonesian banks";
    // The job runner's default, the whole prompt as private, would refuse that search.
    expect(
      createOutboundGuard({ userText: [], privateText: [ask.prompt], locale: "en" }).judgeQuery(query),
    ).toMatchObject({
      kind: "private",
    });
    expect(createOutboundGuard({ ...marketOutbound(prompt), locale: "en" }).judgeQuery(query)).toBeNull();
  });

  it("defaults to the saham agent and records it on the artifact", async () => {
    const result = await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps());
    expect(built[0]?.request).toMatchObject({ specialist: DEFAULT_MARKET_SPECIALIST });
    expect(result.briefing.specialist).toBe("saham");
    expect(artifacts.get(tenant, result.artifactId as string)?.meta).toMatchObject({ specialist: "saham" });
    for (const rule of specialistSystemRules("saham", "en")) {
      expect(asked[0]?.systemPrompt).toContain(rule);
    }
    expect(asked[0]?.prompt).not.toContain("- swings:");
  });

  it("runs the agent the request names: its rules, its swings, its artifact meta", async () => {
    const result = await generateMarketBriefing(
      tenant,
      { ...REQUEST, specialist: "elliott-wave" },
      emit,
      undefined,
      deps(),
    );
    const ask = asked[0] as AskOptions;
    expect(ask.systemPrompt).toBe(
      buildWatchSystemPrompt({
        language: "en",
        maxChars: 5000,
        clockNote: result.briefing.packet.clock.note,
        specialist: "elliott-wave",
      }),
    );
    for (const rule of specialistSystemRules("elliott-wave", "en")) {
      expect(ask.systemPrompt).toContain(rule);
    }
    // Only the wave counter is shown the citable swing levels.
    expect(ask.prompt).toContain("- swings:");
    expect(result.briefing.specialist).toBe("elliott-wave");
    expect(artifacts.get(tenant, result.artifactId as string)?.meta).toMatchObject({
      specialist: "elliott-wave",
    });
    expect(result.markdown).toContain(MARKET_SPECIALIST_META["elliott-wave"].label.en);
  });

  it("gives two agents two different system prompts and refuses an unknown one", async () => {
    await generateMarketBriefing(tenant, { ...REQUEST, specialist: "forex" }, emit, undefined, deps());
    await generateMarketBriefing(tenant, { ...REQUEST, specialist: "news" }, emit, undefined, deps());
    const drafts = asked.filter((call) => call.versionId === "market-briefing");
    expect(drafts[0]?.systemPrompt).not.toBe(drafts[1]?.systemPrompt);
    await expect(
      generateMarketBriefing(tenant, { ...REQUEST, specialist: "stocks" }, emit, undefined, deps()),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
  });

  it("reports source failures as a step and keeps going", async () => {
    const result = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({
        packet: packetFixture({ tickers: [tickerMu({ failures: ["tradingview: america: HTTP 429"] })] }),
        failures: ["ZZZZ: unknown symbol"],
      }),
    );
    expect(result.failures).toEqual(["ZZZZ: unknown symbol"]);
    expect(events).toContainEqual({
      type: "job.step",
      phase: "macro",
      label: "Some sources were unavailable",
      detail: "ZZZZ: unknown symbol; MU: tradingview: america: HTTP 429",
    });
    const saved = artifacts.get(tenant, result.artifactId as string);
    expect(saved?.meta.failures).toEqual(["ZZZZ: unknown symbol", "MU: tradingview: america: HTTP 429"]);
    expect(built).toHaveLength(2);
    expect(events).toContainEqual({
      type: "job.step",
      phase: "retrying",
      label: "That source was still quiet",
    });
  });

  it("tries a quiet source once and keeps the reading that filled the hole", async () => {
    const quiet = packetFixture({ tickers: [tickerMu({ failures: ["news: ECONNRESET"], news: [] })] });
    const filled = packetFixture();
    let calls = 0;
    const result = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({
        buildPacket: async (_db, request, opts) => {
          built.push({ request, signal: opts?.signal });
          calls += 1;
          opts?.onProgress?.("quotes", "quotes done");
          return { packet: calls === 1 ? quiet : filled, failures: [] };
        },
        ask: async (options) => {
          asked.push(options);
          return JSON.stringify({
            title: "Memory names lead the open",
            sections: [{ heading: "TL;DR + confidence", body: "MU at 1000.26." }],
          });
        },
      }),
    );
    expect(built).toHaveLength(2);
    expect(events).toContainEqual({
      type: "job.phase",
      phase: "retrying",
      label: "Trying that reading once more",
    });
    expect(events).toContainEqual({
      type: "job.step",
      phase: "retrying",
      label: "The second reading filled a hole",
    });
    expect(result.briefing.packet.tickers[0]?.failures).toEqual([]);
    expect(result.briefing.disclaimer).toBe(MARKET_DISCLAIMER);
    expect(asked.filter((call) => call.versionId === "market-briefing")).toHaveLength(1);
    expect(asked.filter((call) => call.versionId === "market-figure-repair")).toHaveLength(0);
  });

  it("does not retry a name the venue does not list", async () => {
    await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps({ failures: ["ZZZZ: unknown symbol"] }));
    expect(built).toHaveLength(1);
    expect(events.filter((event) => event.type === "job.phase").map((event) => event.phase)).not.toContain("retrying");
  });

  it("rewrites an invented figure once, with no tools, then guards the rewrite", async () => {
    const invented = JSON.stringify({
      title: "Memory names lead the open",
      sections: [{ heading: "TL;DR + confidence", body: "MU at 424242. Confidence medium." }],
    });
    const clean = JSON.stringify({
      title: "Memory names lead the open",
      sections: [{ heading: "TL;DR + confidence", body: "MU at 1000.26. Buy now before the open." }],
    });
    let calls = 0;
    const result = await generateMarketBriefing(
      tenant,
      { ...REQUEST, language: "id" },
      emit,
      undefined,
      deps({
        ask: async (options) => {
          asked.push(options);
          calls += 1;
          return calls === 1 ? invented : clean;
        },
      }),
    );
    expect(asked).toHaveLength(2);
    const repair = asked[1] as AskOptions;
    expect(repair.versionId).toBe("market-figure-repair");
    expect(repair.toolKeys).toEqual([]);
    expect(repair.systemPrompt).toContain("Bahasa Indonesia");
    expect(repair.prompt).toContain("Angka yang harus dihapus: 424242");
    expect(repair.prompt).toContain("DATA PACKET:");
    expect(result.markdown).not.toContain("424242");
    expect(result.markdown).toContain(ADVICE_MARKER);
    expect(result.briefing.disclaimer).toBe(MARKET_DISCLAIMER);
    expect(events).toContainEqual({
      type: "job.phase",
      phase: "repairing",
      label: "Menulis ulang angka yang tidak ada di data",
    });
    expect(events).toContainEqual({
      type: "job.round",
      round: 1,
      total: 1,
      label: "Menulis ulang angka yang tidak ada di data",
    });
  });

  it("marks a figure that the one rewrite still invents, and does not ask again", async () => {
    const invented = JSON.stringify({
      title: "Memory names lead the open",
      sections: [{ heading: "TL;DR + confidence", body: "MU at 424242." }],
    });
    const result = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({
        ask: async (options) => {
          asked.push(options);
          return invented;
        },
      }),
    );
    expect(asked.filter((call) => call.versionId === "market-figure-repair")).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(result.markdown).toContain(UNVERIFIED_MARKER);
    expect(result.briefing.disclaimer).toBe(MARKET_DISCLAIMER);
  });

  it("keeps the guarded draft when the rewrite is not a briefing", async () => {
    const invented = JSON.stringify({
      title: "Memory names lead the open",
      sections: [{ heading: "TL;DR + confidence", body: "MU at 424242." }],
    });
    let calls = 0;
    const result = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({
        ask: async (options) => {
          asked.push(options);
          calls += 1;
          return calls === 1 ? invented : "not json";
        },
      }),
    );
    expect(asked).toHaveLength(2);
    expect(result.markdown).toContain(UNVERIFIED_MARKER);
    expect(result.failures).toContain("figure repair: the rewrite was not a briefing");
    expect(result.briefing.disclaimer).toBe(MARKET_DISCLAIMER);
  });

  it("fails with 400 when no ticker resolved and with 502 when the market data was unreachable", async () => {
    const empty = packetFixture({ tickers: [] });
    const unknown = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({ packet: empty, failures: ["mu: unknown symbol (no quote)"] }),
    ).catch((e) => e);
    expect(unknown).toMatchObject({ code: "invalid_ticker", status: 400 });
    const down = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({ packet: empty, failures: ["mu: ECONNRESET"] }),
    ).catch((e) => e);
    expect(down).toMatchObject({ code: "market_unavailable", status: 502 });
    expect(asked).toEqual([]);
  });

  it("allows running a degraded briefing with disclaimer when allowDegraded is true and live feeds are down", async () => {
    const empty = packetFixture({ tickers: [] });
    const result = await generateMarketBriefing(
      tenant,
      { ...REQUEST, allowDegraded: true },
      emit,
      undefined,
      deps({
        packet: empty,
        failures: ["mu: HTTP 429"],
        ask: async (options) => {
          asked.push(options);
          return JSON.stringify({
            title: "Degraded watchlist overview",
            sections: [
              {
                heading: "TL;DR + confidence",
                body: "Live quotes could not be fetched; reviewing qualitative catalysts only.",
              },
            ],
          });
        },
      }),
    );
    expect(result.briefing.packet.tickers.map((t) => t.symbol.yahoo)).toEqual(["MU", "BBCA.JK"]);
    expect(result.briefing.packet.tickers.every((t) => t.quote === null)).toBe(true);
    expect(result.failures.some((note) => /Degraded mode/i.test(note))).toBe(true);
    expect(result.briefing.disclaimer).toBe(MARKET_DISCLAIMER);
  });

  it("fails closed on an empty or non-JSON draft", async () => {
    const empty = await generateMarketBriefing(tenant, REQUEST, emit, undefined, deps({ ask: async () => "  " })).catch(
      (e) => e,
    );
    expect(empty).toMatchObject({ code: "generation_failed", status: 502 });
    const garbage = await generateMarketBriefing(
      tenant,
      REQUEST,
      emit,
      undefined,
      deps({ ask: async () => "no json here" }),
    ).catch((e) => e);
    expect(garbage).toMatchObject({ code: "invalid_market", status: 502 });
  });

  it("emits a heartbeat step every 20s while drafting and stops it once the model returns", async () => {
    vi.useFakeTimers();
    try {
      let finish: (raw: string) => void = () => {};
      let started: () => void = () => {};
      const askStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const pending = generateMarketBriefing(
        tenant,
        REQUEST,
        emit,
        undefined,
        deps({
          ask: () =>
            new Promise<string>((resolve) => {
              finish = resolve;
              started();
            }),
        }),
      );
      await askStarted;
      const heartbeats = () =>
        events.filter(
          (event): event is JobStepEvent =>
            event.type === "job.step" && event.phase === "drafting" && /Still drafting/.test(event.label),
        );

      expect(DRAFTING_HEARTBEAT_MS).toBe(20_000);
      vi.advanceTimersByTime(DRAFTING_HEARTBEAT_MS - 1);
      expect(heartbeats()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(heartbeats()).toEqual([{ type: "job.step", phase: "drafting", label: "Still drafting… 20s" }]);
      vi.advanceTimersByTime(DRAFTING_HEARTBEAT_MS);
      expect(heartbeats().map((event) => event.label)).toEqual(["Still drafting… 20s", "Still drafting… 40s"]);

      finish(JSON.stringify(DRAFT));
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === "job.phase" && event.phase === "repairing")).toBe(true),
      );
      finish(JSON.stringify(DRAFT));
      const result = await pending;
      expect(result.briefing.title).toBe("Memory names lead the open");
      vi.advanceTimersByTime(DRAFTING_HEARTBEAT_MS * 3);
      expect(heartbeats()).toHaveLength(2);
      expect(
        events.filter((event) => event.type === "job.phase").map((event) => (event as { phase: string }).phase),
      ).toEqual([
        "resolving",
        "quotes",
        "technicals",
        "charts",
        "news",
        "macro",
        "drafting",
        "verifying",
        "repairing",
        "verifying",
        "saving",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the drafting heartbeat when the model call fails", async () => {
    vi.useFakeTimers();
    try {
      const failed = await generateMarketBriefing(
        tenant,
        REQUEST,
        emit,
        undefined,
        deps({ ask: async () => "  " }),
      ).catch((e) => e);
      expect(failed).toMatchObject({ code: "generation_failed", status: 502 });
      vi.advanceTimersByTime(DRAFTING_HEARTBEAT_MS * 2);
      expect(events.filter((event) => event.type === "job.step" && /Still drafting/.test(event.label))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops before the packet when already aborted and drops the model call when the client leaves mid-draft", async () => {
    const early = new AbortController();
    early.abort();
    const before = await generateMarketBriefing(tenant, REQUEST, emit, early.signal, deps()).catch((e) => e);
    expect(before).toMatchObject({ code: "aborted", status: 499 });
    expect(built).toEqual([]);

    const late = new AbortController();
    const never = new Promise<string>(() => {});
    const pending = generateMarketBriefing(tenant, REQUEST, emit, late.signal, deps({ ask: () => never }));
    await vi.waitFor(() => expect(built).toHaveLength(1));
    late.abort();
    const during = await pending.catch((e) => e);
    expect(during).toMatchObject({ code: "aborted", status: 499 });
    expect(built[0]?.signal).toBe(late.signal);
  });

  it("hands the run's signal to the model call, so a cancel aborts the request in flight", async () => {
    const controller = new AbortController();
    await generateMarketBriefing(tenant, REQUEST, emit, controller.signal, deps());
    expect(asked[0]?.signal).toBe(controller.signal);
  });
});

/**
 * The studio sends `modelPinned: true` only for a model the person picked. The host used to drop it
 * (zod strips unknown keys), so a pick could be swapped by the fallback; and it recorded the model it
 * asked for, which after a fallback is the one model that did not write the briefing.
 */
describe("the model a Market briefing uses and records", () => {
  let db: Database.Database;
  let artifacts: ArtifactStore;
  let asked: AskOptions[];
  let ingested: WorkCard[];
  const PICK = listSelectableModels()[0]?.id as string;
  const TEAM_DRAFTER = "team-editor-stand-in";

  beforeEach(() => {
    db = new Database(":memory:");
    ensureSchema(db);
    artifacts = createArtifactStore(db, () => KEY);
    asked = [];
    ingested = [];
    vi.stubEnv("AGENTFORGE_RUNTIME", "ai");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close();
  });

  /** `answeredBy` names the model that wrote each answer; by default the one that was asked. */
  function deps(answeredBy: (options: AskOptions) => string = (options) => options.model): MarketGenerateDeps {
    return {
      db: () => db,
      now,
      artifacts: () => artifacts,
      webReady: () => false,
      ingest: async (_tenant, card) => {
        ingested.push(card);
        return { status: "skipped", reason: "test" };
      },
      buildPacket: async () => ({ packet: packetFixture(), failures: [] }),
      ask: async (options) => {
        asked.push(options);
        return { text: JSON.stringify(DRAFT), model: answeredBy(options) };
      },
    };
  }

  it("has a model to pick in this catalog", () => {
    expect(PICK).toEqual(expect.any(String));
  });

  it("hands a pinned pick to the model call as modelExplicit, so the fallback never swaps it", async () => {
    await generateMarketBriefing(tenant, { ...REQUEST, model: PICK, modelPinned: true }, undefined, undefined, deps());
    expect(asked[0]).toMatchObject({ model: PICK, modelExplicit: true });
  });

  it("leaves a model sent without the pin rescuable", async () => {
    await generateMarketBriefing(tenant, { ...REQUEST, model: PICK }, undefined, undefined, deps());
    expect(asked[0]).toMatchObject({ model: PICK, modelExplicit: false });
  });

  it("records the model that answered on the artifact and the work card, not the one it asked for", async () => {
    const result = await generateMarketBriefing(
      tenant,
      { ...REQUEST, model: PICK },
      undefined,
      undefined,
      deps(() => "stand-in-model"),
    );
    expect(asked[0]?.model).toBe(PICK);
    expect(artifacts.get(tenant, result.artifactId as string)?.meta.model).toBe("stand-in-model");
    expect(ingested[0]?.model).toBe("stand-in-model");
  });

  it("records the requested model when it answered itself", async () => {
    const result = await generateMarketBriefing(tenant, { ...REQUEST, model: PICK }, undefined, undefined, deps());
    expect(artifacts.get(tenant, result.artifactId as string)?.meta.model).toBe(PICK);
    expect(ingested[0]?.model).toBe(PICK);
  });

  it("pins every call of a team run, hands each the run's signal, and records the editor's model", async () => {
    const controller = new AbortController();
    const result = await generateMarketBriefing(
      tenant,
      { ...REQUEST, depth: "team", model: PICK, modelPinned: true },
      undefined,
      controller.signal,
      deps((options) =>
        options.versionId === "market-team-synthesis" || options.versionId === "market-figure-repair"
          ? TEAM_DRAFTER
          : options.model,
      ),
    );
    expect(result.briefing.depth).toBe("team");
    expect(asked.length).toBeGreaterThan(1);
    for (const options of asked) {
      expect(options).toMatchObject({ model: PICK, modelExplicit: true });
      expect(options.signal).toBe(controller.signal);
    }
    // The editor's synthesis is the briefing; its model is the one the artifact names.
    expect(artifacts.get(tenant, result.artifactId as string)?.meta.model).toBe(TEAM_DRAFTER);
    expect(ingested[0]?.model).toBe(TEAM_DRAFTER);
  });

  it("hands a pinned section rewrite to the model call as modelExplicit", async () => {
    const { briefing } = await generateMarketBriefing(tenant, REQUEST, undefined, undefined, deps());
    asked = [];
    const rewrite = {
      ask: async (options: AskOptions) => {
        asked.push(options);
        return JSON.stringify({ heading: "Macro now", body: "ES 6612.25." });
      },
    };
    await regenerateBriefingSection(
      tenant,
      { briefing, section: 1, model: PICK, modelPinned: true },
      { ...deps(), ...rewrite },
    );
    await regenerateBriefingSection(tenant, { briefing, section: 1, model: PICK }, { ...deps(), ...rewrite });
    expect(asked.map((options) => [options.model, options.modelExplicit])).toEqual([
      [PICK, true],
      [PICK, false],
    ]);
  });
});

describe("withClientAbort", () => {
  it("passes through without a signal, resolves normally, and rejects 499 on abort", async () => {
    expect(await withClientAbort(() => Promise.resolve(1), undefined)).toBe(1);
    const controller = new AbortController();
    expect(await withClientAbort(() => Promise.resolve(2), controller.signal)).toBe(2);
    const pending = withClientAbort(() => new Promise<number>(() => {}), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted", status: 499 });
  });

  // The paid call used to be started by the caller and only then handed over, so a client that had
  // already left still cost one gateway call, and that call's promise was left with no handler.
  it("never starts the work once the client has left", async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 1);
    await expect(withClientAbort(work, controller.signal)).rejects.toMatchObject({ code: "aborted", status: 499 });
    expect(work).not.toHaveBeenCalled();
  });

  it("wins against a call that is still being set up when the client leaves", async () => {
    const controller = new AbortController();
    const pending = withClientAbort(() => {
      controller.abort();
      return new Promise<number>(() => {});
    }, controller.signal);
    await expect(pending).rejects.toMatchObject({ code: "aborted", status: 499 });
  });

  it("observes a call that fails after the client left, so nothing rejects unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      let fail: (error: Error) => void = () => {};
      const pending = withClientAbort(
        () =>
          new Promise<number>((_, reject) => {
            fail = reject;
          }),
        controller.signal,
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "aborted", status: 499 });
      fail(new Error("socket closed"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("leaves nothing unhandled when the call throws on the spot as the client leaves", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      const pending = withClientAbort(() => {
        controller.abort();
        throw new Error("could not start the call");
      }, controller.signal);
      await expect(pending).rejects.toThrow("could not start the call");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("regenerateBriefingSection", () => {
  let db: Database.Database;
  let asked: AskOptions[];

  beforeEach(() => {
    db = new Database(":memory:");
    ensureSchema(db);
    asked = [];
    vi.stubEnv("AGENTFORGE_RUNTIME", "ai");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close();
  });

  async function briefing() {
    const result = await generateMarketBriefing(tenant, REQUEST, undefined, undefined, {
      db: () => db,
      now,
      artifacts: () => createArtifactStore(db, () => KEY),
      webReady: () => false,
      buildPacket: async () => ({ packet: packetFixture(), failures: [] }),
      ask: async () => JSON.stringify(DRAFT),
    });
    return result.briefing;
  }

  function deps(reply: string): MarketGenerateDeps {
    return {
      db: () => db,
      now,
      webReady: () => false,
      ask: async (options) => {
        asked.push(options);
        return reply;
      },
    };
  }

  it("rewrites one section over the same packet with both guards", async () => {
    const current = await briefing();
    const result = await regenerateBriefingSection(
      tenant,
      { briefing: current, section: 1, instruction: "Shorter" },
      deps(JSON.stringify({ heading: "Macro now", body: "ES 6612.25. VIX 15.12. Oil 63.4. Jual sekarang." })),
    );
    expect(result.section).toEqual({
      heading: "Macro now",
      body: `ES 6612.25. VIX 15.12. Oil ${UNVERIFIED_MARKER}. ${ADVICE_MARKER}`,
    });
    expect(result.guard).toEqual({ flagged: [{ section: 1, text: "63.4" }], total: 1, adviceReplaced: 1 });
    const ask = asked[0] as AskOptions;
    expect(ask.systemPrompt.endsWith(SECTION_REWRITE_RULES)).toBe(true);
    expect(ask.prompt).toContain(packetToPromptBlock(current.packet));
    expect(ask.prompt).toContain("Rewrite this section only.\nHeading: Macro now");
    expect(ask.prompt).toContain("- TL;DR + confidence");
    expect(ask.prompt).not.toContain("- Macro now");
    expect(ask.prompt).toContain("Shorter");
    expect(ask.toolKeys).toEqual(toolKeysFor(DEFAULT_MARKET_SPECIALIST, false));
    expect(ask.streamWatchdog).toEqual({ ttfbMs: MARKET_WATCHDOG_TTFB_MS, idleMs: MARKET_WATCHDOG_IDLE_MS });
  });

  it("rewrites the section under the same agent's rules", async () => {
    const current = { ...(await briefing()), specialist: "forex" as const };
    await regenerateBriefingSection(
      tenant,
      { briefing: current, section: 1 },
      deps(JSON.stringify({ heading: "Macro now", body: "ES 6612.25." })),
    );
    const ask = asked[0] as AskOptions;
    for (const rule of specialistSystemRules("forex", "en")) {
      expect(ask.systemPrompt).toContain(rule);
    }
    for (const rule of specialistSystemRules("crypto", "en")) {
      expect(ask.systemPrompt).not.toContain(rule);
    }
  });

  it("rejects a malformed briefing, an out-of-range section, and a client briefing that carries advice", async () => {
    const current = await briefing();
    await expect(
      regenerateBriefingSection(tenant, { briefing: { nope: true }, section: 0 }, deps("{}")),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
    await expect(
      regenerateBriefingSection(tenant, { briefing: current, section: 9 }, deps("{}")),
    ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
    const leaked = { ...current, sections: [{ heading: "TL;DR", body: "Buy now." }] };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        regenerateBriefingSection(tenant, { briefing: leaked, section: 0 }, deps("{}")),
      ).rejects.toMatchObject({ code: "advice_leak", status: 502 });
    } finally {
      error.mockRestore();
    }
    expect(asked).toEqual([]);
  });

  it("validates the body before the runtime: 400 for a malformed briefing, 503 for a sound one on stub", async () => {
    const current = await briefing();
    vi.stubEnv("AGENTFORGE_RUNTIME", "stub");
    await expect(regenerateBriefingSection(tenant, { briefing: {}, section: 0 }, deps("{}"))).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(
      regenerateBriefingSection(tenant, { briefing: current, section: 0 }, deps("{}")),
    ).rejects.toMatchObject({
      code: "runtime_stub",
      status: 503,
    });
    expect(asked).toEqual([]);
  });
});

describe("toolKeysFor", () => {
  it("binds exactly the harness tools for each desk, in core's names mapped to the host's", () => {
    expect(MARKET_TOOL_BINDINGS).toEqual({
      quotes: "market_quotes",
      history: "market_history",
      technical: "market_technical",
      macro: "market_macro",
      news: "market_news",
      calculator: "calculator",
    });

    expect(toolKeysFor("saham", false)).toEqual([
      "market_quotes",
      "market_history",
      "market_technical",
      "market_news",
      "calculator",
    ]);
    expect(toolKeysFor("forex", false)).toEqual([
      "market_quotes",
      "market_history",
      "market_technical",
      "market_macro",
      "calculator",
    ]);
    expect(toolKeysFor("scanner", false)).toEqual(["market_quotes", "market_technical", "calculator"]);
    expect(toolKeysFor("sector-rotation", false)).toEqual(["market_quotes", "market_history", "calculator"]);
    expect(toolKeysFor("elliott-wave", false)).toEqual(["market_quotes", "market_history", "calculator"]);
    expect(toolKeysFor("news", false)).toEqual(["market_news", "market_quotes", "calculator"]);
    expect(toolKeysFor("summary", false)).toEqual(["market_quotes", "market_macro", "market_news", "calculator"]);
  });

  it("binds web research only when the desk asks for it and a backend key exists", () => {
    for (const specialist of MARKET_SPECIALISTS) {
      const wanted = harnessFor(specialist).webResearch;
      const withKey = toolKeysFor(specialist, true);
      expect(withKey.includes("web_search")).toBe(wanted);
      expect(withKey.includes("web_fetch")).toBe(wanted);
      // No key: nobody gets a browser, however keen the desk.
      expect(toolKeysFor(specialist, false)).toEqual(withKey.filter((key) => !MARKET_WEB_TOOL_BINDINGS.includes(key)));
    }
    // A scanner never gets web research even with a key saved.
    expect(toolKeysFor("scanner", true)).toEqual(["market_quotes", "market_technical", "calculator"]);
    expect(toolKeysFor("gold", true)).toEqual([
      "market_quotes",
      "market_history",
      "market_technical",
      "market_macro",
      "market_news",
      "calculator",
      ...MARKET_WEB_TOOL_BINDINGS,
    ]);
  });
});
