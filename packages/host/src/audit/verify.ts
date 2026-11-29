import type Database from "better-sqlite3";
import { AUDIT_GENESIS_HASH, auditRowHash, type AuditRow } from "./store";

export type AuditVerification = {
  ok: boolean;
  /** The first row whose stored hash or chain link fails to check, if any. */
  firstBadSeq?: number;
  /** Rows walked — with a scope, only the scope's own rows are counted. */
  checked: number;
};

/** The caller's company. Other companies' rows are still walked (the chain is global) but never reported. */
export type AuditVerifyScope = { tenantId: string; orgId: string };

/**
 * Re-walk the whole chain and prove every link. The chain is global — one `seq` sequence across
 * tenants — so a per-tenant walk would read a gap where another desk's rows interleave and could
 * never prove the links; the caller's desk scope governs who may ask, not what is checked. After
 * a retention purge the rows before `audit_checkpoints.seq` are gone by design: verification
 * starts at the checkpoint's own hash — the last purged row — so the first surviving row still
 * has its `prev_hash` to check against and a tampered tail is caught just as before (spec AC-2.8).
 *
 * With a `scope`, the answer discloses nothing about other companies: `checked` counts only the
 * scope's rows and `firstBadSeq` is named only when the broken row is the scope's own. `ok` stays
 * global — one bit that the shared chain does not prove — because a deleted row of the caller's
 * surfaces as a broken link on whichever row follows it, which may be another company's.
 */
export function verifyAuditChain(db: Database.Database, scope?: AuditVerifyScope): AuditVerification {
  const checkpoint = db
    .prepare(
      `SELECT seq, row_hash FROM audit_checkpoints
       WHERE seq = (SELECT COALESCE(max_seq, 0) FROM audit_purge_window WHERE id = 1)`,
    )
    .get() as { seq: number; row_hash: string } | undefined;
  const startAfter = checkpoint?.seq ?? 0;
  const rows = db
    .prepare("SELECT * FROM audit_events WHERE seq > ? ORDER BY seq ASC")
    .all(startAfter) as AuditRow[];
  let expectedPrev = checkpoint?.row_hash ?? AUDIT_GENESIS_HASH;
  let checked = 0;
  for (const row of rows) {
    const inScope = !scope || (row.tenant_id === scope.tenantId && row.org_id === scope.orgId);
    if (inScope) {
      checked += 1;
    }
    const { row_hash, ...fields } = row;
    if (row.prev_hash !== expectedPrev || row_hash !== auditRowHash(fields)) {
      return inScope ? { ok: false, firstBadSeq: row.seq, checked } : { ok: false, checked };
    }
    expectedPrev = row.row_hash;
  }
  return { ok: true, checked };
}
