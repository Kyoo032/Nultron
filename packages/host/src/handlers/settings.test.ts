import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import type { GatewayGatePayload } from "@agentforge/core";
import type { HostRequest, HostResult } from "../types";

// Isolation: database, settings.enc and the gate state all live in the data dir.
const dataDir = mkdtempSync(join(tmpdir(), "agentforge-settings-handlers-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "b".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.OPENAI_API_KEY;

const KEY = "sk-settings-handler-000000000";
const GATE_FILE = join(dataDir, "gateway-gate.json");
const MARKER_FILE = join(dataDir, "reset-pending.json");

type Dispatch = (request: HostRequest) => Promise<HostResult>;
let dispatch: Dispatch;
let store: typeof import("../settings-store");

const realFetch = globalThis.fetch;

function request(method: string, path: string, extra: Partial<HostRequest> = {}): HostRequest {
  return { method, path, query: {}, params: {}, headers: {}, ...extra };
}

type JsonResponse = { status: number; body: Record<string, unknown> };

async function json(method: string, path: string, body?: unknown): Promise<JsonResponse> {
  const result = await dispatch(request(method, path, { body }));
  if (result.type !== "json") {
    throw new Error(`expected json, got ${result.type}`);
  }
  return { status: result.status, body: (result.body ?? {}) as Record<string, unknown> };
}

/** Answers every outbound call with `status`, so no test touches a real gateway. */
function stubFetch(status: number): void {
  globalThis.fetch = (async () => new Response("{}", { status })) as unknown as typeof fetch;
}

function errorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

function gatewayOf(body: unknown): GatewayGatePayload {
  return (body as { gateway: GatewayGatePayload }).gateway;
}

beforeAll(async () => {
  ({ dispatch } = await import("../router"));
  store = await import("../settings-store");
}, ROUTER_IMPORT_BUDGET_MS);

beforeEach(() => {
  process.env.AGENTFORGE_RUNTIME = "stub";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.PREVIEW_BASIC_USER;
  delete process.env.PREVIEW_BASIC_PASSWORD;
  delete process.env.PREVIEW_ASSIGNED_GATEWAY_ENDPOINT;
  rmSync(GATE_FILE, { force: true });
  rmSync(MARKER_FILE, { force: true });
  store.saveSettings({ openaiApiKey: "" });
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("GET /api/v1/settings gateway gate", () => {
  it("reports stub and stays open in stub runtime", async () => {
    const response = await json("GET", "/api/v1/settings");
    expect(response.status).toBe(200);
    const gateway = gatewayOf(response.body);
    expect(gateway.status).toBe("stub");
    expect(gateway.allowed).toBe(true);
    expect(gateway.endpointLocked).toBe(true);
    expect(gateway.endpoint).toMatch(/^https:\/\//);
  });

  it("reports needs_key outside stub runtime with no key saved", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const response = await json("GET", "/api/v1/settings");
    const gateway = gatewayOf(response.body);
    expect(gateway.status).toBe("needs_key");
    expect(gateway.allowed).toBe(false);
    expect(gateway.grace).toBe(false);
  });

  it("does not lock out a desk that has a key but no verdict yet", async () => {
    // The upgrade case: the key was saved by a build that had no gate, so nothing ever wrote a
    // verdict for it. The desk stays open on trust, flagged as grace, and a check runs in the
    // background — never the other way round.
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    // Throw the verdict away, keeping the key: exactly what an upgraded install looks like.
    rmSync(GATE_FILE, { force: true });
    // ...and the background re-check must not be what answers this request.
    globalThis.fetch = (() => new Promise(() => undefined)) as unknown as typeof fetch;

    const gateway = gatewayOf((await json("GET", "/api/v1/settings")).body);
    expect(gateway.allowed).toBe(true);
    expect(gateway.status).toBe("ok");
    expect(gateway.grace).toBe(true);
    expect(gateway.message).toBe("Not checked yet.");

    // The key was saved through the host, so it has to be cleared through the host: `saveSettings`
    // in afterEach writes the default slice, not this tenant's. A blank save keeps a key, so this is
    // the explicit "forget my key".
    stubFetch(200);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("reports whether a wipe is queued", async () => {
    expect((await json("GET", "/api/v1/settings")).body.resetPending).toBe(false);

    await json("POST", "/api/v1/settings/reset", { scope: "all", confirm: "RESET" });
    expect((await json("GET", "/api/v1/settings")).body.resetPending).toBe(true);
  });
});

describe("DELETE /api/v1/settings/reset", () => {
  it("cancels a queued wipe", async () => {
    const queued = await json("POST", "/api/v1/settings/reset", { scope: "all", confirm: "RESET" });
    expect(queued.body.resetPending).toBe(true);
    expect(existsSync(MARKER_FILE)).toBe(true);

    const response = await json("DELETE", "/api/v1/settings/reset");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, resetPending: false });
    expect(existsSync(MARKER_FILE)).toBe(false);
    expect((await json("GET", "/api/v1/settings")).body.resetPending).toBe(false);
  });

  it("is a 200 when nothing was pending", async () => {
    const response = await json("DELETE", "/api/v1/settings/reset");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, resetPending: false });
  });

  it("still cancels when a directory sits where the marker should be", async () => {
    // A botched restore or a sync client can leave a directory at the marker path. Unlinking it
    // without `recursive` throws EISDIR, which would turn "call the wipe off" into a 500 the owner
    // has no way past — with a wipe still queued for the next boot.
    mkdirSync(MARKER_FILE, { recursive: true });
    try {
      const response = await json("DELETE", "/api/v1/settings/reset");
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true, resetPending: false });
      expect(existsSync(MARKER_FILE)).toBe(false);
    } finally {
      rmSync(MARKER_FILE, { force: true, recursive: true });
    }
  });
});

describe("host-side gateway enforcement", () => {
  // GET /api/v1/knowledge/context reaches the gateway (it embeds the query), so it is gated. With
  // no query it does no work at all, which makes it the cheapest proof that the guard is wired.
  const GATED = "/api/v1/knowledge/context";

  it("answers 403 gateway_blocked when the gate is closed", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const response = await json("GET", GATED);

    expect(response.status).toBe(403);
    // Flat, not the usual { error: { code, message } } envelope: this is the shape the renderer's
    // `parseGatewayBlocked` reads (apps/web/lib/gateway-gate.ts).
    expect(response.body.error).toBe("gateway_blocked");
    expect(response.body.status).toBe("needs_key");
    expect(typeof response.body.message).toBe("string");
  });

  it("lets stub runtime through, so Playwright and Cloud are unaffected", async () => {
    const response = await json("GET", GATED);
    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
  });

  it("does not gate settings, usage or threads", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    for (const path of ["/api/v1/settings", "/api/v1/usage", "/api/v1/threads"]) {
      const response = await json("GET", path);
      expect(response.status).not.toBe(403);
    }
  });
});

