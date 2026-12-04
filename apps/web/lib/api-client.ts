import { isCatalogMutationPath, notifyCatalogChanged } from "./catalog-version";
import { publishGate } from "./gate-state";
import { noteGatewayResponse } from "./gateway-blocked";
import { parseGatewayGate, type GatewayGatePayload } from "./gateway-gate";
import {
  parseCancelResetResult,
  parseResetResult,
  type CancelResetResult,
  type ResetResult,
  type ResetScope,
} from "./reset-app";
import { notePlanResponse } from "./plan-block";
import { localizeRunLimitRefusal } from "./run-limit-copy";
import { noteApiResponse } from "./session-signal";

export type { CancelResetResult, ResetResult, ResetScope } from "./reset-app";
export type ActionProof = { password: string } | { totp: string } | { emailCode: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/**
 * Stamped on every mutating browser call. The host requires it on the destructive routes: a cross-site
 * HTML form can POST to the local server but cannot set a custom header, so its presence proves the
 * call came from our own code rather than from a page that merely knows the URL.
 */
const TRANSPORT_HEADER = "x-agentforge-transport";

const CSRF_HEADER = "x-agentforge-csrf";
const CSRF_RESPONSE_HEADER = "X-CSRF-Token";
const CSRF_ACTION_NONCE_HEADER = "x-agentforge-action-nonce";
const CSRF_NONCE_PATH = "/api/v1/csrf/nonce";
const AUTH_LOGOUT_PATH = "/api/v1/auth/logout";

/** Provider credential fields accepted by `POST /api/v1/settings`. */
const PROVIDER_KEY_FIELDS = ["openaiApiKey", "googleApiKey", "anthropicApiKey", "volcengineApiKey"] as const;

/** The cheapest GET on the API. The host delivers a fresh `X-CSRF-Token` header on `/api` GETs. */
const CSRF_PRIME_PATH = "/api/v1/ping";

/** Synchronizer CSRF token kept in module memory only (never in `document.cookie`). */
let cachedCsrfToken: string | null = null;

/** Current in-memory synchronizer CSRF token, or null before any `/api` response has supplied one. */
export function getCsrfToken(): string | null {
  return cachedCsrfToken;
}

/** Tests only: clear the in-memory CSRF token cache. */
export function resetCsrfTokenForTests(): void {
  cachedCsrfToken = null;
}

async function captureCsrfToken(response: Response, input?: string, method?: string): Promise<void> {
  const token = response.headers.get(CSRF_RESPONSE_HEADER)?.trim();
  if (token) {
    cachedCsrfToken = token;
    return;
  }
  if (response.status === 401) {
    cachedCsrfToken = null;
    return;
  }
  if (method === "POST" && input !== undefined && normaliseClientPath(input) === AUTH_LOGOUT_PATH) {
    cachedCsrfToken = null;
    return;
  }
  if (response.status !== 403 || isEventStream(response)) {
    return;
  }
  try {
    const payload = (await response.clone().json()) as { error?: { code?: unknown } } | null;
    const code = payload?.error?.code;
    if (code === "csrf_invalid" || code === "csrf_missing") {
      cachedCsrfToken = null;
    }
  } catch {
    // Ignore non-JSON 403 responses.
  }
}

function normaliseClientPath(input: string): string {
  const withoutQuery = input.split("?")[0] ?? input;
  return withoutQuery.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

function bodyHasProviderApiKey(body: RequestInit["body"]): boolean {
  if (typeof body !== "string" || body.trim().length === 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(body) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    return PROVIDER_KEY_FIELDS.some((field) => {
      const value = parsed[field];
      return typeof value === "string" && value.trim().length > 0;
    });
  } catch {
    return false;
  }
}

/** True when the host requires a single-use `x-agentforge-action-nonce` header for this mutation. */
export function isSensitiveActionRequest(input: string, method: string, body?: RequestInit["body"]): boolean {
  const path = normaliseClientPath(input);
  if ((method === "POST" || method === "DELETE") && path === "/api/v1/settings/reset") {
    return true;
  }
  if (method === "POST" && path === "/api/v1/settings/gateway/rollback") {
    return true;
  }
  if (method === "PUT" && path === "/api/v1/settings/policy") {
    return true;
  }
  if (
    (method === "POST" || method === "DELETE") &&
    (path === "/api/v1/api-keys" || path.startsWith("/api/v1/api-keys/"))
  ) {
    return true;
  }
  if (method === "POST" && path === "/api/v1/settings") {
    return bodyHasProviderApiKey(body);
  }
  return false;
}

/**
 * The synchronizer token to send on a mutating call, priming via `GET /api/v1/ping` when memory
 * is empty. If priming fails or yields no header, the call is still sent so the host returns its
 * own `csrf_missing` envelope rather than this layer inventing an error.
 */
async function csrfTokenForMutation(init: Pick<RequestInit, "credentials" | "signal">): Promise<string | null> {
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }
  if (typeof document === "undefined") {
    return null;
  }
  try {
    const response = await fetch(CSRF_PRIME_PATH, {
      method: "GET",
      credentials: init.credentials,
      signal: init.signal,
    });
    await captureCsrfToken(response, CSRF_PRIME_PATH, "GET");
  } catch {
    return null;
  }
  return cachedCsrfToken;
}

/**
 * Requests a single-use 2-minute action nonce from `POST /api/v1/csrf/nonce` for sensitive
 * mutations (key writes/resets/rollbacks, policy updates, API key creation/revocation/rotation).
 */
export async function fetchActionNonce(
  init: Pick<RequestInit, "credentials" | "signal"> = {},
): Promise<string | null> {
  const headers = new Headers();
  headers.set(TRANSPORT_HEADER, "web");
  const csrf = await csrfTokenForMutation(init);
  if (csrf) {
    headers.set(CSRF_HEADER, csrf);
  }
  try {
    const response = await fetch(CSRF_NONCE_PATH, {
      method: "POST",
      headers,
      credentials: init.credentials,
      signal: init.signal,
    });
    await captureCsrfToken(response, CSRF_NONCE_PATH, "POST");
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json().catch(() => null)) as { nonce?: unknown } | null;
    return typeof payload?.nonce === "string" && payload.nonce.trim().length > 0 ? payload.nonce.trim() : null;
  } catch {
    return null;
  }
}

