import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInWithPassword } from "../flows/password-sign-in";
import { checkPasswordFactor } from "../flows/totp";
import { openTotp, totpCode } from "../security/totp";
import { fixedClock } from "../testing/pg";
import {
  auditActions,
  authorizeUrl,
  CLIENT_ID,
  exchangeCode,
  makePerson,
  REDIRECT,
  startPasswordPilot,
  type PasswordPilot,
} from "../testing/password-kit";
import { type Agent, createAgent, hiddenValue, type Reply } from "../testing/server";

describe("password sign-in with TOTP over HTTP", () => {
  const clock = fixedClock();
  let pilot: PasswordPilot;

  beforeAll(async () => {
    pilot = await startPasswordPilot({ clock, config: { mfaRequired: "owners" } });
  });

  afterAll(async () => {
    await pilot?.portal.close();
  });

  function send(agent: Agent, page: Reply, person: { username: string; current: string }, code = "", action = "") {
    return agent.postForm("/authorize/password", {
      csrf_token: hiddenValue(page.text, "csrf_token")!,
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "totp",
      identifier: person.username,
      password: person.current,
      factor_code: code,
      factor_action: action,
    });
  }

  it("enrolls required accounts without a session, consumes recovery once and prevents disable", async () => {
    const owner = await makePerson(pilot, { role: "owner", chosen: "fixture-owner-password-42" });
    const agent = createAgent(pilot.portal.origin, {
      headers: { "x-forwarded-for": "192.0.2.81", "user-agent": "Nultron MFA test" },
    });
    const page = await agent.get(authorizeUrl("totp"));
    const setup = await send(agent, page, owner);
    expect(page.text).not.toContain('name="factor_code"');
    expect(page.text).not.toContain('<select name="factor_action"');
    expect(setup.status).toBe(200);
    expect(setup.text).toContain("Add this setup key");
    expect(setup.text).toContain("<svg");
    expect(setup.text).toContain("Manual setup key");
    expect(setup.text).toMatch(/<code class="manual-key">[A-Z2-7]{4}(?: [A-Z2-7]{4})+<\/code>/);
    expect(hiddenValue(setup.text, "factor_action")).toBe("enroll");
    expect(setup.text).toContain('name="factor_code"');
    expect(setup.text).not.toContain('<select name="factor_action"');
    expect(agent.cookies.has(pilot.portal.runtime.cookies.session)).toBe(false);

    const tenantId = pilot.fixture.tenant.id;
    const store = pilot.portal.store.store;
    const stored = await store.tx(tenantId, (ops) => ops.totp.get(owner.userId));
    expect(stored?.pendingUntil).toBeInstanceOf(Date);
    expect(setup.text).not.toContain(stored!.sealed!);
    const seed = openTotp(stored!.sealed!, pilot.portal.runtime.keys, tenantId, owner.userId)!;
    const code = totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
    const enrolled = await send(agent, setup, owner, code, "enroll");
    expect(enrolled.status).toBe(200);
    expect(agent.cookies.has(pilot.portal.runtime.cookies.session)).toBe(false);
    const recovery = /<li><code>([a-f0-9-]+)<\/code><\/li>/.exec(enrolled.text)?.[1] ?? "";
    expect(recovery).toHaveLength(29);
    expect((await store.tx(tenantId, (ops) => ops.totp.get(owner.userId)))?.recoveryDigests).toHaveLength(8);
    const replay = await send(agent, enrolled, owner, code);
    expect(replay.status).toBe(400);
    expect(replay.text).toContain('name="factor_code"');
    expect(replay.text).not.toContain('<select name="factor_action"');
    expect(replay.text).not.toContain(recovery);
    expect(await auditActions(pilot, "mfa.failed")).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: owner.userId, ip: "192.0.2.81", userAgent: "Nultron MFA test" }),
    ]));
    expect((await send(agent, replay, owner, recovery, "disable")).status).toBe(403);
    const signedIn = await send(agent, replay, owner, recovery);
    expect(signedIn.status).toBe(302);
    expect(agent.cookies.has(pilot.portal.runtime.cookies.session)).toBe(true);
    expect((await send(agent, replay, owner, recovery)).status).toBe(400);
    expect((await store.tx(tenantId, (ops) => ops.totp.get(owner.userId)))?.recoveryDigests).toHaveLength(7);
    const authorizationCode = new URL(signedIn.location!).searchParams.get("code")!;
    const exchanged = await exchangeCode(pilot.portal, pilot.fixture.clientSecret, authorizationCode);
    expect(exchanged.status).toBe(200);
    const { access_token: accessToken } = JSON.parse(exchanged.text) as { access_token: string };
    const headers = { authorization: `Bearer ${accessToken}` };
    const stepUp = (body: unknown) => agent.postJson("/auth/step-up", body, { headers });
    expect((await stepUp({ action: "unsupported", password: owner.current })).status).toBe(400);
    expect((await stepUp({ action: "data_reset", password: "fixture-incorrect-password" })).status).toBe(401);
    expect((await agent.get("/auth/activity")).status).toBe(401);
    const activity = await agent.get("/auth/activity", { headers });
    expect(activity.status).toBe(200);
    expect(activity.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(activity.text)).toEqual({ events: expect.arrayContaining([
      expect.objectContaining({
        event: "password.failed", targetId: owner.userId,
        at: expect.any(String), ip: "192.0.2.81", userAgent: "Nultron MFA test",
      }),
      expect.objectContaining({ event: "mfa.failed", targetId: owner.userId }),
    ]) });
    expect(activity.text).not.toContain(owner.current);
    expect(activity.text).not.toContain("mfa.enrolled");
    const proof = await stepUp({ action: "gateway_key_delete", password: owner.current });
    expect(proof.status).toBe(200);
    expect(JSON.parse(proof.text)).toEqual({ action: "gateway_key_delete" });
    clock.advance(30_000);
    const freshCode = totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
    expect((await stepUp({ action: "data_reset", totp: freshCode })).status).toBe(200);
    expect((await stepUp({ action: "gateway_key_change", totp: freshCode })).status).toBe(401);
    await store.tx(tenantId, (ops) => ops.users.setRole(owner.userId, "admin"));
    expect((await stepUp({ action: "data_reset", password: owner.current })).status).toBe(401);
    expect((await stepUp({ action: "gateway_key_change", password: owner.current })).status).toBe(200);
    await store.tx(tenantId, (ops) => ops.users.setRole(owner.userId, "member"));
    expect((await stepUp({ action: "gateway_key_delete", password: owner.current })).status).toBe(401);
    await store.tx(tenantId, (ops) => ops.users.setRole(owner.userId, "owner"));
    await store.tx(tenantId, (ops) => ops.sessions.revokeAllForUser(owner.userId, "session_revoked"));
    expect((await stepUp({ action: "data_reset", password: owner.current })).status).toBe(401);
    expect((await agent.get("/auth/activity", { headers })).status).toBe(401);
  });

  it("preserves optional enrollment and disablement after an incorrect authenticator code", async () => {
    const person = await makePerson(pilot, { role: "member", chosen: "fixture-factor-retry-password-42" });
    const agent = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": "192.0.2.85" } });
    const tenantId = pilot.fixture.tenant.id;
    const getFactor = () => pilot.portal.store.store.tx(tenantId, (ops) => ops.totp.get(person.userId));
    const shownAction = (page: Reply) => hiddenValue(page.text, "factor_action") ?? "";
    const setup = await send(agent, await agent.get(authorizeUrl("totp")), person, "", "enroll");
    const stored = await getFactor();
    const seed = openTotp(stored!.sealed!, pilot.portal.runtime.keys, tenantId, person.userId)!;
    const code = () => totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
    const wrong = "invalid";
    const badEnroll = await send(agent, setup, person, wrong, hiddenValue(setup.text, "factor_action")!);
    expect(badEnroll.status).toBe(400);
    expect(shownAction(badEnroll)).toBe("enroll");
    expect((await send(agent, badEnroll, person, code(), shownAction(badEnroll))).status).toBe(200);
    expect(await getFactor()).toMatchObject({ pendingUntil: null, sealed: expect.any(String) });

    clock.advance(30_000);
    const badDisable = await send(agent, await agent.get(authorizeUrl("totp")), person, wrong, "disable");
    expect(badDisable.status).toBe(400);
    expect(shownAction(badDisable)).toBe("disable");
    expect((await send(agent, badDisable, person, code(), shownAction(badDisable))).status).toBe(302);
    expect(await getFactor()).toMatchObject({ sealed: null });
  });

  it("refuses to enroll with password proof replaced by an operator reset", async () => {
    const person = await makePerson(pilot, { role: "member", chosen: "fixture-before-reset-password-42" });
    const runtime = pilot.portal.runtime;
    const tenantId = pilot.fixture.tenant.id;
    const secret = await pilot.hasher.hash("fixture-after-reset-password-42");
    const result = await signInWithPassword(runtime, {
      identifier: person.username, password: person.current, requiredTenantId: tenantId,
      ip: null, source: "reset-test",
    }, async (user, passwordHash) => {
      await runtime.store.tx(tenantId, (ops) => ops.credentials.setPassword({
        userId: user.id, secret, mustChange: true, now: clock.now(),
      }));
      return checkPasswordFactor(runtime, user, { passwordHash, action: "enroll", code: "", ip: null, userAgent: null });
    });
    expect(result).toEqual({ kind: "factor_invalid" });
    expect((await runtime.store.tx(tenantId, (ops) => ops.totp.get(person.userId)))?.sealed ?? null).toBeNull();
  });

  it("refuses optional enrollment when the Portal uses an ephemeral signing key", async () => {
    const temporary = await startPasswordPilot({ clock, config: { signingKey: null, mfaRequired: "off" } });
    try {
      const person = await makePerson(temporary, { role: "member", chosen: "fixture-ephemeral-password-42" });
      const agent = createAgent(temporary.portal.origin);
      const reply = await send(agent, await agent.get(authorizeUrl("totp")), person, "", "enroll");
      expect(reply.status).toBe(400);
      const stored = await temporary.portal.runtime.store.tx(temporary.fixture.tenant.id, (ops) => ops.totp.get(person.userId));
      expect(stored?.sealed ?? null).toBeNull();
    } finally {
      await temporary.portal.close();
    }
  });

  it("allows an optional authenticator to be disabled only after fresh proof", async () => {
    const person = await makePerson(pilot, { role: "member", chosen: "fixture-member-password-42" });
    const agent = createAgent(pilot.portal.origin);
    const page = await agent.get(authorizeUrl("totp"));
    const setup = await send(agent, page, person, "", "enroll");
    const tenantId = pilot.fixture.tenant.id;
    const store = pilot.portal.store.store;
    const pending = await store.tx(tenantId, (ops) => ops.totp.get(person.userId));
    const seed = openTotp(pending!.sealed!, pilot.portal.runtime.keys, tenantId, person.userId)!;
    const code = totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
    const enrolled = await send(agent, setup, person, code, "enroll");
    expect(enrolled.status).toBe(200);
    const failuresBefore = (await auditActions(pilot, "mfa.failed")).length;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect((await send(agent, enrolled, person, code)).status).toBe(400);
    }
    expect(await auditActions(pilot, "mfa.failed")).toHaveLength(failuresBefore + 5);
    clock.advance(15 * 60_000);
    expect((await send(agent, enrolled, person, "", "disable")).status).toBe(200);
    expect((await store.tx(tenantId, (ops) => ops.totp.get(person.userId)))?.sealed).not.toBeNull();
    clock.advance(30_000);
    const nextCode = totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
    const disabled = await send(agent, enrolled, person, nextCode, "disable");
    expect(disabled.status).toBe(302);
    const codeAfterDisable = new URL(disabled.location!).searchParams.get("code")!;
    const exchanged = await exchangeCode(pilot.portal, pilot.fixture.clientSecret, codeAfterDisable);
    expect(exchanged.status).toBe(200);
    const { access_token: accessToken } = JSON.parse(exchanged.text) as { access_token: string };
    expect((await agent.get("/auth/activity", { headers: { authorization: `Bearer ${accessToken}` } })).status).toBe(403);
    expect((await store.tx(tenantId, (ops) => ops.totp.get(person.userId)))?.sealed).toBeNull();
    expect(await auditActions(pilot, "mfa.disabled")).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: person.userId }),
    ]));
  });
});
