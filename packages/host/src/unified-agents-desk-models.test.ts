import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TenantContext } from "@agentforge/core";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-unified-agents-desk-models-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "a".repeat(64);
delete process.env.AGENTFORGE_SERVER;
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

// A model only a live gateway probe discovered: on the desk's selectable list, absent from the built-in catalog.
const GATEWAY_ONLY = "gateway-probe/discovered-only-model";

vi.mock("./selectable-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./selectable-models")>();
  return {
    ...actual,
    listSelectableModels: (...args: Parameters<typeof actual.listSelectableModels>) => [
      ...actual.listSelectableModels(...args),
      { id: GATEWAY_ONLY, label: "Discovered", provider: "openai", inputModalities: ["text", "image", "video"] },
    ],
  };
});

vi.mock("./tier-resolve", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tier-resolve")>();
  return { ...actual, chooseTierRun: () => ({ model: GATEWAY_ONLY }) };
});

let tenant: TenantContext;
let sql: typeof import("@agentforge/db").sql;

beforeAll(async () => {
  const { getTenant } = await import("./tenant");
  tenant = await getTenant();
  ({ sql } = await import("@agentforge/db"));
});

afterAll(() => {
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("unified agents on a gateway-discovered model", () => {
  it("validates edits and resets against the desk catalog, not only the built-in one", async () => {
    const { getChatModel } = await import("@agentforge/core");
    expect(getChatModel(GATEWAY_ONLY)).toBeUndefined();

    const service = await import("./unified-agents");
    const created = await service.createUnifiedAgent(tenant, { templateId: "research", tier: "daily" });

    const renamed = await service.patchUnifiedAgent(tenant, created.id, { name: "Renamed", tier: "daily" });
    expect(renamed.name).toBe("Renamed");
    const prompted = await service.patchUnifiedAgent(tenant, created.id, { prompt: "Answer briefly." });
    expect(prompted.prompt).toBe("Answer briefly.");
    const reset = await service.patchUnifiedAgent(tenant, created.id, { resetToTemplate: true });
    expect(reset.edited).toBe(false);
  });
});
