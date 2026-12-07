import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identifyAccount, verifyPasswordStep } from "../flows/password-sign-in";
import { beginMfaSetup } from "../flows/totp";
import { encodeQrMatrix } from "../security/qr";
import { formatSetupKey, openTotp, totpCode } from "../security/totp";
import { fixedClock } from "../testing/pg";
import {
  exchangeCode,
  makePerson,
  REDIRECT,
  signInFresh,
  startPasswordPilot,
  type PasswordPilot,
  auditActions,
} from "../testing/password-kit";
import {
  createAgent,
  startTestPortal,
  type Agent,
  type PortalHarness,
  type Reply,
} from "../testing/server";
import {
  browserAt,
  emailStep,
  otpMails,
  setupPilot,
  verifyStep,
} from "../testing/sign-in-kit";

type Access = {
  readonly agent: Agent;
  readonly token: string;
};

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("expected a value the test had just caused to exist");
  }
  return value;
}

function redirected(reply: Reply): string {
  if (reply.status !== 302 || !reply.location?.startsWith(REDIRECT)) {
    throw new Error(`expected a redirect to the client, got ${reply.status}: ${reply.text.slice(0, 160)}`);
  }
  const code = new URL(reply.location).searchParams.get("code");
  if (!code) {
    throw new Error("the redirect carried no authorization code");
  }
  return code;
}

async function passwordAccess(pilot: PasswordPilot, person: { readonly username: string; readonly current: string }, state: string): Promise<Access> {
  const agent = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": `192.0.2.${10 + state.length}` } });
  const reply = await signInFresh(agent, state, person.username, person.current);
  const exchanged = await exchangeCode(pilot.portal, pilot.fixture.clientSecret, redirected(reply));
  expect(exchanged.status).toBe(200);
  return { agent, token: exchanged.json<{ access_token: string }>().access_token };
}

async function codeAccess(portal: PortalHarness, clientSecret: string, email: string, state: string): Promise<Access> {
  const agent = browserAt(portal);
  const sent = await emailStep(agent, state, email);
  expect(sent.status).toBe(200);
  const code = otpMails(portal).at(-1)?.code;
  expect(code).toMatch(/^\d{6}$/);
  const verified = await verifyStep(agent, sent, state, email, must(code));
  const exchanged = await exchangeCode(portal, clientSecret, redirected(verified));
  expect(exchanged.status).toBe(200);
  return { agent, token: exchanged.json<{ access_token: string }>().access_token };
}

function api(access: Access) {
  const headers = { authorization: `Bearer ${access.token}` };
  return {
    status: () => access.agent.get("/auth/mfa", { headers }),
    setup: (body: unknown = {}) => access.agent.postJson("/auth/mfa/setup", body, { headers }),
    confirm: (body: unknown) => access.agent.postJson("/auth/mfa/confirm", body, { headers }),
    disable: (body: unknown) => access.agent.postJson("/auth/mfa/disable", body, { headers }),
    cancel: () => access.agent.postJson("/auth/mfa/cancel", {}, { headers }),
  };
}

function expectNoStore(reply: Reply): void {
  expect(reply.headers.get("cache-control")).toBe("no-store");
}

function validQr(modules: unknown, otpauthUri: string): void {
  expect(Array.isArray(modules)).toBe(true);
  const rows = modules as string[];
  expect(rows.length).toBeGreaterThanOrEqual(21);
  expect(rows.length).toBeLessThanOrEqual(57);
  expect(rows.every((row) => row.length === rows.length && /^[01]+$/.test(row))).toBe(true);
  expect(rows).toEqual([...encodeQrMatrix(otpauthUri)]);
}

