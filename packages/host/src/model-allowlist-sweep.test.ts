/**
 * F8d (DFIND-170) — end-to-end allowlist sweep across every model-choosing path, plus sealed
 * persistence across restarts and wrap-key rotation.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-f8d-sweep-"));
const KEY_OLD = "3f8a1c05d97e26b4084fa3c1e5d7290b6c48af13e02d95b7ca6318fd4e7092a5";
const KEY_NEW = "7a9c2e41b6038d5f194eb2a7c830516e2d4f90a8c73b5612e4890d1f3a6c5b78";
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.AGENTFORGE_SECRETS_KEY = KEY_OLD;
process.env.AGENTFORGE_RUNTIME = "stub";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { resolveChatModel, type TenantContext } from "@agentforge/core";
import { resolveLegalModel } from "./legal/legal-model";
import {
  allowanceFor,
  clearTenantModelAllowlist,
  recordTenantModelAllowlist,
  tenantAllowedModelIds,
  tenantModelAllowlist,
} from "./model-allowance";
import {
  defaultSelectableModel,
  listAudioModels,
  listImageModels,
  listMusicModels,
  listSelectableModels,
  listSpeechModels,
  listVideoModels,
  modeCatalogPayload,
  modeDefaultsFor,
  modelCatalogBody,
  resetCatalogMemo,
} from "./selectable-models";
import { chooseTierRun, resolveTierRun } from "./tier-resolve";
import { handleGetChat } from "./handlers/chat";
import { handlePostWorkspaceAgents } from "./handlers/agents";
import { handleGetModels } from "./handlers/models";
import { registerTenantStateSql, resetTenantStateSqlForTests, tenantStateBackend } from "./tenant-state-store";
import { rotateWrapKey } from "./wrap-key-rotation";

const tenant: TenantContext = {
  tenantId: "f8d-sweep-tenant",
  organizationId: "f8d-sweep-org",
  workspaceId: "f8d-sweep-desk",
  userId: "f8d-sweep-user",
  role: "owner",
};

let allModels: string[] = [];
let allowed = "";
let forbidden = "";

beforeAll(async () => {
  const { db, ensurePortalOwner } = await import("@agentforge/db");
  const provisioned = await ensurePortalOwner(db, {
    tenantId: tenant.tenantId,
    orgId: tenant.organizationId,
    userId: tenant.userId,
    role: "owner",
  });
  tenant.workspaceId = provisioned.workspaceId;
  clearTenantModelAllowlist(tenant.tenantId, { persisted: true });
  resetCatalogMemo();
  allModels = listSelectableModels(tenant).map((model) => model.id);
  allowed = allModels[0] ?? "";
  forbidden = allModels.find((id) => id !== allowed) ?? "";
}, 60_000);

afterEach(() => {
  clearTenantModelAllowlist(tenant.tenantId, { persisted: true });
  vi.unstubAllEnvs();
  process.env.AGENTFORGE_SECRETS_KEY = KEY_OLD;
  resetTenantStateSqlForTests();
  resetCatalogMemo();
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("F8d allowlist enforced across every model-choosing path", () => {
  it("filters listSelectableModels, modeDefaultsFor, defaultSelectableModel, modelCatalogBody, and media lists", () => {
    expect(allModels.length).toBeGreaterThanOrEqual(2);
    recordTenantModelAllowlist(tenant.tenantId, [allowed]);

    const selectable = listSelectableModels(tenant).map((model) => model.id);
    expect(selectable).toEqual([allowed]);
    expect(defaultSelectableModel(undefined, tenant)).toBe(allowed);

    const defaults = modeDefaultsFor(tenant);
    expect(defaults.chat).toBe(allowed);
    expect(defaults.documents).toBe(allowed);
    expect(defaults.presentations).toBe(allowed);
    expect(defaults.finance).toBe(allowed);
    expect(defaults.data).toBe(allowed);
    expect(defaults.market).toBe(allowed);
    expect(defaults.legal).toBe(allowed);
    expect(defaults.meeting).toBe(allowed);

    const payload = modeCatalogPayload(undefined, tenant);
    expect(payload.modes.chat.map((model) => model.id)).toEqual([allowed]);
    expect(payload.modes.music.map((model) => model.id)).toEqual([]);

    const body = modelCatalogBody(tenant);
    expect(body.models.map((model) => model.id)).toEqual([allowed]);
    expect(body.defaultModel).toBe(allowed);
    expect(body.defaults.documents).toBe(allowed);

    // Media lists respect the same allowlist when a chat-only allowlist is configured.
    expect(listImageModels(tenant).every((m) => m.id.toLowerCase() === allowed.toLowerCase())).toBe(true);
    expect(listVideoModels(tenant).every((m) => m.id.toLowerCase() === allowed.toLowerCase())).toBe(true);
    expect(listAudioModels(tenant).every((m) => m.id.toLowerCase() === allowed.toLowerCase())).toBe(true);
    expect(listMusicModels(tenant).every((m) => m.id.toLowerCase() === allowed.toLowerCase())).toBe(true);
    expect(listSpeechModels(tenant).every((m) => m.id.toLowerCase() === allowed.toLowerCase())).toBe(true);
  });

  it("refuses forbidden models on Legal, Documents/Presentations/Open-slide/Data/Market/Enhance/Team pattern, and tier runs", async () => {
    recordTenantModelAllowlist(tenant.tenantId, [allowed]);

    // Legal ask / extract path
    expect(() => resolveLegalModel(tenant, forbidden)).toThrow(/not available/);
    expect(resolveLegalModel(tenant, allowed)).toBe(allowed);
    expect(resolveLegalModel(tenant, undefined)).toBe(allowed);

    // Documents, Presentations, Open-slide, Data, Market, Enhance, Team bots/propose pattern
    const catalog = listSelectableModels(tenant);
    const defaults = modeDefaultsFor(tenant);
    expect(() => resolveChatModel(forbidden, defaults.documents, catalog)).toThrow(/not available/);
    expect(() => resolveChatModel(forbidden, defaults.presentations, catalog)).toThrow(/not available/);
    expect(() => resolveChatModel(forbidden, defaults.data, catalog)).toThrow(/not available/);
    expect(() => resolveChatModel(forbidden, defaults.market, catalog)).toThrow(/not available/);
    expect(() => resolveChatModel(forbidden, defaults.chat, catalog)).toThrow(/not available/);
    expect(resolveChatModel(allowed, defaults.documents, catalog)).toBe(allowed);

    // Tier runs: cannot pick any model outside the allowlist.
    for (const tier of ["daily", "fast", "reasoning"] as const) {
      try {
        const picked = await resolveTierRun({ body: { tier }, modality: "text", tenant });
        if (picked) {
          expect(picked.model.toLowerCase()).toBe(allowed.toLowerCase());
        }
      } catch (error) {
        // tier_unavailable (503) is the valid refusal when no candidate in that tier is allowlisted.
        expect(String(error)).toMatch(/No model is available for this tier/);
      }
      try {
        const chosen = chooseTierRun({ tier }, "text", catalog, tenant);
        if (chosen) {
          expect(chosen.model.toLowerCase()).toBe(allowed.toLowerCase());
        }
      } catch (error) {
        expect(String(error)).toMatch(/No model is available for this tier/);
      }
    }
  });

  it("enforces the allowlist on GET /api/v1/chat, GET /api/v1/models, and POST /api/v1/workspaces/:id/agents", async () => {
    recordTenantModelAllowlist(tenant.tenantId, [allowed]);
    const session = {
      id: "sess_f8d",
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      userId: tenant.userId,
    };

    const chatRes = await handleGetChat({
      method: "GET",
      path: "/api/v1/chat",
      query: {},
      params: {},
      headers: {},
      workspaceId: tenant.workspaceId,
      session,
    });
    expect(chatRes.type).toBe("json");
    if (chatRes.type === "json") {
      expect(chatRes.status).toBe(200);
      const body = chatRes.body as { models: Array<{ id: string }>; defaultModel: string };
      expect(body.models.map((m) => m.id)).toEqual([allowed]);
      expect(body.defaultModel).toBe(allowed);
    }

    const modelsRes = await handleGetModels({
      method: "GET",
      path: "/api/v1/models",
      query: {},
      params: {},
      headers: {},
      workspaceId: tenant.workspaceId,
      session,
    });
    expect(modelsRes.type).toBe("json");
    if (modelsRes.type === "json") {
      expect(modelsRes.status).toBe(200);
      const body = modelsRes.body as { models: Array<{ id: string }>; defaultModel: string };
      expect(body.models.map((m) => m.id)).toEqual([allowed]);
      expect(body.defaultModel).toBe(allowed);
    }

    const badAgent = await handlePostWorkspaceAgents({
      method: "POST",
      path: `/api/v1/workspaces/${tenant.workspaceId}/agents`,
      query: {},
      params: { workspaceId: tenant.workspaceId },
      headers: {},
      workspaceId: tenant.workspaceId,
      session,
      body: {
        name: "Forbidden Model Bot",
        systemPrompt: "Test",
        model: forbidden,
      },
    });
    expect(badAgent.type).toBe("json");
    if (badAgent.type === "json") {
      expect(badAgent.status).toBe(400);
      expect(badAgent.body).toMatchObject({ error: { code: "unknown_model" } });
    }
  });

  it("persists the portal allowlist sealed in tenant_state across restarts and wrap-key rotation (F8d-2)", async () => {
    const { sql } = await import("@agentforge/db");
    vi.stubEnv("AGENTFORGE_SERVER", "1");
    registerTenantStateSql(sql);

    recordTenantModelAllowlist(tenant.tenantId, [allowed]);
    // Verify it is sealed in SQLite tenant_state, not stored as plaintext.
    const rawRow = sql
      .prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'model_allowlist'")
      .get(tenant.tenantId) as { value: string } | undefined;
    expect(rawRow?.value).toBeTruthy();
    expect(rawRow?.value).not.toContain(allowed);

    // Simulate process restart by dropping in-memory state.
    clearTenantModelAllowlist(tenant.tenantId);
    expect(tenantModelAllowlist(tenant)).toEqual([allowed]);
    expect(tenantAllowedModelIds(tenant)).toEqual(new Set([allowed.toLowerCase()]));
    expect(listSelectableModels(tenant).map((m) => m.id)).toEqual([allowed]);
    expect(allowanceFor(tenant).allows({ id: forbidden } as never, null)).toBe(false);

    // Rotate wrap key and confirm persisted allowlist still opens under the new key after another restart.
    rotateWrapKey({ from: KEY_OLD, to: KEY_NEW, sql, backend: tenantStateBackend() });
    process.env.AGENTFORGE_SECRETS_KEY = KEY_NEW;
    clearTenantModelAllowlist(tenant.tenantId);
    expect(tenantModelAllowlist(tenant)).toEqual([allowed]);
    expect(() => resolveLegalModel(tenant, forbidden)).toThrow(/not available/);

    // Tampering with the sealed row must fail closed, never widen to allow-all.
    const rotatedRow = sql
      .prepare("SELECT value FROM tenant_state WHERE tenant_id = ? AND key = 'model_allowlist'")
      .get(tenant.tenantId) as { value: string };
    const tampered = JSON.parse(rotatedRow.value) as Record<string, unknown>;
    tampered.ct = "AAAA";
    sql
      .prepare("UPDATE tenant_state SET value = ? WHERE tenant_id = ? AND key = 'model_allowlist'")
      .run(JSON.stringify(tampered), tenant.tenantId);
    clearTenantModelAllowlist(tenant.tenantId);
    expect(() => tenantModelAllowlist(tenant)).toThrow(/could not be decrypted/);
  });

  it("static guard: every resolveChatModel call site in packages/host/src uses listSelectableModels or catalogFor", () => {
    const srcRoot = __dirname;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          files.push(full);
        }
      }
    };
    walk(srcRoot);

    const callers: string[] = [];
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (!/\bresolveChatModel\(/.test(text)) {
        continue;
      }
      callers.push(path.relative(srcRoot, file));
      if (!/\b(?:listSelectableModels|catalogFor)\(/.test(text)) {
        offenders.push(path.relative(srcRoot, file));
      }
    }
    expect(callers.length).toBeGreaterThanOrEqual(10);
    expect(offenders).toEqual([]);
  });
});
