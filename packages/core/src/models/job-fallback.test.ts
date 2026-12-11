import { describe, expect, it } from "vitest";
import {
  JOB_FALLBACK_TAIL,
  MODEL_FALLBACK_NOTICE,
  isGatewayUnavailableFailure,
  isGatewayUnavailableStatus,
  isModelBlockedFailure,
  isModelBlockedGatewayFailure,
  jobFallbackChain,
  nextJobFallbackModel,
} from "./job-fallback";
import { gatewayHttpFailure } from "../gateway-http-copy";
import { HEADERS_TIMEOUT_MS, formatHeadersTimeoutError } from "../runtime/stream-watchdog";

/**
 * What the workspace actually offered on 2026-09-30, trimmed to the ids the tests care about, plus the
 * newer ids the gateway's price list carried on 2026-11-10.
 */
const LIVE = [
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "deepseek-v4.1-flash",
  "deepseek-v4-flash",
  "hy3",
  "gemini-3.5-flash",
  "glm-5.3-flash",
  "glm-5.3",
  "kimi-k3",
  "MiniMax-M3",
  "claude-haiku-5-5",
  "qwen3.8-flash",
  "gemini-3.8-flash",
  "kimi-k3.1-pro",
];

/** Upstream bodies in the shapes OpenAI-compatible gateways send. */
const CONTENT_FILTER_400 =
  '{"error":{"code":"content_filter","message":"The response was filtered due to the prompt triggering content management policy."}}';
const MODEL_NOT_ALLOWED_403 = '{"error":{"message":"model gemini-4-neon is not allowed for this key","type":"forbidden"}}';
const INVALID_400 = '{"error":{"message":"messages: field required","type":"invalid_request_error"}}';

describe("isModelBlockedFailure", () => {
  it("treats a refusal or content policy named in the message as a reason to try another model", () => {
    expect(isModelBlockedFailure("The model refused the request.")).toBe(true);
    expect(isModelBlockedFailure("Kebijakan konten: permintaan diblokir")).toBe(true);
  });

  it("never reads the generic 400 or 403 copy as a model refusal, in either locale", () => {
    // The copy is the same sentence whatever the gateway said, a content filter included.
    for (const locale of ["en", "id"] as const) {
      for (const [status, body] of [
        [400, CONTENT_FILTER_400],
        [400, INVALID_400],
        [403, MODEL_NOT_ALLOWED_403],
        [403, "forbidden"],
      ] as const) {
        const { message } = gatewayHttpFailure(status, body, locale);
        expect(isModelBlockedFailure(message), message).toBe(false);
      }
    }
  });

  it("does not move a prompt on an auth, key, context or gateway-gate failure", () => {
    expect(isModelBlockedFailure("401 invalid api key")).toBe(false);
    expect(isModelBlockedFailure("403 gateway_blocked")).toBe(false);
    expect(isModelBlockedFailure("maximum context length exceeded")).toBe(false);
    expect(isModelBlockedFailure("model_not_found: deepseek-v4.1-flash")).toBe(false);
    expect(isModelBlockedFailure("")).toBe(false);
  });
});

describe("isModelBlockedGatewayFailure", () => {
  it("moves on a content filter the gateway reports", () => {
    expect(isModelBlockedGatewayFailure({ status: 400, body: CONTENT_FILTER_400 })).toBe(true);
    expect(isModelBlockedGatewayFailure({ status: 400, body: "content_filter: prompt blocked" })).toBe(true);
    expect(isModelBlockedGatewayFailure({ status: 422, body: '{"error":{"message":"Input was flagged by moderation"}}' })).toBe(true);
    expect(isModelBlockedGatewayFailure({ status: 403, body: "content policy violation" })).toBe(true);
  });

  it("moves on a 403 that says this key may not use this model", () => {
    expect(isModelBlockedGatewayFailure({ status: 403, body: MODEL_NOT_ALLOWED_403 })).toBe(true);
    expect(isModelBlockedGatewayFailure({ status: 403, body: "Access denied: this token cannot call model glm-5.3" })).toBe(true);
  });

  it("does not move on a 403 that names no model, or a 400 that is not a filter", () => {
    expect(isModelBlockedGatewayFailure({ status: 403, body: "forbidden" })).toBe(false);
    expect(isModelBlockedGatewayFailure({ status: 403, body: '{"error":{"code":"gateway_blocked"}}' })).toBe(false);
    expect(isModelBlockedGatewayFailure({ status: 400, body: INVALID_400 })).toBe(false);
    expect(
      isModelBlockedGatewayFailure({ status: 400, body: "This model's maximum context length is 128000 tokens." }),
    ).toBe(false);
    expect(isModelBlockedGatewayFailure({ status: 400, body: "model gpt-x does not exist (not allowed)" })).toBe(false);
  });

  it("never moves on auth, missing model, rate limit or outage statuses, whatever the body says", () => {
    for (const status of [401, 404, 429, 500, 503]) {
      expect(isModelBlockedGatewayFailure({ status, body: CONTENT_FILTER_400 }), String(status)).toBe(false);
      expect(isModelBlockedGatewayFailure({ status, body: MODEL_NOT_ALLOWED_403 }), String(status)).toBe(false);
    }
  });
});

