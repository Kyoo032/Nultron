import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-allowlist-store-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_SECRETS_KEY = "5b9e1d4a7c3f8026a4e1d9b3c5f7028496a1c3e5f7092b4d6f8a0c2e4b6d8f01";
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import type { TenantContext } from "@agentforge/core";
import {
  clearTenantModelAllowlist,
  recordTenantModelAllowlist,
  recordTenantPolicyModelAllowlist,
  tenantAllowedModelIds,
  tenantModelAllowlist,
  tenantPolicyModelAllowlist,
} from "./model-allowlist-store";

const orgA: TenantContext = {
  tenantId: "partner-1",
  organizationId: "org-a",
  workspaceId: "ws-a-1",
  userId: "owner-a",
  role: "owner",
};

const orgAWs2: TenantContext = {
  ...orgA,
  workspaceId: "ws-a-2",
};

const orgB: TenantContext = {
  tenantId: "partner-1",
  organizationId: "org-b",
  workspaceId: "ws-b-1",
  userId: "owner-b",
  role: "owner",
};

afterEach(() => {
  clearTenantModelAllowlist(orgA.tenantId, { persisted: true });
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("model-allowlist-store company policy + portal precedence", () => {
  it("treats empty portal allowlist [] as unrestricted by portal and enforces owner policy across workspaces and restarts", () => {
    // Portal sends [] on sign-in (default when no portal allowlist is configured).
    recordTenantModelAllowlist(orgA.tenantId, []);
    // Owner sets company policy allowlist from workspace 1.
    recordTenantPolicyModelAllowlist(orgA, ["gpt-5-mini", "claude-sonnet-5"]);

    expect(tenantPolicyModelAllowlist(orgA)).toEqual(["gpt-5-mini", "claude-sonnet-5"]);
    expect(tenantModelAllowlist(orgA)).toEqual(["gpt-5-mini", "claude-sonnet-5"]);
    expect(tenantModelAllowlist(orgAWs2)).toEqual(["gpt-5-mini", "claude-sonnet-5"]);
    expect(tenantAllowedModelIds(orgAWs2)).toEqual(new Set(["gpt-5-mini", "claude-sonnet-5"]));

    // Org B under the same partner tenant is unaffected by Org A's policy.
    expect(tenantPolicyModelAllowlist(orgB)).toBeNull();
    expect(tenantAllowedModelIds(orgB)).toBeNull();

    // Subsequent 10-minute portal refresh emitting [] must not wipe or shadow Org A's policy.
    recordTenantModelAllowlist(orgA.tenantId, []);
    expect(tenantModelAllowlist(orgAWs2)).toEqual(["gpt-5-mini", "claude-sonnet-5"]);

    // Process restart (clearing in-memory caches only) restores Org A's policy from sealed storage.
    clearTenantModelAllowlist(orgA.tenantId);
    expect(tenantModelAllowlist(orgAWs2)).toEqual(["gpt-5-mini", "claude-sonnet-5"]);
  });

  it("intersects non-empty portal and owner policy allowlists and fails closed when disjoint", () => {
    recordTenantModelAllowlist(orgA.tenantId, ["gpt-5-mini", "claude-sonnet-5"]);
    recordTenantPolicyModelAllowlist(orgA, ["claude-sonnet-5", "gemini-3.5-flash"]);

    expect(tenantModelAllowlist(orgA)).toEqual(["claude-sonnet-5"]);
    expect(tenantAllowedModelIds(orgA)).toEqual(new Set(["claude-sonnet-5"]));

    // Disjoint portal + owner policy: both tenantAllowedModelIds and tenantModelAllowlist report empty intersection.
    recordTenantPolicyModelAllowlist(orgA, ["gemini-3.5-flash"]);
    const allowedIds = tenantAllowedModelIds(orgA);
    expect(allowedIds).not.toBeNull();
    expect(allowedIds?.size).toBe(0);
    expect(tenantModelAllowlist(orgA)).toEqual([]);
  });

  it("does not fall back to stale workspace settings.enc after clearing company policy from another workspace", async () => {
    const { saveSettings } = await import("./settings-store");
    // Simulate setting allowlist on workspace 1 (writes settings.enc + company policy).
    saveSettings({ modelAllowlist: ["gpt-6-luna"] }, orgA);
    recordTenantPolicyModelAllowlist(orgA, ["gpt-6-luna"]);
    expect(tenantAllowedModelIds(orgA)).toEqual(new Set(["gpt-6-luna"]));
    expect(tenantAllowedModelIds(orgAWs2)).toEqual(new Set(["gpt-6-luna"]));

    // Clear company policy from workspace 2 (ws1 settings.enc still holds stale ["gpt-6-luna"]).
    recordTenantPolicyModelAllowlist(orgAWs2, []);
    expect(tenantPolicyModelAllowlist(orgA)).toEqual([]);
    expect(tenantAllowedModelIds(orgA)).toBeNull();
    expect(tenantAllowedModelIds(orgAWs2)).toBeNull();

    // Even after a process restart, the explicit clear `[]` persists and overrides stale ws1 settings.enc.
    clearTenantModelAllowlist(orgA.tenantId);
    expect(tenantPolicyModelAllowlist(orgA)).toEqual([]);
    expect(tenantAllowedModelIds(orgA)).toBeNull();
    expect(tenantAllowedModelIds(orgAWs2)).toBeNull();
  });
});
