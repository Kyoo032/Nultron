import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EXACT_SPA_ROUTES, isAllowedSpaPath, VALID_DASHBOARD_STUDIOS } from "./spa-routes";

const appSource = readFileSync(fileURLToPath(new URL("../src/App.tsx", import.meta.url)), "utf8");

describe("isAllowedSpaPath (SEC-08 SPA catch-all allowlist)", () => {
  it("allows every exact SPA route with and without a trailing slash", () => {
    for (const route of EXACT_SPA_ROUTES) {
      expect(isAllowedSpaPath(route), route).toBe(true);
      if (route !== "/") {
        expect(isAllowedSpaPath(`${route}/`), `${route}/`).toBe(true);
      }
    }
  });

  it("allows all 13 valid /dashboard/<studio> routes and rejects invalid studio names", () => {
    expect(VALID_DASHBOARD_STUDIOS.size).toBe(13);
    for (const studio of VALID_DASHBOARD_STUDIOS) {
      expect(isAllowedSpaPath(`/dashboard/${studio}`), studio).toBe(true);
      expect(isAllowedSpaPath(`/dashboard/${studio}/`), `${studio}/`).toBe(true);
    }
    expect(isAllowedSpaPath("/dashboard/chat")).toBe(false);
    expect(isAllowedSpaPath("/dashboard/unknown")).toBe(false);
    expect(isAllowedSpaPath("/dashboard/finance/extra")).toBe(false);
  });

  it("allows parked /studio/* and unified /agents/:agentId routes while blocking extensions and dotfiles inside them", () => {
    expect(isAllowedSpaPath("/studio")).toBe(true);
    expect(isAllowedSpaPath("/studio/builder")).toBe(true);
    expect(isAllowedSpaPath("/studio/a/b/")).toBe(true);
    expect(isAllowedSpaPath("/agents/agent-123")).toBe(true);
    expect(isAllowedSpaPath("/agents/agent-123/")).toBe(true);

    expect(isAllowedSpaPath("/studio/.env")).toBe(false);
    expect(isAllowedSpaPath("/studio/config.json")).toBe(false);
    expect(isAllowedSpaPath("/agents/../etc/passwd")).toBe(false);
    expect(isAllowedSpaPath("/agents/foo.js")).toBe(false);
  });

  it("rejects dotfiles, source maps, package files, reserved prefixes, traversal, and unknown paths", () => {
    const blocked = [
      "/.env",
      "/.env.local",
      "/.git/config",
      "/.htaccess",
      "/package.json",
      "/tsconfig.json",
      "/assets/index-x.js.map",
      "/assets/index.js",
      "/assets",
      "/brand/logo.png",
      "/brand",
      "/api",
      "/api/",
      "/api/v1/",
      "/API/v1/settings",
      "/v1",
      "/v1/chat/completions",
      "/unknown-foo",
      "/wp-admin",
      "/robots.txt",
      "/sitemap.xml",
      "/index.html",
      "/chat.js",
      "/chat/../.env",
      "/%2eenv",
      "/%2e%2e/etc/passwd",
      "/chat\\..\\secret",
      "//evil.example/chat",
      "/chat\u0000",
      "",
    ];
    for (const path of blocked) {
      expect(isAllowedSpaPath(path), path).toBe(false);
    }
  });

  it("stays in parity with every <Route path=...> declared in apps/web/src/App.tsx", () => {
    const routePaths = [...appSource.matchAll(/<Route\s+[^>]*path="([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(routePaths.length).toBeGreaterThan(20);

    for (const route of routePaths) {
      if (route === "*") {
        continue;
      }
      if (route === "/dashboard/:studio") {
        for (const studio of VALID_DASHBOARD_STUDIOS) {
          expect(isAllowedSpaPath(`/dashboard/${studio}`), `/dashboard/${studio}`).toBe(true);
        }
        continue;
      }
      if (route === "/agents/:agentId") {
        expect(isAllowedSpaPath("/agents/agent-123"), "/agents/:agentId").toBe(true);
        continue;
      }
      if (route.endsWith("/*")) {
        const sample = `${route.slice(0, -2)}/sample-id`;
        expect(isAllowedSpaPath(sample), `${route} -> ${sample}`).toBe(true);
        continue;
      }
      expect(isAllowedSpaPath(route), route).toBe(true);
    }
  });
});
