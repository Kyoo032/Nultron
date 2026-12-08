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
import { portalRoutes } from "./index";

/**
 * Produced by `renderCodeModePages` over the current views. Recomputed on 2026-11-30 for the native
 * Nultron theme: DM Sans, the light-first blue/cyan surface tokens, the branded card, and the styled SSO block.
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "en.signIn": "4f872651c357e91888a47473403d9d5a0a1de5b8da2d2ba54e43c35834550893",
  "en.signIn.error": "389213cd601c9c712e8b1dfd08265b41d07f19d48c02cbc09131e4f90158bd75",
  "en.enterCode": "27c21e2367a682b4d068549768283354cf3743573eee30bb10589c2b4665014d",
  "en.invite": "550ee44f784f069b4f83ce52a6359fe980052fbedf8236053e8ec144cec07f0c",
  "en.state": "c2be1392fb3bc0e185c94119da2254e270003dc46adb89c96d01c3392423bbb1",
  "en.userCode": "c1b76d3cef0887f2956eefbdd6545eb983b89c089cb890294e9c647bb26cea73",
  "en.approve": "373a4d983716024ddf63cb93a299a9b872c3dcb041cacb1cc795b590e675d265",
  "en.signedOut": "c100e05bbee5b148aa09a25540196c86584d0e9e48bcb2d7ba6be8c190d336e9",
  "en.error": "141959b0f46ffafb1d2ac355294c31db9d77690b7482ca704abfffd519a67ae1",
  "id.signIn": "09b5b05b251d74aa884d84a56a75cf750a065c1dd1d2ceb9fdf0e99399a7439a",
  "id.signIn.error": "615d50430f26354deb5b0a8a3d328b5ca6f67007347347f311edbe3a25c5051f",
  "id.enterCode": "97877e09baba3d910b632891de6c366e2bf779fc701d5f592171c9443d62ec47",
  "id.invite": "0084f4be6283af82312d2038ab882121b7e8542da0cad866a9ca291d6e85c088",
  "id.state": "b9faaa5278ac7f9eaa0cedcd47cda0c9f785d44f93eb59a8062115e8d3bd872d",
  "id.userCode": "9558b068541cfaddec5a146fbe09baca3ec9a7541c3c576529d39dc1cbc77b4a",
  "id.approve": "09ce95455760c7f413182cd690f658a1be067b7a67367a09a22b43c31d311d3f",
  "id.signedOut": "36c612eb70749eee73455f554ccdcb196bdd79855cab7904b42ca432373a390a",
  "id.error": "10b2bf96fa80a3dd27078cca3f9de204cad96b0bedef10f2aadc3fb9c8d85834",
};

/** Every route of the default mode, as `main` registers them. */
const CODE_MODE_ROUTES = [
  "GET /.well-known/jwks.json",
  "GET /activate",
  "GET /assets/dm-sans.woff2",
  "GET /assets/logo.png",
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
  "GET /assets/dm-sans.woff2",
  "GET /assets/logo.png",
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
  portal = await startTestPortal({ trustProxy: true });
  await setupPilot(portal);
  password = await startTestPortal({ trustProxy: true, config: { signInMode: "password" } });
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
      expect(markup, name).toContain("footer{margin:20px 0 0;font-size:12px;line-height:1.5;color:var(--text-3);text-align:center}</style>");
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
