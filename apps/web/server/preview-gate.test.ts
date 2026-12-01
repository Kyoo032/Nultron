import { createHash } from "node:crypto";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Request } from "express";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createRateLimiter } from "../../../packages/host/src/rate-limit";
import { getPreviewSession, PreviewGate, type PreviewAuthEvent, type PreviewSessionInfo } from "./preview-gate";

const USER = "preview";
const PASSWORD = "correct-horse";
const productionPreviewEnv = {
  NODE_ENV: "production",
  PREVIEW_BASIC_USER: USER,
  PREVIEW_BASIC_PASSWORD: PASSWORD,
};

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

function gate(options?: {
  secure?: boolean;
  burst?: number;
  rpm?: number;
  now?: () => number;
  onAuthEvent?: (event: PreviewAuthEvent) => void;
  logSink?: (line: string) => void;
}): PreviewGate {
  return new PreviewGate({
    user: USER,
    password: PASSWORD,
    secure: options?.secure ?? true,
    limiter: createRateLimiter({ rpm: options?.rpm ?? 60, burst: options?.burst ?? 8 }),
    now: options?.now,
    onAuthEvent: options?.onAuthEvent,
    logSink: options?.logSink ?? (() => {}),
  });
}

async function listen(
  preview: PreviewGate,
  onPass?: (req: http.IncomingMessage) => void,
): Promise<number> {
  const app = express();
  app.disable("x-powered-by");
  app.use(preview.middleware());
  app.use((req, res) => {
    onPass?.(req);
    res.status(200).type("text/plain").send("desk");
  });
  const server = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("no port");
  }
  return address.port;
}

