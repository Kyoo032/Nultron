import { ApiError, reportAuditEvent } from "@agentforge/core";
import { sql } from "@agentforge/db";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { getTenant } from "../tenant";
import { listAuditEvents } from "../audit/store";
import { verifyAuditChain } from "../audit/verify";
import { exportAuditEvents } from "../audit/export";

/**
 * The Activity Log endpoints (F2). Role is enforced in the router's gate (`audit` = `canAudit`,
 * owner or auditor — an admin does not audit, matching the seat design). Every read and export is
 * itself an audit event, because who looked at the log is part of the log (R2.2).
 */

const MAX_PAGE = 500;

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
      events: rows,
      nextCursor: rows.length === filter.limit ? (rows[rows.length - 1]?.seq ?? null) : null,
    });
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
