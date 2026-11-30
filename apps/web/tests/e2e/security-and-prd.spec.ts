import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { EVERY_MODE } from "./every-mode";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STRICT_PRODUCT_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self' https://api.tokotokenai.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
].join("; ");

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("could not allocate loopback port")));
        return;
      }
      const port = addr.port;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForHealthz(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz`);
}

async function ensureBuiltDist(): Promise<void> {
  if (existsSync(join(WEB_ROOT, "dist", "index.html"))) {
    return;
  }
  const viteBin = resolve(WEB_ROOT, "node_modules/vite/bin/vite.js");
  await new Promise<void>((resolveBuild, rejectBuild) => {
    const child = spawn(process.execPath, [viteBin, "build"], {
      cwd: WEB_ROOT,
      stdio: "pipe",
      env: { ...process.env },
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("exit", (code) => {
      if (code === 0) {
        resolveBuild();
      } else {
        rejectBuild(new Error(`vite build failed (${code}): ${stderr}`));
      }
    });
    child.on("error", rejectBuild);
  });
}

type ProdServerHandle = {
  readonly baseUrl: string;
  readonly previewUser: string;
  readonly previewPassword: string;
  stop(): Promise<void>;
};

async function startBuiltProdServer(): Promise<ProdServerHandle> {
  await ensureBuiltDist();
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "agentforge-e2e-prod-"));
  const previewUser = "e2e-preview";
  const previewPassword = "e2e-preview-secret-pass";
  const tsxCli = resolve(WEB_ROOT, "node_modules/tsx/dist/cli.mjs");
  const child: ChildProcess = spawn(process.execPath, [tsxCli, "server.ts"], {
    cwd: WEB_ROOT,
    stdio: "pipe",
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      AGENTFORGE_RUNTIME: "stub",
      AGENTFORGE_DATA_DIR: dataDir,
      MEDIA_ROOT: join(dataDir, "media"),
      PREVIEW_BASIC_USER: previewUser,
      PREVIEW_BASIC_PASSWORD: previewPassword,
    },
  });
  let logs = "";
  child.stdout?.on("data", (d) => {
    logs += String(d);
  });
  child.stderr?.on("data", (d) => {
    logs += String(d);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealthz(baseUrl);
  } catch (err) {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${logs}`);
  }
  return {
    baseUrl,
    previewUser,
    previewPassword,
    async stop() {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(resolveExit, 5_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      }
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** Prime synchronizer CSRF token and fetch a single-use action nonce when needed. */
async function csrfHeaders(request: APIRequestContext, withActionNonce = false): Promise<Record<string, string>> {
  const ping = await request.get("/api/v1/ping");
  expect(ping.ok()).toBe(true);
  const token = ping.headers()["x-csrf-token"] ?? "";
  const headers: Record<string, string> = {
    "x-agentforge-transport": "web",
    ...(token ? { "x-agentforge-csrf": token } : {}),
  };
  if (withActionNonce) {
    const nonceRes = await request.post("/api/v1/csrf/nonce", { headers });
    if (nonceRes.ok()) {
      const body = (await nonceRes.json()) as { nonce?: string };
      if (body.nonce) {
        headers["x-agentforge-action-nonce"] = body.nonce;
      }
    }
  }
  return headers;
}

async function setHomeDeskModes(request: APIRequestContext, modes: string[]): Promise<void> {
  const listed = await request.get("/api/v1/workspaces");
  expect(listed.ok()).toBe(true);
  const body = (await listed.json()) as { workspaces: Array<{ id: string; slug: string }> };
  const homeId = body.workspaces.find((desk) => desk.slug === "home")?.id;
  if (!homeId) {
    throw new Error("no Default desk found");
  }
  const headers = await csrfHeaders(request);
  const selected = await request.post(`/api/v1/workspaces/${homeId}/select`, { data: {}, headers });
  expect(selected.ok()).toBe(true);
  const saved = await request.patch(`/api/v1/workspaces/${homeId}`, {
    data: { productModes: modes },
    headers,
  });
  expect(saved.ok()).toBe(true);
}

test.describe.configure({ retries: 0 });
test.setTimeout(180_000);

test("SEC-06, SEC-03/D8, D7, PRD-2 API and Settings regressions", async ({ page, request }) => {
  // SEC-06: authenticated/JSON API responses carry Cache-Control: no-store and Pragma: no-cache.
  for (const path of ["/api/v1/settings", "/api/v1/threads"]) {
    const res = await request.get(path);
    expect(res.ok(), path).toBe(true);
    expect(res.headers()["cache-control"] ?? "", path).toContain("no-store");
    expect(res.headers().pragma ?? "", path).toBe("no-cache");
  }

  // PRD-2: capabilities report retired desktop switches as false.
  const ping = await request.get("/api/v1/ping");
  expect(ping.ok()).toBe(true);
  const pingJson = (await ping.json()) as {
    capabilities?: { relaunch?: boolean; updater?: boolean; nativeFilePicker?: boolean };
  };
  expect(pingJson.capabilities).toMatchObject({
    relaunch: false,
    updater: false,
    nativeFilePicker: false,
  });

  // SEC-03: injectionGuardBypass is banned over HTTP in all modes (403).
  const bypassRes = await request.post("/api/v1/settings", {
    headers: await csrfHeaders(request),
    data: { injectionGuardBypass: true },
  });
  expect(bypassRes.status()).toBe(403);
  const bypassBody = (await bypassRes.json()) as { error?: { code?: string } };
  expect(bypassBody.error?.code).toBe("settings_operator_only");

  // SEC-03 / D8: editTurnCapUsd rejected on POST /api/v1/settings (403) and out-of-range rejected on PUT /settings/policy (400).
  const settingsCapRes = await request.post("/api/v1/settings", {
    headers: await csrfHeaders(request),
    data: { editTurnCapUsd: 999 },
  });
  expect(settingsCapRes.status()).toBe(403);
  const settingsCapBody = (await settingsCapRes.json()) as { error?: { code?: string } };
  expect(settingsCapBody.error?.code).toBe("settings_policy_only");

  const policyCapRes = await request.put("/api/v1/settings/policy", {
    headers: await csrfHeaders(request, true),
    data: { editTurnCapUsd: 999 },
  });
  expect(policyCapRes.status()).toBe(400);
  const policyCapBody = (await policyCapRes.json()) as { error?: { code?: string } };
  expect(policyCapBody.error?.code).toBe("invalid_request");

  // D7: POST /api/v1/team/hire rejects invalid product mode IDs with 400.
  const badHireRes = await request.post("/api/v1/team/hire", {
    headers: await csrfHeaders(request),
    data: { modes: ["not-a-valid-mode"], bots: [] },
  });
  expect(badHireRes.status()).toBe(400);
  const badHireBody = (await badHireRes.json()) as { error?: { code?: string } };
  expect(badHireBody.error?.code).toBe("invalid_request");

  // PRD-2: Settings language help copy uses reload wording, never "restart".
  await page.goto("/settings");
  await expect(page.getByTestId("settings-locale")).toBeVisible({ timeout: 20_000 });
  const languageCard = page.getByTestId("settings-locale").locator("xpath=ancestor::section[1]");
  await expect(languageCard).toContainText(/reload/i);
  await expect(languageCard).not.toContainText(/restart/i);
});

test("D6: direct deep-link to non-hired /documents renders Activate card without redirecting to /chat", async ({
  page,
  request,
}) => {
  await setHomeDeskModes(request, ["chat"]);
  try {
    await page.goto("/documents");
    await expect(page).toHaveURL(/\/documents$/, { timeout: 15_000 });
    const card = page.getByTestId("mode-not-on-desk");
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toHaveAttribute("data-mode", "documents");
    await expect(page.getByTestId("mode-not-on-desk-activate")).toBeVisible();
    await expect(page.getByTestId("documents-studio")).toHaveCount(0);
  } finally {
    await setHomeDeskModes(request, EVERY_MODE);
  }
});

test("SEC-08 & SEC-09: production dist/ rejects probe paths with 404 and renders 7 views with zero CSP violations under style-src 'self'", async ({
  browser,
}) => {
  const prod = await startBuiltProdServer();
  const context = await browser.newContext();
  try {
    // Sign in through PreviewGate on the built production server.
    const loginPage = await context.newPage();
    await loginPage.goto(`${prod.baseUrl}/login`);
    await loginPage.getByTestId("preview-username").fill(prod.previewUser);
    await loginPage.getByTestId("preview-password").fill(prod.previewPassword);
    await Promise.all([
      loginPage.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20_000 }),
      loginPage.getByTestId("preview-submit").click(),
    ]);

    // Enable every mode on the throwaway prod desk using the browser context (which carries the
    // `__Host-nultron_preview` Secure cookie on loopback `127.0.0.1`).
    const modeSetupOk = await loginPage.evaluate(async (modes) => {
      const listed = await fetch("/api/v1/workspaces");
      if (!listed.ok) return false;
      const body = (await listed.json()) as { workspaces: Array<{ id: string; slug: string }> };
      const homeId = body.workspaces.find((desk) => desk.slug === "home")?.id;
      if (!homeId) return false;
      const ping = await fetch("/api/v1/ping");
      const csrf = ping.headers.get("x-csrf-token") ?? "";
      const saved = await fetch(`/api/v1/workspaces/${homeId}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-agentforge-transport": "web",
          ...(csrf ? { "x-agentforge-csrf": csrf } : {}),
        },
        body: JSON.stringify({ productModes: modes }),
      });
      return saved.ok;
    }, EVERY_MODE);
    expect(modeSetupOk).toBe(true);

    // SEC-08: probe paths return 404 (never 200 text/html) with no-store & nosniff.
    const probePaths = ["/.env", "/.git/config", "/package.json", "/assets/missing.js.map", "/api/", "/api/v1/"];
    const probeResults = await loginPage.evaluate(async (paths) => {
      const results = [];
      for (const p of paths) {
        const res = await fetch(p);
        results.push({
          path: p,
          status: res.status,
          contentType: res.headers.get("content-type") ?? "",
          cacheControl: res.headers.get("cache-control") ?? "",
          nosniff: res.headers.get("x-content-type-options") ?? "",
        });
      }
      return results;
    }, probePaths);
    for (const r of probeResults) {
      expect(r.status, r.path).toBe(404);
      expect(r.contentType, r.path).not.toContain("text/html");
      expect(r.cacheControl, r.path).toContain("no-store");
      expect(r.nosniff, r.path).toBe("nosniff");
    }

    // SEC-09: inject the exact strict production CSP (style-src 'self', zero 'unsafe-inline')
    // onto every built dist/ document response and record every browser securitypolicyviolation.
    const page = await context.newPage();
    const violations: Array<{
      path: string;
      violatedDirective: string;
      effectiveDirective: string;
      blockedURI: string;
      sourceFile: string;
      lineNumber: number;
      sample: string;
    }> = [];
    await page.exposeFunction(
      "__recordCspViolation",
      (entry: {
        violatedDirective: string;
        effectiveDirective: string;
        blockedURI: string;
        sourceFile: string;
        lineNumber: number;
        sample: string;
      }) => {
        violations.push({ path: page.url(), ...entry });
      },
    );
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        const record = (window as unknown as { __recordCspViolation?: (v: unknown) => void }).__recordCspViolation;
        record?.({
          violatedDirective: event.violatedDirective,
          effectiveDirective: event.effectiveDirective,
          blockedURI: event.blockedURI,
          sourceFile: event.sourceFile,
          lineNumber: event.lineNumber,
          sample: event.sample,
        });
      });
    });
    await page.route(`${prod.baseUrl}/**`, async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      const contentType = headers["content-type"] ?? "";
      if (contentType.includes("text/html")) {
        headers["content-security-policy"] = STRICT_PRODUCT_CSP;
      }
      await route.fulfill({ response, headers });
    });

    const views: Array<{ path: string; testId: string }> = [
      { path: "/chat", testId: "composer" },
      { path: "/settings", testId: "settings-form" },
      { path: "/dashboard", testId: "dashboard-page" },
      { path: "/research", testId: "research-studio" },
      { path: "/images", testId: "images-studio" },
      { path: "/market", testId: "market-studio" },
      { path: "/activity", testId: "activity-log-page" },
    ];

    for (const view of views) {
      await page.goto(`${prod.baseUrl}${view.path}`, { waitUntil: "networkidle" });
      await expect(page.getByTestId(view.testId), view.path).toBeVisible({ timeout: 20_000 });
    }

    expect(violations, `Unexpected CSP violations:\n${JSON.stringify(violations, null, 2)}`).toEqual([]);
  } finally {
    await context.close();
    await prod.stop();
  }
});
