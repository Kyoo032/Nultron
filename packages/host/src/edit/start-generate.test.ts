import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-edit-start-generate-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { estimateJobUsd, routeEditModel, snapVideoSeconds, type TenantContext } from "@agentforge/core";
import { createEditProject } from "./projects";
import { resolveEditGenerationParams, startGenerateJob } from "./start-generate";
import { handlePostEditGenerate } from "../handlers/edit";
import { resetSpendGuardState } from "../spend-guard";
import { getTenant } from "../tenant";
import type { HostRequest } from "../types";

let tenant: TenantContext;
let projectId: string;

beforeAll(async () => {
  tenant = await getTenant({});
  const created = await createEditProject(tenant, { name: "Pricing Parity Test" });
  projectId = created.id;
}, 60_000);

afterEach(() => {
  resetSpendGuardState();
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function generateRequest(body: Record<string, unknown>): HostRequest {
  return {
    method: "POST",
    path: `/api/v1/edit/projects/${projectId}/generate`,
    query: {},
    params: { projectId },
    headers: {},
    body,
  };
}

describe("Edit generate model & parameter pricing parity (#5 Item 8)", () => {
  it("preserves explicit picker model under cinematic tier so tier routing cannot override the priced model", async () => {
    const explicitModel = "grok-imagine-video";
    const cinematicRouted = routeEditModel({
      kind: "video",
      tier: "cinematic",
      liveModelIds: ["veo3.1-pro", "sora-2-pro", explicitModel],
      requireImageToVideo: false,
    });
    expect(cinematicRouted).not.toBe(explicitModel);

    const resolved = resolveEditGenerationParams(
      tenant,
      { width: 1920, height: 1080 },
      { kind: "generate_video", tier: "cinematic", model: explicitModel, seconds: 5, resolution: "720p" },
      false,
    );
    expect(resolved.model).toBe(explicitModel);

    // Calling startGenerateJob directly with explicit model + cinematic tier must execute explicitModel.
    const direct = await startGenerateJob(tenant, projectId, {
      kind: "generate_video",
      prompt: "Ocean wave at golden hour",
      tier: "cinematic",
      model: explicitModel,
      seconds: 5,
      resolution: "720p",
    });
    expect((direct.job as { model?: string }).model).toBe(explicitModel);
    expect(direct.estimateUsd).toBe(
      estimateJobUsd(explicitModel, {
        seconds: snapVideoSeconds(explicitModel, 5),
        count: 1,
        resolution: "720p",
      }),
    );

    // Via HTTP handler: explicit cheap model under cinematic tier executes that exact model (no tier swap).
    const res = await handlePostEditGenerate(
      generateRequest({
        kind: "video",
        prompt: "Ocean wave at golden hour",
        tier: "cinematic",
        model: explicitModel,
        seconds: 5,
        resolution: "720p",
      }),
    );
    expect(res.type).toBe("json");
    if (res.type === "json") {
      expect(res.status).toBe(201);
      const payload = res.body as { job: { model: string } };
      expect(payload.job.model).toBe(explicitModel);
    }
  });

  it("uses snapped seconds and settled resolution before >$1 confirmation gate and matches queued job", async () => {
    // veo_3_1 only renders 4/6/8 s: requesting 7s snaps to 6s and still exceeds the $1 confirmation threshold.
    const expensiveModel = "veo_3_1";
    const snapped = snapVideoSeconds(expensiveModel, 7);
    expect(snapped).toBe(6);

    const prevThreshold = process.env.AGENTFORGE_HIGH_COST_CONFIRM_USD;
    process.env.AGENTFORGE_HIGH_COST_CONFIRM_USD = "1";
    try {
      const unconfirmed = await handlePostEditGenerate(
        generateRequest({
          kind: "video",
          prompt: "Aerial drone shot over snowy mountains",
          tier: "draft",
          model: expensiveModel,
          seconds: 7,
          resolution: "1080p",
        }),
      );
      expect(unconfirmed.type).toBe("json");
      if (unconfirmed.type === "json") {
        expect(unconfirmed.status).toBe(409);
        expect(unconfirmed.body).toMatchObject({
          error: {
            code: "cost_confirmation_required",
            model: expensiveModel,
          },
        });
      }

      const confirmed = await handlePostEditGenerate(
        generateRequest({
          kind: "video",
          prompt: "Aerial drone shot over snowy mountains",
          tier: "draft",
          model: expensiveModel,
          seconds: 7,
          resolution: "1080p",
          confirmCost: true,
        }),
      );
      expect(confirmed.type).toBe("json");
      if (confirmed.type === "json") {
        expect(confirmed.status).toBe(201);
        const payload = confirmed.body as { job: { model: string }; estimateUsd: number };
        expect(payload.job.model).toBe(expensiveModel);
        expect(payload.estimateUsd).toBe(
          estimateJobUsd(expensiveModel, { seconds: snapped, count: 1, resolution: "1080p" }),
        );
      }
    } finally {
      if (prevThreshold === undefined) {
        delete process.env.AGENTFORGE_HIGH_COST_CONFIRM_USD;
      } else {
        process.env.AGENTFORGE_HIGH_COST_CONFIRM_USD = prevThreshold;
      }
    }
  });
});