/** Returns a copy of `init` carrying a freshly minted single-use `x-agentforge-action-nonce`. */
export async function withActionNonce(init: RequestInit = {}): Promise<RequestInit> {
  const headers = new Headers(init.headers);
  if (!headers.has(CSRF_ACTION_NONCE_HEADER)) {
    const nonce = await fetchActionNonce(init);
    if (nonce) {
      headers.set(CSRF_ACTION_NONCE_HEADER, nonce);
    }
  }
  return { ...init, headers };
}

/** Returns a copy of `init` carrying transport, CSRF, and (for sensitive paths) action-nonce headers. */
async function withMutatingHeaders(input: string, init: RequestInit, method: string): Promise<RequestInit> {
  if (SAFE_METHODS.has(method)) {
    return init;
  }
  const headers = new Headers(init.headers);
  headers.set(TRANSPORT_HEADER, "web");
  const csrf = await csrfTokenForMutation(init);
  if (csrf) {
    headers.set(CSRF_HEADER, csrf);
  }
  if (
    typeof document !== "undefined" &&
    !headers.has(CSRF_ACTION_NONCE_HEADER) &&
    isSensitiveActionRequest(input, method, init.body)
  ) {
    const nonce = await fetchActionNonce(init);
    if (nonce) {
      headers.set(CSRF_ACTION_NONCE_HEADER, nonce);
    }
  }
  return { ...init, headers };
}

async function transportFetch(input: string, init: RequestInit, method: string): Promise<Response> {
  const response = await fetch(input, await withMutatingHeaders(input, init, method));
  await captureCsrfToken(response, input, method);
  noteApiResponse(response);
  notePlanResponse(response);
  noteGatewayResponse(response);
  return localizeRunLimitRefusal(response);
}

type InflightRead = { response: Promise<Response>; joiners: number; startedAt: number };

const JOIN_WINDOW_MS = 2_000;

const inflightReads = new Map<string, InflightRead>();

/**
 * Callers that keep an answer of their own (`settings-read`) and must drop it the moment this
 * renderer writes anything. They are told at exactly the points the shared reads above are dropped,
 * at the start and at the end of a write (a streamed write is over when its body ends), so a kept
 * answer has the same freshness rule as an in-flight one: never older than the last write.
 */
const writeListeners = new Set<() => void>();

export function subscribeToWrites(listener: () => void): () => void {
  writeListeners.add(listener);
  return () => {
    writeListeners.delete(listener);
  };
}

function dropSharedReads(): void {
  inflightReads.clear();
  for (const listener of writeListeners) {
    listener();
  }
}