function request(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const body = options.body;
  const headers = { ...(options.headers ?? {}) };
  if (body !== undefined && headers["content-type"] === undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, method: options.method ?? "GET", path: options.path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function setCookie(headers: http.IncomingHttpHeaders): string {
  const raw = headers["set-cookie"];
  if (Array.isArray(raw)) {
    return raw.join("\n");
  }
  return raw ?? "";
}

function cookieHeader(setCookieHeader: string): string {
  return setCookieHeader.split(";")[0] ?? "";
}

function asRequest(remote: string, headers: Record<string, string> = {}): Request {
  const lower = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    socket: { remoteAddress: remote },
    header(name: string) {
      return lower.get(name.toLowerCase());
    },
  } as Request;
}

describe("PreviewGate.fromEnv", () => {
  it("stays off without the variables and on a hosted server", () => {
    expect(PreviewGate.fromEnv({})).toBeNull();
    expect(PreviewGate.fromEnv({ PREVIEW_BASIC_USER: USER })).toBeNull();
    expect(
      PreviewGate.fromEnv({
        AGENTFORGE_SERVER: "1",
        PREVIEW_BASIC_USER: USER,
        PREVIEW_BASIC_PASSWORD: PASSWORD,
      }),
    ).toBeNull();
  });

  it("turns on for a preview and marks the cookie Secure in production", async () => {
    const preview = PreviewGate.fromEnv({
      NODE_ENV: "production",
      PREVIEW_BASIC_USER: `  ${USER}  `,
      PREVIEW_BASIC_PASSWORD: PASSWORD,
    });
    if (!preview) {
      throw new Error("preview gate was not installed");
    }
    const port = await listen(preview);
    const response = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    const cookie = setCookie(response.headers);
    expect(response.status).toBe(303);
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("__Host-nultron_preview=");
  });
});

describe("the required production preview mount", () => {
  it("refuses a non-production boot, hosted mode or incomplete credentials", () => {
    expect(() => PreviewGate.requireProduction({ ...productionPreviewEnv, NODE_ENV: "development" })).toThrow(
      "NODE_ENV=production",
    );
    for (const override of [
      { AGENTFORGE_SERVER: "1" },
      { PREVIEW_BASIC_USER: " " },
      { PREVIEW_BASIC_PASSWORD: undefined },
    ]) {
      expect(() => PreviewGate.requireProduction({ ...productionPreviewEnv, ...override })).toThrow("PREVIEW_BASIC_USER");
    }
  });

  it("blocks anonymous desk traffic before downstream handlers but keeps liveness public", async () => {
    const port = await listen(PreviewGate.requireProduction(productionPreviewEnv));
    const page = await request(port, { path: "/" });
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe("/login?next=%2F");
    expect(page.headers["www-authenticate"]).toBeUndefined();
    expect((await request(port, { path: "/api/v1/components" })).status).toBe(401);
    expect((await request(port, { method: "POST", path: "/chat" })).status).toBe(401);
    expect((await request(port, { path: "/healthz" })).status).toBe(200);

    const login = await request(port, {
      method: "POST",
      path: "/login",
      headers: {
        host: "preview.example",
        origin: "https://preview.example",
        "x-forwarded-proto": "https",
      },
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    expect(login.status).toBe(303);
    const set = setCookie(login.headers);
    expect(set).toContain("Secure");
    expect(set).toContain("__Host-nultron_preview=");
    const api = await request(port, { path: "/api/v1/components", headers: { cookie: cookieHeader(set) } });
    expect(api.status).toBe(200);
    expect(api.body).toBe("desk");
  });
});

describe("preview form login", () => {
  it("redirects a logged-out page to the login form", async () => {
    const port = await listen(gate());
    const response = await request(port, { path: "/chat" });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe("/login?next=%2Fchat");
    expect(response.body).not.toContain("<form");
    expect(response.headers["www-authenticate"]).toBeUndefined();
  });

  it("answers 401 JSON for a logged-out API route", async () => {
    const port = await listen(gate());
    const response = await request(port, { path: "/api/v1/workspaces" });
    expect(response.status).toBe(401);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.body).toContain("preview_auth_required");
    expect(response.body).not.toContain("<form");
    expect(response.headers["www-authenticate"]).toBeUndefined();
  });

  it("blocks a logged-out static asset", async () => {
    const port = await listen(gate());
    const asset = await request(port, { path: "/assets/index.js" });
    const logo = await request(port, { path: "/brand/logo.png" });
    expect(asset.status).toBe(401);
    expect(asset.headers["content-type"]).toContain("text/plain");
    expect(asset.body).toBe("Unauthorized\n");
    expect(asset.body).not.toContain("<form");
    expect(logo.status).toBe(401);
    expect(asset.headers["www-authenticate"]).toBeUndefined();
  });

  it("lets the login document and its icons through", async () => {
    const port = await listen(gate());
    const page = await request(port, { path: "/login" });
    const icon = await request(port, { path: "/brand/favicon.ico" });
    expect(page.status).toBe(200);
    expect(page.body).toContain('data-testid="preview-login"');
    expect(page.body).toContain("Username");
    expect(page.body).toContain("Password");
    expect(page.body).toContain("Nultron");
    expect(page.body).toContain("data:image/png;base64,");
    expect(page.body).toContain('data-testid="preview-password-toggle"');
    expect(page.body).not.toContain("Nama pengguna");
    expect(icon.status).toBe(200);
    expect(icon.body).toBe("desk");
  });

  it("uses one language, Indonesian when Accept-Language asks for it", async () => {
    const port = await listen(gate());
    const page = await request(port, { path: "/login", headers: { "accept-language": "fr, id;q=0.9, en;q=0.4" } });
    expect(page.status).toBe(200);
    expect(page.body).toContain('lang="id"');
    expect(page.body).toContain("Nama pengguna");
    expect(page.body).toContain("Kata sandi");
    expect(page.body).not.toContain(">Username<");
  });

  it("sets a signed cookie with the hosted flags on success", async () => {
    const port = await listen(gate({ secure: true }));
    const response = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD, next: "/chat" }).toString(),
    });
    const cookie = setCookie(response.headers);
    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/chat");
    expect(cookie).toContain("__Host-nultron_preview=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain(`Max-Age=${PreviewGate.MAX_AGE_SECONDS}`);
    expect(cookie).not.toContain(PASSWORD);
    expect(cookie).not.toContain("Domain=");

    const desk = await request(port, { path: "/chat", headers: { cookie: cookieHeader(cookie) } });
    expect(desk.status).toBe(200);
    expect(desk.body).toBe("desk");
  });

  it("rejects a wrong password and does not set a session cookie", async () => {
    const port = await listen(gate());
    const response = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: "nope" }).toString(),
    });
    expect(response.status).toBe(401);
    expect(response.body).toContain('data-testid="preview-error"');
    expect(response.body).toContain('data-reason="wrong"');
    expect(response.body).toContain("That username or password is not right.");
    expect(response.body).not.toContain("Nama pengguna atau kata sandi");
    expect(setCookie(response.headers)).toBe("");
    expect(response.headers["www-authenticate"]).toBeUndefined();
  });

  it("locks further attempts with a clear error", async () => {
    const port = await listen(gate({ burst: 2 }));
    const body = new URLSearchParams({ username: USER, password: "nope" }).toString();
    const first = await request(port, { method: "POST", path: "/login", body });
    const second = await request(port, { method: "POST", path: "/login", body });
    const third = await request(port, { method: "POST", path: "/login", body });
    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(third.status).toBe(429);
    expect(third.body).toContain('data-reason="locked"');
    expect(third.body).toContain("Too many sign-in attempts.");
    expect(third.body).not.toContain("Terlalu banyak percobaan masuk.");
    expect(third.headers["retry-after"]).toBeDefined();
    expect(setCookie(third.headers)).toBe("");

    const other = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.8" },
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    expect(other.status).toBe(303);
  });

  it("drops the session on logout", async () => {
    const port = await listen(gate());
    const loggedIn = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    const cookie = cookieHeader(setCookie(loggedIn.headers));
    const goodbye = await request(port, { method: "POST", path: "/logout", headers: { cookie } });
    expect(goodbye.status).toBe(303);
    expect(goodbye.headers.location).toBe("/login");
    expect(setCookie(goodbye.headers)).toContain("Max-Age=0");
    const again = await request(port, { path: "/chat", headers: { cookie } });
    expect(again.status).toBe(302);
  });

  it("refuses a cookie after it expires", async () => {
    let now = 1_000_000;
    const port = await listen(gate({ now: () => now }));
    const loggedIn = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    const cookie = cookieHeader(setCookie(loggedIn.headers));
    now += PreviewGate.MAX_AGE_SECONDS * 1000 + 1;
    const again = await request(port, { path: "/chat", headers: { cookie } });
    expect(again.status).toBe(302);
  });

  it("ignores an off-site next", async () => {
    const port = await listen(gate());
    const response = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD, next: "https://evil.example/phish" }).toString(),
    });
    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/");
  });

  it("does not follow a next that normalises to a protocol-relative URL", async () => {
    const port = await listen(gate());
    const payloads = ["/.//evil.com", "/..//evil.com", "/%2e%2e//evil.com", "//evil.com", "/\\evil.com"];
    for (const next of payloads) {
      const response = await request(port, {
        method: "POST",
        path: "/login",
        body: new URLSearchParams({ username: USER, password: PASSWORD, next }).toString(),
      });
      expect(response.status).toBe(303);
      expect(response.headers.location).toBe("/");
    }
  });

  it("rejects a forged or tampered cookie", async () => {
    const port = await listen(gate());
    const loggedIn = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    const cookie = cookieHeader(setCookie(loggedIn.headers));
    const split = cookie.indexOf("=");
    const value = cookie.slice(split + 1);
    const flipped = `${value.slice(0, -1)}${value.endsWith("a") ? "b" : "a"}`;
    const tampered = await request(port, {
      path: "/chat",
      headers: { cookie: `${cookie.slice(0, split + 1)}${flipped}` },
    });
    const forged = await request(port, {
      path: "/chat",
      headers: { cookie: "__Host-nultron_preview=not-a-cookie" },
    });
    expect(tampered.status).toBe(302);
    expect(forged.status).toBe(302);
    expect(tampered.headers.location).toContain("/login");
  });

  it("leaves GET /healthz public", async () => {
    const port = await listen(gate());
    const response = await request(port, { path: "/healthz" });
    expect(response.status).toBe(200);
    expect(response.body).toBe("desk");
  });

  it("refuses a cross-site login or logout, and a foreign Origin", async () => {
    const port = await listen(gate());
    const body = new URLSearchParams({ username: USER, password: PASSWORD }).toString();
    const cross = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "sec-fetch-site": "cross-site" },
      body,
    });
    const foreign = await request(port, {
      method: "POST",
      path: "/login",
      headers: { origin: "https://evil.example" },
      body,
    });
    expect(cross.status).toBe(403);
    expect(foreign.status).toBe(403);
    expect(setCookie(cross.headers)).toBe("");
    expect(cross.body).not.toContain("<form");

    const loggedIn = await request(port, { method: "POST", path: "/login", body });
    const cookie = cookieHeader(setCookie(loggedIn.headers));
    const logout = await request(port, {
      method: "POST",
      path: "/logout",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(logout.status).toBe(403);
    const desk = await request(port, { path: "/chat", headers: { cookie } });
    expect(desk.status).toBe(200);
  });

  it("still accepts a same-origin login", async () => {
    const port = await listen(gate());
    const response = await request(port, {
      method: "POST",
      path: "/login",
      headers: { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" },
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    expect(response.status).toBe(303);
  });

  it("accepts Origin null only when Sec-Fetch-Site is same-origin", async () => {
    const port = await listen(gate());
    const body = new URLSearchParams({ username: USER, password: PASSWORD }).toString();
    const loginSameSite = await request(port, {
      method: "POST",
      path: "/login",
      headers: { origin: "null", "sec-fetch-site": "same-site" },
      body,
    });
    const loginMissing = await request(port, {
      method: "POST",
      path: "/login",
      headers: { origin: "null" },
      body,
    });
    const loginCross = await request(port, {
      method: "POST",
      path: "/login",
      headers: { origin: "null", "sec-fetch-site": "cross-site" },
      body,
    });
    expect(loginSameSite.status).toBe(403);
    expect(loginMissing.status).toBe(403);
    expect(loginCross.status).toBe(403);
    expect(setCookie(loginSameSite.headers)).toBe("");
    expect(setCookie(loginMissing.headers)).toBe("");

    const allowed = await request(port, {
      method: "POST",
      path: "/login",
      headers: { origin: "null", "sec-fetch-site": "same-origin" },
      body,
    });
    expect(allowed.status).toBe(303);
    const cookie = cookieHeader(setCookie(allowed.headers));
    expect(cookie).toContain("nultron_preview=");

    const logoutSameSite = await request(port, {
      method: "POST",
      path: "/logout",
      headers: { cookie, origin: "null", "sec-fetch-site": "same-site" },
    });
    const logoutMissing = await request(port, {
      method: "POST",
      path: "/logout",
      headers: { cookie, origin: "null" },
    });
    expect(logoutSameSite.status).toBe(403);
    expect(logoutMissing.status).toBe(403);
    const still = await request(port, { path: "/chat", headers: { cookie } });
    expect(still.status).toBe(200);

    const logout = await request(port, {
      method: "POST",
      path: "/logout",
      headers: { cookie, origin: "null", "sec-fetch-site": "same-origin" },
    });
    expect(logout.status).toBe(303);
    expect(setCookie(logout.headers)).toContain("nultron_preview=");
  });

  it("refuses a login or logout from another port when Host omits the listen port", async () => {
    const port = await listen(gate());
    const body = new URLSearchParams({ username: USER, password: PASSWORD }).toString();
    const otherPort = await request(port, {
      method: "POST",
      path: "/login",
      headers: { host: "127.0.0.1", origin: `http://127.0.0.1:${port + 1}`, "sec-fetch-site": "same-site" },
      body,
    });
    expect(otherPort.status).toBe(403);
    expect(setCookie(otherPort.headers)).toBe("");

    const loggedIn = await request(port, { method: "POST", path: "/login", body });
    const cookie = cookieHeader(setCookie(loggedIn.headers));
    const logout = await request(port, {
      method: "POST",
      path: "/logout",
      headers: { host: "127.0.0.1", cookie, origin: `http://127.0.0.1:${port + 1}` },
    });
    expect(logout.status).toBe(403);
    const desk = await request(port, { path: "/chat", headers: { cookie } });
    expect(desk.status).toBe(200);
  });

  it("accepts an Origin that leaves out the default port", async () => {
    const port = await listen(gate());
    const body = new URLSearchParams({ username: USER, password: PASSWORD }).toString();
    const httpDefault = await request(port, {
      method: "POST",
      path: "/login",
      headers: { host: "app.example", origin: "http://app.example", "sec-fetch-site": "same-origin" },
      body,
    });
    expect(httpDefault.status).toBe(303);
    expect(setCookie(httpDefault.headers)).toContain("nultron_preview=");

    const httpsDefault = await request(port, {
      method: "POST",
      path: "/login",
      headers: {
        host: "app.example",
        origin: "https://app.example",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin",
      },
      body,
    });
    expect(httpsDefault.status).toBe(303);

    const explicitDefault = PreviewGate.originMatchesHost("https://app.example:443", "app.example", "https");
    const mismatched = await request(port, {
      method: "POST",
      path: "/login",
      headers: {
        host: "app.example",
        origin: "https://app.example:8443",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin",
      },
      body,
    });
    expect(explicitDefault).toBe(true);
    expect(mismatched.status).toBe(403);
    expect(setCookie(mismatched.headers)).toBe("");
  });

  it.each([
    ["[2001:db8::1]", "https://[2001:db8::1]"],
    ["[2001:0DB8:0:0:0:0:0:1]:8443", "https://[2001:db8::1]:8443"],
  ])("accepts same-origin login and logout for IPv6 Host %s", async (host, origin) => {
    const port = await listen(gate());
    const headers = { host, origin, "x-forwarded-proto": "https", "sec-fetch-site": "same-origin" };
    const login = await request(port, {
      method: "POST",
      path: "/login",
      headers,
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    expect(login.status).toBe(303);
    const cookie = cookieHeader(setCookie(login.headers));
    expect(cookie).toMatch(/^__Host-nultron_preview=/);

    const logout = await request(port, { method: "POST", path: "/logout", headers: { ...headers, cookie } });
    expect(logout.status).toBe(303);
    expect(setCookie(logout.headers)).toContain("Max-Age=0");
  });

  it("spends the rate-limit token before reading the body", async () => {
    const port = await listen(gate({ burst: 1 }));
    const first = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: "nope" }).toString(),
    });
    expect(first.status).toBe(401);
    const huge = `username=${encodeURIComponent(USER)}&password=${encodeURIComponent(PASSWORD)}&pad=${"x".repeat(8000)}`;
    const second = await request(port, { method: "POST", path: "/login", body: huge });
    expect(second.status).toBe(429);
    expect(setCookie(second.headers)).toBe("");
  });

  it("answers 413 and does not sign in when the body passes 4 KB", async () => {
    const port = await listen(gate());
    const huge = `username=${encodeURIComponent(USER)}&password=${encodeURIComponent(PASSWORD)}&pad=${"x".repeat(8000)}`;
    const response = await request(port, { method: "POST", path: "/login", body: huge });
    expect(response.status).toBe(413);
    expect(setCookie(response.headers)).toBe("");
    expect(response.headers["www-authenticate"]).toBeUndefined();
  });
});

