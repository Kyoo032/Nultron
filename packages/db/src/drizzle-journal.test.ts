/**
 * Drizzle SQLite migration journal integrity guard (DFIND-222).
 *
 * Concurrent feature branches routinely claim the same `idx` / `00XX_` slot or `when` timestamp in
 * `packages/db/drizzle/meta/_journal.json`. Drizzle's SQLite migrator only applies entries whose
 * `when` is strictly greater than the last applied migration's `when`, so a duplicate or backward
 * `when` silently skips a migration on already-deployed databases.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { migrationsFolder } from "./ensure-schema";

type JournalEntry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints?: boolean;
};

type DrizzleJournal = {
  version: string;
  dialect: string;
  entries: JournalEntry[];
};

const TAG_PREFIX_RE = /^(\d{4})_[a-z0-9_]+$/;

// Historical production-deployed swap at slots 17/18; every migration from slot 19 onward must
// have its 4-digit tag prefix equal to its `idx`.
const HISTORICAL_PREFIX_MISMATCH_SLOTS = new Set([17, 18]);

function validateDrizzleJournal(journal: DrizzleJournal, sqlFilesOnDisk: readonly string[]): string[] {
  const issues: string[] = [];
  const seenTags = new Set<string>();
  const seenPrefixes = new Set<number>();

  for (let i = 0; i < journal.entries.length; i += 1) {
    const entry = journal.entries[i];
    if (!entry) continue;

    if (entry.idx !== i) {
      issues.push(`entry[${i}] (${entry.tag}): expected idx=${i}, got idx=${entry.idx}`);
    }

    if (i > 0) {
      const prev = journal.entries[i - 1];
      if (prev && !(entry.when > prev.when)) {
        issues.push(
          `entry[${i}] (${entry.tag}): when=${entry.when} is not strictly greater than previous entry[${i - 1}] (${prev.tag}) when=${prev.when}`,
        );
      }
    }

    if (seenTags.has(entry.tag)) {
      issues.push(`entry[${i}] (${entry.tag}): duplicate tag`);
    }
    seenTags.add(entry.tag);

    const match = TAG_PREFIX_RE.exec(entry.tag);
    if (!match) {
      issues.push(`entry[${i}] (${entry.tag}): tag does not match 00XX_name convention`);
    } else {
      const prefix = Number(match[1]);
      if (seenPrefixes.has(prefix)) {
        issues.push(`entry[${i}] (${entry.tag}): duplicate numeric prefix ${match[1]}`);
      }
      seenPrefixes.add(prefix);
      if (!HISTORICAL_PREFIX_MISMATCH_SLOTS.has(i) && prefix !== i) {
        issues.push(
          `entry[${i}] (${entry.tag}): numeric prefix ${match[1]} does not match idx=${i} (rebase off origin/dev before allocating a migration slot)`,
        );
      }
    }
  }

  const diskSet = new Set(sqlFilesOnDisk);
  for (const entry of journal.entries) {
    const expectedFile = `${entry.tag}.sql`;
    if (!diskSet.has(expectedFile)) {
      issues.push(`journal tag "${entry.tag}" is missing SQL file ${expectedFile}`);
    }
  }
  for (const file of sqlFilesOnDisk) {
    const tag = file.replace(/\.sql$/, "");
    if (!seenTags.has(tag)) {
      issues.push(`SQL file ${file} is not registered in meta/_journal.json`);
    }
  }

  return issues;
}

describe("drizzle migration journal invariants (DFIND-222)", () => {
  it("keeps idx contiguous, when strictly monotonic, prefixes aligned, and SQL files in 1:1 parity", () => {
    const folder = migrationsFolder();
    const journal = JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as DrizzleJournal;
    const sqlFiles = readdirSync(folder)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    expect(validateDrizzleJournal(journal, sqlFiles)).toEqual([]);
  });

  it("catches duplicate when timestamps, colliding idx slots, and unaligned tag prefixes from concurrent PRs", () => {
    const colliding: DrizzleJournal = {
      version: "7",
      dialect: "sqlite",
      entries: [
        { idx: 0, version: "6", when: 1000, tag: "0000_init" },
        { idx: 1, version: "6", when: 2000, tag: "0001_first" },
        // Simulates DFIND-222: PR #287 and PR #288 both claiming slot 1 / same when timestamp.
        { idx: 1, version: "6", when: 2000, tag: "0002_second" },
      ],
    };
    const issues = validateDrizzleJournal(colliding, ["0000_init.sql", "0001_first.sql", "0002_second.sql"]);
    expect(issues.some((msg) => msg.includes("expected idx=2, got idx=1"))).toBe(true);
    expect(issues.some((msg) => msg.includes("not strictly greater"))).toBe(true);
  });
});
