import { createHash } from "node:crypto";

export const PREVIEW_MIGRATION_NAMESPACE = "nultron-preview-migration-v1";

/** SHA-256 name UUID in RFC-4122 version-5 shape: deterministic across every rehearsal and run. */
export function deterministicUuid(namespace: string, name: string): string {
  const hex = createHash("sha256").update(`${namespace}\0${name}`, "utf8").digest("hex");
  const variant = (8 + (parseInt(hex[16], 16) % 4)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function deriveTenantId(tenantSlug: string): string {
  return deterministicUuid(PREVIEW_MIGRATION_NAMESPACE, `tenant:${tenantSlug}`);
}

export function deriveUserId(tenantSlug: string, username: string): string {
  return deterministicUuid(PREVIEW_MIGRATION_NAMESPACE, `user:${tenantSlug}:${username}`);
}

export interface DeskSourceSpec {
  readonly username: string;
  readonly wave: string;
  readonly dataDir: string;
  readonly role: "owner" | "admin" | "member" | "auditor";
  readonly gatewayEndpoint?: string | null;
  readonly userId?: string;
  readonly email?: string;
  /** Optional pre-collected workspace IDs for desks whose snapshots are taken in a later wave. */
  readonly knownWorkspaceIds?: readonly string[];
}

export interface MigrationManifest {
  readonly tenantId?: string;
  readonly tenantSlug: string;
  readonly tenantName: string;
  readonly desks: readonly DeskSourceSpec[];
}

export interface GateResult {
  readonly gate: string;
  readonly name: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly details?: readonly string[];
}

export interface ExtractedEndpointKey {
  readonly username: string;
  readonly email: string;
  readonly userId: string;
  readonly orgId: string;
  readonly gatewayEndpoint: string;
  readonly rawKey: string;
  readonly keyFingerprint: string;
}

export interface NormalisedDesk extends DeskSourceSpec {
  readonly userId: string;
  readonly email: string;
  readonly orgId: string;
}

export function normaliseManifest(manifest: MigrationManifest): {
  readonly tenantId: string;
  readonly desks: readonly NormalisedDesk[];
} {
  const tenantId = manifest.tenantId ?? deriveTenantId(manifest.tenantSlug);
  return {
    tenantId,
    desks: manifest.desks.map((desk) => {
      const userId = desk.userId ?? deriveUserId(manifest.tenantSlug, desk.username);
      return {
        ...desk,
        userId,
        email: desk.email ?? `${encodeURIComponent(userId)}@portal.invalid`,
        orgId: deterministicUuid(PREVIEW_MIGRATION_NAMESPACE, `org:${manifest.tenantSlug}:${desk.username}`),
      };
    }),
  };
}

export function slugForId(prefix: string, id: string): string {
  const cleaned = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return `${prefix}-${cleaned.length > 0 ? cleaned : "unknown"}`;
}

export function portalPlaceholderEmail(userId: string): string {
  return `${encodeURIComponent(userId)}@portal.invalid`;
}