function sharedReadKey(input: string, init: RequestInit, method: string): string | null {
  if (method !== "GET") {
    return null;
  }
  for (const [name, value] of Object.entries(init)) {
    if (name !== "method" && value !== undefined) {
      return null;
    }
  }
  return input;
}

function isEventStream(response: Response): boolean {
  return (response.headers.get("Content-Type") ?? "").includes("text/event-stream");
}

function sharedRead(key: string, input: string, init: RequestInit): Promise<Response> {
  const running = inflightReads.get(key);
  if (running && Date.now() - running.startedAt < JOIN_WINDOW_MS) {
    running.joiners += 1;
    const turn = running.joiners;
    // Callbacks run in the order they were registered, the starter's first, so by the time the last
    // joiner's runs every clone has been taken and the original is free to hand over.
    return running.response.then((response) => {
      if (isEventStream(response)) {
        return transportFetch(input, init, "GET");
      }
      return turn === running.joiners ? response : response.clone();
    });
  }
  const started: InflightRead = { response: transportFetch(input, init, "GET"), joiners: 0, startedAt: Date.now() };
  inflightReads.set(key, started);
  const release = () => {
    if (inflightReads.get(key) === started) {
      inflightReads.delete(key);
    }
  };
  // Registered before the caller's own continuation, so `joiners` is final when that one runs.
  started.response.then(release, release);
  return started.response.then((response) =>
    started.joiners === 0 || isEventStream(response) ? response : response.clone(),
  );
}

/**
 * The same response, with the shared reads dropped once its body is over: read to the end, failed,
 * or given up on. The last matters. A job stream is read only as far as its terminal event and then
 * cancelled (`runJobStream`), and a `TransformStream`'s `flush` runs on a clean close only, so a
 * reader that cancelled left a read that began during the run free to answer one that began after
 * the host had saved.
 */
function clearReadsWhenStreamEnds(response: Response): Response {
  if (!response.body) {
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          dropSharedReads();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        dropSharedReads();
        controller.error(error);
      }
    },
    async cancel(reason) {
      dropSharedReads();
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function sendWrite(input: string, init: RequestInit, method: string): Promise<Response> {
  dropSharedReads();
  return transportFetch(input, init, method).then(
    (response) => {
      dropSharedReads();
      if (response.ok && isCatalogMutationPath(input)) {
        notifyCatalogChanged();
      }
      return isEventStream(response) ? clearReadsWhenStreamEnds(response) : response;
    },
    (error: unknown) => {
      dropSharedReads();
      throw error;
    },
  );
}

export function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const key = sharedReadKey(input, init, method);
  if (key !== null) {
    return sharedRead(key, input, init);
  }
  return SAFE_METHODS.has(method) ? transportFetch(input, init, method) : sendWrite(input, init, method);
}

/**
 * Force a fresh gateway key check on the host.
 * Returns `null` when the host reported no usable gate; callers must not open on that.
 */
export async function checkGateway(signal?: AbortSignal): Promise<GatewayGatePayload | null> {
  const res = await apiFetch("/api/v1/settings/gateway/check", { method: "POST", signal });
  const body = (await res.json().catch(() => null)) as { gateway?: unknown } | null;
  const gate = parseGatewayGate(body?.gateway);
  // A re-check is a fresh verdict from the host: every pane that is showing "add your key" (or not)
  // hears it. Hosted only inside; the Personal app is untouched.
  publishGate(gate);
  return gate;
}

/**
 * Start over: forget the gateway key (`key`) or delete all local data (`all`).
 *
 * An `all` reset needs `confirm: "RESET"`; the host refuses anything else with
 * `400 invalid_request`. The wipe lands on the next boot, so the caller has to
 * restart the app when `relaunch` comes back true.
 */
export async function resetApp(scope: ResetScope, confirm?: string, proof?: ActionProof): Promise<ResetResult> {
  const res = await apiFetch("/api/v1/settings/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope, confirm, ...proof }),
  });
  const body = await res.json().catch(() => null);
  return parseResetResult(res.status, body, scope);
}

/**
 * Call off a wipe that is queued for the next boot.
 *
 * Only an `all` reset queues one, and it stays queued until the app restarts — which is the window
 * in which the owner can still change their mind. The host removes `reset-pending.json` and answers
 * with the `resetPending` it now reports.
 */
export async function cancelReset(): Promise<CancelResetResult> {
  const res = await apiFetch("/api/v1/settings/reset", { method: "DELETE" });
  const body = await res.json().catch(() => null);
  return parseCancelResetResult(res.status, body);
}

export function mediaSrc(url: string): string {
  return url;
}