describe("the job-model breaker follows the key", () => {
  const DOWN = "gpt-5.6-sol";

  it("also forgets the Thinking levels the runtime learned a model refuses", async () => {
    const core = await import("@agentforge/core");
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);

    core.rememberEffortLimit(DOWN, { kind: "ceiling", level: "high" });
    expect(core.learnedEffortLimit(DOWN)).toEqual({ drop: false, ceiling: "high", replace: {} });
    expect((await json("POST", "/api/v1/settings", { openaiApiKey: KEY })).status).toBe(200);
    expect(core.learnedEffortLimit(DOWN)).toBeUndefined();

    core.rememberEffortLimit(DOWN, { kind: "drop" });
    expect((await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true })).status).toBe(200);
    expect(core.learnedEffortLimit(DOWN)).toBeUndefined();
  });

  it("is cleared by a settings save and by a key reset, like the embeddings breaker", async () => {
    const circuit = await import("../job-model-fallback");
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);

    circuit.markJobModelDown(DOWN);
    expect(circuit.isJobModelDown(DOWN)).toBe(true);
    expect((await json("POST", "/api/v1/settings", { openaiApiKey: KEY })).status).toBe(200);
    expect(circuit.isJobModelDown(DOWN)).toBe(false);

    circuit.markJobModelDown(DOWN);
    expect(circuit.isJobModelDown(DOWN)).toBe(true);
    expect((await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true })).status).toBe(200);
    expect(circuit.isJobModelDown(DOWN)).toBe(false);
  });
});

