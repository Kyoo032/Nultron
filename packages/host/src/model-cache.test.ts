import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatModel } from "@agentforge/core";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-model-cache-unit-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
delete process.env.AGENTFORGE_MODELS_CACHE_PATH;
delete process.env.AGENTFORGE_SERVER;

const { classifyProbedModelKind, probeSummary, saveModelCache } = await import("./model-cache");
const { listImageModels, listProbedVideoModels, listSelectableModels, resetCatalogMemo } = await import(
  "./selectable-models"
);

function model(id: string, provider: ChatModel["provider"] = "openai"): ChatModel {
  return { id, label: id, provider, inputModalities: ["text"] };
}

describe("probeSummary and classifyProbedModelKind (PRD-1)", () => {
  beforeEach(() => {
    resetCatalogMemo();
  });

  afterEach(() => {
    rmSync(join(dataDir, "models-cache.json"), { force: true });
    resetCatalogMemo();
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("classifies endpointHints-promoted image and video models consistently with selectable-models", () => {
    const cache = saveModelCache({
      detectedDialect: "openai",
      openai: [
        model("gpt-5.6-sol"),
        model("deepseek-v4-flash"),
        model("lumen-art-3"),
        model("motion-gen-2"),
        model("gpt-image-2"),
        model("seedance-2.0-fast"),
      ],
      endpointHints: {
        "lumen-art-3": ["image-generation"],
        "motion-gen-2": ["openai-video"],
      },
    });

    expect(classifyProbedModelKind("lumen-art-3", cache.endpointHints)).toBe("image");
    expect(classifyProbedModelKind("motion-gen-2", cache.endpointHints)).toBe("video");
    expect(classifyProbedModelKind("gpt-5.6-sol", cache.endpointHints)).toBe("chat");

    const summary = probeSummary(cache);
    expect(summary.totalCount).toBe(6);
    expect(summary.chatCount).toBe(2);
    expect(summary.imageCount).toBe(2);
    expect(summary.videoCount).toBe(2);

    // Offered counts match probed counts with zero phantom static backfill.
    expect(listSelectableModels().length).toBe(summary.chatCount);
    expect(listImageModels().length).toBe(summary.imageCount);
    expect(listProbedVideoModels().length).toBe(summary.videoCount);
  });

  it("deduplicates model ids listed across multiple providers", () => {
    const summary = probeSummary({
      openai: [model("claude-sonnet-5", "openai"), model("gpt-5.6-sol", "openai")],
      anthropic: [model("claude-sonnet-5", "anthropic")],
    });
    expect(summary.totalCount).toBe(2);
    expect(summary.chatCount).toBe(2);
  });
});
