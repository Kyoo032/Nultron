"use client";

import { useMemo, useState } from "react";
import type {
  AgentModelTier,
  AgentTemplate,
  ProposedAgentDraft,
  UnifiedAgentView,
} from "@agentforge/core";

const MAX_INSTALL_DRAFTS = 8;
import { AgentEditor } from "@/components/agent-editor";
import { ModeHeader } from "@/components/mode-header";
import { ModeIcon, isModeIconName, type ModeIconName } from "@/components/mode-icons";
import { toolLabel } from "@/lib/harness-copy";
import { t } from "@/lib/i18n";
import { Link, useParams, useRouter } from "@/lib/nav";
import { assistantNameOf, useProductBrand } from "@/lib/product-brand";
import {
  createUnifiedAgent,
  deleteUnifiedAgent,
  installUnifiedAgents,
  notifyUnifiedAgentsChanged,
  proposeUnifiedAgents,
  resolveUnifiedAgent,
  unifiedAgentDisplayName,
  unifiedAgentHref,
  unifiedAgentNavHandle,
  useUnifiedAgents,
} from "@/lib/unified-agents";
import "@/components/agents-page.css";

const TIERS: readonly AgentModelTier[] = ["fastest", "daily", "reasoning"];

type EditableDraft = {
  id: string;
  name: string;
  role: string;
  rationale: string;
  prompt: string;
  templateId?: string;
  suggestedToolKeys: string[];
  tier: AgentModelTier;
  include: boolean;
};

function editableDraft(draft: ProposedAgentDraft): EditableDraft {
  return {
    id: draft.id,
    name: draft.name,
    role: draft.role,
    rationale: draft.rationale,
    prompt: draft.prompt,
    ...(draft.templateId ? { templateId: draft.templateId } : {}),
    suggestedToolKeys: [...draft.suggestedToolKeys],
    tier: draft.tier,
    include: true,
  };
}

