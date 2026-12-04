BEGIN;

ALTER TABLE user_credentials
  ADD COLUMN IF NOT EXISTS totp_sealed text,
  ADD COLUMN IF NOT EXISTS totp_pending_until timestamptz,
  ADD COLUMN IF NOT EXISTS totp_counter bigint NOT NULL DEFAULT -1,
  ADD COLUMN IF NOT EXISTS totp_recovery_digests text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS totp_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS totp_locked_until timestamptz;

COMMIT;
