import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_MODES } from "@agentforge/core/artifacts";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import type { HostRequest, HostResult } from "../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-knowledge-handlers-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "a".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.OPENAI_API_KEY;
delete process.env.AGENTFORGE_SERVER;

const fetchCalls = vi.hoisted(() => [] as string[]);
const fetchBehavior = vi.hoisted(() => ({
  handler: async (url: string): Promise<Response> =>
    new Response(`<html><head><title>Doc</title></head><body><p>Body for ${url}</p></body></html>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: async (hostname: string) => {
      if (hostname === "169.254.169.254.nip.io") {
        return [{ address: "169.254.169.254", family: 4 }];
      }
      if (hostname.endsWith(".example")) {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      return [{ address: "127.0.0.1", family: 4 }];
    },
  };
});

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (url: unknown) => {
      const target = String(url);
      fetchCalls.push(target);
      return await fetchBehavior.handler(target);
    },
  };
});

import { PASTED_SOURCE_TYPES, WORK_SOURCE_TYPES } from "../knowledge";
import { resetKnowledgeUrlRateLimitForTests, workTypeForArtifact } from "./knowledge";

let dispatch: (request: HostRequest) => Promise<HostResult>;

async function call(method: string, path: string, body?: unknown) {
  const result = await dispatch({ method, path, query: {}, params: {}, headers: {}, body });
  if (result.type !== "json") {
    throw new Error(`expected json, got ${result.type}`);
  }
  return { status: result.status, headers: result.headers ?? {}, body: (result.body ?? {}) as Record<string, unknown> };
}

beforeAll(async () => {
  ({ dispatch } = await import("../router"));
}, ROUTER_IMPORT_BUDGET_MS);

beforeEach(() => {
  fetchCalls.length = 0;
  resetKnowledgeUrlRateLimitForTests();
  fetchBehavior.handler = async (url: string) =>
    new Response(`<html><head><title>Public Article</title></head><body><p>Content from ${url}</p></body></html>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/**
 * "Send to Knowledge Base" for a saved artifact. The label the studio sends is shared between desks
 * (Market and Finance both send `Brief`), so the artifact's own mode decides the work type and the
 * label map is only the fallback.
 */
describe("workTypeForArtifact", () => {
  it("derives the work type from the artifact mode, not the shared label", () => {
    expect(workTypeForArtifact("market", "Brief")).toBe("Market");
    expect(workTypeForArtifact("finance", "Brief")).toBe("Finance");
    expect(workTypeForArtifact("research", "Dossier")).toBe("Research");
    expect(workTypeForArtifact("data", "Analysis")).toBe("Data");
    expect(workTypeForArtifact("legal", "Memo")).toBe("Legal");
    expect(workTypeForArtifact("presentations", "Paste")).toBe("Presentation");
    expect(workTypeForArtifact("documents", "Paste")).toBe("Documents");
  });

  it("falls back to the label map when the mode is not one of the analyst desks", () => {
    expect(workTypeForArtifact("unknown-mode", "Dossier")).toBe("Research");
    expect(workTypeForArtifact("unknown-mode", "Analysis")).toBe("Data");
    expect(workTypeForArtifact("unknown-mode", "Brief")).toBe("Finance");
    expect(workTypeForArtifact("unknown-mode", "Memo")).toBe("Legal");
    expect(workTypeForArtifact("unknown-mode", "Playbook")).toBe("Legal");
    expect(workTypeForArtifact("unknown-mode", "Paste")).toBe("Documents");
  });

  it("answers with a real work source type for every artifact mode and every label", () => {
    for (const mode of ARTIFACT_MODES) {
      for (const label of PASTED_SOURCE_TYPES) {
        expect(WORK_SOURCE_TYPES).toContain(workTypeForArtifact(mode, label));
      }
    }
  });

  it("never files a market briefing as Finance, whatever label the studio sends", () => {
    for (const label of PASTED_SOURCE_TYPES) {
      expect(workTypeForArtifact("market", label)).toBe("Market");
    }
  });
});

describe("SEC-12 POST /api/v1/knowledge/sources/url SSRF, error genericization, and rate limits", () => {
  it("blocks http://, [::1], metadata IP, and nip.io DNS-to-metadata before any outbound request", async () => {
    const blockedUrls = [
      "http://public.example/article",
      "https://[::1]/secret",
      "https://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254.nip.io/latest/meta-data/",
    ];
    for (const url of blockedUrls) {
      const res = await call("POST", "/api/v1/knowledge/sources/url", { url });
      expect(res.status, url).toBe(400);
      expect(fetchCalls, url).toEqual([]);
    }
  });

  it("blocks a redirect to cloud metadata on the redirect hop", async () => {
    fetchBehavior.handler = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest/meta-data/" },
      });
    const res = await call("POST", "/api/v1/knowledge/sources/url", { url: "https://redirect.example/go" });
    expect(res.status).toBe(400);
    expect(fetchCalls).toEqual(["https://redirect.example/go"]);
  });

  it("returns generic error text on upstream non-2xx without leaking status codes or body", async () => {
    fetchBehavior.handler = async () => new Response("internal nginx 502 secret upstream banner", { status: 502 });
    const res = await call("POST", "/api/v1/knowledge/sources/url", { url: "https://broken.example/page" });
    expect(res.status).toBe(400);
    const err = res.body.error as { message?: string };
    expect(err.message).toBe("Could not fetch this URL");
    expect(JSON.stringify(res.body)).not.toContain("nginx");
    expect(JSON.stringify(res.body)).not.toContain("502");
  });

  it("enforces per-user burst/rate limit (10 rpm, burst 5 -> 429 rate_limited + Retry-After)", async () => {
    for (let i = 0; i < 5; i += 1) {
      const ok = await call("POST", "/api/v1/knowledge/sources/url", { url: `https://public.example/doc-${i}` });
      expect(ok.status, `call ${i + 1}`).toBe(201);
    }
    const limited = await call("POST", "/api/v1/knowledge/sources/url", { url: "https://public.example/doc-6" });
    expect(limited.status).toBe(429);
    expect((limited.body.error as { code?: string }).code).toBe("rate_limited");
    expect(Number(limited.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
  });

  it("emits knowledge.delete audit rows when deleting a knowledge source or memory (SEC-10)", async () => {
    const added = await call("POST", "/api/v1/knowledge/sources/url", { url: "https://public.example/audited" });
    expect(added.status).toBe(201);
    const sourceId = added.body.id as string;
    expect(typeof sourceId).toBe("string");

    const del = await call("DELETE", `/api/v1/knowledge/sources/${sourceId}`);
    expect(del.status).toBe(200);

    const { sql } = await import("@agentforge/db");
    const row = sql
      .prepare(
        "SELECT event, target_kind, target_id, outcome FROM audit_events WHERE event = 'knowledge.delete' ORDER BY seq DESC LIMIT 1",
      )
      .get() as { event: string; target_kind: string; target_id: string; outcome: string } | undefined;
    expect(row).toEqual({
      event: "knowledge.delete",
      target_kind: "knowledge_source",
      target_id: sourceId,
      outcome: "ok",
    });
  });

  it("enforces SEC-05 generative route guard on knowledge generative endpoints", async () => {
    const { resetSpendGuardState } = await import("../spend-guard");
    resetSpendGuardState();
    process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT = "on";
    process.env.AGENTFORGE_GEN_TEXT_RPM = "1";
    process.env.AGENTFORGE_GEN_TEXT_BURST = "1";
    try {
      const first = await call("POST", "/api/v1/knowledge/sources", { name: "Note 1", text: "alpha content" });
      expect(first.status).toBe(201);
      const second = await call("POST", "/api/v1/knowledge/reindex");
      expect(second.status).toBe(429);
      expect((second.body.error as { code?: string }).code).toBe("rate_limited");
      expect(second.headers["RateLimit-Limit"]).toBe("1");
      expect(Number(second.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
    } finally {
      delete process.env.AGENTFORGE_GENERATIVE_RATE_LIMIT;
      delete process.env.AGENTFORGE_GEN_TEXT_RPM;
      delete process.env.AGENTFORGE_GEN_TEXT_BURST;
      resetSpendGuardState();
    }
  });
});
