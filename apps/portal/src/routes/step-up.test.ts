import { afterAll, beforeAll, expect, it } from "vitest";
import { newTotpSecret, sealTotp, totpCode } from "../security/totp";
import { fixedClock } from "../testing/pg";
import { makePerson } from "../testing/password-kit";
import { type PortalHarness, startTestPortal } from "../testing/server";
import { browserAt, CLIENT_ID, emailStep, otpMails, REDIRECT, setupPilot, verifyStep } from "../testing/sign-in-kit";

const clock = fixedClock();
let portal: PortalHarness;
let fixture: Awaited<ReturnType<typeof setupPilot>>;

beforeAll(async () => {
  portal = await startTestPortal({ clock, trustProxy: true });
  fixture = await setupPilot(portal);
});
afterAll(async () => portal?.close());

async function signIn(email: string) {
  const agent = browserAt(portal);
  const page = await emailStep(agent, "code-step-up", email);
  const loginCode = otpMails(portal).at(-1)?.code;
  if (!loginCode) throw new Error("Expected login mail");
  const redirect = await verifyStep(agent, page, "code-step-up", email, loginCode);
  expect(redirect.status).toBe(302);
  if (!redirect.location) throw new Error("Expected authorization redirect");
  const tokens = await agent.postJson("/auth/token", {
    grant_type: "authorization_code",
    code: new URL(redirect.location).searchParams.get("code"),
    redirect_uri: REDIRECT,
    client_id: CLIENT_ID,
    client_secret: fixture.clientSecret,
  });
  expect(tokens.status).toBe(200);
  const headers = { authorization: `Bearer ${tokens.json<{ access_token: string }>().access_token}` };
  return (body: unknown) => agent.postJson("/auth/step-up", body, { headers });
}

it("requires proof for the first gateway key and sends an action-bound, expiring, single-use code", async () => {
  const step = await signIn(fixture.user.email);
  const action = "gateway_key_change";
  expect((await step({ action })).status).toBe(400);
  expect((await step({ action, emailCode: otpMails(portal).at(-1)?.code })).status).toBe(401);
  expect((await step({ action, sendCode: true })).json()).toEqual({ sent: true });
  const message = otpMails(portal).at(-1);
  if (!message?.code) throw new Error("Expected action mail");
  expect(message.text).toContain("save or restore a gateway key");
  expect(message.text).toContain("5 minutes");
  const emailCode = message.code;
  const other = await makePerson({ portal, fixture, hasher: portal.runtime.passwords }, { role: "admin" });
  const otherStep = await signIn(other.email);
  expect((await otherStep({ action, emailCode })).status).toBe(401);
  expect((await step({ action: "gateway_key_delete", emailCode })).status).toBe(401);
  expect((await step({ action, emailCode })).json()).toEqual({ action });
  expect((await step({ action, emailCode })).status).toBe(401);

  expect((await step({ action, sendCode: true })).status).toBe(200);
  const expiredCode = otpMails(portal).at(-1)?.code;
  expect((await step({ action: "gateway_key_delete", sendCode: true })).status).toBe(429);
  clock.advance(5 * 60_000 + 1);
  expect((await step({ action, emailCode: expiredCode })).status).toBe(401);
});

it("requires an enrolled authenticator in code mode instead of sending or accepting email proof", async () => {
  const person = await makePerson({ portal, fixture, hasher: portal.runtime.passwords }, { role: "admin" });
  const step = await signIn(person.email);
  const action = "gateway_key_change";
  expect((await step({ action, sendCode: true })).status).toBe(200);
  const emailCode = otpMails(portal).at(-1)?.code;
  const seed = newTotpSecret();
  const tenantId = fixture.tenant.id;
  await portal.runtime.store.tx(tenantId, (ops) => ops.totp.put(person.userId, {
    sealed: sealTotp(seed, portal.runtime.keys.current, tenantId, person.userId),
    pendingUntil: null, lastCounter: -1, recoveryDigests: [], failures: 0, lockedUntil: null,
  }));
  const count = otpMails(portal).length;
  expect((await step({ action, sendCode: true })).json()).toEqual({ error: "step_up_totp_required" });
  expect((await step({ action, emailCode })).status).toBe(403);
  expect(otpMails(portal)).toHaveLength(count);
  const totp = totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
  expect((await step({ action, totp })).json()).toEqual({ action });
});
