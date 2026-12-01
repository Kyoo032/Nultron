import { describe, expect, it } from "vitest";
import {
  GATEWAY_BASE_URL,
  GATEWAY_HOST,
  GATEWAY_NAME,
  formatUsd,
  gatewayNameForEndpoint,
  gatewayOriginFromBaseUrl,
  isGatewayBaseUrl,
  quotaToUsd,
  resolvedGatewayBaseUrl,
  resolvedGatewayName,
  resolvedProductName,
} from "./gateway";

describe("gateway", () => {
  it("is the Toko Token OpenAI-compatible host", () => {
    expect(GATEWAY_NAME).toBe("Toko Token");
    expect(GATEWAY_HOST).toBe("api.tokotokenai.com");
    expect(GATEWAY_BASE_URL).toBe("https://api.tokotokenai.com/v1");
    expect(isGatewayBaseUrl()).toBe(true);
    expect(isGatewayBaseUrl("https://api.tokotokenai.com")).toBe(true);
    expect(isGatewayBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(gatewayOriginFromBaseUrl("https://api.tokotokenai.com/v1")).toBe("https://api.tokotokenai.com");
    expect(quotaToUsd(500_000)).toBe(1);
    expect(formatUsd(1.5)).toBe("$1.50");
  });

  it("maps endpoint URLs to display names, normalising case and trailing slashes", () => {
    const env = {
      AGENTFORGE_GATEWAY_NAMES: JSON.stringify({
        "HTTPS://WWW.EXAMPLE.COM/V1/": "  Example Gateway  ",
        "https://other.example.com/v1": 42,
        "": "ignored",
      }),
    };
    expect(gatewayNameForEndpoint("https://www.example.com/v1", env)).toBe("Example Gateway");
    expect(gatewayNameForEndpoint("HTTPS://WWW.EXAMPLE.COM/V1///", env)).toBe("Example Gateway");
    expect(gatewayNameForEndpoint("https://other.example.com/v1", env)).toBeNull();
    expect(gatewayNameForEndpoint("https://missing.example.com/v1", env)).toBeNull();
  });

  it("resolves a mapped endpoint name and falls back to the default for an unmapped endpoint", () => {
    const previousMap = process.env.AGENTFORGE_GATEWAY_NAMES;
    const previousName = process.env.AGENTFORGE_GATEWAY_NAME;
    process.env.AGENTFORGE_GATEWAY_NAMES = JSON.stringify({ "https://assigned.example/v1/": "Assigned Gateway" });
    delete process.env.AGENTFORGE_GATEWAY_NAME;
    try {
      expect(resolvedGatewayName("https://ASSIGNED.example/v1///")).toBe("Assigned Gateway");
      expect(resolvedGatewayName("https://unmapped.example/v1")).toBe(GATEWAY_NAME);
      process.env.AGENTFORGE_GATEWAY_NAME = "Deployment Gateway";
      expect(resolvedGatewayName("https://unmapped.example/v1")).toBe("Deployment Gateway");
      expect(resolvedGatewayName("https://assigned.example/v1")).toBe("Assigned Gateway");
    } finally {
      if (previousMap === undefined) {
        delete process.env.AGENTFORGE_GATEWAY_NAMES;
      } else {
        process.env.AGENTFORGE_GATEWAY_NAMES = previousMap;
      }
      if (previousName === undefined) {
        delete process.env.AGENTFORGE_GATEWAY_NAME;
      } else {
        process.env.AGENTFORGE_GATEWAY_NAME = previousName;
      }
    }
  });

  it("ignores malformed endpoint-name JSON and caps long display names", () => {
    expect(gatewayNameForEndpoint("https://www.example.com/v1", { AGENTFORGE_GATEWAY_NAMES: "not json" })).toBeNull();
    expect(gatewayNameForEndpoint("https://www.example.com/v1", { AGENTFORGE_GATEWAY_NAMES: "[]" })).toBeNull();
    const long = "x".repeat(90);
    expect(
      gatewayNameForEndpoint("https://www.example.com/v1", {
        AGENTFORGE_GATEWAY_NAMES: JSON.stringify({ "https://www.example.com/v1": long }),
      }),
    ).toHaveLength(80);
  });

  it("reads packaged brand env for Kemenkeu AI / AIHub Metranet", () => {
    const keys = [
      "AGENTFORGE_PACKAGED",
      "AGENTFORGE_BRAND_GATEWAY_URL",
      "AGENTFORGE_GATEWAY_URL",
      "AGENTFORGE_GATEWAY_NAME",
      "AGENTFORGE_PRODUCT_NAME",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    // What `apps/desktop/main.cjs` bootstrapPackaged() leaves in the environment for a flavor build.
    process.env.AGENTFORGE_PACKAGED = "1";
    process.env.AGENTFORGE_BRAND_GATEWAY_URL = "https://aihub.metranet.co.id/v1";
    delete process.env.AGENTFORGE_GATEWAY_URL;
    process.env.AGENTFORGE_GATEWAY_NAME = "AIHub";
    process.env.AGENTFORGE_PRODUCT_NAME = "Kemenkeu AI";
    try {
      expect(resolvedGatewayBaseUrl()).toBe("https://aihub.metranet.co.id/v1");
      expect(resolvedGatewayName()).toBe("AIHub");
      expect(resolvedProductName()).toBe("Kemenkeu AI");
      expect(isGatewayBaseUrl("https://aihub.metranet.co.id/v1")).toBe(true);
      expect(isGatewayBaseUrl("https://aihub.metranet.co.id")).toBe(true);
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});
