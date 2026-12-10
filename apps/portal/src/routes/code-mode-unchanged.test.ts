/**
 * The e-mailed-code sign-in, which is the default and the only one the other hosted product uses, keeps
 * one exact byte shape across the native Nultron theme (owner, 2026-10-07: "the default behaviour must not
 * change by one byte").
 *
 * Four kinds of proof, because no one of them is enough:
 *
 *   - **The screens**, byte for byte: eighteen of them, rendered from fixed inputs, hashed, and compared
 *     with hashes recomputed for the 2026-11-30 native Nultron theme update.
 *   - **The route table**, as an exact list: a route added to the default mode is a failure here.
 *   - **The wire**: the password routes and the discovery route are the server's own 404 in the default
 *     mode, and the code routes still answer.
 *   - **The mailer and the boot rules**: the default mode still builds an SMTP mailer, and still refuses
 *     to boot in production without a mail host (that half is in `config.test.ts`).
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMailer, MailDeliveryError, MailDisabledError } from "../mail";
import { testConfig, startTestPortal, createAgent, hiddenValue, type PortalHarness } from "../testing/server";
import { renderCodeModePages } from "../testing/code-pages";
import { authorizeUrl, setupPilot } from "../testing/sign-in-kit";
import * as pages from "../views/pages";
import { translator } from "../views/i18n";
import { SHARED_STYLE_LAST_RULE } from "../views/layout";
import { portalRoutes } from "./index";

/**
 * Produced by `renderCodeModePages` over the current views. Recomputed on 2026-12-08 for the v3
 * "Brand line" shell and QA readability palette (Plus Jakarta Sans, crisp high-contrast tokens,
 * `.field` groups, side-by-side follow-up and approve/deny actions); CSS/markup-only -- every form,
 * hidden field, input attribute and route is unchanged. Before that: 2026-11-30 for the native
 * Nultron theme.
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "en.signIn": "a14a8d818fad2a2e2df1733b3cf1ebd985aeb000aa8a9159374c311473897781",
  "en.signIn.error": "bde0bf03d5bf2ea55948ef0f451449a4ade7fee520d25d27c2e20cf863af1d25",
  "en.enterCode": "130ce01eba96484ba2d749d2a41d58da0a7cb82ae73296c21d7a1fd6d0119800",
  "en.invite": "145f25d762263018a4bc1a90874012df4daad6cb9339d368849bf5f7235d91f9",
  "en.state": "04d9de08a7f794d84535810e560ca267434d3c94f4166baedc66d4634be8964b",
  "en.userCode": "168dac1f293db03407d0ef5f0611d29594d7454bbf15d994325532e3c4a71bc2",
  "en.approve": "4f603c85576031c15dbadadc1f010bb0b9fd3a12e5b8483c36fa349943c0ee35",
  "en.signedOut": "e4c737e5dec73be64a29f5141e7b14a670a6a9cab52162aacf78465da915f09e",
  "en.error": "c6fe2a55528caa9686a771862a7cd71a5ef50aab2e171916fb4dfcb83e3d53d0",
  "id.signIn": "d0fb6c27562a5b62d1afc2602a12aaf7468001eb517a80f321d96d71f7f7e5ff",
  "id.signIn.error": "63c8fdca8d5ffe0476ab38694c76b1932640395dd1a6d788a5444522f25a3b5a",
  "id.enterCode": "ab4a1891fb2a0962b3177f8a4788924f59ec16e8bdab3e2f2d43add69b660bdc",
  "id.invite": "566153ab54d8327c9454946b923f156ca7d5a3397be7c70beb1eb478ea4b7ae1",
  "id.state": "70477bb4a4442143c48e043a7344f1133355d861684fbf2c85cda454bcf60a30",
  "id.userCode": "41da017b0f33cb3e7fb4ed1086a2251d1346d955bdff5fb6255f31a1030687bc",
  "id.approve": "49606655ceabc2e42487e3becd6b777ab793096f5aa0c2dafd8a47cd2b2b2257",
  "id.signedOut": "1d42080252a439367aac15055a7f05228b30191a741bd5dd390e8f11e77fc946",
  "id.error": "aa838c358bf75c48132de84c09beddb3a1cea8ccb6e6fe1bea6ddada1d2308aa",
};

/** Every route of the default mode, as `main` registers them. */
const CODE_MODE_ROUTES = [
  "GET /.well-known/jwks.json",
  "GET /activate",
  "GET /assets/logo.png",
  "GET /assets/plus-jakarta-sans.woff2",
  "GET /auth/mfa",
  "GET /auth/session",
  "GET /authorize",
  "GET /logout",
  "GET /tenant/config",
  "POST /activate/email",
  "POST /activate/invite",
  "POST /activate/invite/resend",
  "POST /activate/verify",
  "POST /auth/device/approve",
  "POST /auth/device/code",
  "POST /auth/device/token",
  "POST /auth/logout",
  "POST /auth/mfa/cancel",
  "POST /auth/mfa/confirm",
  "POST /auth/mfa/disable",
  "POST /auth/mfa/setup",
  "POST /auth/step-up",
  "POST /auth/token",
  "POST /authorize/email",
  "POST /authorize/invite",
  "POST /authorize/invite/resend",
  "POST /authorize/verify",
  "POST /logout",
];

