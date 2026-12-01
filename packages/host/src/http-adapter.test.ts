import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { WORKSPACE_COOKIE } from "@agentforge/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ABSOLUTE_LIFETIME_MS,
  IDLE_TIMEOUT_MS,
  SESSION_COOKIE,
  SESSION_COOKIE_SECURE,
  type SessionRecord,
} from "./auth/session";
import { createMemorySessionStore, type SessionStore } from "./auth/session-store";
import { BILLING_TOKEN_HEADER } from "./billing/authenticate";
import {
  CSRF_ACTION_NONCE_HEADER,
  CSRF_HEADER,
  CSRF_NONCE_PATH,
  CSRF_RESPONSE_HEADER,
  CSRF_SID_COOKIE,
  CSRF_SID_COOKIE_SECURE,
  csrfSidSetCookie,
  csrfTokenMatchesSession,
  mintCsrfSessionId,
  mintCsrfTokenFor,
  resetActionNoncesForTests,
} from "./csrf";
import { WHATSAPP_SIGNATURE_HEADER, WHATSAPP_WEBHOOK_MAX_BODY_BYTES, WHATSAPP_WEBHOOK_PATH } from "./inbox/webhook-path";
import { DEFAULT_AUTH_BURST, DEFAULT_IP_BURST, DEFAULT_SESSION_BURST, resetRateLimiters } from "./rate-limit";
import type { HostRequest } from "./types";

// Isolation: nothing in this file may reach the real data/ directory. The router and the boot hook are
// mocked out below so no handler runs, and the data dir is pointed at a temp folder as a second fence.
const dataDir = mkdtempSync(join(tmpdir(), "agentforge-http-adapter-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;

const dispatched: HostRequest[] = [];

/** Captures the structured log lines the filter writes, without touching the real console sink. */
const { logged } = vi.hoisted(() => ({
  logged: [] as { level: string; event: string; fields: Record<string, unknown> }[],
}));

vi.mock("./log", () => {
  const record =
    (level: string) =>
    (event: string, fields: Record<string, unknown> = {}): void => {
      logged.push({ level, event, fields });
    };
  const logger = {
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    child: () => logger,
  };
  return { log: logger, createLogger: () => logger };
});

/** Paths the mocked router answers badly on purpose, so the masking rules can be exercised. */
const THROWING_PATH = "/api/v1/boom";
const LEAKY_500_PATH = "/api/v1/leaky";
/** Stands in for a route the session gate refuses; the gate itself lives behind the mocked router. */
const UNAUTHORIZED_PATH = "/api/v1/locked";
const UNAUTHORIZED_CODE = "session_required";
const THROWN_MESSAGE = "ENOENT /data/x";
const LEAKY_MESSAGE = "SQLITE_ERROR: no such column workspaces.secret at /data/agentforge.sqlite";

vi.mock("./router", () => ({
  dispatch: async (request: HostRequest) => {
    dispatched.push(request);
    if (request.path === THROWING_PATH) {
      throw new Error(THROWN_MESSAGE);
    }
    if (request.path === LEAKY_500_PATH) {
      return {
        type: "json" as const,
        status: 500,
        body: { error: { code: "internal_error", message: LEAKY_MESSAGE } },
      };
    }
    if (request.path === UNAUTHORIZED_PATH) {
      return {
        type: "json" as const,
        status: 401,
        body: { error: { code: UNAUTHORIZED_CODE, message: "Sign in to continue" } },
      };
    }
    if (request.method === "POST" && request.path === "/api/v1/auth/logout") {
      return {
        type: "json" as const,
        status: 200,
        body: { ok: true },
        cookies: [
          {
            name: SESSION_COOKIE_SECURE,
            value: "",
            maxAge: 0,
            httpOnly: true,
            sameSite: "Lax" as const,
            path: "/",
            secure: true,
          },
        ],
      };
    }
    if (request.path.endsWith("/stream")) {
      return {
        type: "stream" as const,
        status: 200,
        events: (async function* () {
          yield "data: {}\n\n";
        })(),
      };
    }
    return { type: "json" as const, status: 200, body: { ok: true } };
  },
}));

vi.mock("./workspace", () => ({ readSelectedWorkspaceId: () => undefined }));

vi.mock("./handlers/edit", () => ({ handleBootEditJobs: async () => {} }));

let activeSessionStore: SessionStore = createMemorySessionStore();

vi.mock("./auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth")>();
  return {
    ...actual,
    hostSessionStore: () => activeSessionStore,
  };
});

async function seedSession(id: string, overrides: Partial<SessionRecord> = {}): Promise<void> {
  const now = Date.now();
  await activeSessionStore.create({
    id,
    tenantId: "tnt_adapter_test",
    orgId: "org_adapter_test",
    userId: "usr_adapter_test",
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + IDLE_TIMEOUT_MS,
    absoluteExpiresAt: now + ABSOLUTE_LIFETIME_MS,
    revokedAt: null,
    portalCheckedAt: now,
    ...overrides,
  });
}

const { API_NO_STORE, INTERNAL_ERROR_MESSAGE, handleNodeRequest, maskServerError, writeHostResult } = await import(
  "./http-adapter"
);

type RequestInput = {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /**
   * What the reverse proxy stamped. Caddy sets `X-Forwarded-Proto: https` on every request it
   * forwards, so that is the default here; `null` is the shape of a direct hit on the app's own
   * loopback port, which server mode must refuse.
   */
  forwardedProto?: string | null;
  remoteAddress?: string | null;
};

const TEST_CLIENT_IP = "203.0.113.9";

function fakeRequest({
  method,
  url,
  headers = {},
  body,
  forwardedProto = "https",
  remoteAddress = TEST_CLIENT_IP,
}: RequestInput): IncomingMessage {
  const stream = new PassThrough();
  stream.end(body ? Buffer.from(body, "utf8") : undefined);
  const req = stream as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  const proxied = forwardedProto === null ? {} : { "x-forwarded-proto": forwardedProto };
  req.headers = {
    ...proxied,
    ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])),
  };
  Object.defineProperty(req, "socket", { value: { remoteAddress }, configurable: true });
  return req;
}

type Captured = {
  res: ServerResponse;
  status: () => number;
  json: () => { error?: { code?: string; message?: string } };
  header: (name: string) => string | undefined;
  headerValues: (name: string) => string[];
};

function fakeResponse(): Captured {
  const chunks: string[] = [];
  const headers = new Map<string, string[]>();
  const sink = {
    statusCode: 200,
    writableFinished: false,
    setHeader(name: string, value: unknown): void {
      headers.set(name.toLowerCase(), (Array.isArray(value) ? value : [value]).map(String));
    },
    removeHeader(name: string): void {
      headers.delete(name.toLowerCase());
    },
    on(): unknown {
      return sink;
    },
    flushHeaders(): void {},
    write(chunk: unknown): boolean {
      chunks.push(String(chunk));
      return true;
    },
    end(chunk?: unknown): void {
      if (chunk !== undefined) {
        chunks.push(String(chunk));
      }
      sink.writableFinished = true;
    },
  };
  return {
    res: sink as unknown as ServerResponse,
    status: () => sink.statusCode,
    json: () => {
      try {
        return JSON.parse(chunks.join(""));
      } catch {
        return {};
      }
    },
    header: (name: string) => headers.get(name.toLowerCase())?.join(", "),
    headerValues: (name: string) => headers.get(name.toLowerCase()) ?? [],
  };
}

const RESET_PATH = "/api/v1/settings/reset";
const LOOPBACK_HOST = "127.0.0.1:3000";
const TRANSPORT = { "x-agentforge-transport": "web" };

const WEB_ORIGIN = "https://app.nultron.com";
const WEB_HOST = "app.nultron.com";
const WEB_SESSION_ID = "portal-session-id-0001";
const GATEWAY_CHECK_PATH = "/api/v1/settings/gateway/check";
const SERVER_MODE_KEYS = ["AGENTFORGE_SERVER", "AGENTFORGE_TRUSTED_ORIGINS", "NODE_ENV"] as const;
const savedEnv = new Map<string, string | undefined>();

/**
 * Freezes the clock for one test.
 *
 * The buckets refill on wall time - the per-IP one at 600 rpm is a token every 100 ms - so a test
 * that spends a burst of 100 and expects the next request to be refused is racing the machine it
 * runs on: under load the loop takes long enough to refill one and the refusal never comes. Pinning
 * `Date.now` makes the arithmetic the only thing under test. `vi.restoreAllMocks` in afterEach puts
 * the real clock back; it does not touch the module mocks above, which are not spies.
 */
function freezeClock(): void {
  const frozen = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(frozen);
}

/** Turns the hosted rules on for one test; the afterEach below puts the real env back. */
function useServerMode(trusted = WEB_ORIGIN): void {
  process.env.AGENTFORGE_SERVER = "1";
  process.env.AGENTFORGE_TRUSTED_ORIGINS = trusted;
}

function useLocalMode(): void {
  delete process.env.AGENTFORGE_SERVER;
  delete process.env.AGENTFORGE_TRUSTED_ORIGINS;
}

beforeEach(async () => {
  dispatched.length = 0;
  logged.length = 0;
  // The limiters and action nonces are process-wide; every case starts clean.
  resetRateLimiters();
  resetActionNoncesForTests();
  activeSessionStore = createMemorySessionStore();
  await seedSession(WEB_SESSION_ID);
  for (const key of SERVER_MODE_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of SERVER_MODE_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

afterAll(async () => {
  // `./handlers/health` (imported by the adapter for the liveness route) pulls in @agentforge/db,
  // which opened the kernel SQLite inside dataDir. Windows will not delete a file something still
  // holds, so that handle is closed before the dir goes.
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("handleNodeRequest reset-route transport guard", () => {
  it("rejects a form-style POST to the reset route with no transport header", async () => {
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: RESET_PATH,
        headers: { host: LOOPBACK_HOST, "content-type": "application/x-www-form-urlencoded" },
        body: "scope=all&confirm=RESET",
      }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects a DELETE on the reset route with no transport header", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "DELETE", url: RESET_PATH, headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(dispatched).toHaveLength(0);
  });

  it("passes a JSON POST with the transport header and a loopback Host to the handler", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: RESET_PATH,
        headers: { host: LOOPBACK_HOST, "content-type": "application/json", ...TRANSPORT },
        body: JSON.stringify({ scope: "key" }),
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ method: "POST", path: RESET_PATH, body: { scope: "key" } });
  });

  it("leaves other mutating routes alone when the transport header is missing", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1/settings/gateway/check",
        headers: { host: "localhost:3000" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });
});

describe("handleNodeRequest Host guard", () => {
  it("rejects a mutating request whose Host is not loopback", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1/settings/gateway/check",
        headers: { host: "attacker.example", ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects a mutating request with no Host header at all", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: "/api/v1/settings/gateway/check", headers: TRANSPORT }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(dispatched).toHaveLength(0);
  });

  it("accepts the bracketed IPv6 loopback Host", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: "/api/v1/settings/gateway/check", headers: { host: "[::1]:3000" } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("still rejects a remote Origin on a loopback Host", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1/settings/gateway/check",
        headers: { host: LOOPBACK_HOST, origin: "https://evil.example", ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(dispatched).toHaveLength(0);
  });
});

describe("handleNodeRequest Host guard on safe methods", () => {
  const WORKSPACES_PATH = "/api/v1/workspaces";

  it("rejects a GET whose Host is not loopback, so a rebound name cannot read the API", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: WORKSPACES_PATH, headers: { host: "evil.example" } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects a rebound name that keeps the dev port", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: WORKSPACES_PATH, headers: { host: "rebind.example:3000" } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(dispatched).toHaveLength(0);
  });

  it("rejects HEAD and OPTIONS on a foreign Host too", async () => {
    useLocalMode();
    for (const method of ["HEAD", "OPTIONS"]) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({ method, url: WORKSPACES_PATH, headers: { host: "evil.example" } }),
        captured.res,
      );
      expect(captured.status()).toBe(403);
    }
    expect(dispatched).toHaveLength(0);
  });

  it("rejects a GET with no Host header", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: WORKSPACES_PATH }), captured.res);
    expect(captured.status()).toBe(403);
    expect(dispatched).toHaveLength(0);
  });

  it("still serves a GET on each loopback spelling, with no Origin", async () => {
    useLocalMode();
    for (const host of [LOOPBACK_HOST, "localhost:3000", "[::1]:3000", "127.0.0.1"]) {
      const captured = fakeResponse();
      await handleNodeRequest(fakeRequest({ method: "GET", url: WORKSPACES_PATH, headers: { host } }), captured.res);
      expect(captured.status()).toBe(200);
    }
    expect(dispatched).toHaveLength(4);
  });

  it("answers the liveness probe on a foreign Host, off server mode", async () => {
    useLocalMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/healthz", headers: { host: "evil.example" } }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.status()).toBe(200);
  });

  it("answers the liveness probe on a foreign Host, in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/healthz", headers: { host: "127.0.0.1:3000" }, forwardedProto: null }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.status()).toBe(200);
  });

  it("rejects a GET whose Host is not on the allowlist, in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: WORKSPACES_PATH, headers: { host: "rebind.example" } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("serves a GET on the allowlisted Host with no Origin, in server mode", async () => {
    useServerMode();
    for (const method of ["GET", "HEAD"]) {
      const captured = fakeResponse();
      await handleNodeRequest(fakeRequest({ method, url: WORKSPACES_PATH, headers: { host: WEB_HOST } }), captured.res);
      expect(captured.status()).toBe(200);
    }
    expect(dispatched).toHaveLength(2);
  });

  it("asks for https before it judges the Host of a GET, in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: WORKSPACES_PATH, headers: { host: "rebind.example" }, forwardedProto: null }),
      captured.res,
    );
    expect(captured.json().error?.code).toBe("https_required");
  });
});

