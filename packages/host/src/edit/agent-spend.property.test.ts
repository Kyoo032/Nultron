import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime, TenantContext } from "@agentforge/core";
import { EDIT_AGENT_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-edit-agent-spend-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "ai";
process.env.AGENTFORGE_HIGH_COST_CONFIRM_USD = "1";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.AGENTFORGE_SERVER;
delete process.env.DATABASE_URL;

type ExecuteInput = Parameters<AgentRuntime["execute"]>[0];
type GenerateCall = {
  toolKey: "generate_image" | "generate_video" | "generate_storyboard";
  args: Record<string, unknown>;
};

let scriptedCalls: GenerateCall[] = [];
let heldJobResolvers: Array<() => void> = [];

vi.mock("@agentforge/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agentforge/core")>();
  return {
    ...actual,
    // Pin prices inside the table's 90-day evidence window so these tests do not age into price_unknown.
    estimateJobUsd: (model: string, opts?: Parameters<typeof actual.estimateJobUsd>[1]) =>
      actual.estimateJobUsd(model, opts, new Date("2026-10-01T00:00:00.000Z")),
    createRuntime: (): AgentRuntime => ({
      async execute(input: ExecuteInput) {
        for (const call of scriptedCalls) {
          const tool = actual.getTool(call.toolKey);
          let output: unknown;
          try {
            output = tool
              ? await actual.invokeToolGuarded(tool, call.args, input.tenant, undefined, undefined, undefined, "edit")
              : { error: "missing_tool" };
          } catch (error) {
            console.error("tool invocation failed", call, error);
            throw error;
          }
          await input.onEvent({ type: "tool.completed", toolKey: call.toolKey, output });
        }
        await input.onEvent({ type: "run.completed", runId: input.runId });
      },
    }),
  };
});

let agent: typeof import("./agent-run");
let tenant: TenantContext;

beforeAll(async () => {
  agent = await import("./agent-run");
  const { getTenant } = await import("../tenant");
  tenant = await getTenant();
}, EDIT_AGENT_IMPORT_BUDGET_MS);

beforeEach(async () => {
  scriptedCalls = [];
  heldJobResolvers = [];
  const { setEditJobRunnerForTests } = await import("./jobs");
  const { resetSpendGuardState } = await import("../spend-guard");
  setEditJobRunnerForTests(async () => ({ outputAssetIds: [] }));
  resetSpendGuardState();
  delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
  delete process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD;
});

async function holdEditJobs(): Promise<void> {
  const { setEditJobRunnerForTests } = await import("./jobs");
  setEditJobRunnerForTests(async () => {
    await new Promise<void>((resolve) => heldJobResolvers.push(resolve));
    return { outputAssetIds: [] };
  });
}

async function terminalJobCount(): Promise<number> {
  const { db, editJobs } = await import("@agentforge/db");
  return (await db.select().from(editJobs)).filter((row) => row.status !== "queued" && row.status !== "running").length;
}