describe("PreviewGate.originMatchesHost", () => {
  it.each([
    "https://[2001:db8::2]:8443",
    "https://[2001:db8::1]",
    "http://[2001:db8::1]:8443",
  ])("does not match IPv6 Host [2001:db8::1]:8443 against %s", (origin) => {
    expect(PreviewGate.originMatchesHost(origin, "[2001:db8::1]:8443", "https")).toBe(false);
  });

  it.each(["[2001::db8::1]", "[2001:db8::1]:", "[2001:db8::1"])("rejects malformed IPv6 Host %s", (host) => {
    expect(PreviewGate.originMatchesHost("https://[2001:db8::1]", host, "https")).toBe(false);
  });
});

describe("PreviewGate.safeNext", () => {
  it.each(["/.//evil.com", "/..//evil.com", "/%2e%2e//evil.com", "//evil.com", "/\\evil.com"])(
    "rejects %s",
    (next) => {
      expect(PreviewGate.safeNext(next)).toBe("/");
    },
  );

  it("keeps a same-origin path", () => {
    expect(PreviewGate.safeNext("/chat?x=1")).toBe("/chat?x=1");
  });

  it("rejects a double-encoded protocol-relative path", () => {
    expect(PreviewGate.safeNext("/%252f%252fevil.com")).toBe("/");
  });
});