describe("handleNodeRequest safe methods", () => {
  it("leaves GET untouched by the transport guard", async () => {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: `${RESET_PATH}?scope=all`, headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ method: "GET", path: RESET_PATH, query: { scope: "all" } });
  });

  it("ignores non-/api paths", async () => {
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "POST", url: "/not-api", headers: { host: "attacker.example" } }),
      captured.res,
    );
    expect(handled).toBe(false);
    expect(dispatched).toHaveLength(0);
  });
});

describe("writeHostResult content-type sniffing guard", () => {
  it("stamps X-Content-Type-Options: nosniff on the JSON, bytes and SSE branches", async () => {
    const asJson = fakeResponse();
    await writeHostResult(asJson.res, { type: "json", status: 200, body: { ok: true } });
    expect(asJson.header("x-content-type-options")).toBe("nosniff");

    const asBytes = fakeResponse();
    await writeHostResult(asBytes.res, {
      type: "bytes",
      status: 200,
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "image/png",
      filename: "shot.png",
    });
    expect(asBytes.header("x-content-type-options")).toBe("nosniff");

    const asStream = fakeResponse();
    await writeHostResult(asStream.res, {
      type: "stream",
      status: 200,
      events: (async function* () {
        yield "data: {}\n\n";
      })(),
    });
    expect(asStream.header("x-content-type-options")).toBe("nosniff");
  });
});

describe("handleNodeRequest web origin rule (server mode)", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const webHeaders = {
    host: WEB_HOST,
    origin: WEB_ORIGIN,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: token,
    ...TRANSPORT,
  };

  it("accepts a mutating call from a trusted origin on the matching Host", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: webHeaders }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("rejects an unlisted origin with origin_forbidden", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { ...webHeaders, origin: "https://evil.example" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects a missing Origin, which the loopback rule still allows", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: WEB_HOST, cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`, [CSRF_HEADER]: token, ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);

    useLocalMode();
    const local = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST, ...TRANSPORT } }),
      local.res,
    );
    expect(local.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("rejects a Host header that is not one of the trusted origins", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { ...webHeaders, host: "attacker.example" } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects the loopback origin once the server is configured for a public origin", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { ...webHeaders, host: LOOPBACK_HOST, origin: "http://127.0.0.1:3000" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
  });
});

describe("handleNodeRequest Synchronizer CSRF (server mode, prod preview, PreviewGate)", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);

  it("rejects a mutating call with no token at all as csrf_missing", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: WEB_HOST, origin: WEB_ORIGIN, cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`, ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("csrf_missing");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects a header sent without any HttpOnly binding session cookie as csrf_missing", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: WEB_HOST, origin: WEB_ORIGIN, [CSRF_HEADER]: token, ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("csrf_missing");
  });

  it("rejects a token minted for another session as csrf_invalid", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
          [CSRF_HEADER]: mintCsrfTokenFor("other-session-id"),
          ...TRANSPORT,
        },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("csrf_invalid");
    expect(dispatched).toHaveLength(0);
  });

  it("leaves mutating calls alone in local dev HTTP when no CSRF header is sent, but rejects a forged header", async () => {
    useLocalMode();
    const raw = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST } }),
      raw.res,
    );
    expect(raw.status()).toBe(200);
    expect(dispatched).toHaveLength(1);

    const forged = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: LOOPBACK_HOST, [CSRF_HEADER]: "forged-token" },
      }),
      forged.res,
    );
    expect(forged.status()).toBe(403);
    expect(forged.json().error?.code).toBe("csrf_missing");
  });

  it("enforces Synchronizer CSRF bound to previewSession.id when PreviewGate is active and passes previewReauthAt", async () => {
    useLocalMode();
    const previewSession = { id: "preview-sid-1234567890", reauthAt: 1_700_000_000_000 };

    const getRes = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: LOOPBACK_HOST } }),
      getRes.res,
      { previewSession },
    );
    expect(getRes.status()).toBe(200);
    const csrfToken = getRes.header(CSRF_RESPONSE_HEADER);
    expect(csrfToken).toBeTruthy();
    // PreviewGate already holds an HttpOnly session cookie — no extra csrf_sid or JS-readable cookie minted.
    expect(getRes.headerValues("set-cookie")).toHaveLength(0);

    // Missing header -> 403 csrf_missing.
    const missing = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST } }),
      missing.res,
      { previewSession },
    );
    expect(missing.status()).toBe(403);
    expect(missing.json().error?.code).toBe("csrf_missing");

    // Valid header -> 200 and previewReauthAt is propagated to HostRequest.
    const ok = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: LOOPBACK_HOST, [CSRF_HEADER]: csrfToken ?? "" },
      }),
      ok.res,
      { previewSession },
    );
    expect(ok.status()).toBe(200);
    expect(dispatched.at(-1)?.previewReauthAt).toBe(1_700_000_000_000);
  });

  it("enforces Synchronizer CSRF bound to __Host-nultron_csrf_sid in NODE_ENV=production without PreviewGate", async () => {
    useLocalMode();
    process.env.NODE_ENV = "production";

    const getRes = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: LOOPBACK_HOST } }),
      getRes.res,
    );
    expect(getRes.status()).toBe(200);
    const sidCookie = getRes.headerValues("set-cookie").find((v) => v.startsWith(`${CSRF_SID_COOKIE_SECURE}=`));
    expect(sidCookie).toBeDefined();
    expect(sidCookie).toContain("HttpOnly");
    expect(sidCookie).toContain("SameSite=Lax");
    expect(sidCookie).toContain("; Secure");
    expect(sidCookie?.toLowerCase()).not.toContain("domain=");
    const csrfToken = getRes.header(CSRF_RESPONSE_HEADER);
    expect(csrfToken).toBeTruthy();
    const sidPair = sidCookie?.split(";")[0] ?? "";

    // Missing CSRF header in prod -> 403 csrf_missing.
    const missing = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST, cookie: sidPair } }),
      missing.res,
    );
    expect(missing.status()).toBe(403);
    expect(missing.json().error?.code).toBe("csrf_missing");

    // Valid token + HttpOnly cookie -> 200, and previewReauthAt stays undefined when PreviewGate is not mounted.
    const ok = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: LOOPBACK_HOST, cookie: sidPair, [CSRF_HEADER]: csrfToken ?? "" },
      }),
      ok.res,
    );
    expect(ok.status()).toBe(200);
    expect(dispatched.at(-1)?.previewReauthAt).toBeUndefined();
  });
});

describe("handleNodeRequest Synchronizer CSRF delivery and HttpOnly session-ID minting", () => {
  it("delivers X-CSRF-Token on GET and mints an HttpOnly nultron_csrf_sid in local dev (never agentforge_csrf)", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header(CSRF_RESPONSE_HEADER)).toBeTruthy();
    const cookies = captured.headerValues("set-cookie");
    expect(cookies.some((value) => value.includes("agentforge_csrf"))).toBe(false);
    const sid = cookies.find((value) => value.startsWith(`${CSRF_SID_COOKIE}=`));
    expect(sid).toBeDefined();
    expect(sid).toContain("Path=/");
    expect(sid).toContain("SameSite=Lax");
    expect(sid).toContain("HttpOnly");
    expect(sid).not.toContain("Secure");
  });

  it("mints __Host-nultron_csrf_sid (HttpOnly + Secure) on anonymous server-mode GET and delivers X-CSRF-Token", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: WEB_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header(CSRF_RESPONSE_HEADER)).toBeTruthy();
    const cookies = captured.headerValues("set-cookie");
    expect(cookies.some((value) => value.includes("agentforge_csrf"))).toBe(false);
    const sid = cookies.find((value) => value.startsWith(`${CSRF_SID_COOKIE_SECURE}=`));
    expect(sid).toBeDefined();
    expect(sid).toContain("HttpOnly");
    expect(sid).toContain("; Secure");
    expect(sid).toContain("Path=/");
    expect(sid?.toLowerCase()).not.toContain("domain=");
  });

  it("binds X-CSRF-Token directly to the Portal session cookie in server mode without minting extra cookies", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: "/api/v1/auth/session",
        headers: { host: WEB_HOST, cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}` },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header(CSRF_RESPONSE_HEADER)).toBeTruthy();
    expect(captured.headerValues("set-cookie")).toHaveLength(0);
  });

  it("ignores the plain csrf_sid cookie in server mode and mints the __Host- one", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: "/api/v1/ping",
        headers: { host: WEB_HOST, cookie: `${CSRF_SID_COOKIE}=${mintCsrfSessionId()}` },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.headerValues("set-cookie").some((v) => v.startsWith(`${CSRF_SID_COOKIE_SECURE}=`))).toBe(true);
  });

  it("does not re-mint csrf_sid when the request already carries a valid one", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: "/api/v1/ping",
        headers: { host: LOOPBACK_HOST, cookie: `${CSRF_SID_COOKIE}=${mintCsrfSessionId()}` },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header(CSRF_RESPONSE_HEADER)).toBeTruthy();
    expect(captured.headerValues("set-cookie")).toHaveLength(0);
  });

  it("does not mint cookies on a mutating call", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(captured.headerValues("set-cookie")).toHaveLength(0);
  });
});

describe("writeHostResult cookie attributes", () => {
  it("keeps the workspace cookie strict and HttpOnly next to an HttpOnly CSRF session-ID cookie", async () => {
    const captured = fakeResponse();
    await writeHostResult(
      captured.res,
      {
        type: "json",
        status: 200,
        body: { ok: true },
        cookies: [{ name: WORKSPACE_COOKIE, value: "desk-1", path: "/" }],
      },
      [csrfSidSetCookie("sid-token-1234567890", { secure: false })],
    );
    const values = captured.headerValues("set-cookie");
    expect(values).toHaveLength(2);
    const workspace = values.find((value) => value.startsWith(`${WORKSPACE_COOKIE}=`));
    const csrfSid = values.find((value) => value.startsWith(`${CSRF_SID_COOKIE}=`));
    expect(workspace).toContain("SameSite=Strict");
    expect(workspace).toContain("HttpOnly");
    expect(csrfSid).toContain("SameSite=Lax");
    expect(csrfSid).toContain("HttpOnly");
    expect(WORKSPACE_COOKIE).not.toBe(CSRF_SID_COOKIE);
  });
});

