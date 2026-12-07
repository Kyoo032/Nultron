import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import type { HostRequest, HostResult } from "../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-team-handler-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_SECRETS_KEY = "d".repeat(64);
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

type Dispatch = (request: HostRequest) => Promise<HostResult>;
let dispatch: Dispatch;

async function json(method: string, path: string, body?: unknown) {
  const result = await dispatch({ method, path, query: {}, params: {}, headers: {}, body });
  if (result.type !== "json") {
    throw new Error(`expected json, got ${result.type}`);
  }
  return { status: result.status, body: (result.body ?? {}) as Record<string, unknown> };
}

beforeAll(async () => {
  ({ dispatch } = await import("../router"));
}, ROUTER_IMPORT_BUDGET_MS);

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("POST /api/v1/team/hire strict validation and serialized transactions", () => {
  it("rejects unknown or misspelled mode ids with 400 invalid_request naming them", async () => {
    const res = await json("POST", "/api/v1/team/hire", {
      modes: ["images", "video", "presentation"],
    });
    expect(res.status).toBe(400);
    const err = res.body.error as { code?: string; message?: string };
    expect(err.code).toBe("invalid_request");
    expect(err.message).toContain("video");
    expect(err.message).toContain("presentation");

    // Desk modes must remain untouched (still fresh desk ["chat"]).
    const ws = await json("GET", "/api/v1/workspaces");
    const workspaces = ws.body.workspaces as Array<{ productModes: string[] }>;
    expect(workspaces[0]?.productModes).toEqual(["chat"]);
  });

  it("rejects non-array or non-string mode inputs with 400 invalid_request", async () => {
    const nonArray = await json("POST", "/api/v1/team/hire", { modes: "images" });
    expect(nonArray.status).toBe(400);
    expect((nonArray.body.error as { code?: string }).code).toBe("invalid_request");

    const nonString = await json("POST", "/api/v1/team/hire", { modes: ["images", 123] });
    expect(nonString.status).toBe(400);
    expect((nonString.body.error as { code?: string }).code).toBe("invalid_request");
  });

  it("allows empty modes array as a no-op for bots-only hires", async () => {
    const res = await json("POST", "/api/v1/team/hire", { modes: [], bots: [] });
    expect(res.status).toBe(200);
  });

  it("creates every asked agent across concurrent hires without lost updates", async () => {
    const [a, b, c] = await Promise.all([
      json("POST", "/api/v1/team/hire", { modes: ["images"] }),
      json("POST", "/api/v1/team/hire", { modes: ["videos"] }),
      json("POST", "/api/v1/team/hire", { modes: ["research", "market"] }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(c.status).toBe(200);

    const roster = await json("GET", "/api/v1/team");
    expect(roster.body.modes).toEqual(expect.arrayContaining(["research", "market", "images", "videos"]));
    const ws = await json("GET", "/api/v1/workspaces");
    const workspaces = ws.body.workspaces as Array<{ productModes: string[] }>;
    expect(workspaces[0]?.productModes).toEqual(["chat", "research", "market", "images", "videos"]);
  });
});
