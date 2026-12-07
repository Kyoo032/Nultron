import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "./api-client";
import {
  createUnifiedAgent,
  deleteUnifiedAgent,
  installUnifiedAgents,
  patchUnifiedAgent,
  proposeUnifiedAgents,
  resolveUnifiedAgent,
  unifiedAgentDisplayName,
  unifiedAgentHref,
  unifiedAgentNavHandle,
} from "./unified-agents";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

vi.mock("./api-client", () => ({ apiFetch: vi.fn() }));

const fetchMock = vi.mocked(apiFetch);

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe("unified agent helpers", () => {
  const agents = [
    defaultAgentFixture(),
    unifiedAgentFixture({ id: "row-research", slug: "va-research", templateId: "research", mode: "research" }),
    unifiedAgentFixture({ id: "row-custom", slug: "copywriter", name: "copywriter", templateId: null, mode: null }),
  ];

  it("builds clean default links and slug/thread links for other agents", () => {
    expect(unifiedAgentHref("quick-chat")).toBe("/chat");
    expect(unifiedAgentHref("copywriter", "thread-1")).toBe("/chat?agent=copywriter&thread=thread-1");
  });

  it("resolves exact slugs, row ids, and legacy mode shorthand case-insensitively", () => {
    expect(resolveUnifiedAgent(agents, "copywriter")?.id).toBe("row-custom");
    expect(resolveUnifiedAgent(agents, "row-custom")?.slug).toBe("copywriter");
    expect(resolveUnifiedAgent(agents, "research")?.slug).toBe("va-research");
    expect(resolveUnifiedAgent(agents, "RESEARCH")?.slug).toBe("va-research");
    expect(resolveUnifiedAgent(agents, "missing")).toBeUndefined();
  });

  it("uses agent ID as an unambiguous nav handle when legacy visible agents share a slug", () => {
    const dupes = [
      ...agents,
      unifiedAgentFixture({ id: "row-research-2", slug: "va-research", name: "Archives", templateId: "research" }),
    ];
    expect(unifiedAgentNavHandle(dupes, dupes[1])).toBe("row-research");
    expect(unifiedAgentNavHandle(dupes, dupes[3])).toBe("row-research-2");
    expect(unifiedAgentNavHandle(dupes, dupes[2])).toBe("copywriter");
    expect(resolveUnifiedAgent(dupes, "row-research-2")?.id).toBe("row-research-2");
  });

  it("uses the assistant name only for the default agent", () => {
    expect(unifiedAgentDisplayName(agents[0], "Nultron")).toBe("Nultron");
    expect(unifiedAgentDisplayName(agents[2], "Nultron")).toBe("copywriter");
  });
});

describe("unified agents API client", () => {
  it("posts template and blank creation to the collection endpoint", async () => {
    const agent = unifiedAgentFixture();
    fetchMock.mockResolvedValue(jsonResponse({ agent }));
    await createUnifiedAgent({ templateId: "research" });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents", expect.objectContaining({ method: "POST" }));
    expect(String(vi.mocked(fetchMock).mock.calls[0]?.[1]?.body)).toContain('"templateId":"research"');
  });

  it("patches, deletes, proposes, and installs through the frozen endpoints", async () => {
    const agent = unifiedAgentFixture();
    fetchMock.mockResolvedValue(jsonResponse({ agent }));
    await patchUnifiedAgent("agent 1", { name: "New" });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents/agent%201", expect.objectContaining({ method: "PATCH" }));

    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    await deleteUnifiedAgent("agent-1");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents/agent-1", { method: "DELETE" });

    fetchMock.mockResolvedValue(jsonResponse({ drafts: [] }));
    await proposeUnifiedAgents("  Build a sales desk  ");
    expect(String(fetchMock.mock.calls.at(-1)?.[1]?.body)).toContain('"brief":"Build a sales desk"');

    fetchMock.mockResolvedValue(jsonResponse({ installed: [], skipped: [] }));
    await installUnifiedAgents({ drafts: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/agents/install", expect.objectContaining({ method: "POST" }));
  });
});