describe("writeHostResult honours per-cookie attributes", () => {
  it("serialises sameSite, secure, httpOnly and maxAge when a handler sets them", async () => {
    const captured = fakeResponse();
    await writeHostResult(captured.res, {
      type: "json",
      status: 200,
      body: { ok: true },
      cookies: [
        {
          name: "agentforge_session",
          value: "abc",
          path: "/",
          sameSite: "Lax",
          secure: true,
          httpOnly: true,
          maxAge: 3600,
        },
        { name: "gone", value: "", path: "/", sameSite: "Lax", maxAge: 0 },
      ],
    });
    const [session, gone] = captured.headerValues("set-cookie");
    expect(session).toBe("agentforge_session=abc; Path=/; Max-Age=3600; SameSite=Lax; HttpOnly; Secure");
    expect(gone).toBe("gone=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly");
  });
});

describe("handleNodeRequest forwards the raw cookie header", () => {
  it("puts the cookie header on request.headers so session routes can read it", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: "/api/v1/ping",
        headers: { host: LOOPBACK_HOST, cookie: "agentforge_session=s1; other=2" },
      }),
      captured.res,
    );
    expect(dispatched[0]?.headers.cookie).toBe("agentforge_session=s1; other=2");
  });
});

describe("handleNodeRequest path normalisation", () => {
  // `dispatch` strips trailing slashes before it matches a route (router.ts), so a guard keyed on the
  // exact path would be one "/" away from being skipped while the handler still ran.
  const RESET_SPELLINGS = [
    `${RESET_PATH}/`,
    `${RESET_PATH}//`,
    "/api/v1//settings/reset",
    "/api/v1/settings//reset/",
  ] as const;

  it("applies the transport rule to every spelling of the reset path", async () => {
    useLocalMode();
    for (const url of RESET_SPELLINGS) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({
          method: "POST",
          url,
          headers: { host: LOOPBACK_HOST, "content-type": "application/x-www-form-urlencoded" },
          body: "scope=all&confirm=RESET",
        }),
        captured.res,
      );
      expect(captured.status(), url).toBe(403);
      expect(captured.json().error?.message, url).toContain("x-agentforge-transport");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("hands the normalised path to the router, so no handler sees the extra slashes", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1//settings/reset/?scope=key",
        headers: { host: LOOPBACK_HOST, "content-type": "application/json", ...TRANSPORT },
        body: JSON.stringify({ scope: "key" }),
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched[0]).toMatchObject({ path: RESET_PATH, query: { scope: "key" } });
  });

  it("applies the CSRF rule to a trailing-slash path in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: `${GATEWAY_CHECK_PATH}/`,
        headers: { host: WEB_HOST, origin: WEB_ORIGIN, ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("csrf_missing");
    expect(dispatched).toHaveLength(0);
  });

  it("applies the Origin rule to a double-slash path in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1//settings/gateway/check",
        headers: { host: WEB_HOST, origin: "https://evil.example", ...TRANSPORT },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("uppercases the method, so a lowercase safe verb is not mistaken for a mutating one", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "get",
        url: "/api/v1/ping",
        headers: { host: LOOPBACK_HOST, origin: "https://evil.example" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched[0]).toMatchObject({ method: "GET" });
  });
});

describe("handleNodeRequest behind a TLS-terminating proxy (server mode)", () => {
  // The deployment shape in webapp-deploy/Caddyfile: Caddy terminates TLS and forwards the ORIGINAL
  // Host. Rewriting it to 127.0.0.1 (what the old loopback rule needed) now fails the Host check.
  const PUBLIC_ORIGIN = "https://nultron.example.com";
  const PUBLIC_HOST = "nultron.example.com";
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const proxied = {
    origin: PUBLIC_ORIGIN,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: token,
    ...TRANSPORT,
  };

  it("accepts a write when the proxy passes the public Host through unchanged", async () => {
    useServerMode(PUBLIC_ORIGIN);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { ...proxied, host: PUBLIC_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("rejects the same write when the proxy rewrites Host to 127.0.0.1", async () => {
    useServerMode(PUBLIC_ORIGIN);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { ...proxied, host: "127.0.0.1" } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("accepts the public Host spelled with its default port", async () => {
    useServerMode(PUBLIC_ORIGIN);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { ...proxied, host: `${PUBLIC_HOST}:443` } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
  });

  it("accepts an Origin that spells out the default port the allowlist omits", async () => {
    useServerMode(PUBLIC_ORIGIN);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { ...proxied, host: PUBLIC_HOST, origin: `${PUBLIC_ORIGIN}:443` },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
  });

  it("accepts an upper-case Host, which the wire format allows", async () => {
    useServerMode(PUBLIC_ORIGIN);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { ...proxied, host: PUBLIC_HOST.toUpperCase() },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
  });

  it("rejects a trailing-dot Host, which is a different name to this check", async () => {
    useServerMode(PUBLIC_ORIGIN);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { ...proxied, host: `${PUBLIC_HOST}.` } }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });
});

describe("handleNodeRequest malformed Cookie header", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);

  it("treats a cookie with a broken percent escape as absent instead of throwing", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: `broken=%; ${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
          [CSRF_HEADER]: token,
          ...TRANSPORT,
        },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });

  it("answers 403 csrf_missing, not 500, when the binding session cookie itself is malformed", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: `${SESSION_COOKIE_SECURE}=%E0%A4%A`,
          [CSRF_HEADER]: token,
          ...TRANSPORT,
        },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("csrf_missing");
  });

  it("still answers a GET that carries a malformed cookie, and mints an HttpOnly csrf_sid + X-CSRF-Token", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: LOOPBACK_HOST, cookie: "junk=%zz" } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header(CSRF_RESPONSE_HEADER)).toBeTruthy();
    expect(captured.headerValues("set-cookie").some((value) => value.startsWith(`${CSRF_SID_COOKIE}=`))).toBe(true);
  });
});

describe("handleNodeRequest multipart uploads and SSE (server mode)", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const BOUNDARY = "----agentforgeTestBoundary";
  const UPLOAD_PATH = "/api/v1/data/upload";
  const multipartBody = [
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="file"; filename="rows.csv"',
    "Content-Type: text/csv",
    "",
    "a,b",
    `--${BOUNDARY}--`,
    "",
  ].join("\r\n");
  const multipartHeaders = {
    host: WEB_HOST,
    origin: WEB_ORIGIN,
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    ...TRANSPORT,
  };

  it("carries a multipart POST through the origin and CSRF rules to the handler", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: UPLOAD_PATH,
        headers: { ...multipartHeaders, cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`, [CSRF_HEADER]: token },
        body: multipartBody,
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.files?.[0]).toMatchObject({ field: "file", filename: "rows.csv", mime: "text/csv" });
    expect(dispatched[0]?.files?.[0]?.bytes.toString()).toBe("a,b");
  });

  it("rejects a multipart POST with no CSRF token before the body is parsed", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: UPLOAD_PATH, headers: multipartHeaders, body: multipartBody }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("csrf_missing");
    expect(dispatched).toHaveLength(0);
  });

  it("streams an SSE GET from any origin; a cross-site read is stopped by the absent CORS header", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: "/api/v1/jobs/job-1/stream",
        headers: { host: WEB_HOST, origin: "https://evil.example" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(captured.header("access-control-allow-origin")).toBeUndefined();
    expect(captured.header(CSRF_RESPONSE_HEADER)).toBeTruthy();
    expect(captured.headerValues("set-cookie").some((value) => value.startsWith(`${CSRF_SID_COOKIE_SECURE}=`))).toBe(
      true,
    );
  });
});

describe("handleNodeRequest HTTPS only (server mode)", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const write = {
    origin: WEB_ORIGIN,
    host: WEB_HOST,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: token,
  };

  it("refuses a request the proxy did not mark as https", async () => {
    useServerMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST }, forwardedProto: null }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("https_required");
    expect(dispatched).toHaveLength(0);
  });

  it("refuses a cleartext hop, however it is spelled", async () => {
    useServerMode();
    for (const proto of ["http", "HTTP", "ws", " http "]) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST }, forwardedProto: proto }),
        captured.res,
      );
      expect(captured.json().error?.code).toBe("https_required");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("accepts the https hop, in either case, and reads only the first one", async () => {
    useServerMode();
    for (const proto of ["https", "HTTPS", "https, http"]) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({
          method: "POST",
          url: GATEWAY_CHECK_PATH,
          headers: { ...write, ...TRANSPORT },
          forwardedProto: proto,
        }),
        captured.res,
      );
      expect(captured.status()).toBe(200);
    }
    expect(dispatched).toHaveLength(3);
  });

  it("is checked before the Origin rule, so a plaintext hit never reveals the allowlist", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: GATEWAY_CHECK_PATH, headers: { host: "evil.example" }, forwardedProto: null }),
      captured.res,
    );
    expect(captured.json().error?.code).toBe("https_required");
  });

  it("ignores the header entirely off server mode, where webdev speaks http", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST }, forwardedProto: null }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
  });
});

