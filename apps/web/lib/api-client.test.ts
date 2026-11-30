import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiFetch,
  fetchActionNonce,
  getCsrfToken,
  isSensitiveActionRequest,
  resetCsrfTokenForTests,
  subscribeToWrites,
  withActionNonce,
} from "./api-client";

const CSRF_HEADER = "x-agentforge-csrf";
const CSRF_RESPONSE_HEADER = "X-CSRF-Token";
const ACTION_NONCE_HEADER = "x-agentforge-action-nonce";
const TRANSPORT_HEADER = "x-agentforge-transport";
/** The GET the client makes to have the host deliver a fresh X-CSRF-Token header when memory is empty. */
const PING_PATH = "/api/v1/ping";
const NONCE_PATH = "/api/v1/csrf/nonce";

type FetchCall = { input: string; init: RequestInit };

function stubDocument(cookie = ""): void {
  (globalThis as { document?: { cookie: string } }).document = { cookie };
}

function stubFetch(options?: { csrfToken?: string; nonce?: string }): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    calls.push({ input, init });
    if (input === NONCE_PATH && options?.nonce) {
      return new Response(JSON.stringify({ nonce: options.nonce, expiresAt: Date.now() + 120_000 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options?.csrfToken && (init.method ?? "GET").toUpperCase() === "GET") {
      headers[CSRF_RESPONSE_HEADER] = options.csrfToken;
    }
    return new Response("{}", { status: 200, headers });
  });
  return calls;
}

/** Seeds the in-memory CSRF token via a GET response header, exactly as the browser receives it. */
async function seedCsrfToken(token: string): Promise<void> {
  stubDocument("");
  vi.stubGlobal("fetch", async () => {
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json", [CSRF_RESPONSE_HEADER]: token },
    });
  });
  await apiFetch("/api/v1/ping");
}

function headerOf(call: FetchCall, name: string): string | null {
  return new Headers(call.init.headers).get(name);
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCsrfTokenForTests();
  (globalThis as { document?: unknown; window?: unknown }).document = undefined;
  (globalThis as { document?: unknown; window?: unknown }).window = undefined;
});

describe("Synchronizer CSRF token memory (no document.cookie)", () => {
  it("captures X-CSRF-Token from GET responses and ignores document.cookie completely", async () => {
    stubDocument("agentforge_csrf=stale-cookie-value; __Host-agentforge_csrf=also-ignored");
    expect(getCsrfToken()).toBeNull();

    stubFetch({ csrfToken: "sync-tok-123" });
    await apiFetch("/api/v1/workspaces");
    expect(getCsrfToken()).toBe("sync-tok-123");
  });

  it("refreshes the in-memory token when a later response sends a newer X-CSRF-Token", async () => {
    await seedCsrfToken("tok-1");
    expect(getCsrfToken()).toBe("tok-1");
    stubFetch({ csrfToken: "tok-2" });
    await apiFetch("/api/v1/auth/session");
    expect(getCsrfToken()).toBe("tok-2");
  });

  it("clears the cached token on a 401 without a replacement header", async () => {
    await seedCsrfToken("tok-1");
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 401 }));
    await apiFetch("/api/v1/settings");
    expect(getCsrfToken()).toBeNull();
  });

  it("clears stale cachedCsrfToken on 403 csrf_invalid/csrf_missing in apiFetch and re-primes on next mutation", async () => {
    for (const code of ["csrf_invalid", "csrf_missing"] as const) {
      await seedCsrfToken("stale-tok");
      const calls: FetchCall[] = [];
      vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
        calls.push({ input, init });
        if (input === PING_PATH) {
          return new Response("{}", {
            status: 200,
            headers: { "Content-Type": "application/json", [CSRF_RESPONSE_HEADER]: "fresh-tok" },
          });
        }
        if (calls.length === 1) {
          return new Response(JSON.stringify({ error: { code, message: "bad csrf" } }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const failed = await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
      expect(failed.status).toBe(403);
      // Caller can still read the 403 JSON body (captureCsrfToken used response.clone()).
      expect(await failed.json()).toEqual({ error: { code, message: "bad csrf" } });
      expect(getCsrfToken()).toBeNull();

      // Next mutation re-primes via GET /api/v1/ping and succeeds with the fresh token.
      const recovered = await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
      expect(recovered.status).toBe(200);
      expect(calls.map((c) => c.input)).toEqual([
        "/api/v1/settings/gateway/check",
        PING_PATH,
        "/api/v1/settings/gateway/check",
      ]);
      expect(headerOf(calls[2], CSRF_HEADER)).toBe("fresh-tok");
    }
  });

  it("clears stale cachedCsrfToken on 403 csrf_invalid inside fetchActionNonce and preserves token on non-CSRF 403", async () => {
    await seedCsrfToken("stale-tok");
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code: "csrf_invalid", message: "expired" } }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(await fetchActionNonce()).toBeNull();
    expect(getCsrfToken()).toBeNull();

    // Non-CSRF 403 (e.g. gateway_blocked) keeps the valid in-memory CSRF token intact.
    await seedCsrfToken("valid-tok");
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code: "gateway_blocked", message: "blocked" } }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
    expect(getCsrfToken()).toBe("valid-tok");
  });

  it("clears cachedCsrfToken on POST /api/v1/auth/logout without a replacement header and updates it when returned", async () => {
    await seedCsrfToken("signed-in-tok");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await apiFetch("/api/v1/auth/logout", { method: "POST" });
    expect(getCsrfToken()).toBeNull();

    await seedCsrfToken("signed-in-tok-2");
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { [CSRF_RESPONSE_HEADER]: "post-logout-tok" },
        }),
    );
    await apiFetch("/api/v1/auth/logout", { method: "POST" });
    expect(getCsrfToken()).toBe("post-logout-tok");
  });
});

