import { hkdfSync } from "node:crypto";
import { decryptJson, isEnvelope, sealPayload } from "@agentforge/core/crypto/envelope";

const SEALING_INFO = "data-source-v1";
const DS_AAD_V2_KID = "ds-aad-v2";

export type DataSourceSealContext = {
  id: string;
  tenantId: string;
  organizationId: string | null | undefined;
};

export class DataSourceColumnCryptoError extends Error {
  readonly column: SealedDataSourceColumn;

  constructor(column: SealedDataSourceColumn) {
    super(`Stored data-source ${column} is not an authentic sealed envelope`);
    this.name = "DataSourceColumnCryptoError";
    this.column = column;
  }
}

export function dataSourceSealingKeyFor(wrapKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", wrapKey, Buffer.alloc(0), SEALING_INFO, 32));
}

export type SealedDataSourceColumn = "config_sealed" | "secret_sealed" | "table_allowlist_sealed";

function sealedColumnAadV1(id: string, tenantId: string, column: SealedDataSourceColumn): string {
  return `data-source:${id}:${tenantId}:${column}`;
}

function sealedColumnAadV2(
  id: string,
  tenantId: string,
  organizationId: string | null | undefined,
  column: SealedDataSourceColumn,
): string {
  return `data-source-v2:${id}:${tenantId}:${organizationId ?? ""}:${column}`;
}

/**
 * Open one sealed column strictly: plaintext JSON is never accepted.
 * - Envelopes tagged `kid: "ds-aad-v2"` bind id + tenant + organization + column via GCM AAD and
 *   NEVER fall back to an unbound decrypt, so moving ciphertext across rows, organizations, or
 *   columns always fails.
 * - Legacy rows predating `ds-aad-v2` (including v1 tenant-bound or pre-AAD rows) still open with
 *   AES-GCM authentication for zero-downtime compatibility.
 */
export function openDataSourceColumnWithKey<T>(
  stored: string,
  key: Buffer,
  context: DataSourceSealContext,
  column: SealedDataSourceColumn,
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    throw new DataSourceColumnCryptoError(column);
  }
  if (!isEnvelope(parsed)) {
    throw new DataSourceColumnCryptoError(column);
  }
  const aadV2 = sealedColumnAadV2(context.id, context.tenantId, context.organizationId, column);
  if (parsed.kid === DS_AAD_V2_KID) {
    try {
      return decryptJson<T>(parsed, key, { aad: aadV2 });
    } catch {
      throw new DataSourceColumnCryptoError(column);
    }
  }
  try {
    return decryptJson<T>(parsed, key, { aad: aadV2 });
  } catch {
    try {
      return decryptJson<T>(parsed, key, { aad: sealedColumnAadV1(context.id, context.tenantId, column) });
    } catch {
      try {
        return decryptJson<T>(parsed, key);
      } catch {
        throw new DataSourceColumnCryptoError(column);
      }
    }
  }
}

export function sealDataSourceColumnWithKey(
  value: unknown,
  key: Buffer,
  context: DataSourceSealContext,
  column: SealedDataSourceColumn,
): string {
  return JSON.stringify(
    sealPayload(value, key, {
      aad: sealedColumnAadV2(context.id, context.tenantId, context.organizationId, column),
      kid: DS_AAD_V2_KID,
    }),
  );
}

/** Migration / rotation helper: seal one `data_sources` column under a caller-provided wrap key. */
export function sealDataSourceColumnWithWrapKey(
  value: unknown,
  wrapKey: Buffer,
  context: DataSourceSealContext,
  column: SealedDataSourceColumn,
): string {
  return sealDataSourceColumnWithKey(value, dataSourceSealingKeyFor(wrapKey), context, column);
}

/** Migration helper: try opening one sealed `data_sources` column under a caller-provided wrap key. */
export function tryOpenDataSourceColumnWithWrapKey(
  stored: string,
  wrapKey: Buffer,
  context: DataSourceSealContext,
  column: SealedDataSourceColumn,
): { ok: true; value: unknown } | { ok: false } {
  try {
    const key = dataSourceSealingKeyFor(wrapKey);
    return { ok: true, value: openDataSourceColumnWithKey<unknown>(stored, key, context, column) };
  } catch {
    return { ok: false };
  }
}

/** Migration helper: re-seal `data_sources` columns from source context into destination context. */
export function resealDataSourceColumnWithWrapKey(
  stored: string,
  wrapKey: Buffer,
  from: DataSourceSealContext,
  to: DataSourceSealContext,
  column: SealedDataSourceColumn,
): string {
  const key = dataSourceSealingKeyFor(wrapKey);
  const opened = tryOpenDataSourceColumnWithWrapKey(stored, wrapKey, from, column);
  if (!opened.ok) {
    return stored;
  }
  return sealDataSourceColumnWithKey(opened.value, key, to, column);
}