describe("handleNodeRequest HTTP filtering (server mode)", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const write = {
    origin: WEB_ORIGIN,
    host: WEB_HOST,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: token,
    ...TRANSPORT,
  };

  async function send(input: Parameters<typeof fakeRequest>[0]) {
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest(input), captured.res);
    return captured;
  }

  it("answers 405 method_not_allowed for TRACE and TRACK", async () => {
    useServerMode();
    for (const method of ["TRACE", "TRACK"]) {
      const captured = await send({ method, url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST } });
      expect(captured.status()).toBe(405);
      expect(captured.json().error?.code).toBe("method_not_allowed");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("answers 400 invalid_path for traversal, control bytes and encoded separators", async () => {
    useServerMode();
    // A traversal that climbs OUT of /api (`/api/../x`) is collapsed by the URL parser before this
    // adapter is asked, so it is never an /api request in the first place; these are the spellings
    // that do arrive here.
    for (const url of [`${GATEWAY_CHECK_PATH}/..`, "/api/v1/ch%00at", "/api/v1%2fchat", "/api/v1/ch\\at"]) {
      const captured = await send({ method: "GET", url, headers: { host: WEB_HOST } });
      expect(captured.status()).toBe(400);
      expect(captured.json().error?.code).toBe("invalid_path");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("answers 400 too_many_query_params past the cap", async () => {
    useServerMode();
    const many = Array.from({ length: 33 }, (_, i) => `k${i}=1`).join("&");
    const captured = await send({ method: "GET", url: `${GATEWAY_CHECK_PATH}?${many}`, headers: { host: WEB_HOST } });
    expect(captured.status()).toBe(400);
    expect(captured.json().error?.code).toBe("too_many_query_params");
  });

  it("answers 431 header_too_large for one oversized header", async () => {
    useServerMode();
    const captured = await send({
      method: "GET",
      url: GATEWAY_CHECK_PATH,
      headers: { host: WEB_HOST, "x-big": "x".repeat(8 * 1024 + 1) },
    });
    expect(captured.status()).toBe(431);
    expect(captured.json().error?.code).toBe("header_too_large");
  });

  it("answers 413 payload_too_large on the declared length, before a byte is read", async () => {
    useServerMode();
    const captured = await send({
      method: "POST",
      url: GATEWAY_CHECK_PATH,
      headers: { ...write, "content-type": "application/json", "content-length": String(26 * 1024 * 1024 + 1) },
      body: "{}",
    });
    expect(captured.status()).toBe(413);
    expect(captured.json().error?.code).toBe("payload_too_large");
    expect(dispatched).toHaveLength(0);
  });

  it("answers 415 unsupported_media_type for a form post", async () => {
    useServerMode();
    const captured = await send({
      method: "POST",
      url: GATEWAY_CHECK_PATH,
      headers: { ...write, "content-type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(captured.status()).toBe(415);
    expect(captured.json().error?.code).toBe("unsupported_media_type");
    expect(dispatched).toHaveLength(0);
  });

  it("filters before the Origin and CSRF rules", async () => {
    useServerMode();
    const captured = await send({ method: "TRACE", url: GATEWAY_CHECK_PATH, headers: { host: "evil.example" } });
    expect(captured.json().error?.code).toBe("method_not_allowed");
  });

  it("logs every rejection as request_filtered, with no path and no body", async () => {
    useServerMode();
    await send({ method: "TRACE", url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST } });
    const line = logged.find((entry) => entry.event === "request_filtered");
    expect(line).toBeDefined();
    expect(line?.fields).toMatchObject({
      code: "method_not_allowed",
      method: "TRACE",
      pathLength: GATEWAY_CHECK_PATH.length,
      ip: TEST_CLIENT_IP,
    });
    expect(JSON.stringify(line?.fields)).not.toContain(GATEWAY_CHECK_PATH);
  });

  it("stamps nosniff on a rejection, so no browser sniffs the envelope", async () => {
    useServerMode();
    const captured = await send({ method: "TRACE", url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST } });
    expect(captured.header("x-content-type-options")).toBe("nosniff");
    expect(captured.header("content-type")).toBe("application/json; charset=utf-8");
  });

  it("does not filter off server mode: webdev keeps every shape it had", async () => {
    useLocalMode();
    const trace = await send({ method: "TRACE", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST } });
    expect(trace.status()).toBe(200);
    const form = await send({
      method: "POST",
      url: GATEWAY_CHECK_PATH,
      headers: { host: LOOPBACK_HOST, "content-type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(form.status()).toBe(200);
    expect(dispatched).toHaveLength(2);
  });
});

/**
 * The page and the static assets are the bulk of a hosted server's traffic, and they reach this
 * adapter too (apps/web/server.ts mounts `handleNodeRequest` as its first middleware, above
 * `express.static` and vite). The transport rules that do not depend on being an /api call - the TLS
 * hop, the method allowlist, the path filter, the header-size cap and the per-IP bucket - therefore
 * run for every one of them, before the /api decision. Off server mode not one of them does.
 */
describe("handleNodeRequest transport guard on non-API paths (server mode)", () => {
  const PAGE = "/";
  const ASSET = "/assets/app-3f2a1c.js";

  async function send(input: Parameters<typeof fakeRequest>[0]) {
    const captured = fakeResponse();
    const handled = await handleNodeRequest(fakeRequest(input), captured.res);
    return { ...captured, handled };
  }

  it("refuses a page request the proxy did not mark as https", async () => {
    useServerMode();
    const captured = await send({ method: "GET", url: PAGE, headers: { host: WEB_HOST }, forwardedProto: null });
    expect(captured.handled).toBe(true);
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("https_required");
  });

  it("refuses a static asset the proxy did not mark as https", async () => {
    useServerMode();
    const captured = await send({ method: "GET", url: ASSET, headers: { host: WEB_HOST }, forwardedProto: null });
    expect(captured.handled).toBe(true);
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("https_required");
  });

  it("answers 405 method_not_allowed for TRACE on a page path", async () => {
    useServerMode();
    const captured = await send({ method: "TRACE", url: PAGE, headers: { host: WEB_HOST } });
    expect(captured.handled).toBe(true);
    expect(captured.status()).toBe(405);
    expect(captured.json().error?.code).toBe("method_not_allowed");
  });

  it("answers 400 invalid_path for a traversal outside /api", async () => {
    useServerMode();
    const captured = await send({ method: "GET", url: "/assets/..%2fetc/passwd", headers: { host: WEB_HOST } });
    expect(captured.handled).toBe(true);
    expect(captured.status()).toBe(400);
    expect(captured.json().error?.code).toBe("invalid_path");
  });

  it("answers 431 header_too_large for one oversized header on a page request", async () => {
    useServerMode();
    const captured = await send({
      method: "GET",
      url: PAGE,
      headers: { host: WEB_HOST, "x-big": "x".repeat(8 * 1024 + 1) },
    });
    expect(captured.handled).toBe(true);
    expect(captured.status()).toBe(431);
    expect(captured.json().error?.code).toBe("header_too_large");
  });

  it("counts page requests against the per-IP bucket, so static traffic is not unlimited", async () => {
    useServerMode();
    freezeClock();
    for (let i = 0; i < DEFAULT_IP_BURST; i += 1) {
      const allowed = await send({ method: "GET", url: PAGE, headers: { host: WEB_HOST } });
      expect(allowed.handled).toBe(false);
    }
    const captured = await send({ method: "GET", url: PAGE, headers: { host: WEB_HOST } });
    expect(captured.handled).toBe(true);
    expect(captured.status()).toBe(429);
    expect(captured.json().error?.code).toBe("rate_limited");
    expect(Number(captured.header("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("shares one bucket between page and /api traffic from the same IP", async () => {
    useServerMode();
    freezeClock();
    for (let i = 0; i < DEFAULT_IP_BURST; i += 1) {
      await send({ method: "GET", url: PAGE, headers: { host: WEB_HOST } });
    }
    const captured = await send({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST } });
    expect(captured.status()).toBe(429);
    expect(dispatched).toHaveLength(0);
  });

  it("hands a clean page request to the web server untouched", async () => {
    useServerMode();
    const captured = await send({ method: "GET", url: PAGE, headers: { host: WEB_HOST } });
    expect(captured.handled).toBe(false);
    expect(captured.header("content-type")).toBeUndefined();
    expect(dispatched).toHaveLength(0);
  });

  it("logs a page refusal as request_filtered, with the length of the path and no path", async () => {
    useServerMode();
    await send({ method: "TRACE", url: ASSET, headers: { host: WEB_HOST } });
    const line = logged.find((entry) => entry.event === "request_filtered");
    expect(line?.fields).toMatchObject({ code: "method_not_allowed", method: "TRACE", pathLength: ASSET.length });
    expect(JSON.stringify(line?.fields)).not.toContain(ASSET);
  });

  it("changes nothing off server mode: webdev and the desktop shell fall straight through", async () => {
    useLocalMode();
    for (let i = 0; i < DEFAULT_IP_BURST + 20; i += 1) {
      const captured = await send({ method: "GET", url: PAGE, headers: { host: LOOPBACK_HOST }, forwardedProto: null });
      expect(captured.handled).toBe(false);
      expect(captured.header("content-type")).toBeUndefined();
    }
    for (const method of ["TRACE", "PROPFIND"]) {
      const captured = await send({ method, url: ASSET, headers: { host: LOOPBACK_HOST }, forwardedProto: null });
      expect(captured.handled).toBe(false);
    }
    expect(logged).toHaveLength(0);
  });
});

describe("handleNodeRequest rate limiting (server mode)", () => {
  async function get(url: string, extra: Record<string, string> = {}, ip = TEST_CLIENT_IP) {
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url, headers: { host: WEB_HOST, ...extra }, remoteAddress: ip }),
      captured.res,
    );
    return captured;
  }

  it("answers 429 rate_limited with Retry-After once the per-IP burst is spent", async () => {
    useServerMode();
    freezeClock();
    for (let i = 0; i < DEFAULT_IP_BURST; i += 1) {
      expect((await get(GATEWAY_CHECK_PATH)).status()).toBe(200);
    }
    const captured = await get(GATEWAY_CHECK_PATH);
    expect(captured.status()).toBe(429);
    expect(captured.json().error?.code).toBe("rate_limited");
    expect(Number(captured.header("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(dispatched).toHaveLength(DEFAULT_IP_BURST);
  });

  it("holds the auth routes to a much tighter bucket", async () => {
    useServerMode();
    freezeClock();
    for (let i = 0; i < DEFAULT_AUTH_BURST; i += 1) {
      expect((await get("/api/v1/auth/session")).status()).toBe(200);
    }
    expect((await get("/api/v1/auth/session")).status()).toBe(429);
    // The same client is nowhere near the general burst, so the rest of the app still answers.
    expect((await get(GATEWAY_CHECK_PATH)).status()).toBe(200);
  });

  it("limits one session across changing IPs, keyed on the __Host- cookie the hosted server mints", async () => {
    useServerMode();
    freezeClock();
    // The name matters: server mode mints `__Host-agentforge_session` (auth/session.ts), so keying
    // on the plain name would leave this bucket permanently empty on the one deployment that has it.
    const cookie = { cookie: `${SESSION_COOKIE_SECURE}=one-session-value` };
    for (let i = 0; i < DEFAULT_SESSION_BURST; i += 1) {
      expect((await get(GATEWAY_CHECK_PATH, cookie, `198.51.100.${i}`)).status()).toBe(200);
    }
    const captured = await get(GATEWAY_CHECK_PATH, cookie, "198.51.100.250");
    expect(captured.status()).toBe(429);
    expect(captured.json().error?.code).toBe("rate_limited");
  });

  it("ignores the plain cookie name in server mode: no browser there can set it", async () => {
    useServerMode();
    const cookie = { cookie: `${SESSION_COOKIE}=one-session-value` };
    for (let i = 0; i < DEFAULT_SESSION_BURST + 5; i += 1) {
      expect((await get(GATEWAY_CHECK_PATH, cookie, `198.51.100.${i}`)).status()).toBe(200);
    }
  });

  it("logs the refusal as request_filtered without the session value", async () => {
    useServerMode();
    freezeClock();
    for (let i = 0; i < DEFAULT_AUTH_BURST + 1; i += 1) {
      await get("/api/v1/auth/session");
    }
    const line = logged.filter((entry) => entry.event === "request_filtered").at(-1);
    expect(line?.fields).toMatchObject({ code: "rate_limited", method: "GET" });
    expect(JSON.stringify(line?.fields)).not.toContain("one-session-value");
  });

  it("does not limit anything off server mode", async () => {
    useLocalMode();
    for (let i = 0; i < DEFAULT_IP_BURST + 20; i += 1) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST } }),
        captured.res,
      );
      expect(captured.status()).toBe(200);
    }
  });
});

describe("handleNodeRequest identity masking", () => {
  it("strips Server and X-Powered-By that a framework put on the response", async () => {
    useServerMode();
    const captured = fakeResponse();
    captured.res.setHeader("X-Powered-By", "Express");
    captured.res.setHeader("Server", "Caddy");
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: WEB_HOST } }),
      captured.res,
    );
    expect(captured.header("x-powered-by")).toBeUndefined();
    expect(captured.header("server")).toBeUndefined();
  });

  it("strips them off server mode too: the desktop answer names no framework either", async () => {
    useLocalMode();
    const captured = fakeResponse();
    captured.res.setHeader("X-Powered-By", "Express");
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(captured.header("x-powered-by")).toBeUndefined();
    expect(captured.status()).toBe(200);
  });

  it("turns a thrown Error into a 500 internal_error with fixed text, in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: THROWING_PATH, headers: { host: WEB_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(500);
    const body = captured.json();
    expect(body.error?.code).toBe("internal_error");
    expect(body.error?.message).toBe(INTERNAL_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("ENOENT");
    expect(JSON.stringify(body)).not.toContain("/data/");
  });

  it("masks a 5xx a handler produced, keeping the code and dropping the detail", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: LEAKY_500_PATH, headers: { host: WEB_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(500);
    expect(captured.json().error).toEqual({ code: "internal_error", message: INTERNAL_ERROR_MESSAGE });
    expect(JSON.stringify(captured.json())).not.toContain("SQLITE");
    expect(JSON.stringify(captured.json())).not.toContain("workspaces.secret");
  });

  it("leaves 4xx messages alone: they are the honest reason the caller needs", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { host: WEB_HOST, origin: "https://evil.example" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.message).not.toBe(INTERNAL_ERROR_MESSAGE);
  });

  it("keeps the webdev 500 untouched, so a developer still sees the real failure", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: LEAKY_500_PATH, headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(captured.status()).toBe(500);
    expect(captured.json().error?.message).toContain("SQLITE_ERROR");
  });

  it("still throws off server mode, so nothing about the webdev error path changes", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await expect(
      handleNodeRequest(
        fakeRequest({ method: "GET", url: THROWING_PATH, headers: { host: LOOPBACK_HOST } }),
        captured.res,
      ),
    ).rejects.toThrow(THROWN_MESSAGE);
  });
});

