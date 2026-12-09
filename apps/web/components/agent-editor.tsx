"use client";

import { useEffect, useMemo, useState } from "react";
import type {
  AgentModelTier,
  AgentTemplate,
  PatchUnifiedAgentInput,
  UnifiedAgentView,
} from "@agentforge/core";

// The browser cannot import the core barrel here: it pulls the host's Node-only runtime into the
// renderer bundle. These groups mirror core AGENT_TOOL_GROUPS exactly for the editor's grouping UI.
const AGENT_TOOL_GROUPS = [
  { id: "search", tools: ["web_search", "web_fetch", "past_sessions"] },
  { id: "files", tools: ["list_files", "read_file", "write_file", "edit_file", "search_files", "delete_file"] },
  { id: "knowledge", tools: ["knowledge_search", "query_data_source"] },
  { id: "media", tools: ["image_generate", "video_generate", "build_deck"] },
  { id: "workers", tools: ["calculator", "datetime", "run_code", "self_check", "research_dossier", "finance_task"] },
  { id: "delegation", tools: ["delegate"] },
  { id: "connectors", tools: ["mcp_list_sources", "mcp_fetch"] },
] as const;
import { toolLabel } from "@/lib/harness-copy";
import { t } from "@/lib/i18n";
import { patchUnifiedAgent } from "@/lib/unified-agents";

const TIERS: readonly AgentModelTier[] = ["fastest", "daily", "reasoning"];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function orderedTools(toolCeiling: readonly string[]): readonly string[] {
  if (toolCeiling.length > 0) {
    return toolCeiling;
  }
  return AGENT_TOOL_GROUPS.flatMap((group) => group.tools);
}

export type AgentEditorProps = {
  readonly agent: UnifiedAgentView;
  readonly templates: readonly AgentTemplate[];
  readonly toolCeiling: readonly string[];
  readonly onClose?: () => void;
  readonly onSaved?: (agent: UnifiedAgentView) => void | Promise<void>;
};

/**
 * The unified agent editor. It edits one stored copy; required worker tools stay locked because the
 * host enforces them as part of the template's safety invariant.
 */