describe("PreviewGate.clientKey", () => {
  it("ignores X-Forwarded-For from a non-loopback socket", () => {
    const first = PreviewGate.clientKey(asRequest("203.0.113.9", { "x-forwarded-for": "198.51.100.1" }));
    const second = PreviewGate.clientKey(asRequest("203.0.113.9", { "x-forwarded-for": "198.51.100.2" }));
    expect(first).toBe("203.0.113.9");
    expect(second).toBe(first);
  });

  it("trusts the last loopback hop and keys IPv6 by /64", () => {
    expect(PreviewGate.clientKey(asRequest("127.0.0.1", { "x-forwarded-for": "198.51.100.4, 203.0.113.8" }))).toBe(
      "203.0.113.8",
    );
    const one = PreviewGate.clientKey(asRequest("::1", { "x-forwarded-for": "2001:db8:1:2::1" }));
    const two = PreviewGate.clientKey(asRequest("::ffff:127.0.0.1", { "x-forwarded-for": "2001:db8:1:2:aaaa::9" }));
    const other = PreviewGate.clientKey(asRequest("127.0.0.1", { "x-forwarded-for": "2001:db8:1:3::1" }));
    expect(one).toBe("2001:db8:1:2::/64");
    expect(two).toBe(one);
    expect(other).toBe("2001:db8:1:3::/64");
  });

  it("keys an IPv4-mapped address by the embedded IPv4", () => {
    expect(PreviewGate.rateAddress("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });
});

describe("server.ts installs the gate before the API", () => {
  it("reads the preview variables before handleNodeRequest", () => {
    const source = readFileSync(fileURLToPath(new URL("../server.ts", import.meta.url)), "utf8");
    const installed = source.indexOf("PreviewGate.fromEnv(process.env");
    const api = source.indexOf("void handleNodeRequest");
    expect(installed).toBeGreaterThan(-1);
    expect(installed).toBeLessThan(api);
  });
});

describe("SEC-01: clock injection, progressive backoff, desk-wide lockout, and auth logs", () => {
  it("uses the injected clock for per-IP rate limiting (no Date.now() drift)", async () => {
    let now = 5_000_000;
    const port = await listen(gate({ burst: 1, rpm: 60, now: () => now }));
    const wrong = new URLSearchParams({ username: USER, password: "wrong" }).toString();
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(401);
    // Same frozen tick -> token bucket empty -> 429.
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(429);
    // Advance injected clock by 2s (60 rpm refills 1 token/sec) -> allowed again!
    now += 2_000;
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(401);
  });

  it("applies per-IP progressive backoff after consecutive failures", async () => {
    let now = 10_000_000;
    const port = await listen(gate({ burst: 20, rpm: 600, now: () => now }));
    const wrong = new URLSearchParams({ username: USER, password: "wrong" }).toString();
    // Failures 1 and 2 have no backoff yet.
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(401);
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(401);
    // Failure 3 triggers a 2s per-IP backoff.
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(401);
    const blocked1 = await request(port, { method: "POST", path: "/login", body: wrong });
    expect(blocked1.status).toBe(429);
    expect(Number(blocked1.headers["retry-after"])).toBe(2);
    // Advance 2s -> failure 4 triggers a 4s per-IP backoff.
    now += 2_000;
    expect((await request(port, { method: "POST", path: "/login", body: wrong })).status).toBe(401);
    const blocked2 = await request(port, { method: "POST", path: "/login", body: wrong });
    expect(blocked2.status).toBe(429);
    expect(Number(blocked2.headers["retry-after"])).toBe(4);
  });

  it("enforces a 15-minute desk-wide lockout after 5 consecutive failures across IPs and doubles on repeat strike", async () => {
    let now = 20_000_000;
    const events: PreviewAuthEvent[] = [];
    const port = await listen(
      gate({
        burst: 20,
        now: () => now,
        onAuthEvent: (event) => events.push(event),
      }),
    );
    const wrong = new URLSearchParams({ username: USER, password: "wrong" }).toString();
    for (let i = 1; i <= 4; i += 1) {
      const res = await request(port, {
        method: "POST",
        path: "/login",
        headers: { "x-forwarded-for": `203.0.113.${i}` },
        body: wrong,
      });
      expect(res.status).toBe(401);
    }
    // 5th consecutive failure triggers 15-minute (900s) desk-wide lockout.
    const fifth = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.5" },
      body: wrong,
    });
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers["retry-after"])).toBe(900);

    // Even a valid credential from a fresh IP is refused during desk-wide lockout.
    const duringLock = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.99" },
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    expect(duringLock.status).toBe(429);
    expect(Number(duringLock.headers["retry-after"])).toBe(900);

    // Advance 15 minutes; old failures were cleared on lockout so a single wrong attempt does NOT
    // re-lock the desk, while a fresh distributed wave of 5 distinct IPs doubles lockout to 30m (1800s).
    now += 900_000;
    for (let i = 6; i <= 9; i += 1) {
      const retry = await request(port, {
        method: "POST",
        path: "/login",
        headers: { "x-forwarded-for": `203.0.113.${i}` },
        body: wrong,
      });
      expect(retry.status).toBe(401);
    }
    const secondStrike = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.10" },
      body: wrong,
    });
    expect(secondStrike.status).toBe(429);
    expect(Number(secondStrike.headers["retry-after"])).toBe(1800);

    // Advance 30 minutes; valid login succeeds and resets counters.
    now += 1_800_000;
    const ok = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.11" },
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    expect(ok.status).toBe(303);
    expect(events.map((e) => e.outcome)).toContain("locked");
    expect(events.at(-1)?.outcome).toBe("success");
  });

  it("prunes expired distinct-IP failures across the sliding window and clears them on lockout expiry", async () => {
    let now = 22_000_000;
    const port = await listen(gate({ burst: 20, rpm: 600, now: () => now }));
    const wrong = new URLSearchParams({ username: USER, password: "wrong" }).toString();
    const valid = new URLSearchParams({ username: USER, password: PASSWORD }).toString();

    // 4 distinct IPs fail at t0 (just shy of desk-wide lockout).
    for (let i = 1; i <= 4; i += 1) {
      const res = await request(port, {
        method: "POST",
        path: "/login",
        headers: { "x-forwarded-for": `198.51.100.${i}` },
        body: wrong,
      });
      expect(res.status).toBe(401);
    }

    // Advance past the 15-minute failure window; old failures must be pruned so a 5th..8th IP
    // does not inherit them and trigger a desk-wide lockout.
    now += PreviewGate.DESK_LOCKOUT_WINDOW_MS;
    for (let i = 5; i <= 8; i += 1) {
      const res = await request(port, {
        method: "POST",
        path: "/login",
        headers: { "x-forwarded-for": `198.51.100.${i}` },
        body: wrong,
      });
      expect(res.status).toBe(401);
    }

    // 5th distinct IP within the fresh active window triggers the 15-minute desk-wide lock.
    const locked = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "198.51.100.9" },
      body: wrong,
    });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBe(900);

    // Once the lock expires, a single failed login must NOT re-lock everyone out; a legitimate user
    // from another IP can still sign in cleanly.
    now += 900_000;
    const singlePostExpiryFail = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "198.51.100.50" },
      body: wrong,
    });
    expect(singlePostExpiryFail.status).toBe(401);

    const legitLogin = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.77" },
      body: valid,
    });
    expect(legitLogin.status).toBe(303);
  });

  it("scopes single-IP login spam to that IP and exempts authenticated /login/reauth and sessions from unauthenticated lockouts", async () => {
    let now = 25_000_000;
    const port = await listen(gate({ burst: 20, rpm: 600, now: () => now }));
    const wrong = new URLSearchParams({ username: USER, password: "wrong" }).toString();
    const valid = new URLSearchParams({ username: USER, password: PASSWORD }).toString();

    // Legitimate user signs in first from their own IP.
    const signedIn = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "198.51.100.20" },
      body: valid,
    });
    expect(signedIn.status).toBe(303);
    const cookie = cookieHeader(setCookie(signedIn.headers));

    // One unauthenticated attacker IP spams 5 bad logins (advancing past per-IP backoff).
    for (let i = 1; i <= 5; i += 1) {
      const res = await request(port, {
        method: "POST",
        path: "/login",
        headers: { "x-forwarded-for": "198.51.100.99" },
        body: wrong,
      });
      if (i < 5) {
        expect(res.status).toBe(401);
        now += 10_000;
      } else {
        expect(res.status).toBe(429);
        expect(Number(res.headers["retry-after"])).toBe(900);
      }
    }

    // The attacker IP is locked out for 15 minutes...
    const attackerLocked = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "198.51.100.99" },
      body: valid,
    });
    expect(attackerLocked.status).toBe(429);

    // ...but another legitimate IP can still sign in cleanly without being DoS'd!
    const otherUserLogin = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.42" },
      body: valid,
    });
    expect(otherUserLogin.status).toBe(303);

    // Now simulate a distributed 5-IP unauthenticated attack triggering desk-wide lockout.
    for (let i = 1; i <= 5; i += 1) {
      await request(port, {
        method: "POST",
        path: "/login",
        headers: { "x-forwarded-for": `203.0.113.${10 + i}` },
        body: wrong,
      });
    }

    // Even under desk-wide unauthenticated lockout, an active valid session stays alive...
    const activeDesk = await request(port, {
      path: "/chat",
      headers: { cookie, "x-forwarded-for": "198.51.100.20" },
    });
    expect(activeDesk.status).toBe(200);

    // ...and authenticated POST /login/reauth is NOT DoS'd by unauthenticated login failures!
    const reauthOk = await request(port, {
      method: "POST",
      path: "/login/reauth",
      headers: {
        cookie,
        "x-forwarded-for": "198.51.100.20",
        "content-type": "application/json",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(reauthOk.status).toBe(200);
    expect(JSON.parse(reauthOk.body)).toEqual({ ok: true, reauthAt: now });

    // Unauthenticated /login remains locked until expiry (reauth did not disarm login lockout).
    const stillLocked = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "x-forwarded-for": "203.0.113.88" },
      body: valid,
    });
    expect(stillLocked.status).toBe(429);
  });

  it("emits structured JSON auth logs with hashed username and never raw password or cookie", async () => {
    const now = 30_000_000;
    const lines: string[] = [];
    const events: PreviewAuthEvent[] = [];
    const port = await listen(
      gate({
        now: () => now,
        logSink: (line) => lines.push(line),
        onAuthEvent: (event) => events.push(event),
      }),
    );
    await request(port, {
      method: "POST",
      path: "/login",
      headers: { "user-agent": "AuditBot/1.0", "x-forwarded-for": "198.51.100.10" },
      body: new URLSearchParams({ username: USER, password: "wrong-secret-password" }).toString(),
    });
    const loginRes = await request(port, {
      method: "POST",
      path: "/login",
      headers: { "user-agent": "AuditBot/1.0", "x-forwarded-for": "198.51.100.10" },
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    const cookie = cookieHeader(setCookie(loginRes.headers));
    await request(port, {
      method: "POST",
      path: "/logout",
      headers: { cookie, "user-agent": "AuditBot/1.0", "x-forwarded-for": "198.51.100.10" },
    });

    expect(lines).toHaveLength(3);
    const parsed = lines.map((line) => JSON.parse(line) as PreviewAuthEvent);
    expect(parsed.map((p) => p.outcome)).toEqual(["failed", "success", "logout"]);
    for (const entry of parsed) {
      expect(entry.event).toBe("preview_auth");
      expect(entry.ip).toBe("198.51.100.10");
      expect(entry.ua).toBe("AuditBot/1.0");
      expect(entry.ts).toBe(new Date(now).toISOString());
      expect(entry.usernameHash).toMatch(/^sha256:[0-9a-f]{16}$/);
    }
    const joined = lines.join("\n");
    expect(joined).not.toContain(PASSWORD);
    expect(joined).not.toContain("wrong-secret-password");
    expect(joined).not.toContain(cookie);
    expect(events).toHaveLength(3);
  });
});