describe("maskServerError", () => {
  const leaky = {
    type: "json" as const,
    status: 500,
    body: { error: { code: "internal_error", message: "ENOENT /data/agentforge.sqlite" } },
  };

  it("is a no-op off server mode", () => {
    expect(maskServerError(leaky, false)).toBe(leaky);
  });

  it("is a no-op below 500", () => {
    const client = {
      type: "json" as const,
      status: 404,
      body: { error: { code: "not_found", message: "No such job" } },
    };
    expect(maskServerError(client, true)).toBe(client);
  });

  it("is a no-op for bytes and streams, which carry no message to leak", () => {
    const bytes = { type: "bytes" as const, status: 500, contentType: "application/pdf", bytes: new Uint8Array() };
    expect(maskServerError(bytes, true)).toBe(bytes);
  });

  it("keeps a well-formed code and replaces the message", () => {
    expect(maskServerError(leaky, true)).toEqual({
      type: "json",
      status: 500,
      body: { error: { code: "internal_error", message: INTERNAL_ERROR_MESSAGE } },
    });
  });

  it("falls back to internal_error when the code is missing or is not a reason code", () => {
    const odd = { type: "json" as const, status: 503, body: { error: { message: "at /srv/app/dist/server.js:12" } } };
    expect(maskServerError(odd, true)).toEqual({
      type: "json",
      status: 503,
      body: { error: { code: "internal_error", message: INTERNAL_ERROR_MESSAGE } },
    });
    const weird = { type: "json" as const, status: 500, body: { error: { code: "Error: /data/x", message: "x" } } };
    expect(maskServerError(weird, true)).toMatchObject({ body: { error: { code: "internal_error" } } });
  });

  it("drops a body that is not an error envelope at all", () => {
    const raw = { type: "json" as const, status: 500, body: { stack: "at /srv/app/x.js", rows: [1, 2] } };
    expect(maskServerError(raw, true)).toEqual({
      type: "json",
      status: 500,
      body: { error: { code: "internal_error", message: INTERNAL_ERROR_MESSAGE } },
    });
  });
});

/**
 * A05/A09: every answer carries an id the operator can quote, and every refused sign-in leaves one
 * line behind. Before this, a 401 was indistinguishable from a 200 in the logs, so a password-spray
 * or a stolen-cookie replay across a thousand accounts was invisible: the only lines the adapter
 * wrote were for requests the transport filter had already refused, which a real attacker's
 * well-formed request never trips.
 */
describe("request correlation and authentication-failure logging", () => {
  const apiHeaders = { host: WEB_HOST, origin: WEB_ORIGIN, ...TRANSPORT };

  function authLines() {
    return logged.filter((line) => line.event === "auth_failed");
  }

  it("stamps X-Request-Id on the answer in server mode", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: apiHeaders }), captured.res);
    expect(captured.status()).toBe(200);
    expect(captured.header("X-Request-Id")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("stamps a different id on each request, so two reports cannot be confused", async () => {
    useServerMode();
    const ids = new Set<string | undefined>();
    for (let i = 0; i < 5; i += 1) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: apiHeaders }),
        captured.res,
      );
      ids.add(captured.header("X-Request-Id"));
    }
    expect(ids.size).toBe(5);
  });

  it("sends no request id off server mode, so the desktop's responses are unchanged", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: { host: LOOPBACK_HOST, ...TRANSPORT } }),
      captured.res,
    );
    expect(captured.status()).toBe(200);
    expect(captured.header("X-Request-Id")).toBeUndefined();
  });

  it("writes one warn line for a 401, carrying the reason code and the caller's IP", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: UNAUTHORIZED_PATH, headers: apiHeaders }), captured.res);
    expect(captured.status()).toBe(401);
    const lines = authLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe("warn");
    expect(lines[0].fields).toMatchObject({
      code: UNAUTHORIZED_CODE,
      method: "GET",
      ip: TEST_CLIENT_IP,
      pathLength: UNAUTHORIZED_PATH.length,
    });
  });

  it("ties the logged line to the id the caller was given", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: UNAUTHORIZED_PATH, headers: apiHeaders }), captured.res);
    expect(authLines()[0].fields.requestId).toBe(captured.header("X-Request-Id"));
  });

  it("logs the path's length and never the path, the cookie or the token itself", async () => {
    useServerMode();
    const secret = "s".repeat(43);
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: `${UNAUTHORIZED_PATH}?token=${secret}`,
        headers: { ...apiHeaders, cookie: `${SESSION_COOKIE_SECURE}=${secret}` },
      }),
      captured.res,
    );
    const serialised = JSON.stringify(authLines());
    expect(serialised).not.toContain(secret);
    expect(serialised).not.toContain(UNAUTHORIZED_PATH);
    expect(serialised).not.toContain("cookie");
  });

  it("stays quiet for an answer that is not a 401", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: GATEWAY_CHECK_PATH, headers: apiHeaders }), captured.res);
    expect(captured.status()).toBe(200);
    expect(authLines()).toHaveLength(0);
  });

  it("stays quiet off server mode, where every call is the one local user's", async () => {
    useLocalMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: UNAUTHORIZED_PATH, headers: { host: LOOPBACK_HOST, ...TRANSPORT } }),
      captured.res,
    );
    expect(captured.status()).toBe(401);
    expect(authLines()).toHaveLength(0);
  });
});

/**
 * Phase 8 — `GET /healthz`, the one path outside `/api` this adapter answers.
 *
 * What these have to prove is not that it returns 200 — it is that it returns 200 while telling a
 * stranger nothing, and that it never reaches `dispatch`. The `dispatched` array is the assertion
 * for the second: a liveness probe that showed up there would be a probe inside the session gate.
 */
describe("handleNodeRequest liveness probe", () => {
  const LIVENESS_URL = "/healthz";
  const proxied = { host: WEB_HOST, origin: WEB_ORIGIN, ...TRANSPORT };

  it("answers one word on the hosted server, with no session and no CSRF token", async () => {
    useServerMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "GET", url: LIVENESS_URL, headers: proxied }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.status()).toBe(200);
    expect(captured.json()).toEqual({ status: "ok" });
    // The gate lives behind `dispatch`; never arriving there is what keeps this ungated.
    expect(dispatched).toHaveLength(0);
  });

  it("says nothing about the deployment", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: LIVENESS_URL, headers: proxied }), captured.res);
    const payload = JSON.stringify(captured.json());
    // The reconnaissance list from `handlers/health.ts`: a version, a path, a backend, a tenant.
    for (const leak of ["version", "path", "tenant", "cos", "sqlite", "component", "/data", dataDir]) {
      expect(payload.toLowerCase()).not.toContain(leak.toLowerCase());
    }
    expect(Object.keys(captured.json() as Record<string, unknown>)).toEqual(["status"]);
  });

  it("is not cached, so a dead process cannot keep answering through a proxy", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: LIVENESS_URL, headers: proxied }), captured.res);
    expect(captured.header("cache-control")).toBe("no-store");
    expect(captured.header("x-content-type-options")).toBe("nosniff");
  });

  it("answers HEAD with the right Content-Length and no body", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "HEAD", url: LIVENESS_URL, headers: proxied }), captured.res);
    expect(captured.status()).toBe(200);
    // A body on a HEAD answer is a protocol error; the length still has to be the GET's length.
    expect(captured.header("content-length")).toBe(String(Buffer.byteLength(JSON.stringify({ status: "ok" }))));
    expect(captured.json()).toEqual({});
  });

  it("answers off server mode too, so the same healthcheck works against webdev", async () => {
    useLocalMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "GET", url: LIVENESS_URL, headers: { host: LOOPBACK_HOST } }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.json()).toEqual({ status: "ok" });
  });

  it("tolerates the trailing slash a healthcheck config tends to grow", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: "/healthz/", headers: proxied }), captured.res);
    expect(captured.json()).toEqual({ status: "ok" });
  });

  it("leaves any other verb to the page server rather than answering it", async () => {
    useServerMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "POST", url: LIVENESS_URL, headers: proxied, body: "{}" }),
      captured.res,
    );
    // Whatever happens to it, it is not a liveness answer: only GET and HEAD are recognised.
    expect(captured.json()).not.toEqual({ status: "ok" });
    expect(handled === false || captured.status() !== 200).toBe(true);
  });

  it("writes no log line, because it fires every few seconds forever", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: LIVENESS_URL, headers: proxied }), captured.res);
    expect(captured.status()).toBe(200);
    expect(logged).toHaveLength(0);
  });

  it("does not answer a path that merely starts with the probe's name", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: "/healthz-internal", headers: proxied }), captured.res);
    expect(captured.json()).not.toEqual({ status: "ok" });
  });
});

/**
 * Phase 8 — the probe answers the caller it exists for, and only that rule bends for it.
 *
 * `docker healthcheck` runs inside the container and hits the app's own loopback port; Caddy's
 * upstream probe does the same. Neither stamps `X-Forwarded-Proto`, and a liveness route that
 * refused them could not tell an orchestrator the app is dead while the proxy is up.
 */
describe("handleNodeRequest liveness on the loopback port", () => {
  const LIVENESS_URL = "/healthz";
  /** No proxy header at all: a direct hit on the app's own port, which is the healthcheck's shape. */
  const direct = { host: "127.0.0.1:3000" };

  it("answers a direct hit that carries no X-Forwarded-Proto", async () => {
    useServerMode();
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "GET", url: LIVENESS_URL, headers: direct, forwardedProto: null }),
      captured.res,
    );
    expect(handled).toBe(true);
    expect(captured.status()).toBe(200);
    expect(captured.json()).toEqual({ status: "ok" });
  });

  it("still refuses every other path on that same hop", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/settings", headers: direct, forwardedProto: null }),
      captured.res,
    );
    // The carve-out is one path wide. Anything else on a plaintext hop is refused as it always was.
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("https_required");
  });

  it("is still inside the per-IP bucket, so it cannot be used as an unmetered socket", async () => {
    useServerMode();
    freezeClock();
    for (let i = 0; i < DEFAULT_IP_BURST; i += 1) {
      await handleNodeRequest(
        fakeRequest({ method: "GET", url: LIVENESS_URL, headers: direct, forwardedProto: null }),
        fakeResponse().res,
      );
    }
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: LIVENESS_URL, headers: direct, forwardedProto: null }),
      captured.res,
    );
    // Exempt from the TLS hop only: the bucket, the header cap and the method allowlist still run.
    expect(captured.status()).toBe(429);
  });
});

/**
 * A malformed `Host` header or a request target that will not parse used to throw straight out of
 * `handleNodeRequest`: the path was parsed as `new URL(req.url, "http://" + Host)`, so `Host: a b`,
 * `Host: [`, an empty `Host:` or a target such as `//[` raised `ERR_INVALID_URL` before any rule
 * ran. `apps/web/server.ts` happened to catch the rejection and hand it to Express; the adapter now
 * answers 400 itself, in both modes, and never lets the exception out.
 */
