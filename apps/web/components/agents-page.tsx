"use client";

import { useMemo, useState } from "react";
import type {
  AgentModelTier,
  AgentTemplate,
  ProposedAgentDraft,
  UnifiedAgentView,
} from "@agentforge/core";
import { AgentEditor } from "@/components/agent-editor";
import { ModeIcon, isModeIconName, type ModeIconName } from "@/components/mode-icons";
import { NultronMascot } from "@/components/nultron/nultron-mascot";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHead,
  EmptyState,
  Field,
  IconTile,
  Input,
  SearchInput,
  Select,
  Stepper,
  type StepperStep,
  Switch,
  Textarea,
} from "@/components/ui";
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

const MAX_INSTALL_DRAFTS = 8;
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

function draftIcon(draft: EditableDraft): ModeIconName {
  const candidate = draft.templateId ?? "chat";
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

function FeaturedGeneralistCard({
  agent,
  navHandle,
  assistantName,
}: {
  readonly agent: UnifiedAgentView;
  readonly navHandle?: string;
  readonly assistantName: string;
}) {
  const name = unifiedAgentDisplayName(agent, assistantName);
  return (
    <Card
      as="article"
      padded
      className="agents-featured-card"
      data-testid="agent-card"
      data-agent={agent.id}
      data-slug={agent.slug}
    >
      <div className="agents-featured-body">
        <NultronMascot state="wave" placement="beside" mode="chat" size={64} variant="full" decorative />
        <div className="agents-featured-copy">
          <p className="agents-label">{t("agents.page.generalistLabel")}</p>
          <h3>{name}</h3>
          <p className="agents-card-desc">{agent.role || agent.description}</p>
          <div className="agents-chip-row">
            <Badge tone="accent" data-testid="agent-provenance">
              {provenanceLabel(agent)}
            </Badge>
            <Badge tone="ok" dot data-testid="agent-always">
              {t("agents.page.always")}
            </Badge>
          </div>
        </div>
        <div className="agents-featured-actions">
          <Link
            href={unifiedAgentHref(navHandle ?? agent.slug)}
            data-ui="button"
            data-variant="primary"
            data-testid="agent-open"
            aria-label={t("agents.page.openChatAria", { name })}
          >
            {t("agents.page.openChat")}
          </Link>
        </div>
      </div>
    </Card>
  );
}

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
    <Card
      as="li"
      padded
      className="agents-card"
      data-testid="agent-card"
      data-agent={agent.id}
      data-slug={agent.slug}
    >
      <div className="agents-card-head">
        <IconTile>
          <ModeIcon name={agentIcon(agent)} size={18} strokeWidth={1.85} />
        </IconTile>
        <div className="agents-card-title">
          <h3>{name}</h3>
          <p className="agents-card-desc">{agent.role || agent.description}</p>
        </div>
      </div>

      <div className="agents-chip-row">
        <Badge tone="ok" dot size="sm">
          {t("agents.page.ready")}
        </Badge>
        <Badge tone="neutral" size="sm" data-testid="agent-provenance">
          {provenanceLabel(agent)}
        </Badge>
        {agent.templateUpdated ? (
          <Badge tone="warn" size="sm" data-testid="agent-template-updated">
            {t("agents.templateUpdated.badge")}
          </Badge>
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
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onEdit(agent)}
            data-testid="agent-edit"
            aria-label={t("agents.page.editAria", { name })}
          >
            {t("agents.page.edit")}
          </Button>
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
        <span className="agents-actions-spacer" />
        {agent.canDelete ? (
          confirmingDelete ? (
            <span className="agents-confirm" data-testid="agent-delete-confirm-row">
              <span>{t("agents.page.deleteConfirm")}</span>
              <Button
                variant="secondary"
                size="sm"
                tone="danger"
                disabled={busy}
                busy={busy}
                onClick={() => onDelete(agent)}
                data-testid="agent-delete-confirm"
              >
                {busy ? t("agents.page.deleting") : t("agents.page.confirmDelete")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={onCancelDelete}
                data-testid="agent-delete-cancel"
              >
                {t("agents.page.cancelDelete")}
              </Button>
            </span>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              tone="danger"
              onClick={() => onAskDelete(agent)}
              data-testid="agent-delete"
              aria-label={t("agents.page.deleteAria", { name })}
            >
              {t("agents.page.delete")}
            </Button>
          )
        ) : null}
      </div>
    </Card>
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
  const [search, setSearch] = useState("");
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
  const defaultAgent = useMemo(() => sortedAgents.find((agent) => agent.isDefault) ?? null, [sortedAgents]);
  const query = search.trim().toLowerCase();

  const specialistAgents = useMemo(
    () =>
      sortedAgents.filter((agent) => {
        if (agent.isDefault) {
          return false;
        }
        if (!query) {
          return true;
        }
        const hay = `${agent.name} ${agent.role} ${agent.description} ${agent.templateLabel ?? ""}`.toLowerCase();
        return hay.includes(query);
      }),
    [sortedAgents, query],
  );

  const filteredTemplates = useMemo(
    () =>
      templates.filter((template) => {
        if (!query) {
          return true;
        }
        const hay = `${template.label} ${template.role} ${template.guidance.whatItIsFor}`.toLowerCase();
        return hay.includes(query);
      }),
    [templates, query],
  );

  const editingAgent = params.agentId ? resolveUnifiedAgent(sortedAgents, params.agentId) : undefined;

  const briefSteps = useMemo<readonly StepperStep[]>(() => {
    const installed = Boolean(installNote) && drafts.length === 0;
    const reviewing = drafts.length > 0;
    return [
      {
        id: "brief",
        label: t("agents.brief.steps.brief"),
        sub: t("agents.brief.steps.briefSub"),
        state: briefBusy || reviewing || installed ? "done" : "current",
      },
      {
        id: "proposal",
        label: t("agents.brief.steps.proposal"),
        sub: t("agents.brief.steps.proposalSub", { brand: brand.productName }),
        state: reviewing || installed ? "done" : briefBusy ? "current" : "todo",
      },
      {
        id: "review",
        label: t("agents.brief.steps.review"),
        sub: t("agents.brief.steps.reviewSub"),
        state: installed ? "done" : reviewing ? "current" : "todo",
      },
      {
        id: "add",
        label: t("agents.brief.steps.add"),
        sub: t("agents.brief.steps.addSub"),
        state: installed ? "done" : installBusy ? "current" : "todo",
      },
    ];
  }, [briefBusy, drafts.length, installBusy, installNote, brand.productName]);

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

  const noSearchMatches = query.length > 0 && specialistAgents.length === 0 && filteredTemplates.length === 0;

  return (
    <main className="agents-page" data-testid="agents-page" aria-busy={loading || undefined}>
      <div className="agents-intro-bar" data-ui="page-header">
        <p className="agents-section-lede" data-testid="agents-lede">
          {t("agents.page.lede")}
        </p>
        <div className="agents-intro-actions">
          <SearchInput
            className="agents-search"
            value={search}
            placeholder={t("agents.page.searchPlaceholder")}
            aria-label={t("agents.page.searchAria")}
            onChange={(event) => setSearch(event.target.value)}
            data-testid="agents-search"
          />
          <Button
            variant="secondary"
            onClick={() => setBlankOpen((open) => !open)}
            aria-expanded={blankOpen}
            data-testid="agent-new-blank"
          >
            {t("agents.page.newBlank")}
          </Button>
        </div>
      </div>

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

      <section className="agents-section agents-section-first" aria-labelledby="agents-your-title" data-testid="agents-your-list">
        {defaultAgent ? (
          <FeaturedGeneralistCard
            agent={defaultAgent}
            navHandle={unifiedAgentNavHandle(sortedAgents, defaultAgent)}
            assistantName={assistantName}
          />
        ) : null}

        {blankOpen ? (
          <Card padded className="agents-blank-card">
            <form
              className="agents-blank-form"
              data-testid="agent-blank-form"
              onSubmit={(event) => {
                event.preventDefault();
                void createBlank();
              }}
            >
              <div className="agent-field-grid">
                <Field label={t("agents.editor.name")}>
                  <Input
                    value={blank.name}
                    maxLength={60}
                    onChange={(event) => setBlank((current) => ({ ...current, name: event.target.value }))}
                    data-testid="agent-blank-name"
                  />
                </Field>
                <Field label={t("agents.editor.role")}>
                  <Input
                    value={blank.role}
                    maxLength={120}
                    onChange={(event) => setBlank((current) => ({ ...current, role: event.target.value }))}
                    data-testid="agent-blank-role"
                  />
                </Field>
              </div>
              <Field label={t("agents.editor.prompt")}>
                <Textarea
                  rows={4}
                  value={blank.prompt}
                  maxLength={8000}
                  onChange={(event) => setBlank((current) => ({ ...current, prompt: event.target.value }))}
                  data-testid="agent-blank-prompt"
                />
              </Field>
              <div className="agents-form-foot">
                <Field label={t("agents.editor.tier")} className="agents-tier-field">
                  <Select
                    value={blank.tier}
                    onChange={(event) => setBlank((current) => ({ ...current, tier: event.target.value as AgentModelTier }))}
                    data-testid="agent-blank-tier"
                  >
                    {TIERS.map((tier) => (
                      <option key={tier} value={tier}>
                        {t(`agents.tiers.${tier}`)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button
                  type="submit"
                  variant="primary"
                  busy={blankBusy}
                  disabled={blankBusy || !blank.name.trim() || !blank.prompt.trim()}
                  data-testid="agent-blank-create"
                >
                  {blankBusy ? t("agents.page.creating") : t("agents.page.createBlank")}
                </Button>
              </div>
            </form>
          </Card>
        ) : null}

        <div className="agents-section-head">
          <div className="agents-section-title-group">
            <h2 id="agents-your-title">{t("agents.page.specialistsTitle")}</h2>
            <Badge>{specialistAgents.length}</Badge>
          </div>
          <p className="agents-muted">{t("agents.page.sandboxScope")}</p>
        </div>

        {loading && sortedAgents.length === 0 ? (
          <p className="agents-muted" data-testid="agents-loading">
            {t("agents.page.loading")}
          </p>
        ) : noSearchMatches ? (
          <Card>
            <EmptyState
              title={t("agents.page.noMatchesTitle")}
              description={t("agents.page.noMatchesBody")}
              actions={
                <Button variant="secondary" onClick={() => setSearch("")}>
                  {t("agents.page.clearSearch")}
                </Button>
              }
            />
          </Card>
        ) : (
          <ul className="agents-grid">
            {specialistAgents.map((agent) => (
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
            {!query ? (
              <Card as="li" padded className="agents-card agents-card-dashed">
                <IconTile>
                  <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </IconTile>
                <div className="agents-card-title">
                  <h3>{t("agents.page.hireFromBriefTitle")}</h3>
                  <p className="agents-card-desc">
                    {t("agents.page.hireFromBriefBody", { brand: brand.productName })}
                  </p>
                </div>
                <div className="agents-actions">
                  <a href="#agents-brief-section" data-ui="button" data-variant="secondary" data-size="sm">
                    {t("agents.page.hireFromBriefAction")}
                  </a>
                </div>
              </Card>
            ) : null}
          </ul>
        )}
      </section>

      <section className="agents-section" aria-labelledby="agents-templates-title" data-testid="agents-templates-list">
        <div className="agents-section-head">
          <div>
            <div className="agents-section-title-group">
              <h2 id="agents-templates-title">{t("agents.templates.title")}</h2>
              <Badge>{filteredTemplates.length}</Badge>
            </div>
            <p className="agents-section-lede">{t("agents.templates.lede")}</p>
          </div>
        </div>
        <ul className="agents-grid">
          {filteredTemplates.map((template) => {
            const added = addedByTemplate[template.id];
            return (
              <Card
                as="li"
                padded
                className="agents-card"
                key={template.id}
                data-testid="template-card"
                data-template={template.id}
              >
                <div className="agents-card-head">
                  <IconTile>
                    <ModeIcon name={templateIcon(template)} size={18} strokeWidth={1.85} />
                  </IconTile>
                  <div className="agents-card-title">
                    <h3>{template.label}</h3>
                    <p className="agents-card-desc">{template.role}</p>
                  </div>
                </div>
                <p className="agents-card-desc">{template.guidance.whatItIsFor}</p>
                <details className="agents-disclosure">
                  <summary>{t("agents.templates.detailsToggle", { n: template.suggestedToolKeys.length })}</summary>
                  <div className="agents-disclosure-body">
                    <p className="agents-card-desc">{template.guidance.whenToPick}</p>
                    <ul className="agents-sample-list">
                      {template.guidance.sampleAsks.slice(0, 2).map((ask) => (
                        <li key={ask}>{ask}</li>
                      ))}
                    </ul>
                    <p className="agents-tools-summary" data-testid="template-tools-summary">
                      {t("agents.templates.toolsSummary", {
                        n: template.suggestedToolKeys.length,
                        tools: toolsSummary(template.suggestedToolKeys),
                      })}
                    </p>
                  </div>
                </details>
                <div className="agents-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={templateBusyId === template.id}
                    disabled={templateBusyId !== null}
                    onClick={() => void addTemplate(template)}
                    data-testid="template-add"
                    aria-label={t("agents.templates.addAria", { label: template.label })}
                  >
                    {templateBusyId === template.id ? t("agents.templates.adding") : t("agents.templates.add")}
                  </Button>
                  {added ? (
                    <span className="agents-added" data-testid="template-added-actions">
                      <Link
                        href={unifiedAgentHref(unifiedAgentNavHandle(sortedAgents, added))}
                        className="agents-link-action"
                        data-testid="template-added-open"
                      >
                        {t("agents.page.openChat")}
                      </Link>
                      <Link href={`/agents/${added.id}`} className="agents-link-action" data-testid="template-added-edit">
                        {t("agents.page.edit")}
                      </Link>
                    </span>
                  ) : null}
                </div>
              </Card>
            );
          })}
        </ul>
      </section>

      <section
        id="agents-brief-section"
        className="agents-section"
        aria-labelledby="agents-brief-title"
        data-testid="agents-brief-section"
      >
        <div className="agents-section-head">
          <div>
            <h2 id="agents-brief-title">{t("agents.brief.title")}</h2>
            <p className="agents-section-lede">{t("agents.brief.lede")}</p>
          </div>
        </div>

        <Stepper steps={briefSteps} aria-label={t("agents.brief.stepperAria")} className="agents-brief-stepper" />

        <Card>
          <CardHead title={t("agents.brief.label")} sub={t("agents.brief.hint")} level={3} />
          <CardBody>
            <form
              className="agents-brief-form"
              onSubmit={(event) => {
                event.preventDefault();
                void propose();
              }}
            >
              <Field label={t("agents.brief.label")}>
                <Textarea
                  rows={4}
                  value={brief}
                  maxLength={2000}
                  placeholder={t("agents.brief.placeholder")}
                  onChange={(event) => setBrief(event.target.value)}
                  data-testid="agents-brief-input"
                />
              </Field>
              <div className="agents-form-foot">
                <p className="agents-muted">{t("agents.brief.hint")}</p>
                <Button
                  type="submit"
                  variant="secondary"
                  busy={briefBusy}
                  disabled={briefBusy || brief.trim().length === 0}
                  data-testid="agents-brief-submit"
                >
                  {briefBusy ? t("agents.brief.proposing") : t("agents.brief.propose")}
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>

        {proposalSummary ? (
          <p className="agents-notice" data-testid="agents-brief-summary">
            {proposalSummary}
          </p>
        ) : null}

        {drafts.length > 0 ? (
          <>
            <ul className="agents-draft-list" data-testid="agents-proposed-list">
              {drafts.map((draft) => (
                <Card as="li" padded className="agents-card" key={draft.id} data-testid="proposed-draft-card">
                  <div className="agents-draft-head">
                    <div className="agents-card-head">
                      <IconTile>
                        <ModeIcon name={draftIcon(draft)} size={18} strokeWidth={1.85} />
                      </IconTile>
                      <div className="agents-card-title">
                        <h3>{draft.name || t("agents.provenance.custom")}</h3>
                        <Badge tone="accent" size="sm">
                          {t("agents.brief.proposedBadge")}
                        </Badge>
                      </div>
                    </div>
                    <Switch
                      checked={draft.include}
                      onCheckedChange={(checked) => updateDraft(draft.id, { include: checked })}
                      label={t("agents.brief.include")}
                      data-testid="proposed-draft-include"
                    />
                  </div>

                  <p className="agents-card-desc" data-testid="proposed-draft-rationale">
                    {draft.rationale}
                  </p>

                  <div className="agent-field-grid">
                    <Field label={t("agents.editor.name")}>
                      <Input
                        value={draft.name}
                        maxLength={60}
                        onChange={(event) => updateDraft(draft.id, { name: event.target.value })}
                        data-testid="proposed-draft-name"
                      />
                    </Field>
                    <Field label={t("agents.editor.role")}>
                      <Input
                        value={draft.role}
                        maxLength={120}
                        onChange={(event) => updateDraft(draft.id, { role: event.target.value })}
                        data-testid="proposed-draft-role"
                      />
                    </Field>
                  </div>

                  <details className="agents-disclosure">
                    <summary>{t("agents.brief.advancedToggle")}</summary>
                    <div className="agents-disclosure-body">
                      <Field label={t("agents.editor.prompt")}>
                        <Textarea
                          rows={4}
                          value={draft.prompt}
                          maxLength={8000}
                          onChange={(event) => updateDraft(draft.id, { prompt: event.target.value })}
                          data-testid="proposed-draft-prompt"
                        />
                      </Field>
                      <Field label={t("agents.editor.tier")} className="agents-tier-field">
                        <Select
                          value={draft.tier}
                          onChange={(event) => updateDraft(draft.id, { tier: event.target.value as AgentModelTier })}
                          data-testid="proposed-draft-tier"
                        >
                          {TIERS.map((tier) => (
                            <option key={tier} value={tier}>
                              {t(`agents.tiers.${tier}`)}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </div>
                  </details>
                </Card>
              ))}
            </ul>
            <div className="agents-form-foot agents-install-foot">
              <p className="agents-muted">{t("agents.brief.installHint")}</p>
              <Button
                variant="primary"
                busy={installBusy}
                disabled={installBusy || drafts.every((draft) => !draft.include)}
                onClick={() => void installSelected()}
                data-testid="agents-brief-install"
              >
                {installBusy ? t("agents.brief.installing") : t("agents.brief.install")}
              </Button>
            </div>
          </>
        ) : null}
      </section>

      <section className="agents-section" aria-labelledby="agents-guardrails-title" data-testid="agents-guardrails">
        <div className="agents-section-head">
          <h2 id="agents-guardrails-title">{t("agents.guardrails.title")}</h2>
          <Link href="/mcp" className="agents-link-action">
            {t("agents.guardrails.link")}
          </Link>
        </div>
        <Card>
          <CardBody className="agents-guardrails-grid">
            <div>
              <b className="agents-guardrail-title">{t("agents.guardrails.readOnlyTitle")}</b>
              <p className="agents-guardrail-body">{t("agents.guardrails.readOnlyBody")}</p>
            </div>
            <div>
              <b className="agents-guardrail-title">{t("agents.guardrails.sandboxTitle")}</b>
              <p className="agents-guardrail-body">{t("agents.guardrails.sandboxBody")}</p>
            </div>
            <div>
              <b className="agents-guardrail-title">{t("agents.guardrails.injectionTitle")}</b>
              <p className="agents-guardrail-body">{t("agents.guardrails.injectionBody")}</p>
            </div>
          </CardBody>
        </Card>
      </section>
    </main>
  );
}