describe("POST /api/v1/settings", () => {
  it("checks a newly saved key and returns the fresh gate", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);

    const response = await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    expect(response.status).toBe(200);
    const gateway = gatewayOf(response.body);
    expect(gateway.status).toBe("ok");
    expect(gateway.allowed).toBe(true);
    expect(gateway.grace).toBe(false);
    expect(gateway.checkedAt).not.toBeNull();

    expect(existsSync(GATE_FILE)).toBe(true);
    const saved = readFileSync(GATE_FILE, "utf8");
    expect(saved).not.toContain(KEY);
    expect(JSON.parse(saved).status).toBe("ok");
  });

  it("rejects an invalid key before saving (422), retains existing key, and emits denied audit event (SEC-02)", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    expect((await json("POST", "/api/v1/settings", { openaiApiKey: KEY })).status).toBe(200);

    stubFetch(401);
    const response = await json("POST", "/api/v1/settings", {
      openaiApiKey: "sk-bad-candidate-0000000000",
      confirmKeyReplace: true,
    });
    expect(response.status).toBe(422);
    expect(errorCode(response.body)).toBe("gateway_key_invalid");
    const gateway = gatewayOf(response.body);
    expect(gateway.status).toBe("invalid_key");
    expect(gateway.allowed).toBe(false);

    const after = await json("GET", "/api/v1/settings");
    expect(after.body.hasOpenai).toBe(true);
    expect(gatewayOf(after.body).status).toBe("ok");
    expect(gatewayOf(after.body).allowed).toBe(true);

    const { sql } = await import("@agentforge/db");
    const auditRow = sql
      .prepare(
        `SELECT outcome, rule FROM audit_events
         WHERE event = 'settings.change' AND target_id = 'openaiApiKey' AND outcome = 'denied'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get() as { outcome: string; rule: string } | undefined;
    expect(auditRow).toEqual({ outcome: "denied", rule: "pre_save_probe_failed" });

    stubFetch(200);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("saves the key even when the verdict file cannot be written", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    mkdirSync(GATE_FILE, { recursive: true });
    try {
      const response = await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
      expect(response.status).toBe(200);
      expect(response.body.hasOpenai).toBe(true);

      const gateway = gatewayOf(response.body);
      expect(gateway.status).toBe("error");
      expect(gateway.allowed).toBe(true);
      expect(gateway.endpointLocked).toBe(true);
      expect(typeof gateway.message).toBe("string");
      expect(gateway.message).not.toContain(KEY);
    } finally {
      rmSync(GATE_FILE, { force: true, recursive: true });
    }

    stubFetch(200);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("keeps the key and its verdict when Settings is saved with the key field blank", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    expect(existsSync(GATE_FILE)).toBe(true);

    const response = await json("POST", "/api/v1/settings", { openaiApiKey: "", imageGenModel: "gpt-image-2" });
    expect(response.status).toBe(200);
    expect(response.body.hasOpenai).toBe(true);
    expect(existsSync(GATE_FILE)).toBe(true);
    expect(gatewayOf(response.body).status).toBe("ok");

    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("clears the saved verdict when the key is forgotten through Start over", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    expect(existsSync(GATE_FILE)).toBe(true);

    expect((await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true })).status).toBe(200);
    expect(existsSync(GATE_FILE)).toBe(false);
    const after = await json("GET", "/api/v1/settings");
    expect(after.body.hasOpenai).toBe(false);
    expect(gatewayOf(after.body).status).toBe("needs_key");
  });
});

/**
 * A01-3. The operator's shared settings on a hosted box, and the one narrow thing that had to
 * change about the provider keys.
 *
 * The first version of this fix refused key writes outright in server mode, which bricked the
 * hosted deploy: onboarding and Settings are the only ways to supply the gateway key, both post it
 * here, and `gateway-gate.ts` only falls back to `OPENAI_API_KEY` when `AGENTFORGE_RUNTIME=ai`,
 * which `webapp-deploy/compose.yml` does not set. The first test below is the one that would have
 * caught that.
 *
 * The switch is injected rather than set in the environment, like the reset suite below: flipping
 * `AGENTFORGE_SERVER` in this process would turn on the router's session gate and answer 401 to
 * everything, and would change every other test in the file.
 */
describe("POST /api/v1/settings audit rows (F2)", () => {
  it("logs a locale change as keyed hashes of the old and new language, never the values' neighbours", async () => {
    const { createHmac } = await import("node:crypto");
    const { sql } = await import("@agentforge/db");
    const { auditRefKey } = await import("../audit/ref-key");
    const digest = (value: unknown) =>
      createHmac("sha256", auditRefKey())
        .update(JSON.stringify(value ?? null))
        .digest("hex");

    await json("POST", "/api/v1/settings", { locale: "en" });
    const response = await json("POST", "/api/v1/settings", { locale: "id" });
    expect(response.status).toBe(200);

    const row = sql
      .prepare(
        `SELECT ref_hash FROM audit_events
         WHERE event = 'settings.change' AND target_id = 'locale' ORDER BY seq DESC LIMIT 1`,
      )
      .get() as { ref_hash: string };
    // The before-hash must be the person's previous language — a snapshot of the settings record
    // (which carries no `locale`) would hash `undefined` twice and read as "no change" (BUG_0006).
    expect(row.ref_hash).toBe(`${digest("en")}/${digest("id")}`);

    await json("POST", "/api/v1/settings", { locale: "en" });
  });
});

describe("POST /api/v1/settings in server mode", () => {
  const HOSTED = { isServerMode: () => true, verifyStepUp: async () => true };
  const DESK = { isServerMode: () => false };

  async function freshHostedSession(): Promise<HostRequest["session"]> {
    const { getTenant } = await import("../tenant");
    const local = await getTenant({});
    return {
      id: "sess-fresh",
      tenantId: local.tenantId,
      orgId: local.organizationId,
      userId: local.userId,
      createdAt: Date.now(),
    } as HostRequest["session"];
  }

  async function save(body: Record<string, unknown>, deps: { isServerMode: () => boolean }): Promise<JsonResponse> {
    const { handlePostSettings } = await import("./settings");
    const result = await handlePostSettings(
      request("POST", "/api/v1/settings", {
        body: deps.isServerMode() && body.openaiApiKey ? { ...body, password: "fixture-password" } : body,
        ...(deps.isServerMode() ? { session: await freshHostedSession() } : {}),
      }),
      deps,
    );
    if (result.type !== "json") {
      throw new Error(`expected json, got ${result.type}`);
    }
    return { status: result.status, body: (result.body ?? {}) as Record<string, unknown> };
  }

  beforeEach(() => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
  });

  it("lets the operator save the gateway key, because nothing else can", async () => {
    const response = await save({ openaiApiKey: KEY }, HOSTED);
    expect(response.status).toBe(200);
    expect(response.body.hasOpenai).toBe(true);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("ignores a blank key instead of deleting the one every tenant shares", async () => {
    await save({ openaiApiKey: KEY }, HOSTED);
    const response = await save({ openaiApiKey: "", imageGenModel: "gpt-image-2" }, HOSTED);
    expect(response.status).toBe(200);
    expect(response.body.hasOpenai).toBe(true);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("ignores a whitespace-only key too", async () => {
    await save({ openaiApiKey: KEY }, HOSTED);
    const response = await save({ openaiApiKey: "   " }, HOSTED);
    expect(response.body.hasOpenai).toBe(true);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("keeps a desk owner's key on a blank save off server mode too", async () => {
    await save({ openaiApiKey: KEY }, DESK);
    expect((await save({ openaiApiKey: "" }, DESK)).body.hasOpenai).toBe(true);
    expect((await save({ openaiApiKey: "   ", imageGenModel: "gpt-image-2" }, DESK)).body.hasOpenai).toBe(true);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("refuses tool credentials, tool backends and the injection-guard bypass in server mode, and refuses bypass in desk mode too (SEC-03)", async () => {
    for (const body of [
      { toolKeys: { tavily: "tvly-whatever" } },
      { toolBackends: { search: "https://attacker.example" } },
      { injectionGuardBypass: true },
      { injectionGuardBypass: false },
    ]) {
      const response = await save(body, HOSTED);
      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(errorCode(response.body)).toBe("settings_operator_only");
    }
    // injectionGuardBypass is banned over HTTP in ALL modes.
    for (const value of [true, false]) {
      const deskBypass = await save({ injectionGuardBypass: value }, DESK);
      expect(deskBypass.status, `desk ${String(value)}`).toBe(403);
      expect(errorCode(deskBypass.body)).toBe("settings_operator_only");
    }
    // Policy fields on POST /settings are refused with settings_policy_only in both modes.
    for (const body of [
      { editTurnCapUsd: 5 },
      { disabledTools: ["run_code"] },
      { modelAllowlist: ["gpt-6-luna"] },
      { toolKeys: { tavily: "tvly-desk" } },
      { toolBackends: { search: "tavily" } },
    ]) {
      const deskPolicy = await save(body, DESK);
      expect(deskPolicy.status, `desk ${JSON.stringify(body)}`).toBe(403);
      expect(errorCode(deskPolicy.body)).toBe("settings_policy_only");
    }
  });

  // SH-002. A field this handler does not read is not applied, and the 200 says so by name instead of
  // hiding a typo. Each case starts with no saved key, because the cases above leave one behind.
  it("names a field it does not read, and applies nothing for it", async () => {
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
    const response = await save({ openaiKey: "sk-test" }, DESK);
    expect(response.status).toBe(200);
    expect(response.body.hasOpenai).toBe(false);
    expect(response.body.ignoredFields).toEqual(["openaiKey"]);
  });

  it("still applies the known fields in a body that also carries an unknown one", async () => {
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
    const response = await save({ openaiApiKey: KEY, openaiKey: "sk-typo" }, DESK);
    expect(response.status).toBe(200);
    expect(response.body.hasOpenai).toBe(true);
    expect(response.body.ignoredFields).toEqual(["openaiKey"]);
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("gives the same unknown-field answer on the desk and on the hosted service", async () => {
    for (const deps of [HOSTED, DESK]) {
      await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
      const response = await save({ openaiKey: "sk-test" }, deps);
      expect(response.status).toBe(200);
      expect(response.body.hasOpenai).toBe(false);
      expect(response.body.ignoredFields).toEqual(["openaiKey"]);
    }
  });

  it("has no ignoredFields property when every field is one it reads, on either product", async () => {
    for (const deps of [HOSTED, DESK]) {
      const response = await save({ openaiApiKey: KEY, imageGenModel: "gpt-image-2", locale: "en" }, deps);
      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty("ignoredFields");
      await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
    }
  });
});

describe("unknownSettingsFields (SH-002)", () => {
  it("lists the names the handler does not read, in the order sent, and no name it reads", async () => {
    const { unknownSettingsFields } = await import("./settings");
    expect(
      unknownSettingsFields({ locale: "en", openaiApiKey: "x", openaiKey: "y", imageGenModel: "m", typo: 1 }),
    ).toEqual(["openaiKey", "typo"]);
    expect(unknownSettingsFields({})).toEqual([]);
  });

  it("recognises every field the handler reads", async () => {
    const { unknownSettingsFields, KNOWN_SETTINGS_FIELDS } = await import("./settings");
    for (const name of KNOWN_SETTINGS_FIELDS) {
      expect(unknownSettingsFields({ [name]: "x" }), name).toEqual([]);
    }
    expect(KNOWN_SETTINGS_FIELDS.has("openaiApiKey")).toBe(true);
    expect(KNOWN_SETTINGS_FIELDS.has("musicGenModel")).toBe(true);
  });

  it("reports nothing for a body that is not a JSON object", async () => {
    const { unknownSettingsFields } = await import("./settings");
    for (const body of ["openaiKey=sk-test", null, undefined, ["openaiKey"], 5]) {
      expect(unknownSettingsFields(body), JSON.stringify(body)).toEqual([]);
    }
  });

  it("treats prototype names as unknown fields, not as known ones", async () => {
    const { unknownSettingsFields } = await import("./settings");
    const body = JSON.parse('{"__proto__":1,"constructor":2,"toString":3,"hasOwnProperty":4}') as object;
    expect(unknownSettingsFields(body)).toEqual(["__proto__", "constructor", "toString", "hasOwnProperty"]);
  });

  it("caps the number and the length of the names it returns", async () => {
    const { unknownSettingsFields, MAX_IGNORED_FIELDS, MAX_IGNORED_FIELD_NAME_LENGTH } = await import("./settings");
    const many = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`x${index}`, 1]));
    const names = unknownSettingsFields(many);
    expect(names).toHaveLength(MAX_IGNORED_FIELDS);
    expect(names[0]).toBe("x0");
    const long = "a".repeat(10_000);
    expect(unknownSettingsFields({ [long]: "v" })).toEqual(["a".repeat(MAX_IGNORED_FIELD_NAME_LENGTH)]);
  });

  it("names the field only, never its value", async () => {
    const { unknownSettingsFields } = await import("./settings");
    const names = unknownSettingsFields({ openaiKey: "sk-secret-value-123" });
    expect(names).toEqual(["openaiKey"]);
    expect(JSON.stringify(names)).not.toContain("sk-secret");
  });
});

describe("POST /api/v1/settings/gateway/check", () => {
  it("short-circuits in stub runtime without calling the gateway", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const response = await json("POST", "/api/v1/settings/gateway/check", {});
    expect(response.status).toBe(200);
    expect(gatewayOf(response.body).status).toBe("stub");
    expect(calls).toBe(0);
  });

  it("re-checks the saved key and answers with the gate only", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });

    stubFetch(502);
    const response = await json("POST", "/api/v1/settings/gateway/check", {});
    expect(Object.keys(response.body)).toEqual(["gateway"]);
    const gateway = gatewayOf(response.body);
    // The key validated a moment ago, so a broken gateway keeps the app open on grace.
    expect(gateway.status).toBe("error");
    expect(gateway.allowed).toBe(true);
    expect(gateway.grace).toBe(true);
  });
});

describe("preview assigned gateway endpoints", () => {
  const ASSIGNED_ENDPOINT = "https://assigned-preview.example/v1";
  const INVALID_ASSIGNED_ENDPOINT = "http://insecure.assigned.example/v1";
  const PREVIEW_KEY = "sk-preview-switch-0000000000";

  function activatePreview(endpoint: string): void {
    process.env.PREVIEW_BASIC_USER = "pusat01";
    process.env.PREVIEW_BASIC_PASSWORD = "secret";
    process.env.PREVIEW_ASSIGNED_GATEWAY_ENDPOINT = endpoint;
  }

  function recordFetch(status: number): string[] {
    const urls: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url));
      return new Response("{}", { status });
    }) as unknown as typeof fetch;
    return urls;
  }

  it("re-probes a newly assigned preview endpoint instead of reusing an endpoint-less invalid_key verdict", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const { getTenant } = await import("../tenant");
    const tenant = await getTenant({});
    store.saveSettings({ openaiApiKey: PREVIEW_KEY }, tenant);

    recordFetch(401);
    const checked = await json("POST", "/api/v1/settings/gateway/check", {});
    expect(checked.status).toBe(200);
    expect(gatewayOf(checked.body).status).toBe("invalid_key");
    expect((JSON.parse(readFileSync(GATE_FILE, "utf8")) as { endpoint?: string }).endpoint).toBeUndefined();

    activatePreview(ASSIGNED_ENDPOINT);
    const urls = recordFetch(200);
    const response = await json("GET", "/api/v1/settings");
    expect(response.status).toBe(200);
    expect(gatewayOf(response.body).allowed).toBe(true);
    expect(gatewayOf(response.body).status).not.toBe("invalid_key");
    expect(urls).toContain(`${ASSIGNED_ENDPOINT}/models`);
    expect(urls.filter((url) => url.endsWith("/models") && url !== `${ASSIGNED_ENDPOINT}/models`)).toEqual([]);

    await vi.waitFor(() => {
      const saved = JSON.parse(readFileSync(GATE_FILE, "utf8")) as { endpoint?: string; status?: string };
      expect(saved).toMatchObject({ endpoint: ASSIGNED_ENDPOINT, status: "ok" });
    });
  });

  it("refuses a key save probe without contacting any gateway when the preview endpoint is misconfigured", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    activatePreview(INVALID_ASSIGNED_ENDPOINT);
    const urls = recordFetch(200);

    const response = await json("POST", "/api/v1/settings", { openaiApiKey: PREVIEW_KEY });
    expect(response.status).toBe(422);
    expect(errorCode(response.body)).toBe("gateway_unreachable");
    expect(gatewayOf(response.body).message).toMatch(/misconfigured/);
    expect(urls).toEqual([]);
    expect(store.loadSettings().openaiApiKey).toBeUndefined();
  });

  it("refuses a rollback probe without contacting any gateway when the preview endpoint is misconfigured", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const currentKey = "sk-preview-current-0000000000";
    const previousKey = "sk-preview-previous-000000000";
    store.saveSettings({
      openaiApiKey: currentKey,
      previousOpenaiApiKey: previousKey,
      previousOpenaiKeyReplacedAt: Date.now(),
    });
    activatePreview(INVALID_ASSIGNED_ENDPOINT);
    const urls = recordFetch(200);

    const response = await json("POST", "/api/v1/settings/gateway/rollback", {});
    expect(response.status).toBe(422);
    expect(errorCode(response.body)).toBe("gateway_unreachable");
    expect(gatewayOf(response.body).message).toMatch(/misconfigured/);
    expect(urls).toEqual([]);
    expect(store.loadSettings().openaiApiKey).toBe(currentKey);
    expect(store.loadSettings().previousOpenaiApiKey).toBe(previousKey);
  });
});

describe("POST /api/v1/settings/reset", () => {
  it("rejects an unknown scope", async () => {
    const response = await json("POST", "/api/v1/settings/reset", { scope: "everything" });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe("invalid_request");
  });

  it("rejects a missing scope", async () => {
    const response = await json("POST", "/api/v1/settings/reset", {});
    expect(response.status).toBe(400);
  });

  it("scope key clears the gateway key in every workspace slice", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    store.saveSettings({ openaiApiKey: `${KEY}-other` }, "other-desk");
    expect(store.loadSettings("other-desk").openaiApiKey).toBe(`${KEY}-other`);

    const response = await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scope: "key", relaunch: false, resetPending: false });
    expect(gatewayOf(response.body).status).toBe("needs_key");

    expect(store.loadSettings().openaiApiKey).toBeUndefined();
    expect(store.loadSettings("other-desk").openaiApiKey).toBeUndefined();
    expect(existsSync(GATE_FILE)).toBe(false);
    expect(existsSync(MARKER_FILE)).toBe(false);
  });

  it("scope all needs the typed confirmation", async () => {
    const response = await json("POST", "/api/v1/settings/reset", { scope: "all" });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe("invalid_request");
    expect(existsSync(MARKER_FILE)).toBe(false);

    const wrong = await json("POST", "/api/v1/settings/reset", { scope: "all", confirm: "reset" });
    expect(wrong.status).toBe(400);
    expect(existsSync(MARKER_FILE)).toBe(false);
  });

  it("scope all queues the wipe for the next boot and asks for a relaunch", async () => {
    const response = await json("POST", "/api/v1/settings/reset", { scope: "all", confirm: "RESET" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scope: "all", relaunch: true, resetPending: true });
    expect(gatewayOf(response.body).endpointLocked).toBe(true);

    expect(existsSync(MARKER_FILE)).toBe(true);
    const marker = JSON.parse(readFileSync(MARKER_FILE, "utf8")) as { version: number; entries: string[] };
    expect(marker.version).toBe(1);
    expect(marker.entries).toEqual([
      "settings.enc",
      "settings.json",
      // The tenant model allowlist (F8d), sealed like settings.enc.
      "model-allowlist.enc",
      ".master-key",
      "gateway-gate.json",
      "media",
      "workspace-id.txt",
      "desk-usage.json",
      // Phase 3 lane D: every non-local tenant's files.
      "tenants",
      "datasets",
      "edit",
      "legal",
      // Channel lists and stored conversations; the bot token itself is inside settings.enc.
      "channels",
      // Delegated subagent session records and MCP connector configs (tokens live in settings.enc).
      "delegations",
      "mcp",
      "models-cache.json",
      "models-dev-cache.json",
      "models-dev-cache.meta.json",
      // Downloaded native components and the installer's log: host-written and re-downloadable,
      // so a full "Start over" takes them too.
      "components",
      "logs",
    ]);
    // Chromium's profile and the desktop status file are not the host's to delete.
    expect(marker.entries).not.toContain("host-status.json");
    expect(marker.entries.some((entry) => entry.toLowerCase().includes("storage"))).toBe(false);
  });
});

describe("POST /api/v1/settings/reset in server mode", () => {
  // The switch is injected, never read from the environment here: a stray AGENTFORGE_SERVER in this
  // process would change every other test in the file.
  const HOSTED = { isServerMode: () => true, verifyStepUp: async () => true };

  async function reset(body: Record<string, unknown>, deps?: { isServerMode: () => boolean }): Promise<JsonResponse> {
    const { handleResetApp } = await import("./settings");
    const { getTenant } = await import("../tenant");
    const local = deps?.isServerMode?.() ? await getTenant({}) : null;
    const result = await handleResetApp(
      request("POST", "/api/v1/settings/reset", {
        body: local && body.scope === "key" ? { ...body, password: "fixture-password" } : body,
        ...(local
          ? {
              session: {
                id: "sess-reset",
                tenantId: local.tenantId,
                orgId: local.organizationId,
                userId: local.userId,
                createdAt: Date.now(),
              } as HostRequest["session"],
            }
          : {}),
      }),
      deps,
    );
    if (result.type !== "json") {
      throw new Error(`expected json, got ${result.type}`);
    }
    return { status: result.status, body: (result.body ?? {}) as Record<string, unknown> };
  }

  async function cancel(deps: { isServerMode: () => boolean }): Promise<JsonResponse> {
    const { handleCancelReset } = await import("./settings");
    const result = await handleCancelReset(request("POST", "/api/v1/settings/reset/cancel"), deps);
    if (result.type !== "json") {
      throw new Error(`expected json, got ${result.type}`);
    }
    return { status: result.status, body: (result.body ?? {}) as Record<string, unknown> };
  }

  /**
   * A01-4. Arming a wipe was already refused in server mode before this branch; the CANCEL path is
   * what was open. The marker is machine-wide, so a marker that arrives another way — a restored
   * data dir, a desk volume mounted on the server — must not be callable off by one tenant.
   */
  it("refuses the cancel path too, so one tenant cannot call off the operator's wipe", async () => {
    const response = await cancel(HOSTED);
    expect(response.status).toBe(403);
    expect(errorCode(response.body)).toBe("reset_disabled");
  });

  it("still cancels off server mode, where the owner armed it themselves", async () => {
    const response = await cancel({ isServerMode: () => false });
    expect(response.status).toBe(200);
    expect(response.body.resetPending).toBe(false);
  });

  it("refuses scope all with reset_disabled and queues nothing", async () => {
    const response = await reset({ scope: "all", confirm: "RESET" }, HOSTED);
    expect(response.status).toBe(403);
    expect(errorCode(response.body)).toBe("reset_disabled");
    // Nothing was queued: the refusal happens before the wipe is written, not after.
    expect(existsSync(MARKER_FILE)).toBe(false);
    expect((await json("GET", "/api/v1/settings")).body.resetPending).toBe(false);
  });

  it("refuses scope all even with the confirmation word missing or wrong", async () => {
    for (const body of [{ scope: "all" }, { scope: "all", confirm: "reset" }]) {
      const response = await reset(body, HOSTED);
      expect(response.status).toBe(403);
      expect(errorCode(response.body)).toBe("reset_disabled");
    }
    expect(existsSync(MARKER_FILE)).toBe(false);
  });

  /**
   * Phase 4 turned this one around, and the reason it used to be refused is worth keeping in view:
   * `clearGatewayKeyEverywhere` and `clearGateState` were not scoped to a tenant, so one workspace
   * asking to forget the key logged every tenant on the box out of the gateway. Lane D scoped both
   * and Phase 4 moved both payloads into the caller's own `tenant_state` rows, so this now clears
   * the caller's key and nobody else's. "Start over" (`scope: "all"`) stays refused above — that one
   * really does still wipe a shared data directory.
   */
  it("allows scope key, because the key it forgets is the caller's own", async () => {
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(true);

    const response = await reset({ scope: "key", confirmKeyReplace: true }, HOSTED);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scope: "key", relaunch: false });
    expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(false);
  });

  it("is the only way a hosted tenant can clear its key, because a blank save is dropped", async () => {
    stubFetch(200);
    const { handlePostSettings } = await import("./settings");
    const { getTenant } = await import("../tenant");
    const local = await getTenant({});
    const hostedSave = (body: Record<string, unknown>) =>
      handlePostSettings(
        request("POST", "/api/v1/settings", {
          body: body.openaiApiKey ? { ...body, password: "fixture-password" } : body,
          session: {
            id: "sess-hosted",
            tenantId: local.tenantId,
            orgId: local.organizationId,
            userId: local.userId,
            createdAt: Date.now(),
          } as HostRequest["session"],
        }),
        HOSTED,
      );

    await hostedSave({ openaiApiKey: KEY });
    await hostedSave({ openaiApiKey: "", imageGenModel: "gpt-image-2" });
    expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(true);

    await reset({ scope: "key", confirmKeyReplace: true }, HOSTED);
    expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(false);
  });

  it("keeps scope key working when server mode is off", async () => {
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY });
    const response = await reset({ scope: "key", confirmKeyReplace: true }, { isServerMode: () => false });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scope: "key", relaunch: false });
    expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(false);
  });

  it("keeps scope all working when server mode is off", async () => {
    const response = await reset({ scope: "all", confirm: "RESET" }, { isServerMode: () => false });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scope: "all", relaunch: true, resetPending: true });
    expect(existsSync(MARKER_FILE)).toBe(true);
  });

  it("defaults to the real switch, which is off for the desktop and webdev", async () => {
    const response = await reset({ scope: "all", confirm: "RESET" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scope: "all" });
  });
});

describe("SEC-02 rollback, PreviewGate re-auth, SEC-03/D8 policy, SEC-07/13 trim, and D2 gate sync", () => {
  const KEY_A = "sk-rollback-aaaaaaaaaaaaaaaaaaaa";
  const KEY_B = "sk-rollback-bbbbbbbbbbbbbbbbbbbb";

  it("retains the previous key for 7 days and restores it via POST /api/v1/settings/gateway/rollback", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    const { getTenant } = await import("../tenant");
    store.saveSettings({ openaiApiKey: "", previousOpenaiApiKey: "" }, await getTenant({}));

    // First-time save needs no confirmation.
    const first = await json("POST", "/api/v1/settings", { openaiApiKey: KEY_A });
    expect(first.status).toBe(200);
    expect(first.body.hasPreviousOpenaiKey).toBe(false);
    expect(first.body.openaiKeyFingerprint).toMatch(/^key:[0-9a-f]{8}$/);
    const fpA = first.body.openaiKeyFingerprint as string;

    // Replacing existing key without confirmation fails 400.
    const noConfirm = await json("POST", "/api/v1/settings", { openaiApiKey: KEY_B });
    expect(noConfirm.status).toBe(400);
    expect(errorCode(noConfirm.body)).toBe("confirmation_required");

    // Replacing with confirmation succeeds and retains KEY_A as previous key (never raw key on wire).
    const replaced = await json("POST", "/api/v1/settings", { openaiApiKey: KEY_B, confirmKeyReplace: true });
    expect(replaced.status).toBe(200);
    expect(replaced.body.hasPreviousOpenaiKey).toBe(true);
    expect(replaced.body.previousOpenaiKeyFingerprint).toBe(fpA);
    expect(typeof replaced.body.previousOpenaiKeyReplacedAt).toBe("number");
    expect(JSON.stringify(replaced.body)).not.toContain(KEY_A);
    expect(JSON.stringify(replaced.body)).not.toContain(KEY_B);
    const fpB = replaced.body.openaiKeyFingerprint as string;
    expect(fpB).not.toBe(fpA);

    // If gateway rejects the previous key during rollback, returns 422 and keeps KEY_B intact.
    stubFetch(401);
    const badRollback = await json("POST", "/api/v1/settings/gateway/rollback", {});
    expect(badRollback.status).toBe(422);
    expect(errorCode(badRollback.body)).toBe("gateway_key_invalid");
    expect((await json("GET", "/api/v1/settings")).body.openaiKeyFingerprint).toBe(fpB);

    // When gateway accepts KEY_A, rollback swaps back, refreshes gate, and emits gateway.key_rollback audit event.
    stubFetch(200);
    const restored = await json("POST", "/api/v1/settings/gateway/rollback", {});
    expect(restored.status).toBe(200);
    expect(restored.body.openaiKeyFingerprint).toBe(fpA);
    expect(restored.body.previousOpenaiKeyFingerprint).toBe(fpB);
    expect(gatewayOf(restored.body).status).toBe("ok");

    const { sql } = await import("@agentforge/db");
    const rbAudit = sql
      .prepare("SELECT outcome FROM audit_events WHERE event = 'gateway.key_rollback' ORDER BY seq DESC LIMIT 1")
      .get() as { outcome: string } | undefined;
    expect(rbAudit).toEqual({ outcome: "ok" });

    // Clearing the key via scope:"key" retains the cleared key for 7-day rollback too.
    expect((await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true })).status).toBe(200);
    const afterClear = await json("GET", "/api/v1/settings");
    expect(afterClear.body.hasOpenai).toBe(false);
    expect(afterClear.body.hasPreviousOpenaiKey).toBe(true);
    expect(afterClear.body.previousOpenaiKeyFingerprint).toBe(fpA);

    // Rollback after clear restores KEY_A!
    const restoredAfterClear = await json("POST", "/api/v1/settings/gateway/rollback", {});
    expect(restoredAfterClear.status).toBe(200);
    expect(restoredAfterClear.body.hasOpenai).toBe(true);
    expect(restoredAfterClear.body.openaiKeyFingerprint).toBe(fpA);

    // Clean up.
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("enforces fresh auth on POST /api/v1/settings/gateway/rollback (PreviewGate 5m & hosted 15m) and scope:'tenant' erase", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    const { getTenant } = await import("../tenant");
    const { TENANT_ERASE_CONFIRM_WORD } = await import("@agentforge/core");
    const { handleGatewayRollback, handleResetApp } = await import("./settings");
    const localTenant = await getTenant({});
    store.saveSettings({ openaiApiKey: "", previousOpenaiApiKey: "" }, localTenant);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY_A });
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY_B, confirmKeyReplace: true });

    // PreviewGate mounted: null or >5m previewReauthAt is refused with 403 reauth_required.
    const noPreviewReauth = await handleGatewayRollback(
      request("POST", "/api/v1/settings/gateway/rollback", {
        body: {},
        previewReauthAt: null,
      } as Partial<HostRequest>),
      { isServerMode: () => false },
    );
    expect(noPreviewReauth.type === "json" && noPreviewReauth.status).toBe(403);
    expect(noPreviewReauth.type === "json" && errorCode(noPreviewReauth.body)).toBe("reauth_required");

    const stalePreviewReauth = await handleGatewayRollback(
      request("POST", "/api/v1/settings/gateway/rollback", {
        body: {},
        previewReauthAt: Date.now() - 6 * 60_000,
      } as Partial<HostRequest>),
      { isServerMode: () => false },
    );
    expect(stalePreviewReauth.type === "json" && stalePreviewReauth.status).toBe(403);
    expect(stalePreviewReauth.type === "json" && errorCode(stalePreviewReauth.body)).toBe("reauth_required");

    // Fresh PreviewGate previewReauthAt (within 5m) succeeds.
    const freshPreviewReauth = await handleGatewayRollback(
      request("POST", "/api/v1/settings/gateway/rollback", {
        body: {},
        previewReauthAt: Date.now() - 30_000,
      } as Partial<HostRequest>),
      { isServerMode: () => false },
    );
    expect(freshPreviewReauth.type === "json" && freshPreviewReauth.status).toBe(200);

    // A newly issued hosted session cannot stand in for proof on either mutation.
    const now = Date.now();
    const staleSession = {
      id: "sess_stale_reauth",
      tenantId: localTenant.tenantId,
      orgId: localTenant.organizationId,
      userId: localTenant.userId,
      createdAt: now,
      verifiedAt: now,
    };
    const staleHostedRollback = await handleGatewayRollback(
      request("POST", "/api/v1/settings/gateway/rollback", {
        body: {},
        session: staleSession,
      }),
      { isServerMode: () => true },
    );
    expect(staleHostedRollback.type === "json" && staleHostedRollback.status).toBe(403);
    expect(staleHostedRollback.type === "json" && errorCode(staleHostedRollback.body)).toBe("reauth_required");

    const staleTenantErase = await handleResetApp(
      request("POST", "/api/v1/settings/reset", {
        body: { scope: "tenant", confirm: TENANT_ERASE_CONFIRM_WORD },
        session: staleSession,
      }),
      { isServerMode: () => true },
    );
    expect(staleTenantErase.type === "json" && staleTenantErase.status).toBe(403);
    expect(staleTenantErase.type === "json" && errorCode(staleTenantErase.body)).toBe("reauth_required");

    const verifyStepUp = vi.fn(async () => false);
    const hosted = { isServerMode: () => true, verifyStepUp };
    const declinedRollback = await handleGatewayRollback(
      request("POST", "/api/v1/settings/gateway/rollback", {
        body: { totp: "123456" },
        session: staleSession,
      }),
      hosted,
    );
    expect(declinedRollback.type === "json" && errorCode(declinedRollback.body)).toBe("reauth_required");
    expect(verifyStepUp).toHaveBeenLastCalledWith(expect.anything(), "gateway_key_change", { totp: "123456" });
    const declinedErase = await handleResetApp(
      request("POST", "/api/v1/settings/reset", {
        body: { scope: "tenant", confirm: TENANT_ERASE_CONFIRM_WORD, totp: "234567" },
        session: staleSession,
      }),
      hosted,
    );
    expect(declinedErase.type === "json" && errorCode(declinedErase.body)).toBe("reauth_required");
    expect(verifyStepUp).toHaveBeenLastCalledWith(expect.anything(), "data_reset", { totp: "234567" });

    // Clean up retained key.
    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  // Owner decision (2026-12-08): the first key is onboarding, not a credential swap.
  it("sets the first key in code mode without a proof, and still demands one to replace it", async () => {
    stubFetch(200);
    const { handlePostSettings } = await import("./settings");
    const verifyStepUp = vi.fn<typeof import("../auth/step-up").verifyActionStepUp>(async (_request, action, proof) =>
      action === "gateway_key_change" && "emailCode" in proof && proof.emailCode === "318204");
    const deps = { isServerMode: () => true, verifyStepUp };
    const save = (body: object) => handlePostSettings(request("POST", "/api/v1/settings", { body }), deps);
    expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(false);
    expect(await save({ openaiApiKey: KEY_A })).toMatchObject({ status: 200, body: { hasOpenai: true } });
    expect(verifyStepUp).not.toHaveBeenCalled();
    expect(await save({ openaiApiKey: KEY_B, confirmKeyReplace: true })).toMatchObject({
      status: 403, body: { error: { code: "reauth_required" } },
    });
    expect(await save({ openaiApiKey: KEY_B, confirmKeyReplace: true, emailCode: "318205" })).toMatchObject({ status: 403 });
    expect(await save({ openaiApiKey: KEY_B, confirmKeyReplace: true, emailCode: "318204" })).toMatchObject({ status: 200 });
    expect(verifyStepUp).toHaveBeenLastCalledWith(expect.anything(), "gateway_key_change", { emailCode: "318204" });
  });

  // Owner ruling (2026-12-10 09:31 WIB): clearing the gateway key is the confirm click only, no step-up.
  it("clears the gateway key without a step-up proof, hosted or local, but still wants the confirm", async () => {
    stubFetch(200);
    const { handlePostSettings, handleResetApp } = await import("./settings");
    const verifyStepUp = vi.fn(async () => false);
    for (const serverMode of [true, false]) {
      const deps = { isServerMode: () => serverMode, verifyStepUp };
      const first = await handlePostSettings(request("POST", "/api/v1/settings", { body: { openaiApiKey: KEY_A } }), deps);
      expect(first, `serverMode=${serverMode}`).toMatchObject({ status: 200, body: { hasOpenai: true } });

      const unconfirmed = await handleResetApp(request("POST", "/api/v1/settings/reset", { body: { scope: "key" } }), deps);
      expect(unconfirmed.type === "json" && unconfirmed.status).toBe(400);
      expect(unconfirmed.type === "json" && errorCode(unconfirmed.body)).toBe("confirmation_required");
      expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(true);

      const cleared = await handleResetApp(
        request("POST", "/api/v1/settings/reset", { body: { scope: "key", confirmKeyReplace: true } }),
        deps,
      );
      expect(cleared.type === "json" && cleared.status, `serverMode=${serverMode}`).toBe(200);
      expect((await json("GET", "/api/v1/settings")).body.hasOpenai).toBe(false);
    }
    expect(verifyStepUp).not.toHaveBeenCalled();
  });

  it("refuses a first key that turns into a replacement while the gateway probe runs", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const { handlePostSettings } = await import("./settings");
    const deps = { isServerMode: () => true, verifyStepUp: async () => true };
    const KEY_RACED = "sk-raced-key-ddddddddddddddddddd";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      // Another request lands its key while this one is still probing.
      if (!store.loadSettings().openaiApiKey) store.saveSettings({ openaiApiKey: KEY_RACED });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const result = await handlePostSettings(
      request("POST", "/api/v1/settings", { body: { openaiApiKey: KEY_A } }),
      deps,
    );
    expect(result.type === "json" && result.status).toBe(403);
    expect(result.type === "json" && errorCode(result.body)).toBe("reauth_required");
    expect(store.loadSettings().openaiApiKey).toBe(KEY_RACED);
  });

  it("enforces PreviewGate 5-minute previewReauthAt when mounted and skips when absent (SEC-02)", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    stubFetch(200);
    await json("POST", "/api/v1/settings", { openaiApiKey: KEY_A });

    const { handlePostSettings } = await import("./settings");
    // previewReauthAt: null (mounted PreviewGate, not yet reauthed) -> 403 reauth_required.
    const noReauth = await handlePostSettings(
      request("POST", "/api/v1/settings", {
        body: { openaiApiKey: KEY_B, confirmKeyReplace: true },
        previewReauthAt: null,
      } as Partial<HostRequest>),
      { isServerMode: () => false },
    );
    expect(noReauth.type === "json" && noReauth.status).toBe(403);
    expect(noReauth.type === "json" && errorCode(noReauth.body)).toBe("reauth_required");

    // previewReauthAt older than 5 minutes -> 403 reauth_required.
    const staleReauth = await handlePostSettings(
      request("POST", "/api/v1/settings", {
        body: { openaiApiKey: KEY_B, confirmKeyReplace: true },
        previewReauthAt: Date.now() - 6 * 60_000,
      } as Partial<HostRequest>),
      { isServerMode: () => false },
    );
    expect(staleReauth.type === "json" && staleReauth.status).toBe(403);

    // Fresh previewReauthAt within 5 minutes -> 200.
    const freshReauth = await handlePostSettings(
      request("POST", "/api/v1/settings", {
        body: { openaiApiKey: KEY_B, confirmKeyReplace: true },
        previewReauthAt: Date.now() - 30_000,
      } as Partial<HostRequest>),
      { isServerMode: () => false },
    );
    expect(freshReauth.type === "json" && freshReauth.status).toBe(200);

    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("enforces strict editTurnCapUsd [0.5, 50] with no clamping (D8) and strict disabledTools registry validation (SEC-03)", async () => {
    // Out-of-range editTurnCapUsd -> 400 invalid_request (NO silent clamping).
    for (const badCap of [0, 0.49, 50.01, 999, -5, "5", null]) {
      const res = await json("PUT", "/api/v1/settings/policy", { editTurnCapUsd: badCap });
      expect(res.status, String(badCap)).toBe(400);
      expect(errorCode(res.body)).toBe("invalid_request");
    }
    const goodCap = await json("PUT", "/api/v1/settings/policy", { editTurnCapUsd: 12.5 });
    expect(goodCap.status).toBe(200);
    expect(goodCap.body.editTurnCapUsd).toBe(12.5);

    // Unknown tool ID -> 400 invalid_request.
    const badTools = await json("PUT", "/api/v1/settings/policy", { disabledTools: ["nonexistent_tool_xyz"] });
    expect(badTools.status).toBe(400);
    expect(errorCode(badTools.body)).toBe("invalid_request");

    // In hosted mode without AGENTFORGE_CODE_RUNS=on, `run_code` stays locked in disabledTools.
    const { handlePutSettingsPolicy } = await import("./settings");
    const prevCodeRuns = process.env.AGENTFORGE_CODE_RUNS;
    delete process.env.AGENTFORGE_CODE_RUNS;
    try {
      const hostedPolicy = await handlePutSettingsPolicy(
        request("PUT", "/api/v1/settings/policy", { body: { disabledTools: [] } }),
        { isServerMode: () => true },
      );
      expect(hostedPolicy.type === "json" && hostedPolicy.status).toBe(200);
      expect(
        hostedPolicy.type === "json" && (hostedPolicy.body as { disabledTools: string[] }).disabledTools,
      ).toContain("run_code");
    } finally {
      if (prevCodeRuns === undefined) delete process.env.AGENTFORGE_CODE_RUNS;
      else process.env.AGENTFORGE_CODE_RUNS = prevCodeRuns;
    }
  });

  it("trims unused provider fingerprints and internal inventory from GET /api/v1/settings (SEC-07/SEC-13)", async () => {
    const res = await json("GET", "/api/v1/settings");
    expect(res.status).toBe(200);
    for (const omitted of [
      "workspaceId",
      "toolRoutes",
      "toolCatalog",
      "googleKeyFingerprint",
      "anthropicKeyFingerprint",
      "volcengineKeyFingerprint",
      "telegramBotFingerprint",
    ]) {
      expect(res.body, omitted).not.toHaveProperty(omitted);
    }
  });

  it("awaits a coalesced bounded refresh on GET /api/v1/settings when cached gate is closed & unreachable (D2)", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const { saveGateState } = await import("../gateway-gate");
    const { getTenant } = await import("../tenant");
    const { wireKeyFingerprint } = await import("../settings-store");
    const tenant = await getTenant({});
    store.saveSettings({ openaiApiKey: KEY_A }, tenant);
    saveGateState(tenant.tenantId, {
      version: 1,
      fingerprint: wireKeyFingerprint(KEY_A, tenant.organizationId),
      status: "unreachable",
      checkedAt: new Date().toISOString(),
      lastOkAt: null,
      message: "network error",
    });

    // Gateway has now recovered: GET /api/v1/settings refreshes synchronously within budget and returns ok!
    stubFetch(200);
    const res = await json("GET", "/api/v1/settings");
    expect(res.status).toBe(200);
    expect(gatewayOf(res.body)).toMatchObject({ status: "ok", allowed: true });

    await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
  });

  it("supports save, read, replace, and rollback on an isolated preview desk bound to an assigned endpoint (!serverMode)", async () => {
    delete process.env.AGENTFORGE_RUNTIME;
    const { withAssignedGatewayEndpoint } = await import("../gateway-endpoint-scope");
    const PUSAT = "https://www.pusattokenai.com/v1";
    const probes: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        probes.push({ url, auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    await withAssignedGatewayEndpoint(PUSAT, async () => {
      // First save probes Pusat Token and opens the gate (reusing the pre-save probe).
      const savedA = await json("POST", "/api/v1/settings", { openaiApiKey: KEY_A });
      expect(savedA.status).toBe(200);
      expect(gatewayOf(savedA.body)).toMatchObject({ status: "ok", allowed: true, endpoint: PUSAT });
      expect(savedA.body.runtime).toBe("ai");
      expect(probes.some((p) => p.url === `${PUSAT}/models` && p.auth === `Bearer ${KEY_A}`)).toBe(true);

      // Subsequent GET /api/v1/settings reads status=ok, allowed=true on the assigned endpoint.
      const read = await json("GET", "/api/v1/settings");
      expect(read.status).toBe(200);
      expect(gatewayOf(read.body)).toMatchObject({ status: "ok", allowed: true, endpoint: PUSAT });

      // Replace KEY_A -> KEY_B probes Pusat Token with KEY_B.
      probes.length = 0;
      const savedB = await json("POST", "/api/v1/settings", { openaiApiKey: KEY_B, confirmKeyReplace: true });
      expect(savedB.status).toBe(200);
      expect(gatewayOf(savedB.body)).toMatchObject({ status: "ok", allowed: true, endpoint: PUSAT });
      expect(probes.some((p) => p.url === `${PUSAT}/models` && p.auth === `Bearer ${KEY_B}`)).toBe(true);

      // Rollback KEY_B -> KEY_A probes Pusat Token with KEY_A and re-opens the gate cleanly.
      probes.length = 0;
      const rolled = await json("POST", "/api/v1/settings/gateway/rollback", {});
      expect(rolled.status).toBe(200);
      expect(gatewayOf(rolled.body)).toMatchObject({ status: "ok", allowed: true, endpoint: PUSAT });
      expect(probes.some((p) => p.url === `${PUSAT}/models` && p.auth === `Bearer ${KEY_A}`)).toBe(true);

      await json("POST", "/api/v1/settings/reset", { scope: "key", confirmKeyReplace: true });
    });
  });
});

describe("GET /api/v1/settings gateway branding", () => {
  it("returns the mapped name and base URL for an assigned endpoint, and the defaults without one", async () => {
    const endpoint = "https://assigned-gateway.example/v1/";
    const previousMap = process.env.AGENTFORGE_GATEWAY_NAMES;
    process.env.AGENTFORGE_GATEWAY_NAMES = JSON.stringify({
      "https://ASSIGNED-GATEWAY.example/v1/": "Assigned Gateway",
    });
    const scope = await import("../gateway-endpoint-scope");
    try {
      const assigned = await scope.withAssignedGatewayEndpoint(endpoint, () => json("GET", "/api/v1/settings"));
      expect(assigned.status).toBe(200);
      expect(assigned.body.gatewayName).toBe("Assigned Gateway");
      expect(assigned.body.gatewayBaseUrl).toBe("https://assigned-gateway.example/v1");

      const unassigned = await scope.withAssignedGatewayEndpoint(null, () => json("GET", "/api/v1/settings"));
      expect(unassigned.status).toBe(200);
      expect(unassigned.body.gatewayName).toBe("Toko Token");
      expect(unassigned.body.gatewayBaseUrl).toBe("https://api.tokotokenai.com/v1");
    } finally {
      if (previousMap === undefined) {
        delete process.env.AGENTFORGE_GATEWAY_NAMES;
      } else {
        process.env.AGENTFORGE_GATEWAY_NAMES = previousMap;
      }
    }
  });
});