describe("handleNodeRequest malformed Host header or request target", () => {
  async function send(input: Parameters<typeof fakeRequest>[0]) {
    const captured = fakeResponse();
    const handled = await handleNodeRequest(fakeRequest(input), captured.res);
    return { captured, handled };
  }

  const MALFORMED_HOSTS = ["a b", "[", "exa%mple.com", "host:99999", "[::1", "user@evil.example", "evil.example/x", ""];

  it.each(MALFORMED_HOSTS)("answers 400 invalid_host for Host %j on an /api read, off server mode", async (host) => {
    const { captured, handled } = await send({ method: "GET", url: "/api/v1/ping", headers: { host } });
    expect(handled).toBe(true);
    expect(captured.status()).toBe(400);
    expect(captured.json().error?.code).toBe("invalid_host");
    expect(dispatched).toHaveLength(0);
  });

  it("answers 400 for a malformed Host on a mutating /api call, before the loopback rule", async () => {
    const { captured } = await send({
      method: "POST",
      url: "/api/v1/settings/gateway/check",
      headers: { host: "a b", ...TRANSPORT },
    });
    expect(captured.status()).toBe(400);
    expect(captured.json().error?.code).toBe("invalid_host");
    expect(dispatched).toHaveLength(0);
  });

  it("answers 400 for a malformed Host on a page request too, rather than throwing", async () => {
    const { captured, handled } = await send({ method: "GET", url: "/chat", headers: { host: "[" } });
    expect(handled).toBe(true);
    expect(captured.status()).toBe(400);
  });

  it("answers 400 invalid_host in server mode, after the TLS rule, and logs it without the value", async () => {
    useServerMode();
    const { captured } = await send({ method: "GET", url: "/api/v1/settings", headers: { host: "exa%mple.com" } });
    expect(captured.status()).toBe(400);
    expect(captured.json().error?.code).toBe("invalid_host");
    const line = logged.find((entry) => entry.event === "request_filtered");
    expect(line?.fields).toMatchObject({ code: "invalid_host", status: 400 });
    expect(JSON.stringify(line?.fields)).not.toContain("exa%mple");
    expect(dispatched).toHaveLength(0);
  });

  it("still answers https_required first on a plaintext hop, whatever the Host says", async () => {
    useServerMode();
    const { captured } = await send({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "a b" },
      forwardedProto: null,
    });
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("https_required");
  });

  it.each(["//[", "http://[/api/v1/ping", "//[::1/api/v1/ping"])(
    "answers 400 invalid_path for the unparseable target %j, off server mode",
    async (url) => {
      const { captured, handled } = await send({ method: "GET", url, headers: { host: LOOPBACK_HOST } });
      expect(handled).toBe(true);
      expect(captured.status()).toBe(400);
      expect(captured.json().error?.code).toBe("invalid_path");
      expect(dispatched).toHaveLength(0);
    },
  );

  it("answers 400 invalid_path for an unparseable target in server mode", async () => {
    useServerMode();
    const { captured } = await send({ method: "GET", url: "//[", headers: { host: WEB_HOST } });
    expect(captured.status()).toBe(400);
    expect(captured.json().error?.code).toBe("invalid_path");
    expect(dispatched).toHaveLength(0);
  });

  it("parses the path without the Host, so a well-formed Host still reaches the router", async () => {
    for (const host of ["LOCALHOST:3000", "127.0.0.1:443", "[::1]:3000", "localhost"]) {
      dispatched.length = 0;
      const { captured } = await send({ method: "GET", url: "/api/v1/ping?x=1", headers: { host } });
      expect(captured.status(), host).toBe(200);
      expect(dispatched[0]).toMatchObject({ path: "/api/v1/ping", query: { x: "1" } });
    }
  });

  it("still treats an absent Host as absent, not malformed, and refuses it as not loopback", async () => {
    const { captured } = await send({ method: "GET", url: "/api/v1/ping" });
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("refuses a well-formed Host that names another machine, off server mode", async () => {
    for (const host of ["my_service:3000", "Example.COM:443", "app.example.com."]) {
      const { captured } = await send({ method: "GET", url: "/api/v1/ping", headers: { host } });
      expect(captured.status(), host).toBe(403);
      expect(captured.json().error?.code, host).toBe("forbidden");
    }
    expect(dispatched).toHaveLength(0);
  });
});

/**
 * `Accept-Language` reaches the host on the hosted server only, so a person who has never chosen a
 * language is greeted in the one their browser asks for (`localeFromAcceptLanguage`,
 * `./locale-boot.ts`). Off server mode the adapter forwards exactly the headers it always did: the
 * desktop and webdev freeze their locale at boot and never read this one.
 */
describe("handleNodeRequest Accept-Language forwarding", () => {
  async function send(input: Parameters<typeof fakeRequest>[0]) {
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest(input), captured.res);
    return { captured };
  }

  const ASKED = "id-ID,id;q=0.9,en;q=0.8";

  it("forwards it to the router on the hosted server", async () => {
    useServerMode();
    const { captured } = await send({
      method: "GET",
      url: "/api/v1/ping",
      headers: { host: WEB_HOST, "accept-language": ASKED },
    });
    expect(captured.status()).toBe(200);
    expect(dispatched[0]?.headers["accept-language"]).toBe(ASKED);
  });

  it("forwards nothing when the browser sent none", async () => {
    useServerMode();
    await send({ method: "GET", url: "/api/v1/ping", headers: { host: WEB_HOST } });
    expect(dispatched[0]?.headers["accept-language"]).toBeUndefined();
  });

  it("forwards the first value of a repeated header, like every other header here", async () => {
    useServerMode();
    await send({
      method: "GET",
      url: "/api/v1/ping",
      headers: { host: WEB_HOST, "accept-language": ["id", "en"] as unknown as string },
    });
    expect(dispatched[0]?.headers["accept-language"]).toBe("id");
  });

  it("Personal parity: off server mode the header is not forwarded and the header set is what it was", async () => {
    useLocalMode();
    await send({
      method: "GET",
      url: "/api/v1/ping",
      headers: { host: LOOPBACK_HOST, "accept-language": ASKED },
    });
    expect(Object.keys(dispatched[0]?.headers ?? {}).sort()).toEqual(
      ["cookie", "content-type", "origin", "range", "referer", "x-agentforge-transport", BILLING_TOKEN_HEADER].sort(),
    );
  });
});