describe("authenticated in-app MFA management over HTTP", () => {
  const clock = fixedClock();
  let pilot: PasswordPilot;

  beforeAll(async () => {
    pilot = await startPasswordPilot({ clock, config: { mfaRequired: "off" } });
  });

  afterAll(async () => {
    await pilot?.portal.close();
  });

  async function seedFor(userId: string): Promise<Buffer> {
    const stored = await pilot.portal.store.store.tx(pilot.fixture.tenant.id, (ops) => ops.totp.get(userId));
    expect(stored?.sealed).toEqual(expect.any(String));
    return must(openTotp(must(stored?.sealed), pilot.portal.runtime.keys, pilot.fixture.tenant.id, userId));
  }

  const currentCode = (seed: Buffer) => totpCode(seed, Math.floor(clock.now().getTime() / 30_000));
  const wrongCode = (seed: Buffer) => currentCode(seed) === "000000" ? "000001" : "000000";

  it("runs the complete password-mode lifecycle and preserves only the confirming session", async () => {
    const person = await makePerson(pilot, { role: "member", chosen: "fixture-mfa-password-42" });
    const first = await passwordAccess(pilot, person, "mfa-one");
    const second = await passwordAccess(pilot, person, "mfa-two");
    const one = api(first);
    const two = api(second);

    const unauthenticated = await first.agent.get("/auth/mfa");
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.json()).toEqual({ error: "mfa_refused" });
    expectNoStore(unauthenticated);

    const initial = await one.status();
    expect(initial.status).toBe(200);
    expectNoStore(initial);
    expect(initial.json()).toEqual({
      enabled: false,
      required: false,
      canEnroll: true,
      pending: false,
      signInMode: "password",
      recoveryCodesRemaining: 0,
    });

    expect((await one.setup({})).status).toBe(400);
    expect((await one.setup({ password: "fixture-incorrect-password" })).json()).toEqual({ error: "mfa_refused" });
    const setup = await one.setup({ password: person.current });
    expect(setup.status).toBe(200);
    expectNoStore(setup);
    const begun = setup.json<{
      setupKey: string;
      formattedSetupKey: string;
      otpauthUri: string;
      issuer: string;
      accountName: string;
      qrModules: string[];
      expiresAt: string;
    }>();
    expect(begun.setupKey).toMatch(/^[A-Z2-7]{32}$/);
    expect(begun.formattedSetupKey).toBe(formatSetupKey(begun.setupKey));
    expect(begun.issuer).toBe("Nultron");
    expect(begun.accountName).toBe(person.email);
    expect(begun.otpauthUri).toBe(
      `otpauth://totp/Nultron:${encodeURIComponent(person.email)}?secret=${begun.setupKey}&issuer=Nultron&algorithm=SHA1&digits=6&period=30`,
    );
    validQr(begun.qrModules, begun.otpauthUri);
    expect(Date.parse(begun.expiresAt) - clock.now().getTime()).toBe(10 * 60_000);
    expect((await one.status()).json()).toMatchObject({ pending: true, enabled: false });

    expect((await one.cancel()).json()).toEqual({ cancelled: true });
    expect((await one.status()).json()).toMatchObject({ pending: false, enabled: false });
    expect((await one.cancel()).status).toBe(200);

    expect((await one.setup({ password: person.current })).status).toBe(200);
    let seed = await seedFor(person.userId);
    clock.advance(10 * 60_000 + 1);
    const expired = await one.confirm({ code: currentCode(seed) });
    expect(expired.status).toBe(400);
    expect(expired.json()).toEqual({ error: "mfa_setup_expired" });

    expect((await one.setup({ password: person.current })).status).toBe(200);
    seed = await seedFor(person.userId);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const bad = await one.confirm({ code: wrongCode(seed) });
      expect(bad.status).toBe(401);
      expect(bad.json()).toEqual({ error: "mfa_refused" });
    }
    const fifth = await one.confirm({ code: wrongCode(seed) });
    expect(fifth.status).toBe(429);
    expect(fifth.json()).toEqual({ error: "mfa_rate_limited" });
    expect((await one.confirm({ code: currentCode(seed) })).status).toBe(429);

    clock.advance(15 * 60_000 + 1);
    expect((await one.setup({ password: person.current })).status).toBe(200);
    seed = await seedFor(person.userId);
    const confirmed = await one.confirm({ code: currentCode(seed) });
    expect(confirmed.status).toBe(200);
    const enrolled = confirmed.json<{ recoveryCodes: string[]; recoveryCodesRemaining: number; enabled: boolean }>();
    expect(enrolled.enabled).toBe(true);
    expect(enrolled.recoveryCodesRemaining).toBe(8);
    expect(enrolled.recoveryCodes).toHaveLength(8);
    expect(new Set(enrolled.recoveryCodes).size).toBe(8);
    for (const recovery of enrolled.recoveryCodes) {
      expect(recovery).toMatch(/^[a-f0-9]{4}(-[a-f0-9]{4}){5}$/);
    }

    expect((await one.status()).json()).toMatchObject({ enabled: true, pending: false, recoveryCodesRemaining: 8 });
    expect((await two.status()).status).toBe(401);
    expect((await one.cancel()).json()).toEqual({ cancelled: true });
    expect((await one.status()).json()).toMatchObject({ enabled: true, recoveryCodesRemaining: 8 });

    expect((await one.disable({ code: currentCode(seed) })).status).toBe(400);
    expect((await one.disable({ code: currentCode(seed), password: "fixture-incorrect-password" })).status).toBe(401);
    clock.advance(30_000);
    const disabled = await one.disable({ code: currentCode(seed), password: person.current });
    expect(disabled.status).toBe(200);
    expect(disabled.json()).toEqual({ enabled: false });
    expect((await one.status()).json()).toMatchObject({ enabled: false, recoveryCodesRemaining: 0 });
    expect(await auditActions(pilot, "mfa.enrolled")).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: person.userId }),
    ]));
    expect(await auditActions(pilot, "mfa.disabled")).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: person.userId }),
    ]));
  });

  it("runs setup, confirmation, session revocation and recovery-code disable in code mode", async () => {
    const portalClock = fixedClock();
    const portal = await startTestPortal({ clock: portalClock, config: { signInMode: "code", mfaRequired: "off" }, trustProxy: true });
    const fixture = await setupPilot(portal, "codepilot");
    try {
      const email = fixture.user.email;
      const first = await codeAccess(portal, fixture.clientSecret, email, "code-one");
      const second = await codeAccess(portal, fixture.clientSecret, email, "code-two");
      const one = api(first);
      const two = api(second);
      expect((await one.status()).json()).toMatchObject({ enabled: false, signInMode: "code", canEnroll: true });

      const setup = await one.setup();
      expect(setup.status).toBe(200);
      const begun = setup.json<{ setupKey: string; otpauthUri: string; qrModules: string[]; accountName: string }>();
      expect(begun.accountName).toBe(email);
      validQr(begun.qrModules, begun.otpauthUri);
      const stored = await portal.store.store.tx(fixture.tenant.id, (ops) => ops.totp.get(fixture.user.id));
      const seed = must(openTotp(must(stored?.sealed), portal.runtime.keys, fixture.tenant.id, fixture.user.id));
      const confirmed = await one.confirm({ code: totpCode(seed, Math.floor(portalClock.now().getTime() / 30_000)) });
      expect(confirmed.status).toBe(200);
      const recoveryCodes = confirmed.json<{ recoveryCodes: string[] }>().recoveryCodes;
      expect((await one.status()).json()).toMatchObject({ enabled: true, recoveryCodesRemaining: 8 });
      expect((await two.status()).status).toBe(401);
      expect((await one.cancel()).status).toBe(200);
      expect((await one.status()).json()).toMatchObject({ enabled: true });

      const disabled = await one.disable({ code: recoveryCodes[0] });
      expect(disabled.status).toBe(200);
      expect(disabled.json()).toEqual({ enabled: false });
      expect((await one.status()).json()).toMatchObject({ enabled: false, recoveryCodesRemaining: 0 });
    } finally {
      await portal.close();
    }
  });


  it("refuses to begin setup on a password hash an operator reset has already replaced", async () => {
    const person = await makePerson(pilot, { role: "member", chosen: "fixture-stale-mfa-password-42" });
    const runtime = pilot.portal.runtime;
    const found = await identifyAccount(runtime, { identifier: person.username, requiredTenantId: pilot.fixture.tenant.id });
    const proof = await (async () => {
      const permit = must(runtime.passwords.admit());
      try {
        return await verifyPasswordStep(runtime, found, person.current, null, "192.0.2.90");
      } finally {
        permit.release();
      }
    })();
    if (proof.kind !== "verified") {
      throw new Error("the fixture password did not verify");
    }

    const replacement = await runtime.passwords.hash("replacement-fixture-password-42");
    await pilot.portal.store.store.tx(pilot.fixture.tenant.id, async (ops) => {
      await ops.credentials.setPassword({ userId: person.userId, secret: replacement, mustChange: false, now: clock.now() });
    });

    const result = await beginMfaSetup(runtime, proof.user, proof.currentHash);
    expect(result.kind).toBe("password_changed");
    const stored = await pilot.portal.store.store.tx(pilot.fixture.tenant.id, (ops) => ops.totp.get(person.userId));
    expect(stored?.sealed ?? null).toBeNull();
  });

  it("refuses policy-required disable with 403 and ephemeral enrollment with mfa_signing_key_required", async () => {
    const requiredPilot = await startPasswordPilot({ clock, config: { mfaRequired: "owners" }, slug: "requiredpilot" });
    try {
      const person = await makePerson(requiredPilot, { role: "member", chosen: "fixture-required-password-42" });
      const access = await passwordAccess(requiredPilot, person, "required-mfa");
      await requiredPilot.portal.store.store.tx(requiredPilot.fixture.tenant.id, (ops) => ops.users.setRole(person.userId, "owner"));
      expect((await api(access).status()).json()).toMatchObject({ required: true, enabled: false });
      const disabled = await api(access).disable({ code: "000000", password: person.current });
      expect(disabled.status).toBe(403);
      expect(disabled.json()).toEqual({ error: "mfa_required" });
    } finally {
      await requiredPilot.portal.close();
    }

    const ephemeralPilot = await startPasswordPilot({ clock, config: { signingKey: null, mfaRequired: "off" }, slug: "ephemeralpilot" });
    try {
      const person = await makePerson(ephemeralPilot, { role: "member", chosen: "fixture-ephemeral-api-password-42" });
      const access = await passwordAccess(ephemeralPilot, person, "ephemeral-mfa");
      expect((await api(access).status()).json()).toMatchObject({ canEnroll: false });
      const setup = await api(access).setup({ password: person.current });
      expect(setup.status).toBe(400);
      expect(setup.json()).toEqual({ error: "mfa_signing_key_required" });
    } finally {
      await ephemeralPilot.portal.close();
    }
  });
});