describe("SEC-01: POST /login/reauth and getPreviewSession()", () => {
  it("stamps reauthAt for 5 minutes, exposes verified session via getPreviewSession, and rejects bad password/unauth/cross-site", async () => {
    let now = 40_000_000;
    const events: PreviewAuthEvent[] = [];
    const seenSessions: Array<PreviewSessionInfo | null> = [];
    const port = await listen(
      gate({ now: () => now, onAuthEvent: (event) => events.push(event) }),
      (req) => seenSessions.push(getPreviewSession(req)),
    );

    // Public /healthz has no preview session.
    expect((await request(port, { path: "/healthz" })).status).toBe(200);
    expect(seenSessions.at(-1)).toBeNull();

    // Unauthenticated reauth returns 401.
    const unauth = await request(port, {
      method: "POST",
      path: "/login/reauth",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(unauth.status).toBe(401);

    // Sign in.
    const loginRes = await request(port, {
      method: "POST",
      path: "/login",
      body: new URLSearchParams({ username: USER, password: PASSWORD }).toString(),
    });
    const cookie = cookieHeader(setCookie(loginRes.headers));

    // Before reauth, getPreviewSession returns { id, reauthAt: null }.
    expect((await request(port, { path: "/chat", headers: { cookie } })).status).toBe(200);
    const before = seenSessions.at(-1);
    expect(before?.id).toBeTruthy();
    expect(before?.reauthAt).toBeNull();

    // Cross-site reauth is refused with 403.
    const cross = await request(port, {
      method: "POST",
      path: "/login/reauth",
      headers: { cookie, "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(cross.status).toBe(403);

    // Wrong password returns 401 and logs reauth_failed.
    const bad = await request(port, {
      method: "POST",
      path: "/login/reauth",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(bad.status).toBe(401);
    expect(events.at(-1)?.outcome).toBe("reauth_failed");

    // Valid password returns 200 { ok: true, reauthAt } with no-store and logs reauth_ok.
    now += 10_000;
    const ok = await request(port, {
      method: "POST",
      path: "/login/reauth",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers["cache-control"]).toContain("no-store");
    expect(JSON.parse(ok.body)).toEqual({ ok: true, reauthAt: now });
    expect(events.at(-1)?.outcome).toBe("reauth_ok");

    // Within 5-minute window, getPreviewSession carries reauthAt.
    now += 4 * 60 * 1000;
    expect((await request(port, { path: "/chat", headers: { cookie } })).status).toBe(200);
    expect(seenSessions.at(-1)).toEqual({ id: before?.id, reauthAt: 40_010_000 });

    // Past 5-minute window, reauthAt expires back to null.
    now += 2 * 60 * 1000;
    expect((await request(port, { path: "/chat", headers: { cookie } })).status).toBe(200);
    expect(seenSessions.at(-1)).toEqual({ id: before?.id, reauthAt: null });
  });
});

describe("SEC-09: PreviewGate login page uses static SHA-256 CSP hashes with zero unsafe-inline", () => {
  function sha256Token(content: string): string {
    return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`;
  }

  it.each(["en", "id"] as const)("serves zero unsafe-inline and exact hashes for both scripts and style (%s)", async (locale) => {
    expect(PreviewGate.PAGE_CSP).not.toContain("unsafe-inline");
    const port = await listen(gate());
    const res = await request(port, { path: "/login", headers: { "accept-language": locale } });
    expect(res.status).toBe(200);
    const csp = String(res.headers["content-security-policy"] ?? "");
    expect(csp).toBe(PreviewGate.PAGE_CSP);
    expect(csp).not.toContain("unsafe-inline");
    // Allow own public favicons (/brand/favicon.ico, /brand/favicon-32.png) without CSP violations.
    expect(csp).toContain("img-src 'self' data:");

    const scripts = [...res.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    const styles = [...res.body.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1] ?? "");
    expect(scripts).toHaveLength(2);
    expect(styles).toHaveLength(1);
    for (const script of scripts) {
      expect(csp).toContain(sha256Token(script));
    }
    expect(csp).toContain(sha256Token(styles[0] ?? ""));

    // Localized labels live in data attributes rather than interpolated script strings.
    const copy = PreviewGate.text(locale);
    expect(res.body).toContain(`data-label-show="${copy.show}"`);
    expect(res.body).toContain(`data-label-hide="${copy.hide}"`);
    expect(res.body).toContain(`data-label-busy="${copy.busy}"`);
  });
});

describe("SEC-10: previewAuthAuditEvent maps PreviewGate auth outcomes to strict F2 audit events", () => {
  it("maps every PreviewAuthOutcome cleanly without leaking credentials", async () => {
    const { auditEventInput } = await import("@agentforge/core");
    const { previewAuthAuditEvent } = await import("./preview-gate");
    const base = {
      event: "preview_auth" as const,
      ts: "2026-11-30T00:00:00.000Z",
      ip: "203.0.113.10",
      ua: "Mozilla/5.0",
      usernameHash: "sha256:0123456789abcdef",
    };
    const cases = [
      { outcome: "success" as const, event: "auth.sign_in", auditOutcome: "ok", rule: undefined },
      { outcome: "reauth_ok" as const, event: "auth.sign_in", auditOutcome: "ok", rule: "reauth" },
      { outcome: "logout" as const, event: "auth.sign_out", auditOutcome: "ok", rule: undefined },
      { outcome: "failed" as const, event: "auth.sign_in", auditOutcome: "failed", rule: undefined },
      { outcome: "reauth_failed" as const, event: "auth.sign_in", auditOutcome: "failed", rule: "reauth" },
      { outcome: "rate_limited" as const, event: "auth.sign_in", auditOutcome: "denied", rule: "rate_limited" },
      { outcome: "locked" as const, event: "auth.sign_in", auditOutcome: "denied", rule: "locked" },
    ];
    for (const c of cases) {
      const mapped = previewAuthAuditEvent({ ...base, outcome: c.outcome }, { tenantId: "local", orgId: "org-1" });
      expect(() => auditEventInput.parse(mapped)).not.toThrow();
      expect(mapped.event).toBe(c.event);
      expect(mapped.outcome).toBe(c.auditOutcome);
      expect(mapped.rule).toBe(c.rule);
      expect(mapped.channel).toBe("preview_gate");
      expect(mapped.actorId).toBe(base.usernameHash);
    }
  });
});
