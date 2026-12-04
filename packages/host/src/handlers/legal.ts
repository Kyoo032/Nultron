import { ApiError, reportAuditEvent, type TenantContext } from "@agentforge/core";
import { BUILTIN_PLAYBOOKS, findPlaybook } from "@agentforge/core/legal";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { getTenant } from "../tenant";
import { streamJob } from "../job-stream";
import { enforceGenerativeRouteGuard, spendGuardErrorResult, withGenerativeGuardScope } from "../spend-guard";
import { assertPartiesForReview, generateLegalRun } from "../legal-generate";
import {
  assertSafeInstructions,
  createMatterBodySchema,
  parseLegalBody,
  patchMatterBodySchema,
  runBodySchema,
} from "../legal/input";
import { LEGAL_FILE_MAX_BYTES } from "../legal/store-files";
import { legalStore, requireLegalMatter } from "../legal/store";

type TenantHandler = (tenant: TenantContext, request: HostRequest) => Promise<HostResult> | HostResult;

/** Shared shape of every legal handler: resolve the tenant, run, and map errors to JSON. */
async function withTenant(request: HostRequest, run: TenantHandler): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return await run(tenant, request);
  } catch (error) {
    return spendGuardErrorResult(error) ?? jsonError(error);
  }
}

function assertPlaybookExists(playbookId: string | null | undefined): void {
  if (playbookId && !findPlaybook(playbookId)) {
    throw new ApiError("invalid_request", `Unknown playbook "${playbookId}"`, 400);
  }
}

function assertPriorMatterExists(tenant: TenantContext, priorMatterId: string | null | undefined): void {
  if (priorMatterId && !legalStore().get(tenant, priorMatterId)) {
    throw new ApiError("invalid_request", "Prior matter not found in this workspace", 400);
  }
}

export function handlePostLegalMatters(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => {
    const body = parseLegalBody(createMatterBodySchema, request.body);
    assertSafeInstructions(body.instructions);
    assertPlaybookExists(body.playbookId);
    assertPriorMatterExists(tenant, body.priorMatterId);
    return jsonOk(legalStore().create(tenant, body), 201);
  });
}

export function handleGetLegalMatters(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => jsonOk({ matters: legalStore().list(tenant) }));
}

export function handleGetLegalMatter(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => jsonOk(requireLegalMatter(tenant, request.params.matterId)));
}

export function handlePatchLegalMatter(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => {
    const { roles, ...patch } = parseLegalBody(patchMatterBodySchema, request.body);
    assertSafeInstructions(patch.instructions);
    assertPlaybookExists(patch.playbookId);
    const store = legalStore();
    const matterId = request.params.matterId;
    requireLegalMatter(tenant, matterId);
    const updated = Object.values(patch).some((value) => value !== undefined)
      ? store.update(tenant, matterId, patch)
      : null;
    const withRoles = roles ? store.setRoles(tenant, matterId, roles) : null;
    return jsonOk(withRoles ?? updated ?? requireLegalMatter(tenant, matterId));
  });
}

export function handleDeleteLegalMatter(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => {
    if (!legalStore().remove(tenant, request.params.matterId)) {
      throw new ApiError("not_found", "Matter not found", 404);
    }
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "resource.delete",
      actorKind: "user",
      actorId: request.session?.userId ?? tenant.userId ?? null,
      targetKind: "legal_matter",
      targetId: request.params.matterId,
      outcome: "ok",
    });
    return jsonOk({ ok: true });
  });
}

/** Multipart, one file per request under the field "file". Form fields are not surfaced by the adapter. */
export function handlePostLegalMatterFile(request: HostRequest): Promise<HostResult> {
  return withTenant(request, async (tenant) => {
    const file = request.files?.find((item) => item.field === "file") ?? request.files?.[0];
    if (!file) {
      throw new ApiError("invalid_request", 'Attach one Word (.docx) or PDF file under the field "file"', 400);
    }
    if (file.bytes.byteLength > LEGAL_FILE_MAX_BYTES) {
      throw new ApiError("invalid_request", "A file exceeds the 25 MB cap", 413);
    }
    const result = await legalStore().addFile(tenant, request.params.matterId, {
      filename: file.filename,
      bytes: file.bytes,
    });
    return jsonOk(result);
  });
}

export function handleDeleteLegalMatterFile(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => {
    const result = legalStore().removeFile(tenant, request.params.matterId, request.params.docId);
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "resource.delete",
      actorKind: "user",
      actorId: request.session?.userId ?? tenant.userId ?? null,
      targetKind: "legal_file",
      targetId: request.params.docId,
      outcome: "ok",
    });
    return jsonOk(result);
  });
}

/** classify -> diff -> review -> missing -> interactions -> draft -> verify -> edit -> package, as job.* SSE events. */
export function handlePostLegalRunStream(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => {
    // The only legal route that reaches the gateway; the rest is matter bookkeeping on disk.
    requireGatewayAllowedFor(tenant);
    const body = parseLegalBody(runBodySchema, request.body);
    const matterId = request.params.matterId;
    // A real 400, before the stream and before any model call: the review acts for one side, so it needs one.
    assertPartiesForReview(requireLegalMatter(tenant, matterId));
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    const spendRelease = guard.release;
    let releaseSpend: (() => void) | undefined = spendRelease;
    try {
      const stream = streamJob(
        async (emit, abortSignal) => {
          try {
            return await withGenerativeGuardScope(
              tenant,
              "text",
              () => generateLegalRun(tenant, matterId, body, emit, abortSignal),
              { reservedMicros: guard.reservedMicros },
            );
          } finally {
            spendRelease();
          }
        },
        { abortSignal: request.abortSignal, tenant },
      );
      releaseSpend = undefined;
      return stream;
    } finally {
      releaseSpend?.();
    }
  });
}

export function handleGetLegalRun(request: HostRequest): Promise<HostResult> {
  return withTenant(request, (tenant) => {
    const run = legalStore().getRun(tenant, request.params.matterId, request.params.runId);
    if (!run) {
      throw new ApiError("not_found", "Run not found", 404);
    }
    return jsonOk(run);
  });
}

/** Built-in playbooks; Knowledge Base sources of type Playbook join this list later. */
export function handleGetLegalPlaybooks(request: HostRequest): Promise<HostResult> {
  return withTenant(request, () =>
    jsonOk({
      playbooks: BUILTIN_PLAYBOOKS.map((playbook) => ({
        id: playbook.id,
        title: playbook.title,
        contractType: playbook.contractType,
        itemCount: playbook.items.length,
      })),
    }),
  );
}
