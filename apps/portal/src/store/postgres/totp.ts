import type { PoolClient } from "pg";

export interface StoredTotp {
  readonly sealed: string | null;
  readonly pendingUntil: Date | null;
  readonly lastCounter: number;
  readonly recoveryDigests: readonly string[];
  readonly failures: number;
  readonly lockedUntil: Date | null;
}

export function totpOps(client: PoolClient) {
  return Object.freeze({
    async get(userId: string, lock = false): Promise<StoredTotp | null> {
      if (lock) {
        // Canonical lock order: `user_credentials` -> `users` -> `user_totp`.
        // Acquiring any existing password credential row lock before `users` matches
        // `credentials.matchesStoredHash(..., true)` so concurrent `confirmMfaSetup` /
        // `cancelMfaSetup` / step-up cannot deadlock with password sign-in, while locking
        // `users` still serializes first-time enrollment before a `user_totp` row exists.
        await client.query(`SELECT 1 FROM user_credentials WHERE user_id = $1 FOR UPDATE`, [userId]);
        await client.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [userId]);
      }
      const { rows } = await client.query<{
        sealed: string | null;
        pending_until: Date | null;
        counter: string;
        recovery_digests: string[];
        failures: number;
        locked_until: Date | null;
      }>(
        `SELECT sealed, pending_until, counter, recovery_digests, failures, locked_until
         FROM user_totp WHERE user_id = $1${lock ? " FOR UPDATE" : ""}`,
        [userId],
      );
      const row = rows[0];
      return row ? Object.freeze({
        sealed: row.sealed,
        pendingUntil: row.pending_until,
        lastCounter: Number(row.counter),
        recoveryDigests: Object.freeze(row.recovery_digests),
        failures: row.failures,
        lockedUntil: row.locked_until,
      }) : null;
    },
    async put(userId: string, state: StoredTotp): Promise<void> {
      // Preserve canonical `user_credentials` -> `users` -> `user_totp` order even if a
      // caller writes directly without a preceding `get(userId, true)`.
      await client.query(`SELECT 1 FROM user_credentials WHERE user_id = $1 FOR UPDATE`, [userId]);
      await client.query(
        `INSERT INTO user_totp (user_id, tenant_id, sealed, pending_until, counter, recovery_digests, failures, locked_until)
         SELECT u.id, u.tenant_id, $2, $3, $4, $5, $6, $7 FROM users u WHERE u.id = $1
         ON CONFLICT (user_id) DO UPDATE SET
           sealed = EXCLUDED.sealed,
           pending_until = EXCLUDED.pending_until,
           counter = EXCLUDED.counter,
           recovery_digests = EXCLUDED.recovery_digests,
           failures = EXCLUDED.failures,
           locked_until = EXCLUDED.locked_until,
           updated_at = now()`,
        [userId, state.sealed, state.pendingUntil, state.lastCounter, state.recoveryDigests, state.failures, state.lockedUntil],
      );
      // Mirror into `user_credentials` inside the same transaction so an image-only rollback
      // to a pre-0022 Portal never drops newly enrolled 2FA, recovery-code spend, or disables.
      // Updates zero rows cleanly for code-mode users without a password credential row.
      await client.query(
        `UPDATE user_credentials
            SET totp_sealed = $2,
                totp_pending_until = $3,
                totp_counter = $4,
                totp_recovery_digests = $5,
                totp_failures = $6,
                totp_locked_until = $7,
                updated_at = now()
          WHERE user_id = $1`,
        [userId, state.sealed, state.pendingUntil, state.lastCounter, state.recoveryDigests, state.failures, state.lockedUntil],
      );
    },
  });
}
