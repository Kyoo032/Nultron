import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { wrappingKeyFromSecret } from "@agentforge/core";
import { auditRefKey } from "./ref-key";

describe("auditRefKey", () => {
  it("is an HKDF subkey of a strong wrap key, never the wrap key itself, and stable", () => {
    const env = { AGENTFORGE_SECRETS_KEY: randomBytes(32).toString("hex") };
    const key = auditRefKey(env);
    expect(key).toHaveLength(32);
    expect(key.equals(wrappingKeyFromSecret(env.AGENTFORGE_SECRETS_KEY))).toBe(false);
    expect(auditRefKey(env).equals(key)).toBe(true);
  });

  it("does not derive from a weak desk secret, so a digest is no oracle for guessing it", () => {
    const weak = "hunter2";
    const key = auditRefKey({ AGENTFORGE_SECRETS_KEY: weak });
    const wrap = wrappingKeyFromSecret(weak);
    const derived = Buffer.from(hkdfSync("sha256", wrap, Buffer.alloc(0), "audit-ref-v1", 32));
    const digest = (k: Buffer) => createHmac("sha256", k).update(JSON.stringify("en")).digest("hex");
    expect(digest(key)).not.toBe(digest(wrap));
    expect(digest(key)).not.toBe(digest(derived));
    // Same process, same key: before/after digests within a run stay comparable.
    expect(auditRefKey({ AGENTFORGE_SECRETS_KEY: weak }).equals(key)).toBe(true);
  });
});
