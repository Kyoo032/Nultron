import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identifyAccount, verifyPasswordStep } from "../flows/password-sign-in";
import { beginMfaSetup, disableMfa } from "../flows/totp";
import { revokeWebSessions } from "../flows/web-session";
import { encodeQrMatrix } from "../security/qr";
import { formatSetupKey, newRecoveryCodes, newTotpSecret, openTotp, recoveryCodeDigest, sealTotp, totpCode } from "../security/totp";
import { appClientFor, fixedClock } from "../testing/pg";
import {
  authorizeUrl,
  CLIENT_ID,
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
  hiddenValue,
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
    expect(unauthenticated.json()).toEqual({ error: "session_required" });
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
    const badSetup = await one.setup({ password: "fixture-incorrect-password" });
    expect(badSetup.status).toBe(403);
    expect(badSetup.json()).toEqual({ error: "mfa_refused" });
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
      expect(bad.status).toBe(403);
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
    // Rollback safety: dual-write mirrors enrollment into legacy `user_credentials.totp_*`.
    {
      const client = await appClientFor(pilot.portal.store.database);
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [pilot.fixture.tenant.id]);
        const { rows } = await client.query<{ totp_sealed: string | null; digests: number }>(
          "SELECT totp_sealed, cardinality(totp_recovery_digests)::int AS digests FROM user_credentials WHERE user_id = $1",
          [person.userId],
        );
        expect(rows[0]?.totp_sealed).toEqual(expect.any(String));
        expect(rows[0]?.digests).toBe(8);
        await client.query("COMMIT");
      } finally {
        await client.end();
      }
    }
    expect((await two.status()).status).toBe(401);
    expect((await one.cancel()).json()).toEqual({ cancelled: true });
    expect((await one.status()).json()).toMatchObject({ enabled: true, recoveryCodesRemaining: 8 });

    expect((await one.disable({ code: currentCode(seed) })).status).toBe(400);
    expect((await one.disable({ code: currentCode(seed), password: "fixture-incorrect-password" })).status).toBe(403);
    clock.advance(30_000);
    const disabled = await one.disable({ code: currentCode(seed), password: person.current });
    expect(disabled.status).toBe(200);
    expect(disabled.json()).toEqual({ enabled: false });
    expect((await one.status()).json()).toMatchObject({ enabled: false, recoveryCodesRemaining: 0 });
    // Rollback safety: disable clears the legacy `user_credentials.totp_*` mirror too.
    {
      const client = await appClientFor(pilot.portal.store.database);
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [pilot.fixture.tenant.id]);
        const { rows } = await client.query<{ totp_sealed: string | null; digests: number }>(
          "SELECT totp_sealed, cardinality(totp_recovery_digests)::int AS digests FROM user_credentials WHERE user_id = $1",
          [person.userId],
        );
        expect(rows[0]?.totp_sealed).toBeNull();
        expect(rows[0]?.digests).toBe(0);
        await client.query("COMMIT");
      } finally {
        await client.end();
      }
    }
    expect(await auditActions(pilot, "mfa.enrolled")).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: person.userId }),
    ]));
    expect(await auditActions(pilot, "mfa.disabled")).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: person.userId }),
    ]));
  });

  it("refuses unproved in-app enrollment in code mode while still letting already-enrolled users disable with a recovery code", async () => {
    const portalClock = fixedClock();
    const portal = await startTestPortal({ clock: portalClock, config: { signInMode: "code", mfaRequired: "off" }, trustProxy: true });
    const fixture = await setupPilot(portal, "codepilot");
    try {
      const email = fixture.user.email;
      const first = await codeAccess(portal, fixture.clientSecret, email, "code-one");
      const second = await codeAccess(portal, fixture.clientSecret, email, "code-two");
      const one = api(first);
      const two = api(second);

      // A bearer session alone cannot enroll in code mode (prevents step-up takeover / session revocation).
      expect((await one.status()).json()).toMatchObject({ enabled: false, signInMode: "code", canEnroll: false });
      const blockedSetup = await one.setup({});
      expect(blockedSetup.status).toBe(403);
      expect(blockedSetup.json()).toEqual({ error: "mfa_password_mode_only" });
      expect((await two.status()).status).toBe(200);

      // If a user already has an enrolled authenticator in code mode, they can view status and disable with proof.
      const existingSeed = newTotpSecret();
      const existingRecovery = newRecoveryCodes();
      await portal.store.store.tx(fixture.tenant.id, (ops) =>
        ops.totp.put(fixture.user.id, {
          sealed: sealTotp(existingSeed, portal.runtime.keys.current, fixture.tenant.id, fixture.user.id),
          pendingUntil: null,
          lastCounter: -1,
          recoveryDigests: existingRecovery.flatMap((value) => recoveryCodeDigest(value) ?? []),
          failures: 0,
          lockedUntil: null,
        }),
      );
      expect((await one.status()).json()).toMatchObject({ enabled: true, canEnroll: false, recoveryCodesRemaining: 8 });

      const disabled = await one.disable({ code: existingRecovery[0] });
      expect(disabled.status).toBe(200);
      expect(disabled.json()).toEqual({ enabled: false });
      expect((await two.status()).status).toBe(401);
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

  it("keeps already-enrolled owners working smoothly with 2-step login under mfaRequired=off while unenrolled users bypass 2FA", async () => {
    const owner = await makePerson(pilot, { role: "owner", chosen: "fixture-nultron-owner-password-42" });
    const tester = await makePerson(pilot, { role: "member", chosen: "fixture-unenrolled-tester-password-42" });
    const tenantId = pilot.fixture.tenant.id;
    const preExistingSeed = newTotpSecret();
    const preExistingRecovery = newRecoveryCodes();
    await pilot.portal.store.store.tx(tenantId, (ops) =>
      ops.totp.put(owner.userId, {
        sealed: sealTotp(preExistingSeed, pilot.portal.runtime.keys.current, tenantId, owner.userId),
        pendingUntil: null,
        lastCounter: -1,
        recoveryDigests: preExistingRecovery.flatMap((value) => recoveryCodeDigest(value) ?? []),
        failures: 0,
        lockedUntil: null,
      }),
    );

    const testerAgent = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": "192.0.2.101" } });
    const testerPage = await testerAgent.get(authorizeUrl("unenrolled-ok"));
    expect(testerPage.text).not.toContain('name="factor_code"');
    expect(testerPage.text).not.toContain('name="mfa_challenge"');
    const testerSignedIn = await testerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(testerPage.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "unenrolled-ok",
      identifier: tester.username,
      password: tester.current,
    });
    expect(testerSignedIn.status).toBe(302);

    const ownerAgent = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": "192.0.2.102" } });
    const step1Page = await ownerAgent.get(authorizeUrl("enrolled-owner"));
    expect(step1Page.text).not.toContain('name="factor_code"');

    const step2Page = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step1Page.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      identifier: owner.username,
      password: owner.current,
    });
    expect(step2Page.status).toBe(200);
    expect(step2Page.text).toContain('name="factor_code"');
    expect(step2Page.text).not.toContain('id="password"');
    expect(step2Page.text).toContain(owner.username);
    const challenge = must(hiddenValue(step2Page.text, "mfa_challenge"));

    // Cross-state replay of the challenge is refused back to Step 1.
    const crossState = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step2Page.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "different-state",
      mfa_challenge: challenge,
      factor_code: currentCode(preExistingSeed),
    });
    expect(crossState.status).toBe(400);
    expect(crossState.text).toContain('id="password"');
    expect(crossState.text).not.toContain('name="mfa_challenge"');

    // Empty code stays on Step 2 without asking for the password again.
    const emptyCode = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step2Page.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      mfa_challenge: challenge,
      factor_code: "",
    });
    expect(emptyCode.status).toBe(400);
    expect(emptyCode.text).not.toContain('id="password"');
    expect(hiddenValue(emptyCode.text, "mfa_challenge")).toBe(challenge);

    // Wrong 6-digit code stays on Step 2 without asking for the password again.
    const wrongAttempt = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(emptyCode.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      mfa_challenge: challenge,
      factor_code: wrongCode(preExistingSeed),
    });
    expect(wrongAttempt.status).toBe(400);
    expect(wrongAttempt.text).not.toContain('id="password"');
    expect(hiddenValue(wrongAttempt.text, "mfa_challenge")).toBe(challenge);

    // Spaced valid 6-digit code completes sign-in with NO password re-entry.
    const valid = currentCode(preExistingSeed);
    const spaced = `${valid.slice(0, 3)} ${valid.slice(3)}`;
    const signedIn = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(wrongAttempt.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      mfa_challenge: challenge,
      factor_code: spaced,
    });
    expect(signedIn.status).toBe(302);
    const exchanged = await exchangeCode(pilot.portal, pilot.fixture.clientSecret, redirected(signedIn));
    expect(exchanged.status).toBe(200);
    const access: Access = { agent: ownerAgent, token: exchanged.json<{ access_token: string }>().access_token };

    // Inside Nultron: Settings reads active 2FA and step-up accepts the existing authenticator.
    const status = await api(access).status();
    expect(status.status).toBe(200);
    expect(status.json()).toEqual({
      enabled: true,
      required: false,
      canEnroll: false,
      pending: false,
      signInMode: "password",
      recoveryCodesRemaining: 8,
    });
    clock.advance(30_000);
    const stepUp = await ownerAgent.postJson(
      "/auth/step-up",
      { action: "data_reset", totp: currentCode(preExistingSeed) },
      { headers: { authorization: `Bearer ${access.token}` } },
    );
    expect(stepUp.status).toBe(200);

    // Restart returns to Step 1 cleanly; expired challenge and post-reset challenge are refused.
    const restarted = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(wrongAttempt.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      restart: "1",
    });
    expect(restarted.status).toBe(200);
    expect(restarted.text).toContain('id="password"');
    expect(restarted.text).not.toContain('name="mfa_challenge"');

    // Mint a fresh challenge, then expire it (> 5 min).
    const step2Again = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(restarted.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      identifier: owner.username,
      password: owner.current,
    });
    const freshChallenge = must(hiddenValue(step2Again.text, "mfa_challenge"));
    clock.advance(5 * 60_000 + 1);
    const expiredStep2 = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step2Again.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      mfa_challenge: freshChallenge,
      factor_code: currentCode(preExistingSeed),
    });
    expect(expiredStep2.status).toBe(400);
    expect(expiredStep2.text).toContain('id="password"');

    // Concurrent password change invalidates a live Step 2 challenge even before expiry.
    const step2BeforeReset = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(expiredStep2.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      identifier: owner.username,
      password: owner.current,
    });
    const liveChallenge = must(hiddenValue(step2BeforeReset.text, "mfa_challenge"));
    const newSecret = await pilot.hasher.hash("fixture-nultron-rotated-password-42");
    await pilot.portal.store.store.tx(tenantId, (ops) =>
      ops.credentials.setPassword({ userId: owner.userId, secret: newSecret, mustChange: false, now: clock.now() }),
    );
    clock.advance(30_000);
    const afterReset = await ownerAgent.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step2BeforeReset.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "enrolled-owner",
      mfa_challenge: liveChallenge,
      factor_code: currentCode(preExistingSeed),
    });
    expect(afterReset.status).toBe(400);
    expect(afterReset.text).toContain('id="password"');

    // Owner can disable optional 2FA inside Settings with current password + authenticator code.
    clock.advance(30_000);
    const disabled = await api(access).disable({
      password: "fixture-nultron-rotated-password-42",
      code: currentCode(preExistingSeed),
    });
    expect(disabled.status).toBe(200);
    expect(disabled.json()).toEqual({ enabled: false });
  });

  it("closes interrogate findings: SSO users get 200 canEnroll=false, long emails fall back to manual key, challenge fails closed on cross-browser/logout/disable, and disableMfa re-checks role in-tx", async () => {
    const tenantId = pilot.fixture.tenant.id;

    // 1. OIDC SSO-required member in password mode gets 200 { canEnroll: false } (never 401 sign-out).
    const ssoMember = await makePerson(pilot, { role: "member", chosen: "fixture-sso-member-password-42" });
    const ssoAccess = await passwordAccess(pilot, ssoMember, "sso-member-state");
    await pilot.portal.store.store.tx(tenantId, async (ops) => {
      await ops.orgs.setSsoRequired(pilot.fixture.org.id, true);
      await ops.credentials.setPassword({
        userId: ssoMember.userId,
        secret: await pilot.hasher.hash("fixture-sso-temp-password-42"),
        mustChange: true,
        now: clock.now(),
      });
    });
    try {
      const ssoStatus = await api(ssoAccess).status();
      expect(ssoStatus.status).toBe(200);
      expect(ssoStatus.json()).toMatchObject({ enabled: false, canEnroll: false });
    } finally {
      await pilot.portal.store.store.tx(tenantId, (ops) => ops.orgs.setSsoRequired(pilot.fixture.org.id, false));
    }

    // 2. Long email (> 101 URL-encoded bytes) succeeds with qrModules=[] (manual key fallback, never 500).
    const longLocal = "a".repeat(60);
    const longDomain = `${"b".repeat(55)}.${"c".repeat(30)}.example.test`;
    const longEmail = `${longLocal}@${longDomain}`;
    const longPerson = await makePerson(pilot, {
      role: "member",
      email: longEmail,
      chosen: "fixture-long-email-password-42",
    });
    const longAccess = await passwordAccess(pilot, longPerson, "long-email-state");
    const longSetup = await api(longAccess).setup({ password: longPerson.current });
    expect(longSetup.status).toBe(200);
    expect(longSetup.json<{ qrModules: string[]; setupKey: string }>()).toMatchObject({
      qrModules: [],
      setupKey: expect.stringMatching(/^[A-Z2-7]{32}$/),
    });
    const longSeed = await seedFor(longPerson.userId);
    const longConfirmed = await api(longAccess).confirm({ code: currentCode(longSeed) });
    expect(longConfirmed.status).toBe(200);

    // 3. Challenge fails closed on cross-browser CSRF mismatch, logout all_devices, and concurrent disable.
    const browserA = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": "192.0.2.111" } });
    const browserB = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": "192.0.2.112" } });
    const pageA = await browserA.get(authorizeUrl("challenge-hardening"));
    const pageB = await browserB.get(authorizeUrl("challenge-hardening"));
    const step2A = await browserA.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(pageA.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "challenge-hardening",
      identifier: longPerson.username,
      password: longPerson.current,
    });
    const challengeA = must(hiddenValue(step2A.text, "mfa_challenge"));
    clock.advance(30_000);
    // Cross-browser replay (Browser B's CSRF cookie does not match Browser A's challenge AAD).
    const crossBrowser = await browserB.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(pageB.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "challenge-hardening",
      mfa_challenge: challengeA,
      factor_code: currentCode(longSeed),
    });
    expect(crossBrowser.status).toBe(400);
    expect(crossBrowser.text).toContain('id="password"');

    // Revoking web sessions (logout all_devices) invalidates Browser A's live challenge.
    await pilot.portal.store.store.tx(tenantId, (ops) =>
      revokeWebSessions(ops, { tenantId, orgId: pilot.fixture.org.id, userId: longPerson.userId, ip: null }),
    );
    const afterLogout = await browserA.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step2A.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "challenge-hardening",
      mfa_challenge: challengeA,
      factor_code: currentCode(longSeed),
    });
    expect(afterLogout.status).toBe(400);
    expect(afterLogout.text).toContain('id="password"');

    // Concurrent 2FA disable while a challenge is open fails closed even with an arbitrary code.
    const step2BeforeDisable = await browserA.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(afterLogout.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "challenge-hardening",
      identifier: longPerson.username,
      password: longPerson.current,
    });
    const challengeBeforeDisable = must(hiddenValue(step2BeforeDisable.text, "mfa_challenge"));
    await pilot.portal.store.store.tx(tenantId, (ops) =>
      ops.totp.put(longPerson.userId, {
        sealed: null,
        pendingUntil: null,
        lastCounter: -1,
        recoveryDigests: [],
        failures: 0,
        lockedUntil: null,
      }),
    );
    const afterConcurrentDisable = await browserA.postForm("/authorize/password", {
      csrf_token: must(hiddenValue(step2BeforeDisable.text, "csrf_token")),
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "challenge-hardening",
      mfa_challenge: challengeBeforeDisable,
      factor_code: "arbitrary",
    });
    expect(afterConcurrentDisable.status).toBe(400);
    expect(afterConcurrentDisable.text).toContain('id="password"');

    // 4. disableMfa re-reads fresh role inside its write transaction (closes TOCTOU promotion window).
    const requiredPilot = await startPasswordPilot({ clock, config: { mfaRequired: "owners" }, slug: "toctoupilot" });
    try {
      const target = await makePerson(requiredPilot, { role: "member", chosen: "fixture-toctou-password-42" });
      const targetAccess = await passwordAccess(requiredPilot, target, "toctou-state");
      const reqTenantId = requiredPilot.fixture.tenant.id;
      const targetSeed = newTotpSecret();
      await requiredPilot.portal.store.store.tx(reqTenantId, (ops) =>
        ops.totp.put(target.userId, {
          sealed: sealTotp(targetSeed, requiredPilot.portal.runtime.keys.current, reqTenantId, target.userId),
          pendingUntil: null,
          lastCounter: -1,
          recoveryDigests: [],
          failures: 0,
          lockedUntil: null,
        }),
      );
      const staleMember = must(
        await requiredPilot.portal.store.store.tx(reqTenantId, (ops) => ops.users.findById(target.userId)),
      );
      expect(staleMember.role).toBe("member");
      // Promote to owner after `staleMember` was read.
      await requiredPilot.portal.store.store.tx(reqTenantId, (ops) => ops.users.setRole(target.userId, "owner"));
      const verified = await (async () => {
        const found = await identifyAccount(requiredPilot.portal.runtime, {
          identifier: target.username,
          requiredTenantId: reqTenantId,
        });
        const permit = must(requiredPilot.portal.runtime.passwords.admit());
        try {
          return await verifyPasswordStep(requiredPilot.portal.runtime, found, target.current, null, "192.0.2.113");
        } finally {
          permit.release();
        }
      })();
      if (verified.kind !== "verified") throw new Error("expected verified password");
      // Passing staleMember with live claims still sees the promoted owner role inside tx and refuses disable.
      const claims = must(
        (await import("../flows/session")).authenticate(requiredPilot.portal.runtime, targetAccess.token),
      );
      if (!claims.ok) throw new Error("expected valid token claims");
      const result = await disableMfa(
        requiredPilot.portal.runtime,
        staleMember,
        currentCode(targetSeed),
        { ip: null, userAgent: null, sessionId: claims.claims.sid },
        verified.currentHash,
        claims.claims,
      );
      expect(result).toEqual({ kind: "required" });
    } finally {
      await requiredPilot.portal.close();
    }
  });

  it("keeps full office sign-in capacity under production limiters when 15 enrolled staff share one IP", async () => {
    const officeClock = fixedClock();
    const officePilot = await startPasswordPilot({
      clock: officeClock,
      config: { mfaRequired: "off" },
      passwordStepLimits: "production",
      slug: "officecapacity",
    });
    try {
      const tenantId = officePilot.fixture.tenant.id;
      for (let i = 0; i < 15; i += 1) {
        const staff = await makePerson(officePilot, {
          role: "member",
          chosen: `fixture-office-staff-${i}-password-42`,
        });
        const seed = newTotpSecret();
        await officePilot.portal.store.store.tx(tenantId, (ops) =>
          ops.totp.put(staff.userId, {
            sealed: sealTotp(seed, officePilot.portal.runtime.keys.current, tenantId, staff.userId),
            pendingUntil: null,
            lastCounter: -1,
            recoveryDigests: [],
            failures: 0,
            lockedUntil: null,
          }),
        );
        const browser = createAgent(officePilot.portal.origin, {
          headers: { "x-forwarded-for": "192.0.2.200" },
        });
        const state = `office-${i}`;
        const page = await browser.get(authorizeUrl(state));
        const step2 = await browser.postForm("/authorize/password", {
          csrf_token: must(hiddenValue(page.text, "csrf_token")),
          response_type: "code",
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT,
          state,
          identifier: staff.username,
          password: staff.current,
        });
        expect(step2.status, `step 1 for staff ${i}`).toBe(200);
        const challenge = must(hiddenValue(step2.text, "mfa_challenge"));
        const code = totpCode(seed, Math.floor(officeClock.now().getTime() / 30_000));
        const done = await browser.postForm("/authorize/password", {
          csrf_token: must(hiddenValue(step2.text, "csrf_token")),
          response_type: "code",
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT,
          state,
          mfa_challenge: challenge,
          factor_code: code,
        });
        expect(done.status, `step 2 for staff ${i}`).toBe(302);
      }
    } finally {
      await officePilot.portal.close();
    }
    // 15 staff over one IP; ~6 s idle, and it hit the 30 s default under `turbo test --concurrency=4`.
  }, 90_000);

  it("never deadlocks when concurrent enrollment confirmation overlaps password sign-in on the same account", async () => {
    for (let round = 0; round < 6; round += 1) {
      const person = await makePerson(pilot, {
        role: "member",
        chosen: `fixture-lock-order-${round}-password-42`,
      });
      const access = await passwordAccess(pilot, person, `lock-order-setup-${round}`);
      const setup = await api(access).setup({ password: person.current });
      expect(setup.status).toBe(200);
      const seed = await seedFor(person.userId);
      const code = currentCode(seed);

      const signInBrowser = createAgent(pilot.portal.origin, {
        headers: { "x-forwarded-for": `192.0.2.${210 + round}` },
      });
      const loginPage = await signInBrowser.get(authorizeUrl(`lock-order-login-${round}`));
      const csrf = must(hiddenValue(loginPage.text, "csrf_token"));

      const [confirmed, signIn] = await Promise.all([
        api(access).confirm({ code }),
        signInBrowser.postForm("/authorize/password", {
          csrf_token: csrf,
          response_type: "code",
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT,
          state: `lock-order-login-${round}`,
          identifier: person.username,
          password: person.current,
        }),
      ]);

      expect(confirmed.status).toBe(200);
      expect([200, 302]).toContain(signIn.status);
    }
    // Six rounds of overlapping enrollment and sign-in; it hit the 30 s default under parallel load.
  }, 90_000);
});
