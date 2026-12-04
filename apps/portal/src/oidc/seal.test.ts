import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keyFromSeed } from "../jwt/keys";
import { sealJson, unsealJson } from "./seal";

const portalKey = keyFromSeed(randomBytes(32));
const otherPortalKey = keyFromSeed(randomBytes(32));

describe("OIDC login-state sealing", () => {
  it("round-trips JSON and refuses another portal key or a malformed envelope", () => {
    const sealed = sealJson(portalKey, { verifier: "verifier-1", door: "authorize" });
    expect(sealed).not.toContain("verifier-1");
    expect(unsealJson(portalKey, sealed)).toEqual({ verifier: "verifier-1", door: "authorize" });
    expect(unsealJson(otherPortalKey, sealed)).toBeNull();
    expect(unsealJson(portalKey, "not-a-sealed-state")).toBeNull();
  });

  it("derives the seal key once per PortalKey object", () => {
    let signs = 0;
    const counted = {
      ...portalKey,
      sign(message: Buffer): Buffer {
        signs += 1;
        return portalKey.sign(message);
      },
    };
    const sealed = sealJson(counted, { first: true });
    expect(unsealJson(counted, sealed)).toEqual({ first: true });
    sealJson(counted, { second: true });
    expect(signs).toBe(1);
  });
});