/** The password mode's: the four code posts go, the two password posts come, and one discovery route. */
const PASSWORD_MODE_ROUTES = [
  "GET /.well-known/jwks.json",
  "GET /activate",
  "GET /assets/logo.png",
  "GET /assets/plus-jakarta-sans.woff2",
  "GET /assets/portal.js",
  "GET /auth/activity",
  "GET /auth/mfa",
  "GET /auth/session",
  "GET /auth/signin-mode",
  "GET /authorize",
  "GET /logout",
  "GET /tenant/config",
  "POST /activate/password",
  "POST /activate/password/change",
  "POST /auth/device/approve",
  "POST /auth/device/code",
  "POST /auth/device/token",
  "POST /auth/logout",
  "POST /auth/mfa/cancel",
  "POST /auth/mfa/confirm",
  "POST /auth/mfa/disable",
  "POST /auth/mfa/setup",
  "POST /auth/password/change",
  "POST /auth/step-up",
  "POST /auth/token",
  "POST /authorize/password",
  "POST /authorize/password/change",
  "POST /logout",
];

function table(portal: PortalHarness): string[] {
  return portalRoutes(portal.runtime)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
}

let portal: PortalHarness;
let password: PortalHarness;

beforeAll(async () => {
  portal = await startTestPortal({ trustProxy: true, config: { deviceAuth: true } });
  await setupPilot(portal);
  password = await startTestPortal({ trustProxy: true, config: { signInMode: "password", deviceAuth: true } });
}, 180_000);

afterAll(async () => {
  await portal?.close();
  await password?.close();
});

describe("the screens of the e-mailed-code sign-in", () => {
  it("are byte for byte what main renders, in English and in Indonesian", () => {
    const rendered = renderCodeModePages({ translator, ...pages } as never);
    expect(Object.keys(rendered).sort()).toEqual(Object.keys(GOLDEN).sort());
    const actual = Object.fromEntries(
      Object.entries(rendered).map(([name, markup]) => [
        name,
        createHash("sha256").update(markup, "utf8").digest("hex"),
      ]),
    );
    expect(actual).toEqual(GOLDEN);
  });

  it("carry no stylesheet the password screens added", () => {
    const rendered = renderCodeModePages({ translator, ...pages } as never);
    for (const [name, markup] of Object.entries(rendered)) {
      expect(markup, name).not.toContain("label:not(:first-of-type)");
      expect(markup, name).not.toContain(".mfa-grid");
      expect(markup, name).toContain(`${SHARED_STYLE_LAST_RULE}</style>`);
    }
  });

  it("read the password variants of the two shared sentences only when asked to", () => {
    expect(translator("en")("footer.note")).toBe("Never share a sign-in code with anyone.");
    expect(translator("en", { passwordMode: false })("footer.note")).toBe("Never share a sign-in code with anyone.");
    expect(translator("en", { passwordMode: true })("footer.note")).toBe("Never share your password with anyone.");
    expect(translator("id")("signedOut.body")).toContain("email dan kode");
    expect(translator("id", { passwordMode: true })("signedOut.body")).toContain("nama pengguna dan kata sandi");
  });
});