describe("handleNodeRequest chat document routes", () => {
  // The two POSTs the Chat composer makes for an attached document: the read (multipart, one file) and
  // the save when the message is sent (JSON). Neither has a handler-side Origin, CSRF or size check of
  // its own, so these are the tests that hold the adapter to its word for these exact paths.
  const READ_PATH = "/api/v1/chat/documents";
  const SAVE_PATH = "/api/v1/chat/documents/save";
  const BOUNDARY = "----agentforgeChatDocBoundary";
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const web = {
    host: WEB_HOST,
    origin: WEB_ORIGIN,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: token,
    ...TRANSPORT,
  };
  const multipart = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
  const jsonType = { "content-type": "application/json" };
  const multipartBody = [
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="file"; filename="report.pdf"',
    "Content-Type: application/pdf",
    "",
    "%PDF-1.4 fake",
    `--${BOUNDARY}--`,
    "",
  ].join("\r\n");
  const saveBody = JSON.stringify({ name: "report.pdf", format: "pdf", bytes: 12, masked: 0, text: "hello" });
  const OVER_CAP = 26 * 1024 * 1024 + 1;

  async function send(input: Parameters<typeof fakeRequest>[0]) {
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest(input), captured.res);
    return captured;
  }

  it("carries the read upload through the origin and CSRF rules to the handler, as one file", async () => {
    useServerMode();
    const captured = await send({
      method: "POST",
      url: READ_PATH,
      headers: { ...web, ...multipart },
      body: multipartBody,
    });
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.path).toBe(READ_PATH);
    expect(dispatched[0]?.files).toHaveLength(1);
    expect(dispatched[0]?.files?.[0]).toMatchObject({ field: "file", filename: "report.pdf" });
  });

  it("carries the save call through the same rules to the handler, as a JSON body", async () => {
    useServerMode();
    const captured = await send({
      method: "POST",
      url: SAVE_PATH,
      headers: { ...web, ...jsonType },
      body: saveBody,
    });
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.path).toBe(SAVE_PATH);
    expect(dispatched[0]?.body).toMatchObject({ name: "report.pdf", text: "hello" });
  });

  it("refuses both routes from an origin that is not trusted, or from none, before any handler runs", async () => {
    useServerMode();
    const withoutOrigin = { ...web, origin: undefined as unknown as string };
    for (const [url, type, body] of [
      [READ_PATH, multipart, multipartBody],
      [SAVE_PATH, jsonType, saveBody],
    ] as const) {
      const foreign = await send({
        method: "POST",
        url,
        headers: { ...web, ...type, origin: "https://evil.example" },
        body,
      });
      expect(foreign.status()).toBe(403);
      expect(foreign.json().error?.code).toBe("origin_forbidden");
      const missing = await send({ method: "POST", url, headers: { ...withoutOrigin, ...type }, body });
      expect(missing.status()).toBe(403);
      expect(missing.json().error?.code).toBe("origin_forbidden");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("refuses both routes with no CSRF token, and with a header that is not the cookie's token", async () => {
    useServerMode();
    for (const [url, type, body] of [
      [READ_PATH, multipart, multipartBody],
      [SAVE_PATH, jsonType, saveBody],
    ] as const) {
      const none = await send({
        method: "POST",
        url,
        headers: { host: WEB_HOST, origin: WEB_ORIGIN, ...TRANSPORT, ...type },
        body,
      });
      expect(none.status()).toBe(403);
      expect(none.json().error?.code).toBe("csrf_missing");
      const other = await send({
        method: "POST",
        url,
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
          [CSRF_HEADER]: mintCsrfTokenFor("other-session"),
          ...TRANSPORT,
          ...type,
        },
        body,
      });
      expect(other.status()).toBe(403);
      expect(other.json().error?.code).toBe("csrf_invalid");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("answers 413 payload_too_large on the declared length of either route, before a byte is read", async () => {
    useServerMode();
    for (const [url, type] of [
      [READ_PATH, multipart],
      [SAVE_PATH, jsonType],
    ] as const) {
      const captured = await send({
        method: "POST",
        url,
        headers: { ...web, ...type, "content-length": String(OVER_CAP) },
        body: "{}",
      });
      expect(captured.status()).toBe(413);
      expect(captured.json().error?.code).toBe("payload_too_large");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("answers 413 payload_too_large when a save body runs past the cap with no length declared", async () => {
    useServerMode();
    const oversized = JSON.stringify({ name: "report.pdf", format: "pdf", text: "x".repeat(OVER_CAP) });
    const captured = await send({
      method: "POST",
      url: SAVE_PATH,
      headers: { ...web, ...jsonType },
      body: oversized,
    });
    expect(captured.status()).toBe(413);
    expect(captured.json().error?.code).toBe("payload_too_large");
    expect(dispatched).toHaveLength(0);
  });

  it("Personal parity: on a desk the same two calls reach the handler with the loopback rules, no CSRF needed", async () => {
    useLocalMode();
    const read = await send({
      method: "POST",
      url: READ_PATH,
      headers: { host: LOOPBACK_HOST, ...TRANSPORT, ...multipart },
      body: multipartBody,
    });
    const save = await send({
      method: "POST",
      url: SAVE_PATH,
      headers: { host: LOOPBACK_HOST, ...TRANSPORT, ...jsonType },
      body: saveBody,
    });
    expect(read.status()).toBe(200);
    expect(save.status()).toBe(200);
    expect(dispatched.map((request) => request.path)).toEqual([READ_PATH, SAVE_PATH]);
  });
});

/**
 * The WhatsApp webhook, through the hosted admission rules. The router is mocked in this file, so
 * what is under test is the adapter alone: Meta's server sends no Origin, no cookie and no CSRF
 * token, so on the hosted server the route must get past the browser rules and nothing beside it
 * may. The signature itself is the handler's, and `handlers/customers.test.ts` drives it.
 */
describe("the WhatsApp webhook on the hosted server", () => {
  const SIGNATURE = `sha256=${"a".repeat(64)}`;
  const META = { host: WEB_HOST, "content-type": "application/json", [WHATSAPP_SIGNATURE_HEADER]: SIGNATURE };

  async function send(input: RequestInput): Promise<Captured> {
    const captured = fakeResponse();
    await handleNodeRequest(fakeRequest(input), captured.res);
    return captured;
  }

  it("reaches the handler with no Origin, no cookie and no CSRF token, and hands over the raw bytes", async () => {
    useServerMode();
    const body = '{"object":"whatsapp_business_account"}';
    const captured = await send({ method: "POST", url: WHATSAPP_WEBHOOK_PATH, headers: META, body });
    expect(captured.status()).toBe(200);
    expect(dispatched).toHaveLength(1);
    const request = dispatched[0];
    expect(request?.path).toBe(WHATSAPP_WEBHOOK_PATH);
    expect(Buffer.from(request?.rawBody ?? []).toString("utf8")).toBe(body);
    // Not parsed here: the handler parses only what has passed the signature.
    expect(request?.body).toBeUndefined();
    expect(request?.headers[WHATSAPP_SIGNATURE_HEADER]).toBe(SIGNATURE);
  });

  it("hands over a body that is not JSON untouched, rather than answering 400 before the signature is checked", async () => {
    useServerMode();
    const captured = await send({ method: "POST", url: WHATSAPP_WEBHOOK_PATH, headers: META, body: "this is not json" });
    expect(captured.status()).toBe(200);
    expect(Buffer.from(dispatched[0]?.rawBody ?? []).toString("utf8")).toBe("this is not json");
  });

  it("lets Meta's subscription handshake through as a plain GET", async () => {
    useServerMode();
    const captured = await send({
      method: "GET",
      url: `${WHATSAPP_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=t&hub.challenge=1234`,
      headers: { host: WEB_HOST },
    });
    expect(captured.status()).toBe(200);
    expect(dispatched[0]?.query["hub.challenge"]).toBe("1234");
  });

  it("refuses a body past 1 MB with 413, before it reaches the handler", async () => {
    useServerMode();
    const captured = await send({
      method: "POST",
      url: WHATSAPP_WEBHOOK_PATH,
      headers: META,
      body: "x".repeat(WHATSAPP_WEBHOOK_MAX_BODY_BYTES + 1),
    });
    expect(captured.status()).toBe(413);
    expect(dispatched).toHaveLength(0);
  });

  it("is an exemption for that one path only: its neighbours still need a trusted Origin and a CSRF token", async () => {
    useServerMode();
    for (const url of [
      `${WHATSAPP_WEBHOOK_PATH}/extra`,
      "/api/v1/customers/whatsapp",
      "/api/v1/customers/conversations/c1/reply",
    ]) {
      const captured = await send({ method: "POST", url, headers: META, body: "{}" });
      expect(captured.status(), url).toBe(403);
      expect(captured.json().error?.code, url).toBe("origin_forbidden");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("still requires HTTPS at the proxy: a direct hit on the app's own port is refused", async () => {
    useServerMode();
    const captured = await send({
      method: "POST",
      url: WHATSAPP_WEBHOOK_PATH,
      headers: META,
      body: "{}",
      forwardedProto: null,
    });
    expect(captured.status()).toBeGreaterThanOrEqual(400);
    expect(dispatched).toHaveLength(0);
  });

  it("keeps the signature header off every other route", async () => {
    useServerMode();
    const token = mintCsrfTokenFor(WEB_SESSION_ID);
    await send({
      method: "POST",
      url: GATEWAY_CHECK_PATH,
      headers: {
        host: WEB_HOST,
        origin: WEB_ORIGIN,
        cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
        [CSRF_HEADER]: token,
        ...TRANSPORT,
        [WHATSAPP_SIGNATURE_HEADER]: SIGNATURE,
      },
    });
    expect(dispatched).toHaveLength(1);
    expect(Object.keys(dispatched[0]?.headers ?? {})).not.toContain(WHATSAPP_SIGNATURE_HEADER);
  });
});

describe("SEC-04/SEC-11: single-use action nonces (POST /api/v1/csrf/nonce + sensitive routes)", () => {
  const csrf = mintCsrfTokenFor(WEB_SESSION_ID);
  const baseHeaders = {
    host: WEB_HOST,
    origin: WEB_ORIGIN,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: csrf,
    "content-type": "application/json",
    ...TRANSPORT,
  };

  async function requestNonce(headers: Record<string, string> = baseHeaders): Promise<{
    status: number;
    nonce?: string;
    expiresAt?: number;
    cacheControl?: string;
    pragma?: string;
  }> {
    const captured = fakeResponse();
    const handled = await handleNodeRequest(
      fakeRequest({ method: "POST", url: CSRF_NONCE_PATH, headers }),
      captured.res,
    );
    expect(handled).toBe(true);
    const body = captured.json() as { nonce?: string; expiresAt?: number };
    return {
      status: captured.status(),
      nonce: body.nonce,
      expiresAt: body.expiresAt,
      cacheControl: captured.header("cache-control"),
      pragma: captured.header("pragma"),
    };
  }

  it("mints a no-store single-use nonce only after valid Origin + session CSRF check", async () => {
    useServerMode();
    const denied = await requestNonce({ host: WEB_HOST, origin: WEB_ORIGIN, ...TRANSPORT });
    expect(denied.status).toBe(403);

    const minted = await requestNonce();
    expect(minted.status).toBe(200);
    expect(minted.nonce).toBeTruthy();
    expect(typeof minted.expiresAt).toBe("number");
    expect(minted.cacheControl).toBe(API_NO_STORE);
    expect(minted.pragma).toBe("no-cache");
    expect(dispatched).toHaveLength(0);
  });

  it("refuses unauthenticated POST /api/v1/csrf/nonce in serverMode with 401 auth_required", async () => {
    useServerMode();
    // Unauthenticated caller primes via GET /api/v1/ping and receives __Host-nultron_csrf_sid + X-CSRF-Token.
    const ping = fakeResponse();
    await handleNodeRequest(fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: WEB_HOST } }), ping.res);
    const csrfSidCookie = ping.headerValues("set-cookie").find((c) => c.startsWith(`${CSRF_SID_COOKIE_SECURE}=`));
    const sidPair = csrfSidCookie?.split(";")[0] ?? "";
    const csrfToken = ping.header(CSRF_RESPONSE_HEADER) ?? "";
    expect(sidPair).toContain(`${CSRF_SID_COOKIE_SECURE}=`);
    expect(csrfToken).toBeTruthy();

    // Even with a valid Origin + CSRF token for nultron_csrf_sid, no Portal session -> 401 auth_required.
    const unauth = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: CSRF_NONCE_PATH,
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: sidPair,
          [CSRF_HEADER]: csrfToken,
          ...TRANSPORT,
        },
      }),
      unauth.res,
    );
    expect(unauth.status()).toBe(401);
    expect(unauth.json().error?.code).toBe("auth_required");
    expect(unauth.header("cache-control")).toBe(API_NO_STORE);
    expect(unauth.header("pragma")).toBe("no-cache");
  });

  it("never binds X-CSRF-Token to unverified session cookies and blocks forged/expired/revoked session nonce eviction DoS", async () => {
    useServerMode();
    const expiredSid = "expired-portal-sid-1";
    const revokedSid = "revoked-portal-sid-1";
    const now = Date.now();
    await seedSession(expiredSid, { expiresAt: now - 1000 });
    await seedSession(revokedSid, { revokedAt: now - 1000 });

    // Legitimate owner obtains a live action nonce.
    const ownerNonce = await requestNonce();
    expect(ownerNonce.status).toBe(200);
    expect(ownerNonce.nonce).toBeTruthy();

    // 401 GET responses in serverMode must not emit X-CSRF-Token or mint csrf_sid cookies.
    const unauthedGet = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "GET",
        url: UNAUTHORIZED_PATH,
        headers: { host: WEB_HOST, cookie: `${SESSION_COOKIE_SECURE}=forged-sid-401` },
      }),
      unauthedGet.res,
    );
    expect(unauthedGet.status()).toBe(401);
    expect(unauthedGet.header(CSRF_RESPONSE_HEADER)).toBeUndefined();
    expect(unauthedGet.headerValues("set-cookie")).toHaveLength(0);

    // GET /api/v1/ping with forged, expired, or revoked session cookies never mints a CSRF token
    // bound to that unverified session cookie; POST /api/v1/csrf/nonce refuses all of them with 401.
    for (const badSid of ["forged-sid-abc", expiredSid, revokedSid]) {
      resetRateLimiters();
      const ping = fakeResponse();
      await handleNodeRequest(
        fakeRequest({
          method: "GET",
          url: "/api/v1/ping",
          headers: { host: WEB_HOST, cookie: `${SESSION_COOKIE_SECURE}=${badSid}` },
        }),
        ping.res,
      );
      expect(ping.status()).toBe(200);
      const token = ping.header(CSRF_RESPONSE_HEADER) ?? "";
      expect(token).toBeTruthy();
      expect(csrfTokenMatchesSession(token, badSid)).toBe(false);
      const mintedSidPair =
        ping.headerValues("set-cookie").find((c) => c.startsWith(`${CSRF_SID_COOKIE_SECURE}=`))?.split(";")[0] ?? "";
      expect(mintedSidPair).toContain(`${CSRF_SID_COOKIE_SECURE}=`);

      const nonceAttempt = await requestNonce({
        host: WEB_HOST,
        origin: WEB_ORIGIN,
        cookie: `${SESSION_COOKIE_SECURE}=${badSid}; ${mintedSidPair}`,
        [CSRF_HEADER]: token,
        ...TRANSPORT,
      });
      expect(nonceAttempt.status).toBe(401);
    }

    // Eviction DoS attempt: attacker cycles 120 forged session cookies x 20 nonce requests
    // (> ACTION_NONCE_MAX_ENTRIES = 2000). Every attempt is rejected and owner's nonce survives.
    const attackerCsrfSid = mintCsrfSessionId();
    const attackerCsrfToken = mintCsrfTokenFor(attackerCsrfSid);
    for (let i = 0; i < 120; i += 1) {
      resetRateLimiters();
      const forgedSid = `forged-attacker-sid-${i}`;
      for (let j = 0; j < 20; j += 1) {
        const res = await requestNonce({
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: `${SESSION_COOKIE_SECURE}=${forgedSid}; ${CSRF_SID_COOKIE_SECURE}=${attackerCsrfSid}`,
          [CSRF_HEADER]: attackerCsrfToken,
          ...TRANSPORT,
        });
        expect(res.status).toBe(401);
      }
    }

    // Legitimate owner's nonce is still live and accepted by a sensitive route.
    resetRateLimiters();
    const ownerAction = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "PUT",
        url: "/api/v1/settings/policy",
        headers: { ...baseHeaders, [CSRF_ACTION_NONCE_HEADER]: ownerNonce.nonce ?? "" },
        body: JSON.stringify({ editTurnCapUsd: 5 }),
      }),
      ownerAction.res,
    );
    expect(ownerAction.status()).toBe(200);
    expect(dispatched.at(-1)).toMatchObject({ method: "PUT", path: "/api/v1/settings/policy" });
  });

  it.each([
    ["POST", "/api/v1/settings/reset", JSON.stringify({ scope: "key" })],
    ["DELETE", "/api/v1/settings/reset", undefined],
    ["POST", "/api/v1/settings/gateway/rollback", JSON.stringify({})],
    ["PUT", "/api/v1/settings/policy", JSON.stringify({ editTurnCapUsd: 5 })],
    ["POST", "/api/v1/api-keys", JSON.stringify({ name: "ci" })],
    ["POST", "/api/v1/api-keys/key-1/revoke", JSON.stringify({})],
    ["POST", "/api/v1/api-keys/key-1/rotate", JSON.stringify({})],
    ["DELETE", "/api/v1/api-keys/key-1", undefined],
    ["POST", "/api/v1/settings", JSON.stringify({ openaiApiKey: "sk-sensitive-key" })],
    ["POST", "/api/v1/settings", JSON.stringify({ googleApiKey: "AIza-sensitive-key" })],
    ["POST", "/api/v1/settings", JSON.stringify({ anthropicApiKey: "sk-ant-sensitive-key" })],
    ["POST", "/api/v1/settings", JSON.stringify({ volcengineApiKey: "volc-sensitive-key" })],
  ])("requires a single-use action nonce on %s %s and rejects replay or cross-session use", async (method, url, body) => {
    useServerMode();

    // Missing nonce -> 403 csrf_nonce_missing.
    const missing = fakeResponse();
    await handleNodeRequest(fakeRequest({ method, url, headers: baseHeaders, body }), missing.res);
    expect(missing.status()).toBe(403);
    expect(missing.json().error?.code).toBe("csrf_nonce_missing");

    // Nonce from a different session -> 403 csrf_nonce_invalid.
    const otherSession = "other-portal-sid-999";
    await seedSession(otherSession);
    const otherNonce = await requestNonce({
      ...baseHeaders,
      cookie: `${SESSION_COOKIE_SECURE}=${otherSession}`,
      [CSRF_HEADER]: mintCsrfTokenFor(otherSession),
    });
    const crossSession = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method,
        url,
        headers: { ...baseHeaders, [CSRF_ACTION_NONCE_HEADER]: otherNonce.nonce ?? "" },
        body,
      }),
      crossSession.res,
    );
    expect(crossSession.status()).toBe(403);
    expect(crossSession.json().error?.code).toBe("csrf_nonce_invalid");

    // Valid nonce -> 200 on first use.
    const minted = await requestNonce();
    const ok = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method,
        url,
        headers: { ...baseHeaders, [CSRF_ACTION_NONCE_HEADER]: minted.nonce ?? "" },
        body,
      }),
      ok.res,
    );
    expect(ok.status()).toBe(200);
    expect(dispatched).toHaveLength(1);

    // Replaying the same nonce -> 403 csrf_nonce_invalid.
    const replay = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method,
        url,
        headers: { ...baseHeaders, [CSRF_ACTION_NONCE_HEADER]: minted.nonce ?? "" },
        body,
      }),
      replay.res,
    );
    expect(replay.status()).toBe(403);
    expect(replay.json().error?.code).toBe("csrf_nonce_invalid");
  });

  it("does NOT block non-key POST /api/v1/settings (e.g. locale or blank provider keys) without an action nonce", async () => {
    useServerMode();
    const bodies = [
      JSON.stringify({ locale: "id" }),
      JSON.stringify({ guide: { dismissed: true } }),
      JSON.stringify({ openaiApiKey: "   ", googleApiKey: "", anthropicApiKey: "  ", volcengineApiKey: "" }),
    ];
    for (const body of bodies) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({ method: "POST", url: "/api/v1/settings", headers: baseHeaders, body }),
        captured.res,
      );
      expect(captured.status(), body).toBe(200);
    }
    expect(dispatched).toHaveLength(bodies.length);
  });

  it("emits a fresh X-CSRF-Token bound to a fallback HttpOnly CSRF sid when POST /api/v1/auth/logout clears the session cookie", async () => {
    useServerMode();
    // Case A: no pre-existing nultron_csrf_sid -> mints a fresh __Host-nultron_csrf_sid + X-CSRF-Token.
    const logoutFresh = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "POST", url: "/api/v1/auth/logout", headers: baseHeaders }),
      logoutFresh.res,
    );
    expect(logoutFresh.status()).toBe(200);
    const setCookies = logoutFresh.headerValues("set-cookie");
    expect(setCookies.some((c) => c.startsWith(`${SESSION_COOKIE_SECURE}=;`) && c.includes("Max-Age=0"))).toBe(true);
    const mintedSidHeader = setCookies.find((c) => c.startsWith(`${CSRF_SID_COOKIE_SECURE}=`));
    expect(mintedSidHeader).toBeDefined();
    expect(mintedSidHeader).toContain("HttpOnly");
    expect(mintedSidHeader).toContain("Secure");
    const nextToken = logoutFresh.header(CSRF_RESPONSE_HEADER) ?? "";
    expect(nextToken).toBeTruthy();

    // Immediate re-login using the minted nultron_csrf_sid + replacement X-CSRF-Token succeeds.
    const relogin = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: mintedSidHeader?.split(";")[0] ?? "",
          [CSRF_HEADER]: nextToken,
          ...TRANSPORT,
        },
      }),
      relogin.res,
    );
    expect(relogin.status()).toBe(200);

    // Case B: pre-existing nultron_csrf_sid is reused without minting a duplicate cookie.
    const existingSid = mintCsrfSessionId();
    const logoutReuse = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1/auth/logout",
        headers: {
          ...baseHeaders,
          cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}; ${CSRF_SID_COOKIE_SECURE}=${existingSid}`,
        },
      }),
      logoutReuse.res,
    );
    expect(logoutReuse.status()).toBe(200);
    expect(logoutReuse.headerValues("set-cookie").some((c) => c.startsWith(`${CSRF_SID_COOKIE_SECURE}=`))).toBe(false);
    const reusedToken = logoutReuse.header(CSRF_RESPONSE_HEADER) ?? "";
    expect(reusedToken).toBeTruthy();

    const reloginReuse = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: {
          host: WEB_HOST,
          origin: WEB_ORIGIN,
          cookie: `${CSRF_SID_COOKIE_SECURE}=${existingSid}`,
          [CSRF_HEADER]: reusedToken,
          ...TRANSPORT,
        },
      }),
      reloginReuse.res,
    );
    expect(reloginReuse.status()).toBe(200);
  });
});

describe("SEC-06: Cache-Control no-store and Pragma headers", () => {
  it("stamps Cache-Control: no-store + Pragma: no-cache on JSON, rejections, liveness, and SSE streams", async () => {
    const asJson = fakeResponse();
    await writeHostResult(asJson.res, { type: "json", status: 200, body: { ok: true } });
    expect(asJson.header("cache-control")).toBe(API_NO_STORE);
    expect(asJson.header("pragma")).toBe("no-cache");

    // Explicit handler header still overrides default on JSON.
    const overridden = fakeResponse();
    await writeHostResult(overridden.res, {
      type: "json",
      status: 200,
      body: { ok: true },
      headers: { "Cache-Control": "private, max-age=60" },
    });
    expect(overridden.header("cache-control")).toBe("private, max-age=60");

    // Rejection envelope gets API_NO_STORE + Pragma: no-cache.
    useServerMode();
    const rejected = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/api/v1/ping", headers: { host: "evil.example" } }),
      rejected.res,
    );
    expect(rejected.status()).toBe(403);
    expect(rejected.header("cache-control")).toBe(API_NO_STORE);
    expect(rejected.header("pragma")).toBe("no-cache");

    // Liveness gets no-store + Pragma: no-cache.
    const live = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: "/healthz", headers: { host: WEB_HOST } }),
      live.res,
    );
    expect(live.header("cache-control")).toBe("no-store");
    expect(live.header("pragma")).toBe("no-cache");

    // SSE stream gets no-store, no-cache, no-transform + Pragma: no-cache.
    const asStream = fakeResponse();
    await writeHostResult(asStream.res, {
      type: "stream",
      status: 200,
      events: (async function* () {
        yield "data: ok\n\n";
      })(),
    });
    expect(asStream.header("cache-control")).toBe("no-store, no-cache, no-transform");
    expect(asStream.header("pragma")).toBe("no-cache");
  });
});

describe("SEC-08: /api path matching preserves public API and never leaks /api to SPA", () => {
  it.each(["/api", "/api/", "/API/v1/ping", "/api/v1/ping", "/v1/chat/completions", "/api/public/v1/models"])(
    "handles %s inside handleNodeRequest",
    async (url) => {
      useLocalMode();
      const captured = fakeResponse();
      const handled = await handleNodeRequest(
        fakeRequest({ method: "GET", url, headers: { host: LOOPBACK_HOST } }),
        captured.res,
      );
      expect(handled, url).toBe(true);
    },
  );

  it("still leaves non-API paths like /apikey or /not-api for the web server", async () => {
    useLocalMode();
    for (const url of ["/apikey", "/not-api", "/chat"]) {
      const captured = fakeResponse();
      const handled = await handleNodeRequest(
        fakeRequest({ method: "GET", url, headers: { host: LOOPBACK_HOST } }),
        captured.res,
      );
      expect(handled, url).toBe(false);
    }
  });
});

describe("D3: SSE keepalive pings and zero socket timeout", () => {
  it("disables request/response timeouts, emits : ping comments while open, and clears timer on finish", async () => {
    const chunks: string[] = [];
    const reqTimeouts: number[] = [];
    const resTimeouts: number[] = [];
    const req = {
      setTimeout(ms: number) {
        reqTimeouts.push(ms);
      },
    } as unknown as IncomingMessage;
    const sink = {
      statusCode: 200,
      writableEnded: false,
      destroyed: false,
      setTimeout(ms: number) {
        resTimeouts.push(ms);
      },
      setHeader() {},
      flushHeaders() {},
      once() {},
      off() {},
      write(chunk: unknown) {
        chunks.push(String(chunk));
        return true;
      },
      end() {
        sink.writableEnded = true;
      },
    };
    const res = sink as unknown as ServerResponse;

    await writeHostResult(
      res,
      {
        type: "stream",
        status: 200,
        events: (async function* () {
          yield "data: start\n\n";
          await new Promise((resolve) => setTimeout(resolve, 65));
          yield "data: done\n\n";
        })(),
      },
      [],
      { req, keepaliveIntervalMs: 20 },
    );

    expect(reqTimeouts).toEqual([0]);
    expect(resTimeouts).toEqual([0]);
    expect(chunks[0]).toBe("data: start\n\n");
    expect(chunks.filter((chunk) => chunk === ": ping\n\n").length).toBeGreaterThanOrEqual(2);
    expect(chunks.at(-1)).toBe("data: done\n\n");

    // Verify timer stopped after end (no further pings after another 50ms).
    const countAtEnd = chunks.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(chunks.length).toBe(countAtEnd);
  });

  it("stops writing and skips res.end when the client socket closes mid-stream", async () => {
    const chunks: string[] = [];
    let endCalls = 0;
    const sink = {
      statusCode: 200,
      writableEnded: false,
      destroyed: false,
      setTimeout() {},
      setHeader() {},
      flushHeaders() {},
      once() {},
      off() {},
      write(chunk: unknown) {
        chunks.push(String(chunk));
        if (chunks.length === 1) {
          sink.destroyed = true;
        }
        return true;
      },
      end() {
        endCalls += 1;
        sink.writableEnded = true;
      },
    };
    const res = sink as unknown as ServerResponse;

    await writeHostResult(
      res,
      {
        type: "stream",
        status: 200,
        events: (async function* () {
          yield "data: first\n\n";
          yield "data: should-not-write\n\n";
        })(),
      },
      [],
      { keepaliveIntervalMs: 15 },
    );

    expect(chunks).toEqual(["data: first\n\n"]);
    expect(endCalls).toBe(0);
  });
});

describe("§4 regression controls: spoofed X-Forwarded-Host, Origin null, suffix-spoof, and prod preview 500 masking", () => {
  const token = mintCsrfTokenFor(WEB_SESSION_ID);
  const validHeaders = {
    host: WEB_HOST,
    origin: WEB_ORIGIN,
    cookie: `${SESSION_COOKIE_SECURE}=${WEB_SESSION_ID}`,
    [CSRF_HEADER]: token,
    ...TRANSPORT,
  };

  it("ignores spoofed X-Forwarded-Host and rejects foreign Host even when X-Forwarded-Host names trusted host", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { ...validHeaders, host: "evil.example", "x-forwarded-host": WEB_HOST },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects Origin: null in server mode with 403 origin_forbidden", async () => {
    useServerMode();
    const captured = fakeResponse();
    await handleNodeRequest(
      fakeRequest({
        method: "POST",
        url: GATEWAY_CHECK_PATH,
        headers: { ...validHeaders, origin: "null" },
      }),
      captured.res,
    );
    expect(captured.status()).toBe(403);
    expect(captured.json().error?.code).toBe("origin_forbidden");
    expect(dispatched).toHaveLength(0);
  });

  it("rejects suffix-spoofed and prefix-spoofed origins with 403 origin_forbidden", async () => {
    useServerMode();
    for (const spoof of [
      "https://app.nultron.com.evil.test",
      "https://evil-app.nultron.com",
      "https://app.nultron.com@evil.test",
    ]) {
      const captured = fakeResponse();
      await handleNodeRequest(
        fakeRequest({
          method: "POST",
          url: GATEWAY_CHECK_PATH,
          headers: { ...validHeaders, origin: spoof },
        }),
        captured.res,
      );
      expect(captured.status(), spoof).toBe(403);
      expect(captured.json().error?.code, spoof).toBe("origin_forbidden");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("masks both leaky 500 responses and unhandled thrown errors on production preview desks (!serverMode, NODE_ENV=production)", async () => {
    useLocalMode();
    process.env.NODE_ENV = "production";

    const leaky = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: LEAKY_500_PATH, headers: { host: LOOPBACK_HOST } }),
      leaky.res,
    );
    expect(leaky.status()).toBe(500);
    expect(leaky.json().error).toEqual({ code: "internal_error", message: INTERNAL_ERROR_MESSAGE });
    expect(JSON.stringify(leaky.json())).not.toContain("SQLITE");
    expect(JSON.stringify(leaky.json())).not.toContain("/data/");

    const thrown = fakeResponse();
    await handleNodeRequest(
      fakeRequest({ method: "GET", url: THROWING_PATH, headers: { host: LOOPBACK_HOST } }),
      thrown.res,
    );
    expect(thrown.status()).toBe(500);
    expect(thrown.json().error).toEqual({ code: "internal_error", message: INTERNAL_ERROR_MESSAGE });
    expect(JSON.stringify(thrown.json())).not.toContain("ENOENT");
    expect(JSON.stringify(thrown.json())).not.toContain("/data/");
  });
});
