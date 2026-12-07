import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_MODEL, type TenantContext } from "@agentforge/core";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-unified-agents-empty-catalog-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "a".repeat(64);
delete process.env.AGENTFORGE_SERVER;
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

// A desk whose probe reported no chat models at all, and no allowlist: the built-in default is all there is.
vi.mock("./selectable-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./selectable-models")>();
  return { ...actual, listSelectableModels: () => [] };
});
vi.mock("./model-allowlist-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-allowlist-store")>();
  return { ...actual, tenantAllowedModelIds: () => null };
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

describe("unified agents with no selectable chat models", () => {
  it("creates, renames and resets on the built-in fallback instead of failing with unknown_model", async () => {
    const service = await import("./unified-agents");
    const created = await service.createUnifiedAgent(tenant, { templateId: "research" });
    const renamed = await service.patchUnifiedAgent(tenant, created.id, { name: "Still editable", tier: "daily" });
    expect(renamed.name).toBe("Still editable");
    const reset = await service.patchUnifiedAgent(tenant, created.id, { resetToTemplate: true });
    expect(reset.edited).toBe(false);
    const row = sql
      .prepare(
        `SELECT v.model AS model FROM agents a JOIN agent_versions v ON v.id = a.current_version_id WHERE a.id = ?`,
      )
      .get(created.id) as { model: string };
    expect(row.model).toBe(DEFAULT_CHAT_MODEL);
  });
});
