import {
  ApiError,
  canAdminister,
  isServerMode,
  isWorkspaceTemplateId,
  productModesForTemplate,
  resolveWorkspaceModes,
  HOME_WORKSPACE_SLUG,
  reportAuditEvent,
  type ProductMode,
  type TenantContext,
} from "@agentforge/core";
import { validateProductModes } from "@agentforge/core/product-modes";
import {
  createLocalWorkspace,
  db,
  deleteLocalWorkspace,
  listLocalWorkspaces,
  sql,
} from "@agentforge/db";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { dropWorkspaceSettings, loadSettings, saveSettings } from "../settings-store";
import { channelStore } from "../channels/store";
import { dropDelegationsForWorkspace } from "../delegation/session-store";
import { mcpStore } from "../mcp/store";
import { purgeDeskFiles } from "../desk-files/store";
import { inboxStore } from "../inbox/db";
import { emailStore } from "../channels/email/db";
import { forgetFolderMount, purgeFolderProposals } from "../folder-root";
import { getTenant } from "../tenant";
import { writeSelectedWorkspaceId, workspaceCookie } from "../workspace";

/**
 * A new desk starts with the gateway key of the desk it was created from.
 *
 * Creating a desk selects it (below), and the gate is derived from the selected desk's key. A new
 * desk with an empty slice therefore closed the gate on an install that had a working key, and the
 * renderer then showed only the key form: no rail, no desk switcher, no way back to Default. The
 * key is the same tenant's and the gate verdict is keyed by its fingerprint, so the copy opens
 * under the verdict the key already has. Only the gateway key is carried; the desk can still save a
 * different key of its own, and "forget my key" still clears every desk.
 */
function inheritGatewayKey(tenant: Pick<TenantContext, "tenantId" | "workspaceId">, workspaceId: string): void {
  const key = loadSettings(tenant).openaiApiKey?.trim();
  if (!key) {
    return;
  }
  saveSettings({ openaiApiKey: key }, { tenantId: tenant.tenantId, workspaceId });
}

function serializeWorkspace(row: {
  id: string;
  name: string;
  slug: string;
  templatePack?: string | null;
  productModes?: string[] | null;
}) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    templatePack: row.templatePack ?? null,
    productModes: resolveWorkspaceModes(row.productModes),
    protected: row.slug === HOME_WORKSPACE_SLUG,
  };
}

export async function handleGetWorkspaces(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const rows = await listLocalWorkspaces(db, tenant.organizationId);
    return jsonOk({
      workspaces: rows.map(serializeWorkspace),
      currentWorkspaceId: tenant.workspaceId,
    });
  } catch (error) {
    return jsonError(error);
  }
}

function requireValidProductModes(raw: unknown): ProductMode[] {
  const checked = validateProductModes(raw);
  if (!checked.ok) {
    throw new ApiError("invalid_request", `Unknown product mode(s): ${checked.invalid.join(", ")}`, 400);
  }
  if (checked.modes.length === 0) {
    throw new ApiError("invalid_request", "Select at least one product surface", 400);
  }
  return checked.modes;
}

