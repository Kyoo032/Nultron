import { and, eq } from "drizzle-orm";
import { editToolRefusal, type EditToolRefusal } from "@agentforge/core";
import type {
  ApplyableOp,
  Clip,
  EditProject,
  Ingredient,
  TenantContext,
  EditStartJobInput,
  EditStartGenerateJobInput,
  EditPlanInput,
  EditToolBackend,
} from "@agentforge/core";
import { db, editCards } from "@agentforge/db";
import { admitGenerativeSpend, highCostConfirmThresholdUsd } from "../spend-guard";
import { requireEditToolContext, type EditToolContext } from "./context";
import { appendOps, foldProject, writeSnapshot } from "./ops";
import { cancelEditJob, enqueueEditJob } from "./jobs";
import { resolveEditGenerationParams, startGenerateJob, type ResolvedEditGeneration } from "./start-generate";
import { resolveStillSource } from "./still-source";
import { chargeTurnBudget, estimateEditJobUsd } from "./budget";
import { reviewGateOpen } from "./review";
import { resolveAsrCapability } from "./asr";
import { assetAbsPath, probe as probeFile, sceneDetect, silenceDetect } from "./ffmpeg/recipes";
import { mapCard } from "./projects";
import { editEvents } from "./events";

function touchingClipIds(ops: ApplyableOp[]): string[] {
  const ids: string[] = [];
  for (const op of ops) {
    const payload = op.payload as Record<string, unknown>;
    if (typeof payload.clipId === "string") {
      ids.push(payload.clipId);
    }
    if (Array.isArray(payload.clipIds)) {
      ids.push(...payload.clipIds.filter((id): id is string => typeof id === "string"));
    }
    if (payload.clip && typeof payload.clip === "object" && typeof (payload.clip as Clip).id === "string") {
      ids.push((payload.clip as Clip).id);
    }
  }
  return [...new Set(ids)];
}

function stampBadges(doc: EditProject, cardId: string, clipIds: string[]): EditProject {
  const next = structuredClone(doc);
  for (const clip of next.clips) {
    if (clipIds.includes(clip.id)) {
      clip.badge = { cardId };
    }
  }
  return next;
}

function verbFor(ops: ApplyableOp[]): { verb: string; object: string } {
  const first = ops[0];
  if (!first) {
    return { verb: "Edit", object: "timeline" };
  }
  return { verb: first.type.replaceAll("_", " "), object: touchingClipIds(ops)[0] ?? "timeline" };
}

function pricedRefusal(refusal: EditToolRefusal, estimateUsd: number | null): EditToolRefusal {
  return estimateUsd === null ? refusal : { ...refusal, estimateUsd };
}

type AgentGenerationAdmission = {
  resolved: ResolvedEditGeneration;
  estimateUsd: number;
  releaseSpend: () => void;
  abandon: () => void;
};

function requestRecord(request: unknown): Record<string, unknown> {
  return request && typeof request === "object" && !Array.isArray(request) ? (request as Record<string, unknown>) : {};
}

