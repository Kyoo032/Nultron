import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_TENANT_ID, type ChatModel, type TenantContext } from "@agentforge/core";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-availability-payload-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.AGENTFORGE_MODELS_CACHE_PATH;
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

const { clearTenantModelAllowlist, recordTenantModelAllowlist } = await import("./model-allowance");
const { modelAvailabilityBody } = await import("./model-availability-payload");
const { resetAvailabilityMemo } = await import("./model-availability");
const { probeSummary, saveModelCache } = await import("./model-cache");
const { listImageModels, listProbedVideoModels, listSelectableModels, resetCatalogMemo } = await import(
  "./selectable-models"
);

const tenant: TenantContext = {
  tenantId: LOCAL_TENANT_ID,
  organizationId: "org-prd1",
  workspaceId: "ws-prd1",
  userId: "user-prd1",
  role: "owner",
};

function model(id: string): ChatModel {
  return { id, label: id, provider: "openai", inputModalities: ["text"] };
}

describe("modelAvailabilityBody (PRD-1 canonical counts & F8d allowlist)", () => {
  beforeEach(() => {
    clearTenantModelAllowlist(tenant.tenantId, { persisted: false });
    rmSync(join(dataDir, "models-cache.json"), { force: true });
    resetCatalogMemo();
    resetAvailabilityMemo();
  });

  afterEach(() => {
    clearTenantModelAllowlist(tenant.tenantId, { persisted: false });
    rmSync(join(dataDir, "models-cache.json"), { force: true });
    resetCatalogMemo();
    resetAvailabilityMemo();
  });

  afterAll(async () => {
    const { sql } = await import("@agentforge/db");
    sql.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("matches probed chat count exactly without inflating via static unprobed provider seeds", () => {
    const probedChat = Array.from({ length: 131 }, (_, i) => model(`gw-chat-${String(i).padStart(3, "0")}`));
    const cache = saveModelCache({
      detectedDialect: "openai",
      openai: [
        ...probedChat,
        model("gpt-image-2"),
        model("lumen-art-3"),
        model("seedance-2.0-fast"),
      ],
      endpointHints: {
        "lumen-art-3": ["image-generation"],
      },
    });
    resetCatalogMemo();

    const probe = probeSummary(cache);
    const availability = modelAvailabilityBody(tenant);

    expect(probe.chatCount).toBe(131);
    expect(probe.imageCount).toBe(2);
    expect(probe.videoCount).toBe(1);

    expect(availability.kinds.chat).toEqual({ offered: 131 });
    expect(availability.kinds.image).toEqual({ offered: 2 });
    expect(availability.kinds.video).toEqual({ offered: 1 });

    // Invariant: offered <= probed across every probed kind.
    expect(availability.kinds.chat?.offered).toBeLessThanOrEqual(probe.chatCount);
    expect(availability.kinds.image?.offered).toBeLessThanOrEqual(probe.imageCount);
    expect(availability.kinds.video?.offered).toBeLessThanOrEqual(probe.videoCount);
    expect(listSelectableModels(tenant).length).toBe(131);
    expect(listImageModels(tenant).length).toBe(2);
    expect(listProbedVideoModels(undefined, tenant).length).toBe(1);
  });

  it("reflects F8d tenant modelAllowlist in kinds.chat.offered", () => {
    saveModelCache({
      detectedDialect: "openai",
      openai: [model("gpt-5.6-sol"), model("deepseek-v4-flash"), model("claude-sonnet-5-5"), model("kimi-k3")],
    });
    resetCatalogMemo();

    expect(modelAvailabilityBody(tenant).kinds.chat).toEqual({ offered: 4 });

    recordTenantModelAllowlist(tenant.tenantId, ["gpt-5.6-sol", "deepseek-v4-flash"]);
    expect(modelAvailabilityBody(tenant).kinds.chat).toEqual({ offered: 2 });
  });
});