function installDraft(draft: EditableDraft): ProposedAgentDraft {
  return {
    id: draft.id,
    name: draft.name.trim(),
    role: draft.role.trim(),
    rationale: draft.rationale,
    prompt: draft.prompt.trim(),
    ...(draft.templateId ? { templateId: draft.templateId } : {}),
    suggestedToolKeys: draft.suggestedToolKeys,
    tier: draft.tier,
  };
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function agentIcon(agent: Pick<UnifiedAgentView, "mode" | "templateId" | "isDefault">): ModeIconName {
  const candidate = agent.isDefault ? "chat" : (agent.mode ?? agent.templateId ?? "chat");
  return isModeIconName(candidate) ? candidate : "chat";
}

function templateIcon(template: AgentTemplate): ModeIconName {
  const candidate = template.mode ?? template.id;
  return isModeIconName(candidate) ? candidate : "chat";
}

function provenanceLabel(agent: UnifiedAgentView): string {
  if (agent.provenance === "default") {
    return t("agents.provenance.default");
  }
  if (agent.provenance === "custom") {
    return t("agents.provenance.custom");
  }
  return t("agents.provenance.template", { label: agent.templateLabel ?? agent.templateId ?? "" });
}

function toolsSummary(tools: readonly string[]): string {
  const shown = tools.slice(0, 3).map(toolLabel).join(" · ");
  return tools.length > 3 ? `${shown} · +${tools.length - 3}` : shown;
}

type AgentCardProps = {
  readonly agent: UnifiedAgentView;
  readonly navHandle?: string;
  readonly assistantName: string;
  readonly busy: boolean;
  readonly confirmingDelete: boolean;
  readonly onEdit: (agent: UnifiedAgentView) => void;
  readonly onAskDelete: (agent: UnifiedAgentView) => void;
  readonly onCancelDelete: () => void;
  readonly onDelete: (agent: UnifiedAgentView) => void;
};

function UnifiedAgentCard({
  agent,
  navHandle,
  assistantName,
  busy,
  confirmingDelete,
  onEdit,
  onAskDelete,
  onCancelDelete,
  onDelete,
}: AgentCardProps) {
  const name = unifiedAgentDisplayName(agent, assistantName);
  return (
    <li className="agents-card" data-testid="agent-card" data-agent={agent.id} data-slug={agent.slug}>
      <div className="agents-card-head">
        <span className="agents-tile" aria-hidden="true">
          <ModeIcon name={agentIcon(agent)} size={19} strokeWidth={1.9} />
        </span>
        <div className="agents-card-title">
          <h3>{name}</h3>
          <p>{agent.role || agent.description}</p>
        </div>
      </div>
      <div className="agents-chip-row">
        <span className="agents-chip" data-testid="agent-provenance">
          {provenanceLabel(agent)}
        </span>
        {agent.templateUpdated ? (
          <span className="agents-chip agents-chip-warning" data-testid="agent-template-updated">
            {t("agents.templateUpdated.badge")}
          </span>
        ) : null}
      </div>
      <div className="agents-actions">
        <Link
          href={unifiedAgentHref(navHandle ?? agent.slug)}
          className="agents-link-action"
          data-testid="agent-open"
          aria-label={t("agents.page.openChatAria", { name })}
        >
          {t("agents.page.openChat")}
        </Link>
        {agent.canEdit && !agent.isDefault ? (
          <button
            type="button"
            className="agents-link-button"
            onClick={() => onEdit(agent)}
            data-testid="agent-edit"
            aria-label={t("agents.page.editAria", { name })}
          >
            {t("agents.page.edit")}
          </button>
        ) : null}
        {agent.mode && agent.mode !== "chat" ? (
          <Link
            href={`/dashboard/${agent.mode}`}
            className="agents-link-action"
            data-testid="agent-open-dashboard"
            aria-label={t("agents.page.openStudioAria", { name })}
          >
            {t("agents.page.openStudio")}
          </Link>
        ) : null}
        {agent.isDefault ? (
          <span className="agents-always" data-testid="agent-always">
            {t("agents.page.always")}
          </span>
        ) : agent.canDelete ? (
          confirmingDelete ? (
            <span className="agents-confirm" data-testid="agent-delete-confirm-row">
              <span>{t("agents.page.deleteConfirm")}</span>
              <button
                type="button"
                className="agents-danger-button"
                disabled={busy}
                onClick={() => onDelete(agent)}
                data-testid="agent-delete-confirm"
              >
                {busy ? t("agents.page.deleting") : t("agents.page.confirmDelete")}
              </button>
              <button type="button" className="agents-link-button" disabled={busy} onClick={onCancelDelete} data-testid="agent-delete-cancel">
                {t("agents.page.cancelDelete")}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="agents-link-button agents-danger"
              onClick={() => onAskDelete(agent)}
              data-testid="agent-delete"
              aria-label={t("agents.page.deleteAria", { name })}
            >
              {t("agents.page.delete")}
            </button>
          )
        ) : null}
      </div>
    </li>
  );
}

type BlankFormState = {
  name: string;
  role: string;
  prompt: string;
  tier: AgentModelTier;
};

const EMPTY_BLANK: BlankFormState = { name: "", role: "", prompt: "", tier: "daily" };

export function AgentsPage() {
  const router = useRouter();
  const params = useParams<{ agentId?: string }>();
  const brand = useProductBrand();
  const assistantName = assistantNameOf(brand);
  const { agents, templates, toolCeiling, loading, error, refresh } = useUnifiedAgents();
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [deleteBusyId, setDeleteBusyId] = useState<string | null>(null);
  const [templateBusyId, setTemplateBusyId] = useState<string | null>(null);
  const [addedByTemplate, setAddedByTemplate] = useState<Record<string, UnifiedAgentView>>({});
  const [blankOpen, setBlankOpen] = useState(false);
  const [blank, setBlank] = useState<BlankFormState>(EMPTY_BLANK);
  const [blankBusy, setBlankBusy] = useState(false);
  const [brief, setBrief] = useState("");
  const [briefBusy, setBriefBusy] = useState(false);
  const [installBusy, setInstallBusy] = useState(false);
  const [proposalSummary, setProposalSummary] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<EditableDraft[]>([]);
  const [installNote, setInstallNote] = useState<string | null>(null);

  const sortedAgents = useMemo(
    () => [...agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt.localeCompare(b.createdAt)),
    [agents],
  );
  const editingAgent = params.agentId ? resolveUnifiedAgent(sortedAgents, params.agentId) : undefined;

  async function refreshAgents() {
    notifyUnifiedAgentsChanged();
    await refresh();
  }

  async function addTemplate(template: AgentTemplate) {
    if (templateBusyId !== null) {
      return;
    }
    setTemplateBusyId(template.id);
    setActionError(null);
    try {
      const agent = await createUnifiedAgent({ templateId: template.id });
      setAddedByTemplate((current) => ({ ...current, [template.id]: agent }));
      await refreshAgents();
    } catch (caught) {
      setActionError(errorMessage(caught, t("agents.error.create")));
    } finally {
      setTemplateBusyId(null);
    }
  }

  async function createBlank() {
    if (blankBusy || !blank.name.trim() || !blank.prompt.trim()) {
      return;
    }
    setBlankBusy(true);
    setActionError(null);
    try {
      const agent = await createUnifiedAgent({
        name: blank.name.trim(),
        role: blank.role.trim() || undefined,
        prompt: blank.prompt.trim(),
        tier: blank.tier,
      });
      setBlank(EMPTY_BLANK);
      setBlankOpen(false);
      await refreshAgents();
      router.push(`/agents/${agent.id}`);
    } catch (caught) {
      setActionError(errorMessage(caught, t("agents.error.create")));
    } finally {
      setBlankBusy(false);
    }
  }

  async function removeAgent(agent: UnifiedAgentView) {
    if (deleteBusyId !== null) {
      return;
    }
    setDeleteBusyId(agent.id);
    setActionError(null);
    try {
      await deleteUnifiedAgent(agent.id);
      setConfirmingDeleteId(null);
      if (params.agentId === agent.id) {
        router.push("/agents");
      }
      await refreshAgents();
    } catch (caught) {
      setActionError(errorMessage(caught, t("agents.error.delete")));
    } finally {
      setDeleteBusyId(null);
    }
  }

  async function propose() {
    const text = brief.trim();
    if (!text || briefBusy) {
      return;
    }
    setBriefBusy(true);
    setActionError(null);
    setInstallNote(null);
    try {
      const response = await proposeUnifiedAgents(text);
      setDrafts(response.drafts.slice(0, MAX_INSTALL_DRAFTS).map(editableDraft));
      setProposalSummary(response.summary);
    } catch (caught) {
      setActionError(errorMessage(caught, t("agents.error.propose")));
    } finally {
      setBriefBusy(false);
    }
  }

  function updateDraft(id: string, patch: Partial<EditableDraft>) {
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)));
  }

  async function installSelected() {
    const selected = drafts.filter((draft) => draft.include && draft.name.trim() && draft.prompt.trim()).map(installDraft);
    if (selected.length === 0 || installBusy) {
      return;
    }
    setInstallBusy(true);
    setActionError(null);
    setInstallNote(null);
    try {
      const response = await installUnifiedAgents({ drafts: selected });
      await refreshAgents();
      setDrafts([]);
      setProposalSummary(null);
      setBrief("");
      setInstallNote(
        response.skipped.length > 0
          ? t("agents.brief.installedWithSkips", { created: response.created.length, skipped: response.skipped.length })
          : t("agents.brief.installed", { created: response.created.length }),
      );
    } catch (caught) {
      setActionError(errorMessage(caught, t("agents.error.install")));
    } finally {
      setInstallBusy(false);
    }
  }

  return (
    <main className="agents-page" data-testid="agents-page" aria-busy={loading || undefined}>
      <ModeHeader
        icon="workspaces"
        title={t("agents.page.title")}
        shapes={false}
        outcomeTestId="agents-lede"
        outcome={t("agents.page.lede")}
      />

      {error || actionError ? (
        <p className="agents-error" role="alert" data-testid="agents-error">
          {actionError ?? error}
        </p>
      ) : null}
      {installNote ? (
        <p className="agents-notice" data-testid="agents-install-note">
          {installNote}
        </p>
      ) : null}

      {editingAgent ? (
        <AgentEditor
          agent={editingAgent}
          templates={templates}
          toolCeiling={toolCeiling}
          onClose={() => router.push("/agents")}
          onSaved={() => refreshAgents()}
        />
      ) : null}

      <section className="agents-section" aria-labelledby="agents-your-title" data-testid="agents-your-list">
        <div className="agents-section-head">
          <div>
            <h2 id="agents-your-title">{t("agents.page.yourAgents")}</h2>
            <p>{t("agents.page.yourAgentsLede")}</p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setBlankOpen((open) => !open)}
            aria-expanded={blankOpen}
            data-testid="agent-new-blank"
          >
            {t("agents.page.newBlank")}
          </button>
        </div>

        {blankOpen ? (
          <form
            className="agents-blank-form"
            data-testid="agent-blank-form"
            onSubmit={(event) => {
              event.preventDefault();
              void createBlank();
            }}
          >
            <div className="agent-field-grid">
              <label className="field">
                <span className="label">{t("agents.editor.name")}</span>
                <input
                  className="input"
                  value={blank.name}
                  maxLength={60}
                  onChange={(event) => setBlank((current) => ({ ...current, name: event.target.value }))}
                  data-testid="agent-blank-name"
                />
              </label>
              <label className="field">
                <span className="label">{t("agents.editor.role")}</span>
                <input
                  className="input"
                  value={blank.role}
                  maxLength={120}
                  onChange={(event) => setBlank((current) => ({ ...current, role: event.target.value }))}
                  data-testid="agent-blank-role"
                />
              </label>
            </div>
            <label className="field">
              <span className="label">{t("agents.editor.prompt")}</span>
              <textarea
                className="input"
                rows={4}
                value={blank.prompt}
                maxLength={8000}
                onChange={(event) => setBlank((current) => ({ ...current, prompt: event.target.value }))}
                data-testid="agent-blank-prompt"
              />
            </label>
            <div className="agents-form-foot">
              <label className="field agents-tier-field">
                <span className="label">{t("agents.editor.tier")}</span>
                <select
                  className="input"
                  value={blank.tier}
                  onChange={(event) => setBlank((current) => ({ ...current, tier: event.target.value as AgentModelTier }))}
                  data-testid="agent-blank-tier"
                >
                  {TIERS.map((tier) => (
                    <option key={tier} value={tier}>
                      {t(`agents.tiers.${tier}`)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={blankBusy || !blank.name.trim() || !blank.prompt.trim()}
                data-testid="agent-blank-create"
              >
                {blankBusy ? t("agents.page.creating") : t("agents.page.createBlank")}
              </button>
            </div>
          </form>
        ) : null}

        {loading && sortedAgents.length === 0 ? (
          <p className="agents-muted" data-testid="agents-loading">
            {t("agents.page.loading")}
          </p>
        ) : (
          <ul className="agents-grid">
            {sortedAgents.map((agent) => (
              <UnifiedAgentCard
                key={agent.id}
                agent={agent}
                navHandle={unifiedAgentNavHandle(sortedAgents, agent)}
                assistantName={assistantName}
                busy={deleteBusyId === agent.id}
                confirmingDelete={confirmingDeleteId === agent.id}
                onEdit={(entry) => router.push(`/agents/${entry.id}`)}
                onAskDelete={(entry) => setConfirmingDeleteId(entry.id)}
                onCancelDelete={() => setConfirmingDeleteId(null)}
                onDelete={(entry) => void removeAgent(entry)}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="agents-section" aria-labelledby="agents-templates-title" data-testid="agents-templates-list">
        <div className="agents-section-head">
          <div>
            <h2 id="agents-templates-title">{t("agents.templates.title")}</h2>
            <p>{t("agents.templates.lede")}</p>
          </div>
        </div>
        <ul className="agents-grid agents-template-grid">
          {templates.map((template) => {
            const added = addedByTemplate[template.id];
            return (
              <li className="agents-card agents-template-card" key={template.id} data-testid="template-card" data-template={template.id}>
                <div className="agents-card-head">
                  <span className="agents-tile" aria-hidden="true">
                    <ModeIcon name={templateIcon(template)} size={19} strokeWidth={1.9} />
                  </span>
                  <div className="agents-card-title">
                    <h3>{template.label}</h3>
                    <p>{template.role}</p>
                  </div>
                </div>
                <p className="agents-copy">{template.guidance.whatItIsFor}</p>
                <p className="agents-copy agents-copy-strong">{template.guidance.whenToPick}</p>
                <ul className="agents-sample-list">
                  {template.guidance.sampleAsks.slice(0, 2).map((ask) => (
                    <li key={ask}>{ask}</li>
                  ))}
                </ul>
                <p className="agents-tools-summary" data-testid="template-tools-summary">
                  {t("agents.templates.toolsSummary", { n: template.suggestedToolKeys.length, tools: toolsSummary(template.suggestedToolKeys) })}
                </p>
                <div className="agents-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={templateBusyId !== null}
                    onClick={() => void addTemplate(template)}
                    data-testid="template-add"
                    aria-label={t("agents.templates.addAria", { label: template.label })}
                  >
                    {templateBusyId === template.id ? t("agents.templates.adding") : t("agents.templates.add")}
                  </button>
                  {added ? (
                    <span className="agents-added" data-testid="template-added-actions">
                      <Link href={unifiedAgentHref(unifiedAgentNavHandle(sortedAgents, added))} data-testid="template-added-open">
                        {t("agents.page.openChat")}
                      </Link>
                      <Link href={`/agents/${added.id}`} data-testid="template-added-edit">
                        {t("agents.page.edit")}
                      </Link>
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="agents-section" aria-labelledby="agents-brief-title" data-testid="agents-brief-section">
        <div className="agents-section-head">
          <div>
            <h2 id="agents-brief-title">{t("agents.brief.title")}</h2>
            <p>{t("agents.brief.lede")}</p>
          </div>
        </div>
        <form
          className="agents-brief-form"
          onSubmit={(event) => {
            event.preventDefault();
            void propose();
          }}
        >
          <label className="field">
            <span className="label">{t("agents.brief.label")}</span>
            <textarea
              className="input"
              rows={4}
              value={brief}
              maxLength={2000}
              placeholder={t("agents.brief.placeholder")}
              onChange={(event) => setBrief(event.target.value)}
              data-testid="agents-brief-input"
            />
          </label>
          <div className="agents-form-foot">
            <p className="agents-muted">{t("agents.brief.hint")}</p>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={briefBusy || brief.trim().length === 0}
              data-testid="agents-brief-submit"
            >
              {briefBusy ? t("agents.brief.proposing") : t("agents.brief.propose")}
            </button>
          </div>
        </form>

        {proposalSummary ? (
          <p className="agents-notice" data-testid="agents-brief-summary">
            {proposalSummary}
          </p>
        ) : null}

        {drafts.length > 0 ? (
          <>
            <ul className="agents-draft-list" data-testid="agents-proposed-list">
              {drafts.map((draft) => (
                <li className="agents-card agents-draft-card" key={draft.id} data-testid="proposed-draft-card">
                  <label className="agents-draft-include">
                    <input
                      type="checkbox"
                      checked={draft.include}
                      onChange={(event) => updateDraft(draft.id, { include: event.target.checked })}
                      data-testid="proposed-draft-include"
                    />
                    <span>{t("agents.brief.include")}</span>
                  </label>
                  <p className="agents-copy agents-copy-strong" data-testid="proposed-draft-rationale">
                    {draft.rationale}
                  </p>
                  <div className="agent-field-grid">
                    <label className="field">
                      <span className="label">{t("agents.editor.name")}</span>
                      <input
                        className="input"
                        value={draft.name}
                        maxLength={60}
                        onChange={(event) => updateDraft(draft.id, { name: event.target.value })}
                        data-testid="proposed-draft-name"
                      />
                    </label>
                    <label className="field">
                      <span className="label">{t("agents.editor.role")}</span>
                      <input
                        className="input"
                        value={draft.role}
                        maxLength={120}
                        onChange={(event) => updateDraft(draft.id, { role: event.target.value })}
                        data-testid="proposed-draft-role"
                      />
                    </label>
                  </div>
                  <label className="field">
                    <span className="label">{t("agents.editor.prompt")}</span>
                    <textarea
                      className="input"
                      rows={4}
                      value={draft.prompt}
                      maxLength={8000}
                      onChange={(event) => updateDraft(draft.id, { prompt: event.target.value })}
                      data-testid="proposed-draft-prompt"
                    />
                  </label>
                  <label className="field agents-tier-field">
                    <span className="label">{t("agents.editor.tier")}</span>
                    <select
                      className="input"
                      value={draft.tier}
                      onChange={(event) => updateDraft(draft.id, { tier: event.target.value as AgentModelTier })}
                      data-testid="proposed-draft-tier"
                    >
                      {TIERS.map((tier) => (
                        <option key={tier} value={tier}>
                          {t(`agents.tiers.${tier}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                </li>
              ))}
            </ul>
            <div className="agents-form-foot agents-install-foot">
              <p className="agents-muted">{t("agents.brief.installHint")}</p>
              <button
                type="button"
                className="btn btn-primary"
                disabled={installBusy || drafts.every((draft) => !draft.include)}
                onClick={() => void installSelected()}
                data-testid="agents-brief-install"
              >
                {installBusy ? t("agents.brief.installing") : t("agents.brief.install")}
              </button>
            </div>
          </>
        ) : null}
      </section>
    </main>
  );
}