describe("isGatewayUnavailableStatus", () => {
  it("is true for a 5xx and false for a 4xx", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(isGatewayUnavailableStatus(status), String(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(isGatewayUnavailableStatus(status), String(status)).toBe(false);
    }
  });
});

describe("isGatewayUnavailableFailure", () => {
  it("matches the 503 the Finance default returned on the live eval run", () => {
    expect(
      isGatewayUnavailableFailure(
        "Could not reach deepseek-v4-flash after 3 tries. The gateway is unavailable right now (status_code=503)",
      ),
    ).toBe(true);
  });

  it("matches the Indonesian twin of that sentence", () => {
    expect(
      isGatewayUnavailableFailure(
        "Tidak dapat menghubungi deepseek-v4-flash setelah 3 percobaan. Gateway sedang tidak tersedia",
      ),
    ).toBe(true);
  });

  it("matches the 10s response-header abort", () => {
    expect(isGatewayUnavailableFailure("Gateway unreachable: no response within 10s")).toBe(true);
  });

  it("matches the response-header limit's own sentence in both locales, so a job still tries the next model", () => {
    expect(isGatewayUnavailableFailure(formatHeadersTimeoutError("gpt-6-luna", HEADERS_TIMEOUT_MS, "en"))).toBe(true);
    expect(isGatewayUnavailableFailure(formatHeadersTimeoutError("gpt-6-luna", HEADERS_TIMEOUT_MS, "id"))).toBe(true);
  });

  it("matches the first-token watchdog in both locales", () => {
    expect(
      isGatewayUnavailableFailure("No first token from deepseek-v4-flash after 240s (timeout). Try a smaller prompt."),
    ).toBe(true);
    expect(isGatewayUnavailableFailure("Tidak ada token pertama dari deepseek-v4-flash setelah 240 detik")).toBe(true);
  });

  it("matches bare transport failures", () => {
    for (const text of [
      "fetch failed",
      "connect ECONNREFUSED 127.0.0.1:443",
      "socket hang up",
      "no available channel",
      "The gateway is unavailable right now (status_code=502)",
      "The gateway is unavailable right now (status_code=504)",
    ]) {
      expect(isGatewayUnavailableFailure(text), text).toBe(true);
    }
  });

  it("never falls back on auth, request or content failures", () => {
    for (const text of [
      "The gateway did not accept this API key (status_code=401)",
      "The gateway refused this request for this key (status_code=403)",
      "The gateway rejected this request (status_code=400)",
      "model_not_found: deepseek-v4-flash",
      "This model's maximum context length is 128000 tokens",
      "invalid_request: messages must be an array",
      "The gateway is rate-limiting this key (status_code=429)",
      "Gateway sedang membatasi laju key ini",
      "content_filter: the response was blocked",
      "The gateway rejected this request (status_code=422)",
    ]) {
      expect(isGatewayUnavailableFailure(text), text).toBe(false);
    }
  });

  // The runtime wraps an empty answer in the same "Could not reach X after N tries" sentence as a
  // real outage. The detail, not the prefix, decides.
  it("never falls back when the model answered with nothing", () => {
    expect(
      isGatewayUnavailableFailure(
        "Could not reach gpt-5.6-sol after 1 try. The model returned no text. Try another model, or turn off tools if this endpoint rejects them.",
      ),
    ).toBe(false);
  });

  it("treats an empty message as not classifiable", () => {
    expect(isGatewayUnavailableFailure("   ")).toBe(false);
  });
});

