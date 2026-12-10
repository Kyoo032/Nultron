/**
 * The authenticated voluntary password change, end to end against real Postgres: the access token
 * alone is not enough, the current password is proved under the same lockout, the caller's session
 * survives, and every other portal session dies with the change.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newRecoveryCodes, newTotpSecret, recoveryCodeDigest, sealTotp, totpCode } from "../security/totp";
import {
  auditActions,
  exchangeCode,
  makePerson,
  REDIRECT,
  signInFresh,
  startPasswordPilot,
  type PasswordPilot,
} from "../testing/password-kit";
import { createAgent, type Agent, type Reply } from "../testing/server";

type Access = {
  readonly agent: Agent;
  readonly token: string;
};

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

async function passwordAccess(
  pilot: PasswordPilot,
  person: { readonly username: string; readonly current: string },
  state: string,
): Promise<Access> {
  const agent = createAgent(pilot.portal.origin, { headers: { "x-forwarded-for": `192.0.2.${40 + state.length}` } });
  const reply = await signInFresh(agent, state, person.username, person.current);
  const exchanged = await exchangeCode(pilot.portal, pilot.fixture.clientSecret, redirected(reply));
  expect(exchanged.status).toBe(200);
  return { agent, token: exchanged.json<{ access_token: string }>().access_token };
}

function change(access: Access, body: unknown) {
  return access.agent.postJson("/auth/password/change", body, {
    headers: { authorization: `Bearer ${access.token}` },
  });
}

function mfaStatus(access: Access) {
  return access.agent.get("/auth/mfa", { headers: { authorization: `Bearer ${access.token}` } });
}

describe("POST /auth/password/change", () => {
  let pilot: PasswordPilot;

  beforeAll(async () => {
    pilot = await startPasswordPilot({ slug: "pwchange", config: { mfaRequired: "off" } });
  }, 180_000);

  afterAll(async () => {
    await pilot?.portal.close();
  });

  it("changes the password, keeps the caller's session live, and revokes every other session", async () => {
    const original = "fixture-original-password-42";
    const replacement = "fixture-replacement-password-73";
    const person = await makePerson(pilot, { chosen: original });
    const first = await passwordAccess(pilot, person, "change-one");
    const second = await passwordAccess(pilot, person, "change-two");
    expect((await mfaStatus(first)).status).toBe(200);
    expect((await mfaStatus(second)).status).toBe(200);

    const reply = await change(first, {
      currentPassword: original,
      newPassword: replacement,
      confirmPassword: replacement,
    });
    expect(reply.status).toBe(200);
    expect(reply.json()).toEqual({ changed: true });
    expect(reply.headers.get("cache-control")).toBe("no-store");

    expect((await mfaStatus(first)).status).toBe(200);
    const other = await mfaStatus(second);
    expect(other.status).toBe(401);
    expect(other.json()).toEqual({ error: "session_required" });

    // The replacement is the password now, and the original no longer proves anything.
    const oldSignIn = await signInFresh(createAgent(pilot.portal.origin), "change-old", person.username, original);
    expect(oldSignIn.status).toBe(400);
    const newSignIn = await signInFresh(createAgent(pilot.portal.origin), "change-new", person.username, replacement);
    expect(newSignIn.status).toBe(302);

    const changes = await auditActions(pilot, "password.changed");
    expect(changes.some((row) => row.actorUserId === person.userId && row.reasonCode === "voluntary")).toBe(true);
  }, 90_000);

  it("refuses a wrong current password without ending the caller's session", async () => {
    const person = await makePerson(pilot, { chosen: "fixture-current-password-11" });
    const access = await passwordAccess(pilot, person, "change-wrong");
    const reply = await change(access, {
      currentPassword: "fixture-not-the-current-password",
      newPassword: "fixture-next-password-22",
      confirmPassword: "fixture-next-password-22",
    });
    expect(reply.status).toBe(403);
    expect(reply.json()).toEqual({ error: "password_refused" });
    expect((await mfaStatus(access)).status).toBe(200);
  }, 60_000);

  it("validates the shape, the confirmation, and account-specific policy before any write", async () => {
    const current = "fixture-current-password-33";
    const person = await makePerson(pilot, { chosen: current });
    const access = await passwordAccess(pilot, person, "change-policy");

    for (const [body, status, expected] of [
      [{}, 400, { error: "password_invalid" }],
      [
        { currentPassword: current, newPassword: "one-password-44", confirmPassword: "another-password-44" },
        400,
        { error: "password_invalid", reason: "mismatch" },
      ],
      [
        { currentPassword: current, newPassword: "short", confirmPassword: "short" },
        400,
        { error: "password_invalid", reason: "too_short" },
      ],
      [
        { currentPassword: current, newPassword: current, confirmPassword: current },
        400,
        { error: "password_invalid", reason: "same_as_current" },
      ],
    ] as const) {
      const reply = await change(access, body);
      expect(reply.status).toBe(status);
      expect(reply.json()).toEqual(expected);
    }
    expect((await mfaStatus(access)).status).toBe(200);
  }, 60_000);


  it("accepts a 200-code-point password that is longer than 200 UTF-16 units", async () => {
    const original = "fixture-original-password-unicode";
    const replacement = `${"a".repeat(190)}${"😀".repeat(10)}`;
    expect([...replacement].length).toBe(200);
    expect(replacement.length).toBe(210);
    const person = await makePerson(pilot, { chosen: original });
    const access = await passwordAccess(pilot, person, "change-unicode");

    const reply = await change(access, {
      currentPassword: original,
      newPassword: replacement,
      confirmPassword: replacement,
    });
    expect(reply.status).toBe(200);

    const signIn = await signInFresh(createAgent(pilot.portal.origin), "unicode-signin", person.username, replacement);
    expect(signIn.status).toBe(302);
  }, 90_000);

  it("retires an authorization code minted before the password change", async () => {
    const original = "fixture-original-password-authcode";
    const replacement = "fixture-replacement-password-authcode";
    const person = await makePerson(pilot, { chosen: original });

    const pendingReply = await signInFresh(createAgent(pilot.portal.origin), "pending-auth-code", person.username, original);
    const pendingCode = redirected(pendingReply);
    const access = await passwordAccess(pilot, person, "change-auth-code");
    const changed = await change(access, {
      currentPassword: original,
      newPassword: replacement,
      confirmPassword: replacement,
    });
    expect(changed.status).toBe(200);

    const replay = await exchangeCode(pilot.portal, pilot.fixture.clientSecret, pendingCode);
    expect(replay.status).toBe(400);
    expect(replay.json<{ reason?: string }>().reason).toBe("invalid_grant");
  }, 90_000);

  /** A confirmed authenticator for `userId`, as if enrolled after this session signed in. */
  async function enrolTotp(userId: string): Promise<{ code(): string; wrong(): string; recovery: readonly string[] }> {
    const seed = newTotpSecret();
    const recovery = newRecoveryCodes();
    const tenantId = pilot.fixture.tenant.id;
    await pilot.portal.store.store.tx(tenantId, (ops) =>
      ops.totp.put(userId, {
        sealed: sealTotp(seed, pilot.portal.runtime.keys.current, tenantId, userId),
        pendingUntil: null,
        lastCounter: -1,
        recoveryDigests: recovery.flatMap((value) => recoveryCodeDigest(value) ?? []),
        failures: 0,
        lockedUntil: null,
      }),
    );
    const code = () => totpCode(seed, Math.floor(pilot.portal.runtime.clock.now().getTime() / 30_000));
    return { code, wrong: () => (code() === "000000" ? "000001" : "000000"), recovery };
  }

  it("requires an authenticator or recovery code from a person with confirmed TOTP", async () => {
    const original = "fixture-original-password-totp";
    const replacement = "fixture-replacement-password-totp";
    const person = await makePerson(pilot, { chosen: original });
    const access = await passwordAccess(pilot, person, "change-totp");
    const factor = await enrolTotp(person.userId);
    const body = { currentPassword: original, newPassword: replacement, confirmPassword: replacement };

    const missing = await change(access, body);
    expect(missing.status).toBe(403);
    expect(missing.json()).toEqual({ error: "password_factor_required" });

    const wrong = await change(access, { ...body, code: factor.wrong() });
    expect(wrong.status).toBe(403);
    expect(wrong.json()).toEqual({ error: "password_factor_refused" });

    // Neither refusal changed anything: the original still proves the change, with the code.
    const accepted = await change(access, { ...body, code: factor.code() });
    expect(accepted.status).toBe(200);
    expect(accepted.json()).toEqual({ changed: true });

    const recovered = await change(access, {
      currentPassword: replacement,
      newPassword: original,
      confirmPassword: original,
      code: factor.recovery[0],
    });
    expect(recovered.status).toBe(200);
    const spent = await change(access, {
      currentPassword: original,
      newPassword: replacement,
      confirmPassword: replacement,
      code: factor.recovery[0],
    });
    expect(spent.status).toBe(403);
    expect(spent.json()).toEqual({ error: "password_factor_refused" });
  }, 90_000);

  it("counts wrong codes against the sign-in factor lockout", async () => {
    const original = "fixture-original-password-lock";
    const replacement = "fixture-replacement-password-lock";
    const person = await makePerson(pilot, { chosen: original });
    const access = await passwordAccess(pilot, person, "change-totp-lock");
    const factor = await enrolTotp(person.userId);
    const body = { currentPassword: original, newPassword: replacement, confirmPassword: replacement };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await change(access, { ...body, code: factor.wrong() });
      expect(wrong.status).toBe(403);
    }
    const locked = await change(access, { ...body, code: factor.code() });
    expect(locked.status).toBe(403);
    expect(locked.json()).toEqual({ error: "password_factor_refused" });
    const state = await pilot.portal.store.store.tx(pilot.fixture.tenant.id, (ops) => ops.totp.get(person.userId));
    expect(state?.lockedUntil?.getTime()).toBeGreaterThan(pilot.portal.runtime.clock.now().getTime());
  }, 90_000);

  it("leaves a person without confirmed TOTP exactly as before, code or no code", async () => {
    const original = "fixture-original-password-nototp";
    const replacement = "fixture-replacement-password-nototp";
    const person = await makePerson(pilot, { chosen: original });
    const access = await passwordAccess(pilot, person, "change-no-totp");
    const reply = await change(access, { currentPassword: original, newPassword: replacement, confirmPassword: replacement });
    expect(reply.status).toBe(200);
    const again = await change(access, {
      currentPassword: replacement,
      newPassword: original,
      confirmPassword: original,
      code: "123456",
    });
    expect(again.status).toBe(200);
  }, 90_000);

  it("answers 401 without a live bearer session and never leaks a password in the response", async () => {
    const person = await makePerson(pilot, { chosen: "fixture-current-password-55" });
    const access = await passwordAccess(pilot, person, "change-auth");
    const missing = await access.agent.postJson("/auth/password/change", {
      currentPassword: "secret-current",
      newPassword: "secret-new-password-66",
      confirmPassword: "secret-new-password-66",
    });
    expect(missing.status).toBe(401);
    expect(missing.json()).toEqual({ error: "session_required" });

    const wrong = await change(access, {
      currentPassword: "secret-wrong-current",
      newPassword: "secret-new-password-66",
      confirmPassword: "secret-new-password-66",
    });
    expect(wrong.status).toBe(403);
    expect(wrong.text).not.toContain("secret-wrong-current");
    expect(wrong.text).not.toContain("secret-new-password-66");
  }, 60_000);
});
