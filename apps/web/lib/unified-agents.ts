"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  AgentTemplate,
  CreateUnifiedAgentInput,
  InstallAgentsInput,
  InstallAgentsResponse,
  PatchUnifiedAgentInput,
  ProposeAgentsResponse,
  UnifiedAgentView,
  UnifiedAgentsListResponse,
} from "@agentforge/core";

const DEFAULT_CHAT_SLUG = "quick-chat";
export type { UnifiedAgentView, AgentTemplate, CreateUnifiedAgentInput, PatchUnifiedAgentInput, ProposeAgentsResponse, InstallAgentsInput, InstallAgentsResponse } from "@agentforge/core";

import { apiFetch } from "./api-client";
import { t } from "./i18n";
import { VIRTUAL_AGENTS_CHANGED_EVENT } from "./virtual-agents";

/** Fired after the desk's unified agents changed, so every list reads again. */
export const UNIFIED_AGENTS_CHANGED_EVENT = "agentforge-unified-agents-changed";

export function notifyUnifiedAgentsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(UNIFIED_AGENTS_CHANGED_EVENT));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** A boundary check for the host's contract: structural minimum, then the exact shared type. */
export function toUnifiedAgent(value: unknown): UnifiedAgentView | null {
  if (!isRecord(value)) {
    return null;
  }
  const required = [value.id, value.slug, value.name, value.role, value.prompt, value.tier, value.createdByUserId];
  if (!required.every((item) => typeof item === "string")) {
    return null;
  }
  return {
    ...(value as unknown as UnifiedAgentView),
    toolKeys: strings(value.toolKeys),
    requiredTools: strings(value.requiredTools),
    skills: Array.isArray(value.skills) ? (value.skills as UnifiedAgentView["skills"]) : [],
    templateUpdated: value.templateUpdated === true,
    isDefault: value.isDefault === true,
    edited: value.edited === true,
    canEdit: value.canEdit === true,
    canDelete: value.canDelete === true,
  };
}

export function readUnifiedAgentsResponse(payload: unknown): UnifiedAgentsListResponse {
  const body = isRecord(payload) ? payload : {};
  const agents = (Array.isArray(body.agents) ? body.agents : [])
    .map(toUnifiedAgent)
    .filter((agent): agent is UnifiedAgentView => agent !== null);
  return {
    agents,
    templates: Array.isArray(body.templates) ? (body.templates as readonly AgentTemplate[]) : [],
    toolCeiling: strings(body.toolCeiling),
  };
}

function unwrapAgent(payload: unknown): UnifiedAgentView | null {
  if (isRecord(payload) && isRecord(payload.agent)) {
    return toUnifiedAgent(payload.agent);
  }
  return toUnifiedAgent(payload);
}

function hostMessage(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.error)) {
    return null;
  }
  const message = payload.error.message;
  return typeof message === "string" && message.trim() ? message : null;
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function throwForFailure(response: Response, payload: unknown, fallbackKey: string): never {
  throw new Error(hostMessage(payload) ?? t(fallbackKey));
}

/** The desk's unified agents, templates, and host tool ceiling. */
export async function fetchUnifiedAgents(): Promise<UnifiedAgentsListResponse> {
  const response = await apiFetch("/api/v1/agents");
  const payload = await readJson(response);
  if (!response.ok) {
    throwForFailure(response, payload, "agents.error.load");
  }
  return readUnifiedAgentsResponse(payload);
}

export async function createUnifiedAgent(input: CreateUnifiedAgentInput): Promise<UnifiedAgentView> {
  const response = await apiFetch("/api/v1/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throwForFailure(response, payload, "agents.error.create");
  }
  const agent = unwrapAgent(payload);
  if (!agent) {
    throw new Error(t("agents.error.create"));
  }
  return agent;
}