export function AgentEditor({ agent, templates, toolCeiling, onClose, onSaved }: AgentEditorProps) {
  const template = useMemo(
    () => templates.find((entry) => entry.id === agent.templateId) ?? null,
    [templates, agent.templateId],
  );
  const ceiling = useMemo(() => orderedTools(toolCeiling), [toolCeiling]);
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState(agent.role);
  const [prompt, setPrompt] = useState(agent.prompt);
  const [tier, setTier] = useState<AgentModelTier>(agent.tier);
  const [selectedTools, setSelectedTools] = useState<ReadonlySet<string>>(() => new Set(agent.toolKeys));
  const [showTemplate, setShowTemplate] = useState(false);
  const [busy, setBusy] = useState<"save" | "reset" | "keep" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setName(agent.name);
    setRole(agent.role);
    setPrompt(agent.prompt);
    setTier(agent.tier);
    setSelectedTools(new Set([...agent.toolKeys, ...agent.requiredTools]));
    setShowTemplate(false);
    setError(null);
  }, [agent]);

  async function finish(input: PatchUnifiedAgentInput, kind: "save" | "reset" | "keep") {
    if (busy !== null) {
      return;
    }
    setBusy(kind);
    setError(null);
    try {
      const updated = await patchUnifiedAgent(agent.id, input);
      await onSaved?.(updated);
    } catch (caught) {
      setError(errorMessage(caught, t("agents.error.save")));
    } finally {
      setBusy(null);
    }
  }

  function toggleTool(tool: string, checked: boolean) {
    setSelectedTools((current) => {
      const next = new Set(current);
      if (checked) {
        next.add(tool);
      } else if (!agent.requiredTools.includes(tool)) {
        next.delete(tool);
      }
      return next;
    });
  }

  function save() {
    const toolKeys = ceiling.filter((tool) => selectedTools.has(tool));
    for (const required of agent.requiredTools) {
      if (!toolKeys.includes(required)) {
        toolKeys.push(required);
      }
    }
    void finish(
      {
        name: name.trim(),
        role: role.trim(),
        prompt: prompt.trim(),
        tier,
        toolKeys,
      },
      "save",
    );
  }

  const readOnly = !agent.canEdit;
  const canSave = !readOnly && name.trim().length > 0 && prompt.trim().length > 0 && busy === null;

  return (
    <section className="agent-editor" data-testid="agent-editor" data-agent={agent.id} aria-labelledby="agent-editor-title">
      <header className="agent-editor-head">
        <div>
          <p className="agents-eyebrow">{t("agents.editor.eyebrow")}</p>
          <h2 className="agent-editor-title" id="agent-editor-title">
            {t("agents.editor.title", { name: agent.name })}
          </h2>
          <p className="agents-muted">{t("agents.editor.lede")}</p>
        </div>
        {onClose ? (
          <button type="button" className="btn btn-secondary" onClick={onClose} data-testid="agent-editor-close">
            {t("agents.editor.close")}
          </button>
        ) : null}
      </header>

      {error ? (
        <p className="agents-error" role="alert" data-testid="agent-editor-error">
          {error}
        </p>
      ) : null}

      {readOnly ? (
        <p className="agents-muted" data-testid="agent-editor-readonly">
          {t("agents.editor.readOnly")}
        </p>
      ) : null}

      {agent.templateUpdated ? (
        <div className="agent-template-update" data-testid="agent-template-updated">
          <div>
            <strong>{t("agents.editor.templateUpdatedTitle")}</strong>
            <p>{t("agents.editor.templateUpdatedBody")}</p>
          </div>
          {!readOnly ? (
            <div className="agent-inline-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy !== null}
                onClick={() => void finish({ acknowledgeTemplateUpdate: true }, "keep")}
                data-testid="agent-template-keep"
              >
                {busy === "keep" ? t("agents.editor.keeping") : t("agents.editor.keepEdits")}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy !== null || !template}
                onClick={() => void finish({ resetToTemplate: true }, "reset")}
                data-testid="agent-template-reset"
              >
                {busy === "reset" ? t("agents.editor.resetting") : t("agents.editor.resetToTemplate")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="agent-editor-layout">
        <div className="agent-editor-main">
          <div className="agent-field-grid">
            <label className="field">
              <span className="label">{t("agents.editor.name")}</span>
              <input
                className="input"
                value={name}
                maxLength={60}
                disabled={readOnly}
                onChange={(event) => setName(event.target.value)}
                data-testid="agent-editor-name"
              />
            </label>
            <label className="field">
              <span className="label">{t("agents.editor.role")}</span>
              <input
                className="input"
                value={role}
                maxLength={120}
                disabled={readOnly}
                onChange={(event) => setRole(event.target.value)}
                data-testid="agent-editor-role"
              />
            </label>
          </div>

          <label className="field">
            <span className="label">{t("agents.editor.prompt")}</span>
            <textarea
              className="input agent-editor-prompt"
              rows={9}
              value={prompt}
              maxLength={8000}
              disabled={readOnly}
              onChange={(event) => setPrompt(event.target.value)}
              data-testid="agent-editor-prompt"
            />
          </label>

          <label className="field">
            <span className="label">{t("agents.editor.tier")}</span>
            <select
              className="input"
              value={tier}
              disabled={readOnly}
              onChange={(event) => setTier(event.target.value as AgentModelTier)}
              data-testid="agent-editor-tier"
            >
              {TIERS.map((entry) => (
                <option key={entry} value={entry}>
                  {t(`agents.tiers.${entry}`)}
                </option>
              ))}
            </select>
          </label>

          <section className="agent-tools-editor" aria-labelledby="agent-editor-tools-title">
            <div>
              <h3 className="agent-editor-section-title" id="agent-editor-tools-title">
                {t("agents.editor.tools")}
              </h3>
              <p className="agents-muted" data-testid="agent-tool-ceiling-note">
                {t("agents.editor.toolsCeiling")}
              </p>
            </div>
            {AGENT_TOOL_GROUPS.map((group) => {
              const available = group.tools.filter((tool) => ceiling.includes(tool));
              if (available.length === 0) {
                return null;
              }
              return (
                <fieldset className="agent-tool-group" key={group.id} data-testid="agent-tool-group" data-group={group.id}>
                  <legend>{t(`agents.toolGroups.${group.id}`)}</legend>
                  <div className="agent-tool-grid">
                    {available.map((tool) => {
                      const required = agent.requiredTools.includes(tool);
                      const checked = required || selectedTools.has(tool);
                      return (
                        <label className="agent-tool-choice" key={tool} data-required={required ? "true" : undefined}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={readOnly || required || busy !== null}
                            onChange={(event) => toggleTool(tool, event.target.checked)}
                            data-testid="agent-tool-checkbox"
                            data-tool={tool}
                          />
                          <span>{toolLabel(tool)}</span>
                          {required ? <em>{t("agents.editor.requiredTool")}</em> : null}
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              );
            })}
          </section>

          {!readOnly ? (
            <div className="agent-editor-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canSave}
                onClick={save}
                data-testid="agent-editor-save"
              >
                {busy === "save" ? t("agents.editor.saving") : t("agents.editor.save")}
              </button>
              <p className="agents-muted">{t("agents.editor.saveHint")}</p>
            </div>
          ) : null}
        </div>

        {template ? (
          <aside className="agent-template-panel" data-testid="agent-template-panel" aria-label={t("agents.editor.templatePanelAria")}>
            <p className="agents-eyebrow">{t("agents.editor.templateEyebrow")}</p>
            <h3>{template.label}</h3>
            <dl>
              <dt>{t("agents.editor.whatItIsFor")}</dt>
              <dd>{template.guidance.whatItIsFor}</dd>
              <dt>{t("agents.editor.whenToPick")}</dt>
              <dd>{template.guidance.whenToPick}</dd>
              <dt>{t("agents.editor.sampleAsks")}</dt>
              <dd>
                <ul>
                  {template.guidance.sampleAsks.map((ask) => (
                    <li key={ask}>{ask}</li>
                  ))}
                </ul>
              </dd>
            </dl>
            <div className="agent-template-actions">
              <button
                type="button"
                className="btn btn-secondary"
                aria-expanded={showTemplate}
                onClick={() => setShowTemplate((open) => !open)}
                data-testid="agent-template-view"
              >
                {showTemplate ? t("agents.editor.hideTemplate") : t("agents.editor.viewTemplate")}
              </button>
              {!readOnly ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy !== null}
                  onClick={() => void finish({ resetToTemplate: true }, "reset")}
                  data-testid="agent-editor-reset-template"
                >
                  {busy === "reset" ? t("agents.editor.resetting") : t("agents.editor.resetToTemplate")}
                </button>
              ) : null}
            </div>
            {showTemplate ? (
              <pre className="agent-template-prompt" data-testid="agent-template-prompt">
                {template.prompt}
              </pre>
            ) : null}
          </aside>
        ) : null}
      </div>
    </section>
  );
}
