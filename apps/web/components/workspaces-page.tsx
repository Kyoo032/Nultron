"use client";

import { useEffect, useState } from "react";
import { PRODUCT_MODES, type ProductMode } from "@agentforge/core/product-modes";
import { WORKSPACE_TEMPLATES } from "@agentforge/core/templates";
import { DeskDeleteButton, DeskDeleteNote, deskDeleteErrorMessage } from "@/components/desk-delete-control";
import { ModeHeader } from "@/components/mode-header";
import { Badge, Button, Card, Chip, Field, Input, List } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { useRouter } from "@/lib/nav";
import { labeled } from "@/lib/ui-copy";

type Workspace = {
  id: string;
  name: string;
  slug: string;
  templatePack?: string | null;
  productModes?: ProductMode[];
  protected?: boolean;
};

function templateLabel(id: string | null | undefined): string | null {
  if (!id) {
    return null;
  }
  const fallback = WORKSPACE_TEMPLATES.find((entry) => entry.id === id)?.label ?? id;
  return labeled(`workspaces.template.${id}`, fallback);
}

function sameModes(a: ProductMode[], b: ProductMode[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const left = new Set(a);
  return b.every((id) => left.has(id));
}

function withChat(list: ProductMode[]): ProductMode[] {
  return list.includes("chat") ? list : ["chat", ...list];
}

export function WorkspacesPage() {
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [templatePack, setTemplatePack] = useState<string | null>(null);
  const [selectedModes, setSelectedModes] = useState<ProductMode[]>(["chat"]);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editModes, setEditModes] = useState<ProductMode[]>([]);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");

  async function reload() {
    const payload = await apiFetch("/api/v1/workspaces").then((res) => res.json());
    setWorkspaces(payload.workspaces ?? []);
    setCurrentId(payload.currentWorkspaceId ?? null);
  }

  useEffect(() => {
    void reload();
  }, []);

  function applyPreset(id: string | null) {
    setTemplatePack(id);
    if (!id) {
      setSelectedModes(["chat"]);
      return;
    }
    const preset = WORKSPACE_TEMPLATES.find((entry) => entry.id === id);
    setSelectedModes(preset ? [...preset.productModes] : ["chat"]);
  }

  function toggleMode(list: ProductMode[], id: ProductMode, setter: (next: ProductMode[]) => void) {
    if (id === "chat") {
      return;
    }
    setter(list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);
  }

  function openCreate() {
    setError(null);
    setEditingId(null);
    setDeletingId(null);
    applyPreset(null);
    setName("");
    setCreating(true);
  }

  function closeCreate() {
    setCreating(false);
    applyPreset(null);
    setName("");
  }

  function openEditor(workspace: Workspace) {
    const modes = workspace.productModes ?? [];
    setError(null);
    setCreating(false);
    setDeletingId(null);
    if (editingId === workspace.id) {
      setEditingId(null);
      return;
    }
    setEditingId(workspace.id);
    setEditName(workspace.name);
    setEditModes(modes.length ? [...modes] : ["chat"]);
  }

  function openDelete(workspace: Workspace) {
    if (workspace.protected || workspace.slug === "home") {
      return;
    }
    setError(null);
    setCreating(false);
    setEditingId(null);
    setDeletingId(deletingId === workspace.id ? null : workspace.id);
    setDeleteConfirm("");
  }

  async function createWorkspace(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const body: { name: string; templatePack?: string; productModes: ProductMode[] } = {
      name,
      productModes: withChat(selectedModes),
    };
    if (templatePack) {
      body.templatePack = templatePack;
    }
    const created = await apiFetch("/api/v1/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((res) => res.json());
    if (created.error) {
      setError(created.error.message ?? created.error.code ?? t("workspaces.errors.create"));
      return;
    }
    closeCreate();
    router.push("/chat");
    router.refresh();
  }

  async function openWorkspace(id: string) {
    await apiFetch(`/api/v1/workspaces/${id}/select`, { method: "POST" });
    router.push("/chat");
    router.refresh();
  }

  async function saveDesk(id: string, originalName: string, originalModes: ProductMode[]) {
    setError(null);
    const trimmed = editName.trim();
    if (!trimmed) {
      setError(t("workspaces.nameRequired"));
      return;
    }
    const modes = withChat(editModes);
    const saved = await apiFetch(`/api/v1/workspaces/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: trimmed, productModes: modes }),
    }).then((res) => res.json());
    if (saved.error) {
      setError(saved.error.message ?? t("workspaces.errors.update"));
      return;
    }
    setEditingId(null);
    await reload();
    if (id === currentId && (trimmed !== originalName || !sameModes(modes, originalModes))) {
      router.refresh();
    }
  }

  async function deleteDesk(workspace: Workspace) {
    setError(null);
    if (workspace.protected || workspace.slug === "home") {
      setError(t("workspaces.errors.protected"));
      return;
    }
    if (deleteConfirm.trim() !== workspace.name) {
      setError(t("workspaces.errors.confirmName"));
      return;
    }
    const deleted = await apiFetch(`/api/v1/workspaces/${workspace.id}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmName: deleteConfirm.trim() }),
    }).then((res) => res.json());
    if (deleted.error) {
      setError(deskDeleteErrorMessage(deleted.error));
      return;
    }
    setDeletingId(null);
    setDeleteConfirm("");
    await reload();
    router.refresh();
  }

  return (
    <main className="mx-auto max-w-read px-6 py-8 text-[var(--ink)]">
      <ModeHeader
        icon="workspaces"
        title={t("workspaces.title")}
        shapes={false}
        outcomeTestId="workspaces-lede"
        outcome={t("workspaces.lede")}
      />
      {creating ? (
        <Card padded className="mt-6">
          <form
            onSubmit={(event) => void createWorkspace(event)}
            className="space-y-4"
            data-testid="workspace-create-form"
          >
            <fieldset>
              <legend className="text-control font-semibold text-[var(--ink)]">{t("workspaces.templateLegend")}</legend>
              <div className="mt-2 flex flex-wrap gap-2" data-testid="workspace-template-picker">
                <Chip
                  data-testid="workspace-template-blank"
                  pressed={templatePack === null}
                  data-selected={templatePack === null ? "true" : "false"}
                  onClick={() => applyPreset(null)}
                >
                  {t("workspaces.blank")}
                </Chip>
                {WORKSPACE_TEMPLATES.map((template) => {
                  const selected = templatePack === template.id;
                  return (
                    <Chip
                      key={template.id}
                      data-testid={`workspace-template-${template.id}`}
                      pressed={selected}
                      data-selected={selected ? "true" : "false"}
                      title={labeled(`workspaces.templateDescription.${template.id}`, template.description)}
                      onClick={() => applyPreset(template.id)}
                    >
                      {labeled(`workspaces.template.${template.id}`, template.label)}
                    </Chip>
                  );
                })}
              </div>
            </fieldset>
            <fieldset>
              <legend className="text-control font-semibold text-[var(--ink)]">{t("workspaces.modes")}</legend>
              <div className="mt-2 flex flex-wrap gap-2" data-testid="workspace-mode-picker">
                {PRODUCT_MODES.map((mode) => {
                  const on = selectedModes.includes(mode.id);
                  return (
                    <Chip
                      key={mode.id}
                      data-testid={`workspace-mode-${mode.id}`}
                      pressed={on}
                      disabled={mode.id === "chat"}
                      onClick={() => toggleMode(selectedModes, mode.id, setSelectedModes)}
                    >
                      {labeled(`workspaces.mode.${mode.id}`, mode.label)}
                    </Chip>
                  );
                })}
              </div>
            </fieldset>
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[12rem] flex-1">
                <Field label={t("workspaces.name")}>
                  <Input
                    placeholder={t("workspaces.namePlaceholder")}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                    data-testid="workspace-name"
                  />
                </Field>
              </div>
              <Button type="submit" variant="primary" data-testid="create-workspace">
                {t("workspaces.create")}
              </Button>
              <Button variant="ghost" data-testid="cancel-create-workspace" onClick={closeCreate}>
                {t("workspaces.cancel")}
              </Button>
            </div>
          </form>
        </Card>
      ) : (
        <div className="mt-6">
          <Button variant="primary" data-testid="create-new-workspace" onClick={openCreate}>
            {t("workspaces.createNew")}
          </Button>
        </div>
      )}
      {error ? (
        <p className="mt-3 text-control text-[var(--danger)]" role="alert">
          {error}
        </p>
      ) : null}
      <DeskDeleteNote />
      <Card className="mt-6">
        <List data-testid="workspace-list">
          {workspaces.map((workspace) => {
            const packLabel = templateLabel(workspace.templatePack);
            const modes = workspace.productModes ?? [];
            const dirty = editName.trim() !== workspace.name || !sameModes(withChat(editModes), withChat(modes));
            return (
              <li key={workspace.id} className="border-t border-[var(--line)] px-4 py-3 first:border-t-0">
                {/*
                  Wraps: at 375 px the three actions (Edit, Delete, Open) used to take 160 px of a 250 px
                  card, and a name like "edit-idor-cd22b72e" broke into three hyphenated lines beside
                  them. The name now keeps a readable line and the actions drop under it when it cannot.
                */}
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="min-w-0 flex-1 basis-44 break-words">
                    <p className="font-medium text-[var(--ink)]">
                      {workspace.name}
                      {packLabel ? (
                        <Badge size="sm" tone="neutral" className="ml-2 align-middle">
                          {packLabel}
                        </Badge>
                      ) : null}
                    </p>
                    <p className="text-label text-[var(--ink-3)]">
                      {workspace.id === currentId ? t("workspaces.currentPrefix") : ""}
                      {modes
                        .map((id) =>
                          labeled(`workspaces.mode.${id}`, PRODUCT_MODES.find((mode) => mode.id === id)?.label ?? id),
                        )
                        .join(", ")}
                    </p>
                  </div>
                  <div className="ml-auto flex shrink-0 gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => openEditor(workspace)}
                      data-testid="edit-workspace-modes"
                    >
                      {t("workspaces.edit")}
                    </Button>
                    <DeskDeleteButton workspace={workspace} onOpen={() => openDelete(workspace)} />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void openWorkspace(workspace.id)}
                      data-testid="open-workspace"
                    >
                      {t("workspaces.open")}
                    </Button>
                  </div>
                </div>
                {editingId === workspace.id ? (
                  <div className="mt-4 space-y-3 border-t border-[var(--line)] pt-3">
                    <Field label={t("workspaces.name")}>
                      <Input
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        data-testid="workspace-edit-name"
                      />
                    </Field>
                    <div>
                      <p className="text-control font-semibold text-[var(--ink)]">{t("workspaces.modes")}</p>
                      <div className="mt-2 flex flex-wrap gap-2" data-testid="workspace-edit-modes">
                        {PRODUCT_MODES.map((mode) => {
                          const on = editModes.includes(mode.id);
                          return (
                            <Chip
                              key={mode.id}
                              data-testid={`workspace-edit-mode-${mode.id}`}
                              disabled={mode.id === "chat"}
                              pressed={on}
                              onClick={() => toggleMode(editModes, mode.id, setEditModes)}
                            >
                              {labeled(`workspaces.mode.${mode.id}`, mode.label)}
                            </Chip>
                          );
                        })}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="save-workspace-modes"
                        disabled={!dirty || !editName.trim()}
                        onClick={() => void saveDesk(workspace.id, workspace.name, modes)}
                      >
                        {t("workspaces.save")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="cancel-workspace-modes"
                        onClick={() => setEditingId(null)}
                      >
                        {t("workspaces.cancel")}
                      </Button>
                    </div>
                  </div>
                ) : null}
                {deletingId === workspace.id ? (
                  <div
                    className="mt-4 space-y-3 rounded-control border border-[var(--danger)]/35 bg-[var(--danger-soft)] p-3"
                    data-testid="delete-workspace-confirm"
                  >
                    <p className="text-control text-[var(--ink)]">
                      {t("workspaces.deleteConfirm", { name: workspace.name })}
                    </p>
                    <Input
                      value={deleteConfirm}
                      onChange={(event) => setDeleteConfirm(event.target.value)}
                      placeholder={workspace.name}
                      data-testid="delete-workspace-confirm-name"
                      autoComplete="off"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        tone="danger"
                        size="sm"
                        data-testid="delete-workspace-confirm-submit"
                        disabled={deleteConfirm.trim() !== workspace.name}
                        onClick={() => void deleteDesk(workspace)}
                      >
                        {t("workspaces.deleteDesk")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="delete-workspace-cancel"
                        onClick={() => {
                          setDeletingId(null);
                          setDeleteConfirm("");
                        }}
                      >
                        {t("workspaces.cancel")}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </List>
      </Card>
    </main>
  );
}