export async function handlePostWorkspaces(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = (request.body ?? {}) as { name?: string; templatePack?: string; productModes?: unknown };
    const name = body.name?.trim();
    if (!name) {
      return jsonOk({ error: { code: "invalid", message: "Name is required" } }, 400);
    }
    const templatePack = body.templatePack?.trim();
    if (templatePack && !isWorkspaceTemplateId(templatePack)) {
      return jsonOk({ error: { code: "unknown_template_pack", message: "Unknown workspace template" } }, 400);
    }
    const productModes =
      body.productModes != null
        ? requireValidProductModes(body.productModes)
        : productModesForTemplate(templatePack || null);
    // `tenant.userId`, not `createLocalWorkspace`'s `local-owner` default: on the hosted server that
    // row does not exist, so the desk-membership insert inside it failed its foreign key and this
    // route 500'd for every signed-in tenant. The desk has to belong to the signed-in user in any
    // case, which is the same fix.
    const workspace = await createLocalWorkspace(
      db,
      tenant.organizationId,
      name,
      templatePack || undefined,
      productModes,
      tenant.userId,
    );
    inheritGatewayKey(tenant, workspace.id);
    writeSelectedWorkspaceId(workspace.id);
    return jsonOk({ workspace: serializeWorkspace(workspace), seeded: false }, 201, [workspaceCookie(workspace.id)]);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleSelectWorkspace(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const workspaceId = request.params.workspaceId;
    const rows = await listLocalWorkspaces(db, tenant.organizationId);
    const found = rows.find((row) => row.id === workspaceId);
    if (!found) {
      return jsonOk({ error: { code: "not_found", message: "Workspace not found" } }, 404);
    }
    writeSelectedWorkspaceId(found.id);
    return jsonOk({ workspace: { id: found.id, name: found.name, slug: found.slug } }, 200, [
      workspaceCookie(found.id),
    ]);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePatchWorkspace(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const workspaceId = request.params.workspaceId;
    const body = (request.body ?? {}) as { name?: string; productModes?: unknown };
    const productModes = body.productModes != null ? requireValidProductModes(body.productModes) : undefined;
    const updated = sql
      .transaction(() => {
        const existing = sql
          .prepare(
            "SELECT id, name, slug, template_pack, product_modes FROM workspaces WHERE id = ? AND organization_id = ? LIMIT 1",
          )
          .get(workspaceId, tenant.organizationId) as
          | { id: string; name: string; slug: string; template_pack: string | null; product_modes: string | null }
          | undefined;
        if (!existing) {
          return null;
        }
        const nextName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing.name;
        const storedModes = productModes ? JSON.stringify(productModes) : existing.product_modes;
        sql
          .prepare("UPDATE workspaces SET name = ?, product_modes = ? WHERE id = ? AND organization_id = ?")
          .run(nextName, storedModes, workspaceId, tenant.organizationId);
        let parsedModes: string[] | null = null;
        if (storedModes) {
          try {
            parsedModes = JSON.parse(storedModes) as string[];
          } catch {
            parsedModes = null;
          }
        }
        return {
          id: existing.id,
          name: nextName,
          slug: existing.slug,
          templatePack: existing.template_pack ?? null,
          productModes: parsedModes,
        };
      })
      .immediate();
    if (!updated) {
      return jsonOk({ error: { code: "not_found", message: "Workspace not found" } }, 404);
    }
    return jsonOk({
      workspace: serializeWorkspace(updated),
    });
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * `403` code for a person who is not an owner or an admin asking to delete a desk on the hosted
 * server. Exported so the renderer's courtesy (it hides the button) and the tests name the same code.
 */
export const WORKSPACE_DELETE_FORBIDDEN_CODE = "workspace_delete_forbidden";
const WORKSPACE_DELETE_FORBIDDEN_MESSAGE = "Only an owner or an admin can delete a desk.";

/** Injected like `ServerModeDeps` in `./settings.ts`, so a test can exercise hosted behaviour without the env flag. */
export type WorkspaceDeleteDeps = { isServerMode?: () => boolean };

/**
 * Delete a desk and everything on it.
 *
 * Hosted, that is the company's decision, not any one person's: a desk holds every person's threads,
 * which are private to them and are removed with it, so only an owner or an admin may ask
 * (`canAdminister`). A member and a builder get `403 workspace_delete_forbidden`, checked after the desk
 * is found and before its name is asked for, so a refused caller learns nothing from a wrong name. Off
 * server mode a desk has one person and there is no role check at all, exactly as before.
 *
 * Creating and renaming a desk are not role-checked here (neither destroys anything).
 */
export async function handleDeleteWorkspace(request: HostRequest, deps: WorkspaceDeleteDeps = {}): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const workspaceId = request.params.workspaceId;
    const rows = await listLocalWorkspaces(db, tenant.organizationId);
    const found = rows.find((row) => row.id === workspaceId);
    if (!found) {
      return jsonOk({ error: { code: "not_found", message: "Workspace not found" } }, 404);
    }
    const serverMode = deps.isServerMode ? deps.isServerMode() : isServerMode();
    if (serverMode && !canAdminister(tenant.role)) {
      reportAuditEvent({
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        event: "workspace.delete",
        actorKind: "user",
        actorId: request.session?.userId ?? tenant.userId ?? null,
        targetKind: "workspace",
        targetId: workspaceId,
        outcome: "denied",
        rule: WORKSPACE_DELETE_FORBIDDEN_CODE,
      });
      throw new ApiError(WORKSPACE_DELETE_FORBIDDEN_CODE, WORKSPACE_DELETE_FORBIDDEN_MESSAGE, 403);
    }
    if (found.slug === HOME_WORKSPACE_SLUG) {
      return jsonOk({ error: { code: "protected", message: "The Default desk cannot be deleted" } }, 403);
    }
    const body = (request.body ?? {}) as { confirmName?: unknown };
    const confirmName = typeof body.confirmName === "string" ? body.confirmName.trim() : "";
    if (!confirmName || confirmName !== found.name) {
      return jsonOk({ error: { code: "confirm_required", message: "Type the desk name to confirm deletion" } }, 400);
    }
    // Before the desk row goes: its sealed file bodies would otherwise stay unreachable and still
    // count toward the tenant's quota.
    await purgeDeskFiles({ ...tenant, workspaceId });
    const result = await deleteLocalWorkspace(db, tenant.organizationId, workspaceId);
    if (!result.ok) {
      const status = result.code === "protected" ? 403 : 404;
      const message = result.code === "protected" ? "The Default desk cannot be deleted" : "Workspace not found";
      return jsonOk({ error: { code: result.code, message } }, status);
    }
    dropWorkspaceSettings(workspaceId, tenant);
    // The desk's channels and the conversations stored under them go with it: a deleted desk must
    // not leave an outside conversation on disk that nothing in the app can reach any more.
    channelStore().dropWorkspace(tenant, workspaceId);
    dropDelegationsForWorkspace(tenant, workspaceId);
    mcpStore().dropWorkspace(tenant, workspaceId);
    // Customers' numbers and words are stored in the database, not under the channel files: the
    // desk's connected numbers go, and their conversations and messages follow through the keys.
    inboxStore().purgeDesk(workspaceId);
    // The desk's email channels too — an address a deleted desk held must be free again.
    emailStore().dropWorkspace(workspaceId);
    forgetFolderMount(workspaceId);
    // Its folder proposals keep a sealed copy of the text the agent wanted to write.
    await purgeFolderProposals(workspaceId);
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "workspace.delete",
      actorKind: "user",
      actorId: request.session?.userId ?? tenant.userId ?? null,
      targetKind: "workspace",
      targetId: workspaceId,
      outcome: "ok",
    });
    if (tenant.workspaceId !== workspaceId) {
      return jsonOk({ ok: true });
    }
    const home = rows.find((row) => row.slug === HOME_WORKSPACE_SLUG && row.id !== workspaceId);
    if (!home) {
      return jsonOk({ ok: true });
    }
    writeSelectedWorkspaceId(home.id);
    return jsonOk({ ok: true, currentWorkspaceId: home.id }, 200, [workspaceCookie(home.id)]);
  } catch (error) {
    return jsonError(error);
  }
}