describe("the route table", () => {
  it("preserves code-mode sign-in routes alongside the authenticated step-up endpoint", () => {
    expect(table(portal)).toEqual(CODE_MODE_ROUTES);
  });

  it("is the password mode's own in password mode, and nothing is shared that could be confused", () => {
    expect(table(password)).toEqual(PASSWORD_MODE_ROUTES);
  });
});

describe("the default mode on the wire", () => {
  it("still asks for an e-mail address and says never to share a sign-in code", async () => {
    const reply = await createAgent(portal.origin).get(authorizeUrl("state-code"));
    expect(reply.status).toBe(200);
    expect(reply.text).toContain('name="email"');
    expect(reply.text).not.toContain('name="identifier"');
    expect(reply.text).not.toContain('type="password"');
    expect(reply.text).toContain("Never share a sign-in code with anyone.");
    expect(reply.text).toContain('action="/authorize/email"');
  });

  it("answers the password routes and the discovery route as paths that do not exist", async () => {
    const agent = createAgent(portal.origin);
    const page = await agent.get(authorizeUrl("state-code-2"));
    const token = hiddenValue(page.text, "csrf_token") as string;
    for (const path of [
      "/authorize/password",
      "/authorize/password/change",
      "/activate/password",
      "/activate/password/change",
      "/auth/password/change",
    ]) {
      const reply = await agent.postForm(path, { csrf_token: token, identifier: "x", password: "y" });
      expect(reply.status, path).toBe(404);
      expect(reply.json(), path).toEqual({ error: "not_found" });
    }
    const mode = await agent.get("/auth/signin-mode");
    expect(mode.status).toBe(404);
    expect(mode.json()).toEqual({ error: "not_found" });
  });

  it("still routes the e-mail step: it is refused for want of a token, not for want of a route", async () => {
    const reply = await createAgent(portal.origin).postForm("/authorize/email", {
      csrf_token: "forged",
      response_type: "code",
      client_id: "agentforge-web",
      redirect_uri: "https://localhost:3443/auth/callback",
      state: "s",
      email: "x@y.test",
    });
    expect(reply.status).toBe(403);
  });
});

describe("the password-only script asset", () => {
  it("is served as immutable JavaScript in password mode", async () => {
    const reply = await createAgent(password.origin).get("/assets/portal.js");
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toContain("application/javascript");
    expect(reply.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(reply.text).toContain("data-pw-toggle");
  });

  it("does not exist in code mode", async () => {
    const reply = await createAgent(portal.origin).get("/assets/portal.js");
    expect(reply.status).toBe(404);
    expect(reply.json()).toEqual({ error: "not_found" });
  });
});

describe("the mailer", () => {
  it("is still SMTP in the default mode, so a code is still mailed", async () => {
    // A port nothing listens on: the send fails the way a real transport does, and says so.
    const config = testConfig({ smtp: { ...testConfig().smtp, port: 1 } });
    const mailer = createMailer(config);
    await expect(mailer.send({ to: "someone@example.test", subject: "s", text: "t" })).rejects.toBeInstanceOf(
      MailDeliveryError,
    );
    await mailer.close();
  });

  it("is a mailer that refuses in password mode, and opens no connection", async () => {
    const mailer = createMailer(testConfig({ signInMode: "password" }));
    await expect(mailer.send({ to: "someone@example.test", subject: "s", text: "t" })).rejects.toBeInstanceOf(
      MailDisabledError,
    );
    await mailer.close();
  });
});
