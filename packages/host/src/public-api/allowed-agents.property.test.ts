import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TenantContext } from "@agentforge/core";
import { sql } from "@agentforge/db";
import "../audit/install";
import { allowsAgent, createApiKey, resolveApiKey } from "./keys";
import { dispatchPublicApi } from "./routes";
import { createThread, listWorkspaceThreads } from "../threads";
import { agentService, getTenant } from "../tenant";
import type { HostRequest, HostResult } from "../types";

const POOL_SIZE = 4;
const ALL_INDEXES = Array.from({ length: POOL_SIZE }, (_, index) => index);
const NOISE_AGENT_IDS = ["unknown-alpha", "unknown-beta", "unknown-gamma"] as const;

type Scenario = {
  mode: "empty" | "wildcard" | "restricted";
  allowedIndexes: number[];
  noise: string[];
  baseMix: number[];
  targetIndex: number;
  threadPick: number;
  crowdPick: number;
  permittedPick: number;
  crowdCount: number;
};

let tenant: TenantContext;
let poolAgentIds: string[] = [];

function request(path: string, method = "GET", headers: Record<string, string> = {}): HostRequest {
  return { method, path, headers, params: {}, query: {}, body: undefined };
}

function jsonBody(result: HostResult): unknown {
  expect(result.type).toBe("json");
  if (result.type !== "json") {
    throw new Error(`Expected a JSON response, received ${result.type}`);
  }
  return result.body;
}

function scenarioArbitrary(): fc.Arbitrary<Scenario> {
  return fc.record({
    mode: fc.constantFrom("empty", "wildcard", "restricted"),
    allowedIndexes: fc.uniqueArray(fc.integer({ min: 0, max: POOL_SIZE - 1 }), {
      minLength: 0,
      maxLength: POOL_SIZE,
    }),
    noise: fc.uniqueArray(fc.constantFrom(...NOISE_AGENT_IDS), { minLength: 0, maxLength: 2 }),
    baseMix: fc.array(fc.integer({ min: 0, max: POOL_SIZE - 1 }), { minLength: 45, maxLength: 60 }),
    targetIndex: fc.integer({ min: 0, max: POOL_SIZE - 1 }),
    threadPick: fc.nat(),
    crowdPick: fc.nat(),
    permittedPick: fc.nat(),
    crowdCount: fc.integer({ min: 41, max: 45 }),
  });
}

function effectiveAllowedAgents(scenario: Scenario): string[] {
  if (scenario.mode === "empty") {
    return [];
  }
  if (scenario.mode === "wildcard") {
    return [...new Set(["*", ...scenario.noise])];
  }
  return [...new Set([...scenario.allowedIndexes.map((index) => poolAgentIds[index]), ...scenario.noise])];
}

function threadMixForScenario(scenario: Scenario): number[] {
  const mix = [...scenario.baseMix];
  if (scenario.mode !== "restricted") {
    return mix;
  }
  const allowed = new Set(scenario.allowedIndexes);
  const disallowed = ALL_INDEXES.filter((index) => !allowed.has(index));
  const permitted = ALL_INDEXES.filter((index) => allowed.has(index));
  if (disallowed.length === 0 || permitted.length === 0) {
    return mix;
  }
  const crowdAgent = disallowed[scenario.crowdPick % disallowed.length];
  const permittedAgent = permitted[scenario.permittedPick % permitted.length];
  mix[0] = permittedAgent;
  for (let index = 0; index < scenario.crowdCount; index += 1) {
    mix[mix.length - 1 - index] = crowdAgent;
  }
  return mix;
}

function mintKey(allowedAgents: string[]): { key: string; id: string } {
  const minted = createApiKey({
    workspaceId: tenant.workspaceId,
    tenantId: tenant.tenantId,
    name: "property-allowed-agents",
    allowedAgents: allowedAgents.length > 0 ? allowedAgents : ["placeholder-agent"],
    createdBy: tenant.userId,
  });
  if (allowedAgents.length === 0) {
    sql.prepare("UPDATE agent_api_keys SET allowed_agents = ? WHERE id = ?").run("[]", minted.apiKey.id);
  }
  return { key: minted.key, id: minted.apiKey.id };
}

beforeAll(async () => {
  tenant = await getTenant({});
  poolAgentIds = [];
  for (let index = 0; index < POOL_SIZE; index += 1) {
    const created = await agentService.create(tenant, {
      name: `Property Bot ${index}`,
      systemPrompt: "Be helpful.",
      model: "gpt-5-mini",
    });
    await agentService.publish(tenant, created.agent.id, created.version.id);
    poolAgentIds.push(created.agent.id);
  }
});

afterAll(() => {
  sql.close();
});

