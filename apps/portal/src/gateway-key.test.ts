/**
 * The DFIND-155 sealed write-only endpoint key: a blob opens only under the portal key that sealed
 * it, never as plaintext, and never under a different signing key or after tampering.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { gatewayKeyWrap, openGatewayKey, sealGatewayKey, withGatewayKeySealContext } from "./gateway-key";
import { keyFromSeed } from "./jwt/keys";

const portalKey = keyFromSeed(randomBytes(32));
const otherPortalKey = keyFromSeed(randomBytes(32));

describe("gateway endpoint key sealing (DFIND-155)", () => {
  it("round-trips a raw key", () => {
    const sealed = sealGatewayKey("sk-issued-for-this-endpoint", portalKey);
    expect(sealed).not.toContain("sk-issued-for-this-endpoint");
    expect(openGatewayKey(sealed, portalKey)).toBe("sk-issued-for-this-endpoint");
  });

  it("refuses a blob sealed by another portal key", () => {
    const sealed = sealGatewayKey("sk-foreign", otherPortalKey);
    expect(openGatewayKey(sealed, portalKey)).toBeNull();
  });

  it("refuses tampered, truncated and non-blob values", () => {
    const sealed = sealGatewayKey("sk-issued", portalKey);
    const envelope = JSON.parse(sealed) as { data: string };
    envelope.data = envelope.data.slice(0, -2) + "AA";
    expect(openGatewayKey(JSON.stringify(envelope), portalKey)).toBeNull();
    expect(openGatewayKey("not json", portalKey)).toBeNull();
    expect(openGatewayKey('{"v":1}', portalKey)).toBeNull();
    expect(openGatewayKey("sk-plaintext-in-column", portalKey)).toBeNull();
  });
});


describe("strict AES-GCM envelope shape", () => {
  it("refuses every truncated or overlong auth tag", () => {
    const sealed = sealGatewayKey("sk-issued", portalKey);
    const envelope = JSON.parse(sealed) as { iv: string; tag: string; data: string; v: number };
    for (const length of [0, 4, 8, 12, 15, 17, 32]) {
      envelope.tag = randomBytes(length).toString("base64url");
      expect(openGatewayKey(JSON.stringify(envelope), portalKey), `tag length ${length}`).toBeNull();
    }
  });

  it("refuses every non-12-byte IV", () => {
    const sealed = sealGatewayKey("sk-issued", portalKey);
    const envelope = JSON.parse(sealed) as { iv: string; tag: string; data: string; v: number };
    for (const length of [0, 1, 8, 11, 13, 16, 32]) {
      envelope.iv = randomBytes(length).toString("base64url");
      expect(openGatewayKey(JSON.stringify(envelope), portalKey), `iv length ${length}`).toBeNull();
    }
  });
});

describe("endpoint-key context binding", () => {
  const context = { userId: "usr_pusat01", gatewayEndpoint: "https://www.pusattokenai.com/v1" };

  it("marks a context-sealed envelope v:2 and opens it only for that user and endpoint", () => {
    const sealed = sealGatewayKey("sk-pusat-issued", portalKey, context);
    expect((JSON.parse(sealed) as { v: number }).v).toBe(2);
    expect(openGatewayKey(sealed, portalKey, context)).toBe("sk-pusat-issued");
    expect(openGatewayKey(sealed, portalKey)).toBeNull();
    expect(openGatewayKey(sealed, portalKey, { ...context, userId: "usr_pusat02" })).toBeNull();
    expect(
      openGatewayKey(sealed, portalKey, { ...context, gatewayEndpoint: "https://api.other-gateway.example/v1" }),
    ).toBeNull();
  });

  it("opens a legacy unbound v:1 row with a context for zero-downtime migration", () => {
    const legacy = sealGatewayKey("sk-legacy-migrated", portalKey);
    expect((JSON.parse(legacy) as { v: number }).v).toBe(1);
    expect(openGatewayKey(legacy, portalKey, context)).toBe("sk-legacy-migrated");
  });

  it("binds through the synchronous legacy `(raw)` sealer compatibility seam", () => {
    const legacyCallback = (raw: string): string => sealGatewayKey(raw, portalKey);
    const sealed = withGatewayKeySealContext(context, () => legacyCallback("sk-through-legacy-callback"));
    expect((JSON.parse(sealed) as { v: number }).v).toBe(2);
    expect(openGatewayKey(sealed, portalKey, context)).toBe("sk-through-legacy-callback");
    expect(openGatewayKey(sealed, portalKey, { ...context, userId: "usr_other" })).toBeNull();
  });

  it("returns a fresh Buffer copy from gatewayKeyWrap so caller zeroization cannot corrupt the cache", () => {
    const wrapCopy = gatewayKeyWrap(portalKey);
    wrapCopy.fill(0);
    const sealed = sealGatewayKey("sk-after-zeroize", portalKey, context);
    expect(openGatewayKey(sealed, portalKey, context)).toBe("sk-after-zeroize");
    expect(gatewayKeyWrap(portalKey).some((byte) => byte !== 0)).toBe(true);
  });
});