describe("apiFetch CSRF header", () => {
  it("sends the in-memory token on a mutating fetch, next to the transport header", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch();
    await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0], CSRF_HEADER)).toBe("tok-123");
    expect(headerOf(calls[0], TRANSPORT_HEADER)).toBe("web");
    expect(headerOf(calls[0], ACTION_NONCE_HEADER)).toBeNull();
  });

  it("keeps the caller's own headers on a sensitive write and attaches the single-use action nonce", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch({ nonce: "nonce-abc" });
    await apiFetch("/api/v1/settings/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(calls.map((c) => c.input)).toEqual([NONCE_PATH, "/api/v1/settings/reset"]);
    expect(headerOf(calls[0], CSRF_HEADER)).toBe("tok-123");
    expect(headerOf(calls[1], "content-type")).toBe("application/json");
    expect(headerOf(calls[1], CSRF_HEADER)).toBe("tok-123");
    expect(headerOf(calls[1], ACTION_NONCE_HEADER)).toBe("nonce-abc");
  });

  it("sends no CSRF header on a safe method", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch();
    await apiFetch("/api/v1/workspaces");
    expect(headerOf(calls[0], CSRF_HEADER)).toBeNull();
    expect(headerOf(calls[0], TRANSPORT_HEADER)).toBeNull();
  });

  it("still sends the mutating call when priming yields no X-CSRF-Token header", async () => {
    stubDocument("");
    const calls = stubFetch();
    await apiFetch("/api/v1/settings/gateway/check", { method: "DELETE" });
    expect(calls).toHaveLength(2);
    expect(headerOf(calls[1], CSRF_HEADER)).toBeNull();
    expect(headerOf(calls[1], TRANSPORT_HEADER)).toBe("web");
  });
});

describe("apiFetch CSRF priming", () => {
  it("fetches the ping route to obtain X-CSRF-Token, then sends the mutating call with it", async () => {
    stubDocument("");
    const calls = stubFetch({ csrfToken: "fresh-token" });

    await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });

    expect(calls.map((call) => call.input)).toEqual([PING_PATH, "/api/v1/settings/gateway/check"]);
    expect(calls[0].init.method ?? "GET").toBe("GET");
    expect(headerOf(calls[1], CSRF_HEADER)).toBe("fresh-token");
    expect(headerOf(calls[1], TRANSPORT_HEADER)).toBe("web");
  });

  it("primes with the caller's credentials, so the HttpOnly session-ID cookie is kept", async () => {
    stubDocument("");
    const calls = stubFetch({ csrfToken: "fresh-token", nonce: "nonce-1" });
    await apiFetch("/api/v1/settings/reset", { method: "DELETE", credentials: "include" });
    expect(calls[0].input).toBe(PING_PATH);
    expect(calls[0].init.credentials).toBe("include");
    expect(calls[1].input).toBe(NONCE_PATH);
    expect(calls[1].init.credentials).toBe("include");
    expect(calls[2].input).toBe("/api/v1/settings/reset");
    expect(headerOf(calls[2], ACTION_NONCE_HEADER)).toBe("nonce-1");
  });

  it("does not prime when a token is already in memory", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch();
    await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("/api/v1/settings/gateway/check");
  });

  it("does not prime on a safe method", async () => {
    stubDocument("");
    const calls = stubFetch();
    await apiFetch("/api/v1/workspaces");
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("/api/v1/workspaces");
  });

  it("still sends the mutating call when the priming fetch fails", async () => {
    stubDocument("");
    const calls: FetchCall[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      calls.push({ input, init });
      if (input === PING_PATH) {
        throw new TypeError("network down");
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const response = await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
    expect(calls).toHaveLength(2);
    expect(response.status).toBe(200);
  });

  it("does not prime without a document (non-browser test environment)", async () => {
    (globalThis as { document?: unknown }).document = undefined;
    const calls = stubFetch();
    await apiFetch("/api/v1/settings/gateway/check", { method: "POST" });
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("/api/v1/settings/gateway/check");
  });
});