describe("jobFallbackChain", () => {
  it("keeps the mode ranking first, then the shared tail, and never repeats an id", () => {
    // The tail's own deepseek-v4.1-flash is already in the Finance ranking, so it is not offered twice.
    expect(jobFallbackChain("finance", LIVE)).toEqual([
      "hy3",
      "deepseek-v4.1-flash",
      "qwen3.8-flash",
      "gpt-6-luna",
      "claude-sonnet-5-5",
      "gpt-6-sol",
    ]);
  });

  it("only offers ids the workspace actually lists", () => {
    expect(jobFallbackChain("finance", ["qwen3.8-flash", "gpt-6-luna"])).toEqual(["qwen3.8-flash", "gpt-6-luna"]);
  });

  it("returns the live spelling of an id, not the hint's spelling", () => {
    expect(jobFallbackChain("research", ["MiniMax-M3"])).toEqual(["MiniMax-M3"]);
  });

  it("falls back to the shared tail alone when the mode is unknown", () => {
    expect(jobFallbackChain(undefined, LIVE)).toEqual([
      "gpt-6-luna",
      "claude-sonnet-5-5",
      "gpt-6-sol",
      "deepseek-v4.1-flash",
    ]);
  });

  it("is empty when nothing in the ranking is live", () => {
    expect(jobFallbackChain("finance", ["some-model-nobody-ranked"])).toEqual([]);
  });

  it("gives every job mode somewhere to land on the live catalog", () => {
    for (const mode of ["documents", "research", "presentations", "finance", "data", "market", "legal", "meeting"] as const) {
      expect(jobFallbackChain(mode, LIVE).length, mode).toBeGreaterThan(1);
    }
  });
});

describe("nextJobFallbackModel", () => {
  it("skips the model that just failed", () => {
    expect(nextJobFallbackModel({ mode: "finance", current: "hy3", availableIds: LIVE })).toBe("deepseek-v4.1-flash");
    expect(nextJobFallbackModel({ mode: "research", current: "gpt-6-luna", availableIds: LIVE })).toBe("gpt-6-sol");
  });

  it("skips models the circuit marked down", () => {
    expect(
      nextJobFallbackModel({
        mode: "finance",
        current: "hy3",
        availableIds: LIVE,
        isDown: (id) => id === "deepseek-v4.1-flash",
      }),
    ).toBe("qwen3.8-flash");
  });

  it("walks past the mode's own list into the shared tail when the whole list is down", () => {
    const own = new Set(["hy3", "deepseek-v4.1-flash", "qwen3.8-flash"]);
    expect(
      nextJobFallbackModel({ mode: "finance", current: "hy3", availableIds: LIVE, isDown: (id) => own.has(id) }),
    ).toBe("gpt-6-luna");
  });

  it("compares the current model case-insensitively", () => {
    expect(nextJobFallbackModel({ mode: "research", current: "minimax-m3", availableIds: ["MiniMax-M3"] })).toBe(
      undefined,
    );
  });

  it("returns undefined when every candidate is down", () => {
    expect(
      nextJobFallbackModel({
        mode: "finance",
        current: "hy3",
        availableIds: LIVE,
        isDown: () => true,
      }),
    ).toBe(undefined);
  });

  it("offers the top of the chain when the current model is not ranked at all", () => {
    expect(nextJobFallbackModel({ mode: "finance", current: "some-desk-default", availableIds: LIVE })).toBe("hy3");
  });
});

describe("notice contract", () => {
  it("is a stable code the UI localises, not a sentence", () => {
    expect(MODEL_FALLBACK_NOTICE).toBe("model_fallback");
  });

  it("ranks the tail by what answered on the live gateway (probe 2026-09-30), with no superseded id", () => {
    expect(JOB_FALLBACK_TAIL).toEqual(["gpt-6-luna", "claude-sonnet-5-5", "gpt-6-sol", "deepseek-v4.1-flash"]);
  });
});
