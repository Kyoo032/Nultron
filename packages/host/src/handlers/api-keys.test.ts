import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-api-keys-handler-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { sql } from "@agentforge/db";
import "../audit/install";
import { listAuditEvents } from "../audit/store";
import { handlePostApiKeyRevoke, handlePostApiKeyRotate, handlePostApiKeys } from "./api-keys";
import { getTenant } from "../tenant";
import type { HostRequest } from "../types";

function req(overrides: Partial<HostRequest>): HostRequest {
  return {
    method: "POST",
    path: "/api/v1/api-keys",
    query: {},
    params: {},
    headers: {},
    ...overrides,
  };
}

afterAll(() => {
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("API key handler audit orgId scoping (#6 Item 4)", () => {
  it("records orgId on api_key.create and api_key.revoke events for create, rotate, and revoke", async () => {
    const tenant = await getTenant({});
    const created = await handlePostApiKeys(req({ body: { name: "ci-runner", allowedAgents: ["*"] } }));
    expect(created.type === "json" && created.status).toBe(201);
    const createdId = created.type === "json" ? (created.body as { apiKey: { id: string } }).apiKey.id : "";
    expect(createdId).toBeTruthy();

    const rotated = await handlePostApiKeyRotate(
      req({ path: `/api/v1/api-keys/${createdId}/rotate`, params: { id: createdId } }),
    );
    expect(rotated.type === "json" && rotated.status).toBe(200);
    const rotatedId = rotated.type === "json" ? (rotated.body as { apiKey: { id: string } }).apiKey.id : "";
    expect(rotatedId).toBeTruthy();

    const revoked = await handlePostApiKeyRevoke(
      req({ path: `/api/v1/api-keys/${rotatedId}/revoke`, params: { id: rotatedId } }),
    );
    expect(revoked.type === "json" && revoked.status).toBe(200);

    const createdAudit = listAuditEvents(sql, {
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "api_key.create",
    });
    expect(createdAudit.some((ev) => ev.target_id === createdId && ev.org_id === tenant.organizationId)).toBe(true);
    expect(createdAudit.some((ev) => ev.target_id === rotatedId && ev.org_id === tenant.organizationId)).toBe(true);

    const revokedAudit = listAuditEvents(sql, {
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "api_key.revoke",
    });
    expect(revokedAudit.some((ev) => ev.target_id === createdId && ev.org_id === tenant.organizationId)).toBe(true);
    expect(revokedAudit.some((ev) => ev.target_id === rotatedId && ev.org_id === tenant.organizationId)).toBe(true);
  });
});
