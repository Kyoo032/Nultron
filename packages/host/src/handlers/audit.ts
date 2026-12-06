import { ApiError, isServerMode, reportAuditEvent } from "@agentforge/core";
import { hostPortalCheck, hostSessionStore, hostTokenVault } from "../auth";
import { PORTAL_TIMEOUT_MS, portalBaseUrl } from "../auth/portal-client";
import { verifySession } from "../auth/session";
import { sql } from "@agentforge/db";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { getTenant } from "../tenant";
import { listAuditEvents, omitAuditRequestMetadata } from "../audit/store";
import { verifyAuditChain } from "../audit/verify";
import { exportAuditEvents } from "../audit/export";

/**
 * The Activity Log endpoints (F2). Role is enforced in the router's gate (`audit` = `canAudit`,
 * owner or auditor — an admin does not audit, matching the seat design). Every read and export is
 * itself an audit event, because who looked at the log is part of the log (R2.2).
 */

const MAX_PAGE = 500;

export async function handleGetPortalAuthActivity(request: HostRequest): Promise<HostResult> {
  try {
    if (!isServerMode()) throw new ApiError("not_found", "Not found.", 404);
    const tenant = await getTenant(request);
    if (tenant.role !== "owner" || !request.session || request.session.userId.startsWith("apikey-")) {
      throw new ApiError("forbidden", "Only owners can view sign-in failures.", 403);
    }
    const store = hostSessionStore();
    const local = verifySession(await store.find(request.session.id));
    if (!local.ok || local.session.userId !== request.session.userId ||
      local.session.tenantId !== request.session.tenantId || local.session.orgId !== request.session.orgId) {
      throw new ApiError("session_required", "Sign in again.", 401);
    }
    const read = (accessToken: string) => fetch(`${portalBaseUrl()}/auth/activity`, {
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(PORTAL_TIMEOUT_MS),
    });
    const held = await hostTokenVault().get(local.session.id);
    let response = held?.accessToken ? await read(held.accessToken) : null;
    if (!response || response.status === 401) {
      const refreshed = await hostPortalCheck().refresh(local.session, { store });
      if (refreshed.kind === "rotated") response = await read(refreshed.tokens.accessToken);
      else if (refreshed.kind !== "unanswered") throw new ApiError("session_required", "Sign in again.", 401);
    }
    if (response?.status === 401) throw new ApiError("session_required", "Sign in again.", 401);
    if (response?.status === 403) throw new ApiError("forbidden", "Only owners can view sign-in failures.", 403);
    if (!response?.ok) throw new ApiError("portal_unavailable", "Could not load sign-in failures.", 503);
    return jsonOk(await response.json(), 200, undefined, { "cache-control": "no-store" });
  } catch (error) {
    return jsonError(error instanceof ApiError ? error : new ApiError("portal_unavailable", "Could not load sign-in failures.", 503));
  }
}

function readInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new ApiError("invalid_request", `${name} must be a number`, 400);
  }
  return parsed;
}

function auditActor(
  request: HostRequest,
  tenant: { tenantId: string; organizationId: string; userId?: string | null },
) {
  return {
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    actorKind: "user" as const,
    actorId: request.session?.userId ?? tenant.userId ?? null,
  };
}

async function canReadAuditRequestMetadata(session: HostRequest["session"]): Promise<boolean> {
  if (session?.userId.startsWith("apikey-")) return false;
  if (!isServerMode()) return true;
  if (!session) return false;
  const store = hostSessionStore();
  const local = verifySession(await store.find(session.id));
  if (!local.ok || local.session.userId !== session.userId ||
    local.session.tenantId !== session.tenantId || local.session.orgId !== session.orgId) {
    return false;
  }
  const refreshed = await hostPortalCheck().refresh(local.session, { store });
  return refreshed.kind === "rotated" && refreshed.role === "owner";
}

export async function handleGetAuditEvents(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const filter = {
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      from: readInt(request.query.from, "from"),
      to: readInt(request.query.to, "to"),
      actor: request.query.actor,
      agent: request.query.agent,
      event: request.query.event,
      outcome: request.query.outcome,
      cursor: readInt(request.query.cursor, "cursor"),
      limit: Math.min(readInt(request.query.limit, "limit") ?? 50, MAX_PAGE),
    };
    const rows = listAuditEvents(sql, filter);
    reportAuditEvent({
      ...auditActor(request, tenant),
      event: "audit.read",
      targetKind: "audit_events",
      outcome: "ok",
      itemCount: rows.length,
    });
    return jsonOk({
      events: tenant.role === "owner" && await canReadAuditRequestMetadata(request.session)
        ? rows : rows.map(omitAuditRequestMetadata),
      nextCursor: rows.length === filter.limit ? (rows[rows.length - 1]?.seq ?? null) : null,
    }, 200, undefined, { "cache-control": "no-store" });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostAuditVerify(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const result = verifyAuditChain(sql, { tenantId: tenant.tenantId, orgId: tenant.organizationId });
    reportAuditEvent({
      ...auditActor(request, tenant),
      event: "audit.read",
      targetKind: "audit_chain",
      outcome: result.ok ? "ok" : "failed",
    });
    return jsonOk(result);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetAuditExport(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const format = request.query.format === "jsonl" ? "jsonl" : request.query.format === "csv" ? "csv" : null;
    if (!format) {
      throw new ApiError("invalid_request", "format must be csv or jsonl", 400);
    }
    const exported = exportAuditEvents(
      sql,
      {
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        from: readInt(request.query.from, "from"),
        to: readInt(request.query.to, "to"),
        actor: request.query.actor,
        agent: request.query.agent,
        event: request.query.event,
        outcome: request.query.outcome,
      },
      format,
    );
    reportAuditEvent({
      ...auditActor(request, tenant),
      event: "audit.export",
      targetKind: "audit_events",
      outcome: "ok",
      itemCount: exported.manifest.rows,
      refHash: exported.manifest.fileSha256,
    });
    return {
      type: "bytes",
      status: 200,
      bytes: new TextEncoder().encode(exported.content),
      contentType: format === "csv" ? "text/csv" : "application/x-ndjson",
      filename: `audit-export.${format}`,
      // The manifest rides on the file it proves: SHA-256 of exactly these bytes (AC-2.5).
      // no-store keeps the bytes result path's default `private, max-age=3600` (applied before
      // these headers) from caching an export the desk's owner may not want replayed later.
      headers: { "cache-control": "no-store", "x-audit-manifest-sha256": exported.manifest.fileSha256 },
    };
  } catch (error) {
    return jsonError(error);
  }
}