describe("public API allowed_agents properties (DFIND-216)", () => {
  it("never leaks disallowed agents or threads and never lets them crowd out permitted threads", async () => {
    const emptyExample: Scenario = {
      mode: "empty",
      allowedIndexes: [],
      noise: [],
      baseMix: Array.from({ length: 45 }, (_, index) => index % POOL_SIZE),
      targetIndex: 0,
      threadPick: 0,
      crowdPick: 0,
      permittedPick: 0,
      crowdCount: 41,
    };
    const saved = process.env.AGENTFORGE_PUBLIC_API;
    process.env.AGENTFORGE_PUBLIC_API = "on";
    try {
      await fc.assert(
        fc.asyncProperty(scenarioArbitrary(), async (scenario) => {
          const allowedAgents = effectiveAllowedAgents(scenario);
          const unrestricted = allowedAgents.includes("*");
          const permits = (agentId: string) => unrestricted || allowedAgents.includes(agentId);
          const { key, id: keyId } = mintKey(allowedAgents);
          const resolvedKey = resolveApiKey(key);
          for (const agentId of poolAgentIds) {
            expect(allowsAgent(resolvedKey, agentId)).toBe(permits(agentId));
          }

          const serviceTenant = { ...tenant, userId: `apikey-${keyId}` };
          const mix = threadMixForScenario(scenario);
          const base = Date.now() - 200_000;
          const rows: Array<{ id: string; agentId: string; at: number }> = [];
          for (const [index, agentIndex] of mix.entries()) {
            const agentId = poolAgentIds[agentIndex];
            const created = await createThread(serviceTenant, agentId, `Property thread ${index}`);
            const at = base + index;
            sql.prepare("UPDATE threads SET created_at = ? WHERE id = ?").run(at, created.id);
            rows.push({ id: created.id, agentId, at });
          }
          const newestFirst = [...rows].sort((a, b) => b.at - a.at);
          const expectedIds = newestFirst
            .filter((row) => permits(row.agentId))
            .slice(0, 40)
            .map((row) => row.id);

          const directRows = await listWorkspaceThreads(serviceTenant, {
            allowedAgentIds: unrestricted ? null : allowedAgents,
          });
          expect(directRows.map((row) => row.id)).toEqual(expectedIds);
          expect(directRows.every((row) => permits(row.agentId))).toBe(true);

          const auth = { authorization: `Bearer ${key}` };
          const agentsRes = await dispatchPublicApi(request("/api/public/v1/agents", "GET", auth));
          expect(agentsRes.status).toBe(200);
          const agentsBody = jsonBody(agentsRes) as { agents: Array<{ id: string }> };
          expect(agentsBody.agents.every((agent) => permits(agent.id))).toBe(true);
          for (const agentId of poolAgentIds) {
            if (permits(agentId)) {
              expect(agentsBody.agents.some((agent) => agent.id === agentId)).toBe(true);
            }
          }

          const listRes = await dispatchPublicApi(request("/api/public/v1/threads", "GET", auth));
          expect(listRes.status).toBe(200);
          const listBody = jsonBody(listRes) as { threads: Array<{ id: string; agentId: string }> };
          expect(listBody.threads.map((thread) => thread.id)).toEqual(expectedIds);
          expect(listBody.threads.every((thread) => permits(thread.agentId))).toBe(true);

          const targetAgentId = poolAgentIds[scenario.targetIndex];
          const filteredRes = await dispatchPublicApi({
            ...request("/api/public/v1/threads", "GET", auth),
            query: { agentId: targetAgentId },
          });
          if (!permits(targetAgentId)) {
            expect(filteredRes.status).toBe(403);
          } else {
            expect(filteredRes.status).toBe(200);
            const filteredBody = jsonBody(filteredRes) as { threads: Array<{ id: string; agentId: string }> };
            const expectedFilteredIds = newestFirst
              .filter((row) => row.agentId === targetAgentId)
              .slice(0, 40)
              .map((row) => row.id);
            expect(filteredBody.threads.map((thread) => thread.id)).toEqual(expectedFilteredIds);
            expect(filteredBody.threads.every((thread) => thread.agentId === targetAgentId)).toBe(true);
          }

          const chosen = rows[scenario.threadPick % rows.length];
          const detailRes = await dispatchPublicApi(request(`/api/public/v1/threads/${chosen.id}`, "GET", auth));
          if (!permits(chosen.agentId)) {
            expect(detailRes.status).toBe(403);
          } else {
            expect(detailRes.status).toBe(200);
            const detailBody = jsonBody(detailRes) as { thread: { id: string; agentId: string } };
            expect(detailBody.thread.id).toBe(chosen.id);
            expect(permits(detailBody.thread.agentId)).toBe(true);
          }

          const postRes = await dispatchPublicApi({
            ...request("/api/public/v1/threads", "POST", auth),
            body: { agentId: targetAgentId, title: "Property-created thread" },
          });
          expect(postRes.status).toBe(permits(targetAgentId) ? 201 : 403);
        }),
        { numRuns: 12, seed: 0xd216, examples: [[emptyExample]] },
      );
    } finally {
      if (saved === undefined) delete process.env.AGENTFORGE_PUBLIC_API;
      else process.env.AGENTFORGE_PUBLIC_API = saved;
    }
  });
});