export async function patchUnifiedAgent(agentId: string, input: PatchUnifiedAgentInput): Promise<UnifiedAgentView> {
  const response = await apiFetch(`/api/v1/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throwForFailure(response, payload, "agents.error.save");
  }
  const agent = unwrapAgent(payload);
  if (!agent) {
    throw new Error(t("agents.error.save"));
  }
  return agent;
}

export async function deleteUnifiedAgent(agentId: string): Promise<void> {
  const response = await apiFetch(`/api/v1/agents/${encodeURIComponent(agentId)}`, { method: "DELETE" });
  const payload = await readJson(response);
  if (!response.ok) {
    throwForFailure(response, payload, "agents.error.delete");
  }
}

export async function proposeUnifiedAgents(brief: string): Promise<ProposeAgentsResponse> {
  const response = await apiFetch("/api/v1/agents/propose", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ brief: brief.trim() }),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throwForFailure(response, payload, "agents.error.propose");
  }
  return payload as ProposeAgentsResponse;
}

export async function installUnifiedAgents(input: InstallAgentsInput): Promise<InstallAgentsResponse> {
  const response = await apiFetch("/api/v1/agents/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throwForFailure(response, payload, "agents.error.install");
  }
  return payload as InstallAgentsResponse;
}

type UnifiedAgentsCache = UnifiedAgentsListResponse;

let cached: UnifiedAgentsCache | null = null;

export function primeUnifiedAgentsCache(response: UnifiedAgentsListResponse): void {
  cached = response;
}

export type UnifiedAgentsState = {
  readonly agents: readonly UnifiedAgentView[];
  readonly templates: readonly AgentTemplate[];
  readonly toolCeiling: readonly string[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
};

function stateFromCache(response: UnifiedAgentsCache | null, loading: boolean, error: string | null) {
  return {
    agents: response?.agents ?? [],
    templates: response?.templates ?? [],
    toolCeiling: response?.toolCeiling ?? [],
    loading,
    error,
  };
}

/** The shared list behind the rail, `/agents`, Chat, and Channels. */
export function useUnifiedAgents(): UnifiedAgentsState {
  const [state, setState] = useState<Omit<UnifiedAgentsState, "refresh">>(() => ({
    ...stateFromCache(cached, cached === null, null),
  }));

  const refresh = useCallback(async () => {
    setState((current) => ({ ...current, loading: true }));
    try {
      const response = await fetchUnifiedAgents();
      cached = response;
      setState({ ...stateFromCache(response, false, null) });
    } catch (error: unknown) {
      setState((current) => ({
        ...current,
        loading: false,
        error: error instanceof Error ? error.message : t("agents.error.load"),
      }));
    }
  }, []);

  useEffect(() => {
    void refresh();
    function load() {
      void refresh();
    }
    window.addEventListener(UNIFIED_AGENTS_CHANGED_EVENT, load);
    // The legacy compatibility endpoint is an alias during migration; treat its change signal as ours.
    window.addEventListener(VIRTUAL_AGENTS_CHANGED_EVENT, load);
    window.addEventListener("agentforge-shell-refresh", load);
    return () => {
      window.removeEventListener(UNIFIED_AGENTS_CHANGED_EVENT, load);
      window.removeEventListener(VIRTUAL_AGENTS_CHANGED_EVENT, load);
      window.removeEventListener("agentforge-shell-refresh", load);
    };
  }, [refresh]);

  return { ...state, refresh };
}

/**
 * Where an agent lives. The default keeps clean `/chat` links; every other agent is addressed by its
 * slug so legacy `va-*` and `tb-*` rows and custom agents share one route shape.
 */
export function unifiedAgentHref(slugOrId: string, threadId?: string | null): string {
  const params = new URLSearchParams();
  if (slugOrId !== DEFAULT_CHAT_SLUG) {
    params.set("agent", slugOrId);
  }
  if (threadId) {
    params.set("thread", threadId);
  }
  const query = params.toString();
  return query ? `/chat?${query}` : "/chat";
}

/**
 * Resolve a URL or delegation handle: exact row id first (unambiguous for colliding legacy slugs),
 * then exact slug, then legacy mode shorthand (`research` -> `va-research`, a template copy, or a
 * mode-backed row).
 */
export function resolveUnifiedAgent(
  agents: readonly UnifiedAgentView[],
  handle: string | null | undefined,
): UnifiedAgentView | undefined {
  const wanted = handle?.trim();
  if (!wanted) {
    return undefined;
  }
  const lower = wanted.toLowerCase();
  const exactId = agents.find((agent) => agent.id === wanted || agent.id.toLowerCase() === lower);
  if (exactId) {
    return exactId;
  }
  const exactSlug = agents.find((agent) => agent.slug.toLowerCase() === lower);
  if (exactSlug) {
    return exactSlug;
  }
  const legacySlug = `va-${lower}`;
  return agents.find(
    (agent) =>
      agent.slug.toLowerCase() === legacySlug ||
      agent.templateId?.toLowerCase() === lower ||
      agent.mode?.toLowerCase() === lower,
  );
}

/** Returns an unambiguous chat navigation handle (agent ID when visible agents share a slug). */
export function unifiedAgentNavHandle(
  agents: readonly UnifiedAgentView[],
  agent: Pick<UnifiedAgentView, "id" | "slug">,
): string {
  const slugLower = agent.slug.toLowerCase();
  const collisions = agents.filter((entry) => entry.slug.toLowerCase() === slugLower).length;
  return collisions > 1 ? agent.id : agent.slug;
}

/** The default agent is the desk character; every other agent keeps the name its owner saved. */
export function unifiedAgentDisplayName(agent: Pick<UnifiedAgentView, "isDefault" | "name">, assistantName: string): string {
  return agent.isDefault ? assistantName : agent.name;
}