function requestString(request: Record<string, unknown>, key: string): string | undefined {
  const value = request[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function requestNumber(request: Record<string, unknown>, key: string): number | undefined {
  const value = request[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function generationInputFromStartJob(job: EditStartJobInput): EditStartGenerateJobInput | null {
  if (job.kind !== "generate_image" && job.kind !== "generate_video") {
    return null;
  }
  const request = requestRecord(job.request);
  const tier = requestString(request, "tier") ?? job.tier;
  return {
    kind: job.kind,
    prompt: requestString(request, "prompt") ?? "",
    aspect: requestString(request, "aspect"),
    tier: tier === "draft" || tier === "standard" || tier === "cinematic" ? tier : undefined,
    model: requestString(request, "model"),
    seconds: requestNumber(request, "seconds"),
    resolution: requestString(request, "resolution"),
    audio: typeof request.audio === "boolean" ? request.audio : undefined,
    quality: requestString(request, "quality"),
    imageResolution: requestString(request, "imageResolution"),
    outputFormat: requestString(request, "outputFormat"),
    imageUrl: requestString(request, "imageUrl"),
    imageAssetId: requestString(request, "imageAssetId"),
    count: requestNumber(request, "count"),
    addSeconds: requestNumber(request, "addSeconds"),
    toolKey: job.kind,
    ingredientIds: Array.isArray(request.ingredientIds)
      ? request.ingredientIds.filter((id): id is string => typeof id === "string")
      : undefined,
  };
}

async function admitAgentGeneration(
  tenant: TenantContext,
  ctx: EditToolContext,
  job: EditStartGenerateJobInput,
): Promise<EditToolRefusal | AgentGenerationAdmission> {
  if (tenant.workspaceId !== ctx.tenant.workspaceId) {
    throw new Error("edit_workspace_mismatch");
  }
  const budget = ctx.turnBudget;
  if (!budget) {
    return editToolRefusal("price_unknown", "Price is unknown; propose a plan");
  }

  const doc = await foldProject(ctx.projectId, tenant.workspaceId);
  const still = job.kind === "generate_video" ? resolveStillSource(doc, job) : null;
  const requireImageToVideo = job.kind === "generate_video" && still !== null && still !== "unresolvable";
  const resolved = resolveEditGenerationParams(tenant, doc, job, requireImageToVideo);
  const estimateUsd = estimateEditJobUsd(resolved.model, {
    seconds: resolved.seconds,
    count: resolved.count,
    resolution: resolved.resolution,
  });

  const highCostThresholdUsd = highCostConfirmThresholdUsd();
  if (estimateUsd !== null && highCostThresholdUsd !== null && estimateUsd > highCostThresholdUsd) {
    return pricedRefusal(
      editToolRefusal("cost_confirmation_required", "This generation needs owner approval; propose a plan"),
      estimateUsd,
    );
  }

  const charged = chargeTurnBudget(budget, estimateUsd);
  if (!charged.ok) {
    return pricedRefusal(charged.refusal, estimateUsd);
  }
  let spend: ReturnType<typeof admitGenerativeSpend>;
  try {
    spend = admitGenerativeSpend(tenant, { estimatedUsd: estimateUsd });
  } catch (error) {
    charged.release();
    throw error;
  }
  if (!spend.allowed) {
    charged.release();
    return pricedRefusal(editToolRefusal("spend_quota_exceeded", spend.error.message), estimateUsd);
  }

  let spendReleased = false;
  const releaseSpend = (): void => {
    if (spendReleased) {
      return;
    }
    spendReleased = true;
    spend.release();
  };
  return {
    resolved,
    estimateUsd: charged.estimate,
    releaseSpend,
    abandon: () => {
      releaseSpend();
      charged.release();
    },
  };
}

function requestWithResolvedGeneration(request: unknown, admission: AgentGenerationAdmission): unknown {
  const next: Record<string, unknown> = { ...requestRecord(request), model: admission.resolved.model };
  if (admission.resolved.seconds !== undefined) {
    next.seconds = admission.resolved.seconds;
  }
  next.resolution = admission.resolved.resolution;
  next.count = admission.resolved.count;
  return next;
}

export const hostEditBackend: EditToolBackend = {
  async getProject(tenant) {
    const ctx = requireEditToolContext();
    if (tenant.workspaceId !== ctx.tenant.workspaceId) {
      throw new Error("edit_workspace_mismatch");
    }
    return foldProject(ctx.projectId, tenant.workspaceId);
  },
  async listClips(tenant, trackId) {
    const project = await hostEditBackend.getProject(tenant);
    return trackId ? project.clips.filter((clip) => clip.trackId === trackId) : project.clips;
  },
  async probeAsset(tenant, assetId) {
    const project = await hostEditBackend.getProject(tenant);
    const asset = project.assets[assetId];
    if (!asset) {
      return { error: "asset_not_found" };
    }
    return probeFile(await assetAbsPath(tenant.tenantId, asset), { tenantId: tenant.tenantId, projectId: project.id });
  },
  async listIngredients(tenant): Promise<Ingredient[]> {
    const project = await hostEditBackend.getProject(tenant);
    return project.ingredients;
  },
  async detectSilence(tenant, args) {
    const project = await hostEditBackend.getProject(tenant);
    const asset = project.assets[args.assetId];
    if (!asset) {
      return { ranges: [] };
    }
    return silenceDetect(
      await assetAbsPath(tenant.tenantId, asset),
      { tenantId: tenant.tenantId, projectId: project.id },
      project.fps,
      args.noiseDb,
      args.minSeconds,
    );
  },
  async detectScenes(tenant, args) {
    const project = await hostEditBackend.getProject(tenant);
    const asset = project.assets[args.assetId];
    if (!asset) {
      return { frames: [] };
    }
    return sceneDetect(
      await assetAbsPath(tenant.tenantId, asset),
      { tenantId: tenant.tenantId, projectId: project.id },
      project.fps,
      args.threshold,
    );
  },
  async asrAvailable(tenant) {
    return resolveAsrCapability(tenant).available;
  },
  async reviewGateOpen(projectId) {
    // The tool contract passes only an id. The run's own context is the scope: a tool cannot ask
    // about a project its run was not opened on.
    const ctx = requireEditToolContext();
    if (projectId !== ctx.projectId) {
      throw new Error("edit_project_mismatch");
    }
    const project = await foldProject(ctx.projectId, ctx.tenant.workspaceId);
    return reviewGateOpen(project.review);
  },
  async applyAgentOps(tenant, ops) {
    const ctx = requireEditToolContext();
    const cardId = crypto.randomUUID();
    const { verb, object } = verbFor(ops);
    const [cardRow] = await db
      .insert(editCards)
      .values({
        id: cardId,
        projectId: ctx.projectId,
        runId: ctx.runId,
        toolKey: ops[0]?.type ?? "edit",
        verb,
        object,
        opIdsJson: [],
        status: "proposed",
        thumbsJson: [],
      })
      .returning();
    const applied = await appendOps(
      ctx.projectId,
      ops.map((op) => ({ ...op, cardId })),
      {
        actor: `agent:${ctx.runId}`,
        cardId,
        workspaceId: ctx.tenant.workspaceId,
      },
    );
    const opIds = applied.applied.map((op) => op.id);
    await db
      .update(editCards)
      .set({ opIdsJson: opIds, status: "applied" })
      .where(and(eq(editCards.id, cardId), eq(editCards.projectId, ctx.projectId)));
    const badged = stampBadges(applied.doc, cardId, touchingClipIds(ops));
    await writeSnapshot(ctx.projectId, applied.seq, badged);
    const card = mapCard({ ...cardRow, opIdsJson: opIds, status: "applied" });
    editEvents.emitEvent({ type: "card.updated", projectId: ctx.projectId, card });
    void tenant;
    return { ops: applied.applied, card };
  },
  async startJob(tenant, job: EditStartJobInput) {
    const ctx = requireEditToolContext();
    const generationInput = generationInputFromStartJob(job);
    const admission = generationInput ? await admitAgentGeneration(tenant, ctx, generationInput) : null;
    if (admission && "refused" in admission) {
      return admission;
    }
    try {
      const row = await enqueueEditJob(ctx.projectId, {
        kind: job.kind,
        // Tools put `tenant` in their requests; `enqueueEditJob` drops it. The requester is the run's
        // own user, from the context the host set from the verified request.
        request: admission ? requestWithResolvedGeneration(job.request, admission) : job.request,
        targetClipIds: job.targetClipIds ?? [],
        cardId: job.cardId,
        model: admission?.resolved.model,
        tier: job.tier,
        estimateUsd: admission?.estimateUsd,
        requestedBy: ctx.tenant.userId,
        onSettled: admission?.releaseSpend,
      });
      void tenant;
      return { job: row };
    } catch (error) {
      admission?.abandon();
      throw error;
    }
  },
  async startGenerateJob(tenant, job: EditStartGenerateJobInput) {
    const ctx = requireEditToolContext();
    const admission = await admitAgentGeneration(tenant, ctx, job);
    if ("refused" in admission) {
      return admission;
    }

    let enqueued = false;
    try {
      return await startGenerateJob(tenant, ctx.projectId, job, {
        runId: ctx.runId,
        resolved: admission.resolved,
        onSettled: admission.releaseSpend,
        onEnqueued: () => {
          enqueued = true;
        },
      });
    } catch (error) {
      if (!enqueued) {
        admission.abandon();
      }
      throw error;
    }
  },
  async proposePlan(tenant, plan: EditPlanInput) {
    const ctx = requireEditToolContext();
    const [cardRow] = await db
      .insert(editCards)
      .values({
        id: crypto.randomUUID(),
        projectId: ctx.projectId,
        runId: ctx.runId,
        toolKey: "propose_plan",
        verb: "Plan",
        object: `${plan.steps.length} steps`,
        opIdsJson: [],
        status: "proposed",
        thumbsJson: [],
        estimateUsd: plan.totalUsd,
      })
      .returning();
    const card = mapCard(cardRow);
    editEvents.emitEvent({ type: "card.updated", projectId: ctx.projectId, card });
    void tenant;
    return { card };
  },
  async cancelJob(tenant, jobId) {
    const ctx = requireEditToolContext();
    if (tenant.workspaceId !== ctx.tenant.workspaceId) {
      throw new Error("edit_workspace_mismatch");
    }
    // Pins the job to the run's project, so a job id alone cannot cancel another desk's work.
    return cancelEditJob(jobId, ctx.projectId);
  },
};

export function createHostEditBackend(): EditToolBackend {
  return hostEditBackend;
}
