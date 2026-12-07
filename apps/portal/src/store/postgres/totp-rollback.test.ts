/**
 * `user_totp` after an image-only rollback (0023): a pre-0022 Portal writes second-factor state to
 * `user_credentials.totp_*` only. The current Portal reads `user_totp`, so the trigger has to carry
 * those writes across, or a roll forward would ignore an enrollment or accept a spent recovery code.
 * Connected as the plain application role, as the Portal is.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createPasswordHasher, type ScryptPasswordHash } from "../../password";
import { appClientFor, createTestStore, type TestStore } from "../../testing/pg";
import { addUser, seedFixture, type Fixture } from "../../testing/fixtures";
import type { PortalStore } from "../types";
import type { StoredTotp } from "./totp";

const hasher = createPasswordHasher({ params: { n: 2 ** 14, r: 8, p: 1, keyLength: 32 } });

let test: TestStore;
let store: PortalStore;
let fixture: Fixture;
let secret: ScryptPasswordHash;

beforeAll(async () => {
  test = await createTestStore();
  store = test.store;
  fixture = await seedFixture(store, { slug: "tenant_totp_rollback", email: "owner@totp-rollback.test" });
  secret = await hasher.hash("fake-password-for-the-rollback-tests");
}, 180_000);

afterAll(async () => {
  await test?.close();
});

let seq = 0;
async function passwordPerson() {
  seq += 1;
  const user = await addUser(store, fixture, `rollback.person.${seq}@totp-rollback.test`);
  await store.tx(fixture.tenant.id, (ops) =>
    ops.credentials.create({ userId: user.id, username: `rollback.person.${seq}`, secret, now: new Date() }),
  );
  return user;
}

/** Exactly what a pre-0022 Portal's `totp.put` runs: `user_credentials` only. */
async function oldImagePut(userId: string, state: StoredTotp): Promise<void> {
  const client = await appClientFor(test.database);
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenant.id]);
    await client.query(
      `UPDATE user_credentials SET totp_sealed = $2, totp_pending_until = $3, totp_counter = $4,
       totp_recovery_digests = $5, totp_failures = $6, totp_locked_until = $7 WHERE user_id = $1`,
      [userId, state.sealed, state.pendingUntil, state.lastCounter, state.recoveryDigests, state.failures, state.lockedUntil],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

const read = (userId: string) => store.tx(fixture.tenant.id, (ops) => ops.totp.get(userId));

/** 0023's one-time reconcile, run as the migration owner would. */
async function reconcile(): Promise<number> {
  const client = new pg.Client({ connectionString: test.database.url });
  await client.connect();
  try {
    const { rows } = await client.query<{ cleared: number }>("SELECT reconcile_user_totp_rollback() AS cleared");
    return rows[0]!.cleared;
  } finally {
    await client.end();
  }
}

const enrolled: StoredTotp = {
  sealed: "sealed-seed-written-by-the-old-image",
  pendingUntil: null,
  lastCounter: 41,
  recoveryDigests: ["digest-a", "digest-b", "digest-c"],
  failures: 0,
  lockedUntil: null,
};

describe("user_totp after an image-only rollback", () => {
  it("sees an enrollment the old image made", async () => {
    const user = await passwordPerson();
    expect(await read(user.id)).toBeNull();
    await oldImagePut(user.id, enrolled);
    expect(await read(user.id)).toMatchObject({ sealed: enrolled.sealed, lastCounter: 41, recoveryDigests: enrolled.recoveryDigests });
  });

  it("does not accept a recovery code the old image already spent, and sees a disable", async () => {
    const user = await passwordPerson();
    await store.tx(fixture.tenant.id, (ops) => ops.totp.put(user.id, enrolled));
    await oldImagePut(user.id, { ...enrolled, recoveryDigests: ["digest-b", "digest-c"] });
    expect((await read(user.id))?.recoveryDigests).toEqual(["digest-b", "digest-c"]);

    await oldImagePut(user.id, { ...enrolled, sealed: null, lastCounter: -1, recoveryDigests: [] });
    expect(await read(user.id)).toMatchObject({ sealed: null, lastCounter: -1, recoveryDigests: [] });
  });

  it("keeps the current image's own writes identical in both places", async () => {
    const user = await passwordPerson();
    await store.tx(fixture.tenant.id, (ops) => ops.totp.put(user.id, { ...enrolled, lastCounter: 99 }));
    expect((await read(user.id))?.lastCounter).toBe(99);
  });

  it("leaves a user_totp-only enrollment alone when a password credential is created later", async () => {
    const user = await addUser(store, fixture, "code.mode.person@totp-rollback.test");
    await store.tx(fixture.tenant.id, (ops) => ops.totp.put(user.id, enrolled));
    await store.tx(fixture.tenant.id, (ops) =>
      ops.credentials.create({ userId: user.id, username: "code.mode.person", secret, now: new Date() }),
    );
    expect((await read(user.id))?.sealed).toBe(enrolled.sealed);
  });
});

describe("a disable made by the old image during a rollback", () => {
  it("is cleared by 0023's reconcile once the mfa.disabled audit row is newer than the enrollment", async () => {
    // A rollback that ran before 0023 existed left the enrollment in user_totp and the defaults over
    // user_credentials. Write that state without going through the trigger: the credential is an INSERT.
    const user = await addUser(store, fixture, "legacy.disable@totp-rollback.test");
    await store.tx(fixture.tenant.id, (ops) => ops.totp.put(user.id, enrolled));
    await store.tx(fixture.tenant.id, (ops) =>
      ops.credentials.create({ userId: user.id, username: "legacy.disable", secret, now: new Date() }),
    );
    await store.tx(fixture.tenant.id, (ops) =>
      ops.audit.append({
        tenantId: fixture.tenant.id,
        actorKind: "user",
        actorUserId: user.id,
        action: "mfa.disabled",
        targetKind: "user",
        targetId: user.id,
      }),
    );
    expect(await reconcile()).toBeGreaterThanOrEqual(1);
    expect(await read(user.id)).toMatchObject({ sealed: null, lastCounter: -1, recoveryDigests: [] });
  });

  it("does not clear an enrollment that has no newer disable evidence", async () => {
    const user = await addUser(store, fixture, "code.mode.reconcile@totp-rollback.test");
    await store.tx(fixture.tenant.id, (ops) => ops.totp.put(user.id, enrolled));
    await reconcile();
    expect((await read(user.id))?.sealed).toBe(enrolled.sealed);
  });
});