describe("sensitive action nonces (SEC-04/SEC-11)", () => {
  it("classifies sensitive routes accurately and leaves non-key settings writes unblocked", () => {
    expect(isSensitiveActionRequest("/api/v1/settings/reset", "POST")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/settings/reset/", "DELETE")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/settings/gateway/rollback", "POST")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/settings/policy", "PUT")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/api-keys", "POST")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/api-keys/key-123/revoke", "POST")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/api-keys/key-123/rotate", "POST")).toBe(true);
    expect(isSensitiveActionRequest("/api/v1/api-keys/key-123", "DELETE")).toBe(true);
    expect(
      isSensitiveActionRequest("/api/v1/settings", "POST", JSON.stringify({ openaiApiKey: "sk-test-123" })),
    ).toBe(true);
    expect(
      isSensitiveActionRequest("/api/v1/settings", "POST", JSON.stringify({ googleApiKey: "AIza-test-123" })),
    ).toBe(true);
    expect(
      isSensitiveActionRequest("/api/v1/settings", "POST", JSON.stringify({ anthropicApiKey: "sk-ant-test-123" })),
    ).toBe(true);
    expect(
      isSensitiveActionRequest("/api/v1/settings", "POST", JSON.stringify({ volcengineApiKey: "volc-test-123" })),
    ).toBe(true);

    // Non-key settings updates and other routes must NOT require an action nonce.
    expect(isSensitiveActionRequest("/api/v1/settings", "POST", JSON.stringify({ locale: "id" }))).toBe(false);
    expect(
      isSensitiveActionRequest(
        "/api/v1/settings",
        "POST",
        JSON.stringify({ openaiApiKey: "   ", googleApiKey: "", anthropicApiKey: " ", volcengineApiKey: "" }),
      ),
    ).toBe(false);
    expect(isSensitiveActionRequest("/api/v1/settings", "POST", "{}")).toBe(false);
    expect(isSensitiveActionRequest("/api/v1/settings/gateway/check", "POST")).toBe(false);
    expect(isSensitiveActionRequest("/api/v1/threads", "POST", "{}")).toBe(false);
  });

  it("automatically fetches and attaches x-agentforge-action-nonce for multi-provider keys and API key revoke/rotate", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch({ nonce: "one-time-nonce" });
    await apiFetch("/api/v1/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ anthropicApiKey: "sk-ant-new-key" }),
    });
    await apiFetch("/api/v1/api-keys/k1/revoke", { method: "POST" });
    await apiFetch("/api/v1/api-keys/k1/rotate", { method: "POST" });
    expect(calls.map((c) => c.input)).toEqual([
      NONCE_PATH,
      "/api/v1/settings",
      NONCE_PATH,
      "/api/v1/api-keys/k1/revoke",
      NONCE_PATH,
      "/api/v1/api-keys/k1/rotate",
    ]);
    expect(headerOf(calls[1], ACTION_NONCE_HEADER)).toBe("one-time-nonce");
    expect(headerOf(calls[3], ACTION_NONCE_HEADER)).toBe("one-time-nonce");
    expect(headerOf(calls[5], ACTION_NONCE_HEADER)).toBe("one-time-nonce");
  });

  it("does NOT fetch an action nonce for locale-only POST /api/v1/settings", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch({ nonce: "unused" });
    await apiFetch("/api/v1/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locale: "id" }),
    });
    expect(calls.map((c) => c.input)).toEqual(["/api/v1/settings"]);
    expect(headerOf(calls[0], ACTION_NONCE_HEADER)).toBeNull();
  });

  it("exports fetchActionNonce and withActionNonce helpers", async () => {
    await seedCsrfToken("tok-123");
    const calls = stubFetch({ nonce: "helper-nonce" });
    expect(await fetchActionNonce()).toBe("helper-nonce");
    const prepared = await withActionNonce({ method: "POST" });
    expect(new Headers(prepared.headers).get(ACTION_NONCE_HEADER)).toBe("helper-nonce");
    expect(calls).toHaveLength(2);
  });
});

