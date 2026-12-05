import { fstatSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrappingKeyFromSecret } from "@agentforge/core";
import { expect, it, vi } from "vitest";
import { getLocalVaultKey, MASTER_KEY_FILE } from "./vault-key";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statSync: vi.fn(actual.statSync), fstatSync: vi.fn(actual.fstatSync) };
});

it("derives the current file key even if every same-size rewrite has the same stat identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentforge-vault-key-stat-"));
  const file = join(dir, MASTER_KEY_FILE);
  const env = { AGENTFORGE_DATA_DIR: dir };
  try {
    writeFileSync(file, "00".repeat(32), "utf8");
    const identity = statSync(file);
    vi.mocked(statSync).mockReturnValue(identity);
    vi.mocked(fstatSync).mockReturnValue(identity);
    for (let value = 0; value < 16; value += 1) {
      const secret = value.toString(16).repeat(64);
      writeFileSync(file, secret, "utf8");
      expect(getLocalVaultKey(env)).toEqual(wrappingKeyFromSecret(secret));
    }
  } finally {
    vi.mocked(statSync).mockReset();
    vi.mocked(fstatSync).mockReset();
    rmSync(dir, { recursive: true, force: true });
  }
});
