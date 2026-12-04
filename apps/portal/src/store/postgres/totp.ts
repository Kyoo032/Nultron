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
      const { rows } = await client.query<{
        totp_sealed: string | null;
        totp_pending_until: Date | null;
        totp_counter: string;
        totp_recovery_digests: string[];
        totp_failures: number;
        totp_locked_until: Date | null;
      }>(
        `SELECT totp_sealed, totp_pending_until, totp_counter, totp_recovery_digests, totp_failures, totp_locked_until
         FROM user_credentials WHERE user_id = $1${lock ? " FOR UPDATE" : ""}`,
        [userId],
      );
      const row = rows[0];
      return row ? Object.freeze({
        sealed: row.totp_sealed,
        pendingUntil: row.totp_pending_until,
        lastCounter: Number(row.totp_counter),
        recoveryDigests: Object.freeze(row.totp_recovery_digests),
        failures: row.totp_failures,
        lockedUntil: row.totp_locked_until,
      }) : null;
    },
    async put(userId: string, state: StoredTotp): Promise<void> {
      await client.query(
        `UPDATE user_credentials SET totp_sealed = $2, totp_pending_until = $3, totp_counter = $4,
         totp_recovery_digests = $5, totp_failures = $6, totp_locked_until = $7 WHERE user_id = $1`,
        [userId, state.sealed, state.pendingUntil, state.lastCounter, state.recoveryDigests, state.failures, state.lockedUntil],
      );
    },
  });
}
