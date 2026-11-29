import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureSchema } from "@agentforge/db/ensure-schema";
import { AUDIT_GENESIS_HASH, appendAuditEvent, auditRowHash } from "./store";
import { purgeAuditEvents } from "./purge";
import { verifyAuditChain } from "./verify";

const EVENT = {
  tenantId: "t1",
  event: "tool.call" as const,
  actorKind: "user" as const,
  outcome: "ok" as const,
};

describe("audit verify across the org_id upgrade", () => {
  // The digest an earlier 0026 wrote, before `org_id` existed — computed here independently of `auditRowHash`.
  const legacyHash = (fields: (string | number | null)[]) =>
    createHash("sha256")
      .update(fields.map((part) => (part === null ? "" : String(part))).join("\u0000"))
      .digest("hex");

  it("still verifies retained pre-upgrade rows, then a company-scoped row appended after them", () => {
    const db = new Database(":memory:");
    try {
      ensureSchema(db);
      db.exec("DROP TRIGGER audit_events_no_update; DROP TRIGGER audit_events_no_delete; DROP TABLE audit_events");
      db.exec(
        `CREATE TABLE audit_events (seq integer PRIMARY KEY AUTOINCREMENT NOT NULL, id text NOT NULL,
          tenant_id text NOT NULL, at integer NOT NULL, actor_kind text NOT NULL, actor_id text,
          agent_id text, event text NOT NULL, target_kind text, target_id text, outcome text,
          duration_ms integer, item_count integer, ref_hash text, channel text, rule text,
          prev_hash text NOT NULL, row_hash text NOT NULL)`,
      );
      let prev = AUDIT_GENESIS_HASH;
      for (const seq of [1, 2]) {
        const fields = [
          seq,
          `legacy-${seq}`,
          "t1",
          1_000 + seq,
          "user",
          "u1",
          null,
          "tool.call",
          "tool",
          "web_search",
          "ok",
          5,
          null,
          null,
          null,
          null,
          prev,
        ];
        const rowHash = legacyHash(fields);
        db.prepare(
          `INSERT INTO audit_events (seq, id, tenant_id, at, actor_kind, actor_id, agent_id, event, target_kind,
            target_id, outcome, duration_ms, item_count, ref_hash, channel, rule, prev_hash, row_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(...fields, rowHash);
        prev = rowHash;
      }
      ensureSchema(db);
      appendAuditEvent(db, { ...EVENT, orgId: "o1" });
      expect(verifyAuditChain(db)).toEqual({ ok: true, checked: 3 });
      expect(verifyAuditChain(db, { tenantId: "t1", orgId: "o1" })).toEqual({ ok: true, checked: 1 });
      // A company stamped onto a retained row afterwards is still a tamper.
      db.exec("DROP TRIGGER audit_events_no_update");
      db.prepare("UPDATE audit_events SET org_id = 'o1' WHERE seq = 1").run();
      expect(verifyAuditChain(db)).toEqual({ ok: false, firstBadSeq: 1, checked: 1 });
    } finally {
      db.close();
    }
  });

  it("binds org_id into the hash of a company row", () => {
    const base = {
      seq: 1,
      id: "e",
      tenant_id: "t1",
      org_id: "o1",
      at: 1,
      actor_kind: "user",
      actor_id: null,
      agent_id: null,
      event: "tool.call",
      target_kind: null,
      target_id: null,
      outcome: "ok",
      duration_ms: null,
      item_count: null,
      ref_hash: null,
      channel: null,
      rule: null,
      prev_hash: AUDIT_GENESIS_HASH,
    } as const;
    expect(auditRowHash(base)).not.toBe(auditRowHash({ ...base, org_id: "o2" }));
    expect(auditRowHash(base)).not.toBe(auditRowHash({ ...base, org_id: null }));
  });
});

describe("audit verify (AC-2.4, AC-2.8)", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    ensureSchema(db);
  });

  afterEach(() => {
    db.close();
  });

  it("reports ok on an empty desk and on a chain of valid rows", () => {
    expect(verifyAuditChain(db).ok).toBe(true);
    appendAuditEvent(db, EVENT);
    appendAuditEvent(db, EVENT);
    appendAuditEvent(db, EVENT);
    const result = verifyAuditChain(db);
    expect(result).toEqual({ ok: true, checked: 3 });
  });

  it("verifies a chain where tenants interleave the one global sequence", () => {
    appendAuditEvent(db, EVENT);
    appendAuditEvent(db, { ...EVENT, tenantId: "t2" });
    appendAuditEvent(db, EVENT);
    const result = verifyAuditChain(db);
    expect(result).toEqual({ ok: true, checked: 3 });
  });

  it("links the first post-purge row to the checkpoint, keeping seqs monotonic", () => {
    for (let index = 0; index < 3; index += 1) {
      appendAuditEvent(db, EVENT);
    }
    expect(purgeAuditEvents(db, 3)).toEqual({ purged: 3 });
    const seq = appendAuditEvent(db, EVENT);
    // AUTOINCREMENT keeps numbering where the purge left off — the row is seq 4, not a reset 1.
    expect(seq).toBe(4);
    const result = verifyAuditChain(db);
    expect(result).toEqual({ ok: true, checked: 1 });
  });

  it("names the first row whose stored hash no longer matches", () => {
    appendAuditEvent(db, EVENT);
    appendAuditEvent(db, EVENT);
    // Tampering needs the trigger out of the way first — a fact worth the test doing on purpose:
    // an attacker who can drop the trigger still cannot hide, because the re-walked hash disagrees.
    db.exec("DROP TRIGGER audit_events_no_update");
    db.prepare("UPDATE audit_events SET event = 'auth.sign_in' WHERE seq = 1").run();
    const result = verifyAuditChain(db);
    expect(result.ok).toBe(false);
    expect(result.firstBadSeq).toBe(1);
  });

  it("still verifies the surviving tail after a checkpointed purge", () => {
    for (let index = 0; index < 5; index += 1) {
      appendAuditEvent(db, EVENT);
    }
    expect(purgeAuditEvents(db, 3)).toEqual({ purged: 3 });
    const result = verifyAuditChain(db);
    expect(result).toEqual({ ok: true, checked: 2 });
    // A tail that was re-pointed after the purge still fails loudly.
    db.exec("DROP TRIGGER audit_events_no_update");
    db.prepare("UPDATE audit_events SET prev_hash = '0' WHERE seq = 4").run();
    expect(verifyAuditChain(db).firstBadSeq).toBe(4);
  });

  it("with a company scope, counts only that company's rows and never names another's broken row", () => {
    const own = { ...EVENT, orgId: "o1" };
    const other = { ...EVENT, orgId: "o2" };
    appendAuditEvent(db, own);
    appendAuditEvent(db, other);
    appendAuditEvent(db, other);
    appendAuditEvent(db, own);
    expect(verifyAuditChain(db, { tenantId: "t1", orgId: "o1" })).toEqual({ ok: true, checked: 2 });
    db.exec("DROP TRIGGER audit_events_no_update");
    db.prepare("UPDATE audit_events SET event = 'auth.sign_in' WHERE seq = 2").run();
    // The other company's tampered row: the chain is not proven, but its seq is not disclosed.
    expect(verifyAuditChain(db, { tenantId: "t1", orgId: "o1" })).toEqual({ ok: false, checked: 1 });
    expect(verifyAuditChain(db, { tenantId: "t1", orgId: "o2" })).toEqual({ ok: false, firstBadSeq: 2, checked: 1 });
  });
});
