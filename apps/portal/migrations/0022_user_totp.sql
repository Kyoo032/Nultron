-- 0022_user_totp.sql
-- Time-based second-factor state, moved out of `user_credentials` so people who sign in with the
-- e-mailed code can manage an authenticator too. `0012` is explicit that a credentials row exists
-- only because an operator created a password account; tying TOTP to it made the factor impossible
-- in the portal's default sign-in mode. The 0020 columns remain in place for compatibility, but this
-- table is the only one the server reads after this migration.

BEGIN;

CREATE TABLE IF NOT EXISTS user_totp (
  user_id           uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sealed            text,
  pending_until     timestamptz,
  counter           bigint NOT NULL DEFAULT -1,
  recovery_digests  text[] NOT NULL DEFAULT '{}',
  failures          integer NOT NULL DEFAULT 0,
  locked_until      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_totp_failures_chk CHECK (failures >= 0)
);

COMMENT ON TABLE user_totp IS
  'One person''s TOTP authenticator state. Independent of user_credentials so both sign-in modes can
   enrol; the secret itself is sealed by the application and only recovery-code digests are stored.';

INSERT INTO user_totp (user_id, tenant_id, sealed, pending_until, counter, recovery_digests, failures, locked_until)
SELECT user_id, tenant_id, totp_sealed, totp_pending_until, totp_counter, totp_recovery_digests,
       totp_failures, totp_locked_until
  FROM user_credentials
 WHERE totp_sealed IS NOT NULL
    OR totp_pending_until IS NOT NULL
    OR totp_counter <> -1
    OR cardinality(totp_recovery_digests) <> 0
    OR totp_failures <> 0
    OR totp_locked_until IS NOT NULL
ON CONFLICT (user_id) DO NOTHING;

DO $$
DECLARE
  missing_count integer;
BEGIN
  SELECT count(*)::integer INTO missing_count
    FROM user_credentials c
   WHERE (c.totp_sealed IS NOT NULL
       OR c.totp_pending_until IS NOT NULL
       OR c.totp_counter <> -1
       OR cardinality(c.totp_recovery_digests) <> 0
       OR c.totp_failures <> 0
       OR c.totp_locked_until IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM user_totp t WHERE t.user_id = c.user_id);
  IF missing_count > 0 THEN
    RAISE EXCEPTION '0022_user_totp backfill missed % enrolled credential row(s)', missing_count;
  END IF;
END $$;

ALTER TABLE user_totp ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_totp FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_user_totp_tenant ON user_totp;
CREATE POLICY p_user_totp_tenant ON user_totp
  FOR ALL
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());

DROP POLICY IF EXISTS p_user_totp_admin ON user_totp;
CREATE POLICY p_user_totp_admin ON user_totp
  FOR ALL TO portal_admin
  USING (true)
  WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE ON user_totp TO portal_app;
REVOKE ALL ON user_totp FROM tenant_readonly;
ALTER TABLE user_totp OWNER TO portal_admin;

COMMIT;