async function settleNextHeldJob(): Promise<void> {
  const settledBefore = await terminalJobCount();
  heldJobResolvers.shift()?.();
  const releaseDeadline = Date.now() + 5_000;
  while ((await terminalJobCount()) === settledBefore) {
    if (Date.now() > releaseDeadline) {
      throw new Error("timed out releasing a held edit job");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // A newly dequeued held job starts as the released one finishes; give it a tick to register its resolver.
  await new Promise((resolve) => setTimeout(resolve, 20));
}

afterEach(async () => {
  const { db, editJobs } = await import("@agentforge/db");
  while (heldJobResolvers.length > 0) {
    await settleNextHeldJob();
  }
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await db.select().from(editJobs);
    if (!rows.some((row) => row.status === "queued" || row.status === "running")) {
      break;
    }
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for edit jobs to settle");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { resetEditJobsForTests } = await import("./jobs");
  const { resetSpendGuardState } = await import("../spend-guard");
  resetEditJobsForTests();
  resetSpendGuardState();
  delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
  delete process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD;
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type Frame = { event: string; data: Record<string, unknown> };

async function runTurn(projectId: string): Promise<Frame[]> {
  const events = await agent.runEditAgent({ tenant, projectId, text: "make the shots I asked for" });
  let raw = "";
  for await (const frame of events) {
    raw += frame;
  }
  return raw
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("event:"))
    .map((block) => {
      const lines = block.split("\n");
      const event = lines[0]?.replace(/^event:\s*/, "") ?? "";
      const data = JSON.parse((lines.find((line) => line.startsWith("data:")) ?? "data: {}").slice(5)) as Record<
        string,
        unknown
      >;
      return { event, data };
    });
}

function toolOutputs(frames: Frame[], toolKey: string): Array<Record<string, unknown>> {
  return frames
    .filter((frame) => frame.event === "tool.completed" && frame.data.toolKey === toolKey)
    .map((frame) => frame.data.output as Record<string, unknown>);
}

async function projectAndSettings(editTurnCapUsd: number, name: string): Promise<string> {
  const { saveSettings } = await import("../settings-store");
  const { createEditProject } = await import("./projects");
  saveSettings({ openaiApiKey: "sk-test", editTurnCapUsd }, tenant);
  const project = await createEditProject(tenant, { name, aspect: "16:9", fps: 30 });
  return project.id;
}

async function jobRows(projectId: string): Promise<unknown[]> {
  const { eq } = await import("drizzle-orm");
  const { db, editJobs } = await import("@agentforge/db");
  return db.select().from(editJobs).where(eq(editJobs.projectId, projectId));
}

function imageCall(prompt: string): GenerateCall {
  return {
    toolKey: "generate_image",
    args: { prompt, model: "gpt-image-2", count: 4, tier: "draft" },
  };
}

function cheapVideoCall(prompt: string): GenerateCall {
  return {
    toolKey: "generate_video",
    args: { prompt, model: "grok-imagine-video", seconds: 2, tier: "draft" },
  };
}

describe("the live Edit agent's generation spend guards", () => {
  it("charges repeated generation calls against the per-turn budget before enqueueing", async () => {
    await holdEditJobs();
    const projectId = await projectAndSettings(0.8, "live repeated spend");
    scriptedCalls = [cheapVideoCall("one"), cheapVideoCall("two"), cheapVideoCall("three")];

    const frames = await runTurn(projectId);
    const outputs = toolOutputs(frames, "generate_video");

    expect(outputs).toHaveLength(3);
    expect(outputs.slice(0, 2)).toSatisfy((items: Array<Record<string, unknown>>) =>
      items.every((item) => item.success === true),
    );
    expect(outputs[2]).toMatchObject({ success: false, refused: "turn_cap_exceeded" });
    expect(outputs[2]?.estimateUsd).toBeCloseTo(0.36);
    expect(outputs[2]?.plan).toBeTruthy();
    expect(await jobRows(projectId)).toHaveLength(2);
  }, 60_000);

  it("charges generation jobs that enter through the shared startJob seam", async () => {
    await holdEditJobs();
    const projectId = await projectAndSettings(2, "live startJob spend");
    const [{ hostEditBackend }, { createTurnBudget }, { withEditToolContext }] = await Promise.all([
      import("./backend"),
      import("./budget"),
      import("./context"),
    ]);

    const results = await withEditToolContext(
      { tenant, projectId, runId: "startjob-spend-test", turnBudget: createTurnBudget({ capUsd: 0.5 }) },
      async () => {
        const input = {
          kind: "generate_image" as const,
          request: { prompt: "storyboard frame", model: "gpt-image-2", count: 4 },
          targetClipIds: [],
        };
        const started = [];
        for (let index = 0; index < 4; index += 1) {
          started.push(await hostEditBackend.startJob(tenant, input));
        }
        return started;
      },
    );

    expect(results.slice(0, 3)).toSatisfy((items: Array<Record<string, unknown>>) =>
      items.every((item) => "job" in item),
    );
    expect(results[3]).toMatchObject({ success: false, refused: "turn_cap_exceeded", estimateUsd: 0.16 });
    expect(await jobRows(projectId)).toHaveLength(3);
  }, 60_000);

  it("holds the tenant spend reservation while a generation job is in flight", async () => {
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.25";
    await holdEditJobs();
    const projectId = await projectAndSettings(2, "live in-flight spend reservation");
    const [{ hostEditBackend }, { createTurnBudget }, { withEditToolContext }] = await Promise.all([
      import("./backend"),
      import("./budget"),
      import("./context"),
    ]);

    const input = {
      kind: "generate_image" as const,
      request: { prompt: "storyboard frame", model: "gpt-image-2", count: 4 },
      targetClipIds: [],
    };
    const [first, second] = await withEditToolContext(
      { tenant, projectId, runId: "startjob-reservation-test", turnBudget: createTurnBudget({ capUsd: 2 }) },
      async () => [await hostEditBackend.startJob(tenant, input), await hostEditBackend.startJob(tenant, input)],
    );

    expect(first).toHaveProperty("job");
    expect(second).toMatchObject({ success: false, refused: "spend_quota_exceeded", estimateUsd: 0.16 });
    expect(await jobRows(projectId)).toHaveLength(1);

    const { inFlightSpendMicros } = await import("../spend-guard");
    const waitForHeldJobDeadline = Date.now() + 5_000;
    while (heldJobResolvers.length === 0) {
      if (Date.now() > waitForHeldJobDeadline) {
        throw new Error("timed out waiting for the held edit job to start");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(inFlightSpendMicros(tenant)).toBe(160_000);
    await settleNextHeldJob();
    expect(inFlightSpendMicros(tenant)).toBe(0);
  }, 60_000);

  it("routes an unpriced agent job to a plan instead of enqueueing it", async () => {
    const projectId = await projectAndSettings(2, "live unpriced spend");
    scriptedCalls = [
      {
        toolKey: "generate_image",
        args: { prompt: "a cube", model: "unpriced-test-model", count: 1, tier: "draft" },
      },
    ];

    const frames = await runTurn(projectId);
    const outputs = toolOutputs(frames, "generate_image");

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ success: false, refused: "price_unknown" });
    expect(outputs[0]?.plan).toBeTruthy();
    expect(await jobRows(projectId)).toHaveLength(0);
  }, 60_000);

  it("routes an over-$1 agent job to a plan instead of enqueueing it", async () => {
    const projectId = await projectAndSettings(50, "live high cost spend");
    scriptedCalls = [
      {
        toolKey: "generate_video",
        args: { prompt: "a cinematic opener", model: "seedance-2.0-fast", seconds: 4, tier: "standard" },
      },
    ];

    const frames = await runTurn(projectId);
    const outputs = toolOutputs(frames, "generate_video");

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ success: false, refused: "cost_confirmation_required" });
    expect(outputs[0]?.estimateUsd).toBeCloseTo(1.2);
    expect(outputs[0]?.plan).toBeTruthy();
    expect(await jobRows(projectId)).toHaveLength(0);
  }, 60_000);

  it("refuses generation at the daily spend cap and writes no edit_jobs row", async () => {
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.1";
    const projectId = await projectAndSettings(2, "live daily cap spend");
    scriptedCalls = [imageCall("over the daily cap")];

    const frames = await runTurn(projectId);
    const outputs = toolOutputs(frames, "generate_image");

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ success: false, refused: "spend_quota_exceeded", estimateUsd: 0.16 });
    expect(outputs[0]?.plan).toBeUndefined();
    expect(await jobRows(projectId)).toHaveLength(0);
  }, 60_000);
});