/** A fetch whose answers the test hands out by hand, so calls can overlap. */
type Held = { resolve: (response: Response) => void; reject: (error: unknown) => void; settled: boolean };
const everHeld: Held[] = [];

function heldFetch() {
  const calls: FetchCall[] = [];
  const held: Held[] = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => {
    calls.push({ input, init });
    return new Promise<Response>((resolve, reject) => {
      const entry: Held = {
        settled: false,
        resolve: (response) => {
          entry.settled = true;
          resolve(response);
        },
        reject: (error) => {
          entry.settled = true;
          reject(error);
        },
      };
      held.push(entry);
      everHeld.push(entry);
    });
  });
  return { calls, held };
}

// The sharing map lives in the module, so a fetch a test never answered would sit in it and be
// joined by the next test. Answer whatever is left before the next test starts.
afterEach(async () => {
  for (const entry of everHeld.splice(0)) {
    if (!entry.settled) {
      entry.resolve(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    }
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
});

/** Lets a call that awaits before it reaches `fetch` (the mutating-header step) get there. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("apiFetch shares one in-flight GET", () => {
  it("makes one fetch for two concurrent identical GETs, and each caller can read the body", async () => {
    await seedCsrfToken("tok-123");
    const { calls, held } = heldFetch();
    const first = apiFetch("/api/v1/settings");
    const second = apiFetch("/api/v1/settings");
    await tick();
    expect(calls).toHaveLength(1);
    held[0].resolve(json({ hasOpenai: true }));
    const [a, b] = await Promise.all([first, second]);
    expect(a).not.toBe(b);
    expect(await a.json()).toEqual({ hasOpenai: true });
    expect(await b.json()).toEqual({ hasOpenai: true });
  });

  it("makes a new fetch for a GET that starts after the first one settled", async () => {
    const { calls, held } = heldFetch();
    const first = apiFetch("/api/v1/settings");
    await tick();
    held[0].resolve(json({ n: 1 }));
    expect(await (await first).json()).toEqual({ n: 1 });
    const second = apiFetch("/api/v1/settings");
    await tick();
    expect(calls).toHaveLength(2);
    held[1].resolve(json({ n: 2 }));
    expect(await (await second).json()).toEqual({ n: 2 });
  });

  it("does not share across a different path or query string", async () => {
    const { calls } = heldFetch();
    void apiFetch("/api/v1/threads?scope=chat");
    void apiFetch("/api/v1/threads?scope=documents");
    void apiFetch("/api/v1/workspaces");
    await tick();
    expect(calls.map((call) => call.input)).toEqual([
      "/api/v1/threads?scope=chat",
      "/api/v1/threads?scope=documents",
      "/api/v1/workspaces",
    ]);
  });

  it("never shares a write, and never lets a write ride on a read", async () => {
    await seedCsrfToken("tok-123");
    const { calls, held } = heldFetch();
    void apiFetch("/api/v1/settings", { method: "POST", body: "{}" });
    void apiFetch("/api/v1/settings", { method: "POST", body: "{}" });
    await tick();
    expect(calls.map((call) => call.init.method)).toEqual(["POST", "POST"]);
    void apiFetch("/api/v1/settings");
    await tick();
    expect(calls).toHaveLength(3);
    for (const entry of held) {
      entry.resolve(json({}));
    }
  });

  it("does not share a GET that carries a signal or any option beyond the method", async () => {
    const { calls } = heldFetch();
    const controller = new AbortController();
    void apiFetch("/api/v1/components", { signal: controller.signal });
    void apiFetch("/api/v1/components", { signal: controller.signal });
    void apiFetch("/api/v1/components", { headers: { Accept: "application/json" } });
    void apiFetch("/api/v1/components", { credentials: "include" });
    await tick();
    expect(calls).toHaveLength(4);
  });

  it("gives every caller the failure, and starts fresh afterwards", async () => {
    const { calls, held } = heldFetch();
    const first = apiFetch("/api/v1/settings");
    const second = apiFetch("/api/v1/settings");
    await tick();
    expect(calls).toHaveLength(1);
    held[0].reject(new TypeError("network down"));
    await expect(first).rejects.toThrow("network down");
    await expect(second).rejects.toThrow("network down");
    const third = apiFetch("/api/v1/settings");
    await tick();
    expect(calls).toHaveLength(2);
    held[1].resolve(json({ ok: true }));
    expect((await third).status).toBe(200);
  });

  it("shares an error status too: both callers see the 503, neither is told it succeeded", async () => {
    const { calls, held } = heldFetch();
    const first = apiFetch("/api/v1/settings");
    const second = apiFetch("/api/v1/settings");
    await tick();
    held[0].resolve(json({ error: "busy" }, 503));
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toHaveLength(1);
    expect([a.status, b.status]).toEqual([503, 503]);
    expect(await a.json()).toEqual({ error: "busy" });
    expect(await b.json()).toEqual({ error: "busy" });
  });

  it("does not let a read that started before a write answer a read that starts after it", async () => {
    await seedCsrfToken("tok-123");
    const { calls, held } = heldFetch();
    const before = apiFetch("/api/v1/settings");
    const write = apiFetch("/api/v1/settings", { method: "POST", body: "{}" });
    const during = apiFetch("/api/v1/settings");
    await tick();
    expect(calls.map((call) => call.init.method ?? "GET").sort()).toEqual(["GET", "GET", "POST"]);
    const writeAt = calls.findIndex((call) => call.init.method === "POST");
    held[writeAt].resolve(json({ saved: true }));
    await write;
    const after = apiFetch("/api/v1/settings");
    await tick();
    expect(calls).toHaveLength(4);
    held.forEach((entry, index) => {
      if (index !== writeAt) {
        entry.resolve(json({ index }));
      }
    });
    expect((await Promise.all([before, during, after])).map((response) => response.status)).toEqual([200, 200, 200]);
  });

  it("hands a stream to the caller that asked first and gives a joiner its own request", async () => {
    const { calls, held } = heldFetch();
    const first = apiFetch("/api/v1/edit/projects/p1/events");
    const second = apiFetch("/api/v1/edit/projects/p1/events");
    await tick();
    expect(calls).toHaveLength(1);
    held[0].resolve(new Response("data: 1\n\n", { headers: { "Content-Type": "text/event-stream" } }));
    const a = await first;
    expect(await a.text()).toBe("data: 1\n\n");
    await tick();
    expect(calls).toHaveLength(2);
    held[1].resolve(new Response("data: 1\n\n", { headers: { "Content-Type": "text/event-stream" } }));
    expect(await (await second).text()).toBe("data: 1\n\n");
  });

  it("gives three concurrent callers three readable bodies", async () => {
    const { calls, held } = heldFetch();
    const all = [apiFetch("/api/v1/workspaces"), apiFetch("/api/v1/workspaces"), apiFetch("/api/v1/workspaces")];
    await tick();
    expect(calls).toHaveLength(1);
    held[0].resolve(json({ desks: 3 }));
    const responses = await Promise.all(all);
    expect(new Set(responses).size).toBe(3);
    for (const response of responses) {
      expect(await response.json()).toEqual({ desks: 3 });
    }
  });

  it("does not join a read that has been in flight for more than two seconds", async () => {
    const { calls, held } = heldFetch();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1_000_000);
      void apiFetch("/api/v1/settings");
      clock.mockReturnValue(1_001_999);
      void apiFetch("/api/v1/settings");
      await tick();
      expect(calls).toHaveLength(1);
      clock.mockReturnValue(1_002_000);
      const late = apiFetch("/api/v1/settings");
      await tick();
      expect(calls).toHaveLength(2);
      held[1].resolve(json({ fresh: true }));
      expect(await (await late).json()).toEqual({ fresh: true });
    } finally {
      clock.mockRestore();
    }
  });

  it("does not let a read that straddles the end of a streamed write answer one that starts after it", async () => {
    await seedCsrfToken("tok-123");
    const { calls, held } = heldFetch();
    const run = apiFetch("/api/v1/threads/t1/runs/text", { method: "POST", body: "{}" });
    await tick();
    held[0].resolve(new Response("data: hi\n\n", { headers: { "Content-Type": "text/event-stream" } }));
    const stream = await run;
    void apiFetch("/api/v1/threads/t1");
    await tick();
    expect(calls).toHaveLength(2);
    void apiFetch("/api/v1/threads/t1");
    await tick();
    expect(calls).toHaveLength(2);
    expect(await stream.text()).toBe("data: hi\n\n");
    const after = apiFetch("/api/v1/threads/t1");
    await tick();
    expect(calls).toHaveLength(3);
    held[1].resolve(json({ stale: true }));
    held[2].resolve(json({ stale: false }));
    expect(await (await after).json()).toEqual({ stale: false });
  });

  it("also ends the streamed write when the caller stops reading at its last event", async () => {
    await seedCsrfToken("tok-123");
    const { calls, held } = heldFetch();
    const run = apiFetch("/api/v1/jobs/run", { method: "POST", body: "{}" });
    await tick();
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: done\n\n"));
      },
    });
    held[0].resolve(new Response(open, { headers: { "Content-Type": "text/event-stream" } }));
    const stream = await run;
    void apiFetch("/api/v1/artifacts");
    await tick();
    expect(calls).toHaveLength(2);
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel();
    const after = apiFetch("/api/v1/artifacts");
    await tick();
    expect(calls).toHaveLength(3);
    held[1].resolve(json({ stale: true }));
    held[2].resolve(json({ stale: false }));
    expect(await (await after).json()).toEqual({ stale: false });
  });

  it("leaves a streamed write's status and headers as the caller would have got them", async () => {
    await seedCsrfToken("tok-123");
    const { held } = heldFetch();
    const run = apiFetch("/api/v1/threads/t1/runs/text", { method: "POST", body: "{}" });
    await tick();
    held[0].resolve(
      new Response("data: 1\n\ndata: 2\n\n", {
        status: 200,
        statusText: "OK",
        headers: { "Content-Type": "text/event-stream; charset=utf-8", "x-run": "r1" },
      }),
    );
    const response = await run;
    expect(response.status).toBe(200);
    expect(response.headers.get("x-run")).toBe("r1");
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    const chunks: string[] = [];
    for (;;) {
      const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
      if (done) {
        break;
      }
      chunks.push(new TextDecoder().decode(value));
    }
    expect(chunks.join("")).toBe("data: 1\n\ndata: 2\n\n");
  });
});

describe("subscribeToWrites", () => {
  it("tells a listener when a write starts and again when it is over, and never for a read", async () => {
    await seedCsrfToken("tok-123");
    stubFetch();
    const seen: string[] = [];
    const stop = subscribeToWrites(() => seen.push("dropped"));
    try {
      await apiFetch("/api/v1/workspaces");
      expect(seen).toEqual([]);
      await apiFetch("/api/v1/settings", { method: "POST", body: "{}" });
      expect(seen).toEqual(["dropped", "dropped"]);
    } finally {
      stop();
    }
  });

  it("says the write is over when it fails, so a kept answer cannot outlive it", async () => {
    await seedCsrfToken("tok-123");
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network down");
    });
    const seen: string[] = [];
    const stop = subscribeToWrites(() => seen.push("dropped"));
    try {
      await expect(apiFetch("/api/v1/settings", { method: "POST", body: "{}" })).rejects.toThrow("network down");
      expect(seen).toEqual(["dropped", "dropped"]);
    } finally {
      stop();
    }
  });

  it("tells a listener again when a streamed write body ends", async () => {
    await seedCsrfToken("tok-123");
    vi.stubGlobal(
      "fetch",
      async () => new Response("data: hi\n\n", { headers: { "Content-Type": "text/event-stream" } }),
    );
    const seen: string[] = [];
    const stop = subscribeToWrites(() => seen.push("dropped"));
    try {
      const response = await apiFetch("/api/v1/threads/t1/runs/text", { method: "POST", body: "{}" });
      expect(seen).toEqual(["dropped", "dropped"]);
      await response.text();
      expect(seen).toEqual(["dropped", "dropped", "dropped"]);
    } finally {
      stop();
    }
  });

  it("stops telling a listener that unsubscribed", async () => {
    await seedCsrfToken("tok-123");
    stubFetch();
    const seen: string[] = [];
    const stop = subscribeToWrites(() => seen.push("dropped"));
    stop();
    await apiFetch("/api/v1/settings", { method: "POST", body: "{}" });
    expect(seen).toEqual([]);
  });
});
