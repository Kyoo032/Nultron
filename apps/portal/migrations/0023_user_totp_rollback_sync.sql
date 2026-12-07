-- 0023_user_totp_rollback_sync.sql
-- Keeps `user_totp` current when a pre-0022 Portal image writes second-factor state.
--
-- 0022 moved TOTP state into `user_totp` and backfilled it once. The current Portal mirrors every
-- write into the old `user_credentials.totp_*` columns, so an image-only rollback still sees each
-- enrollment, disable and spent recovery code. The reverse was missing: a pre-0022 image writes only
-- `user_credentials`, and on the next roll forward `runMigrations` skips the recorded 0022 backfill.
-- The current Portal would then read stale state from `user_totp`: it would ignore an enrollment made
-- during the rollback, or accept a recovery code already spent during it.
--
-- This trigger copies any change to the `user_credentials.totp_*` columns into `user_totp` in the
-- same transaction, whichever image made it. It fires only on UPDATE, and only when one of those
-- columns actually changes. Creating a password credential (INSERT) for someone who already enrolled
-- through `user_totp` leaves that enrollment alone. The current Portal's own mirror write repeats the
-- values it just stored in `user_totp`, so the trigger re-writes identical state. Lock order stays
-- `user_credentials` -> `user_totp`, as `store/postgres/totp.ts` requires.
--
-- The catch-up INSERT below re-applies 0022's backfill for any credential row whose state differs
-- from `user_totp` (a rollback that already happened before this file ran).

BEGIN;

CREATE OR REPLACE FUNCTION sync_user_totp_from_credentials()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  INSERT INTO user_totp (user_id, tenant_id, sealed, pending_until, counter, recovery_digests, failures, locked_until)
  VALUES (NEW.user_id, NEW.tenant_id, NEW.totp_sealed, NEW.totp_pending_until, NEW.totp_counter,
          NEW.totp_recovery_digests, NEW.totp_failures, NEW.totp_locked_until)
  ON CONFLICT (user_id) DO UPDATE SET
    sealed = EXCLUDED.sealed,
    pending_until = EXCLUDED.pending_until,
    counter = EXCLUDED.counter,
    recovery_digests = EXCLUDED.recovery_digests,
    failures = EXCLUDED.failures,
    locked_until = EXCLUDED.locked_until,
    updated_at = now()
  WHERE (user_totp.sealed, user_totp.pending_until, user_totp.counter, user_totp.recovery_digests,
         user_totp.failures, user_totp.locked_until)
        IS DISTINCT FROM
        (EXCLUDED.sealed, EXCLUDED.pending_until, EXCLUDED.counter, EXCLUDED.recovery_digests,
         EXCLUDED.failures, EXCLUDED.locked_until);
  RETURN NEW;
END;
$fn$;

ALTER FUNCTION sync_user_totp_from_credentials() OWNER TO portal_admin;
REVOKE ALL ON FUNCTION sync_user_totp_from_credentials() FROM PUBLIC;

DROP TRIGGER IF EXISTS user_credentials_totp_sync ON user_credentials;
CREATE TRIGGER user_credentials_totp_sync
  AFTER UPDATE OF totp_sealed, totp_pending_until, totp_counter, totp_recovery_digests, totp_failures, totp_locked_until
  ON user_credentials
  FOR EACH ROW
  WHEN ((OLD.totp_sealed, OLD.totp_pending_until, OLD.totp_counter, OLD.totp_recovery_digests,
         OLD.totp_failures, OLD.totp_locked_until)
        IS DISTINCT FROM
        (NEW.totp_sealed, NEW.totp_pending_until, NEW.totp_counter, NEW.totp_recovery_digests,
         NEW.totp_failures, NEW.totp_locked_until))
  EXECUTE FUNCTION sync_user_totp_from_credentials();

-- Catch up a rollback that wrote `user_credentials` before this trigger existed. A credential row
-- whose TOTP state is still all defaults is skipped here: it may belong to someone who enrolled through
-- `user_totp` only (code-mode sign-in) and was later given a password, and copying it would wipe that
-- enrollment. A legacy *disable* is handled below, where there is evidence for it.
INSERT INTO user_totp (user_id, tenant_id, sealed, pending_until, counter, recovery_digests, failures, locked_until)
SELECT c.user_id, c.tenant_id, c.totp_sealed, c.totp_pending_until, c.totp_counter, c.totp_recovery_digests,
       c.totp_failures, c.totp_locked_until
  FROM user_credentials c
 WHERE (c.totp_sealed IS NOT NULL
     OR c.totp_pending_until IS NOT NULL
     OR c.totp_counter <> -1
     OR cardinality(c.totp_recovery_digests) <> 0
     OR c.totp_failures <> 0
     OR c.totp_locked_until IS NOT NULL)
ON CONFLICT (user_id) DO UPDATE SET
  sealed = EXCLUDED.sealed,
  pending_until = EXCLUDED.pending_until,
  counter = EXCLUDED.counter,
  recovery_digests = EXCLUDED.recovery_digests,
  failures = EXCLUDED.failures,
  locked_until = EXCLUDED.locked_until,
  updated_at = now()
WHERE (user_totp.sealed, user_totp.pending_until, user_totp.counter, user_totp.recovery_digests,
       user_totp.failures, user_totp.locked_until)
      IS DISTINCT FROM
      (EXCLUDED.sealed, EXCLUDED.pending_until, EXCLUDED.counter, EXCLUDED.recovery_digests,
       EXCLUDED.failures, EXCLUDED.locked_until);

-- A legacy disable writes the defaults over `user_credentials` and records `mfa.disabled`. A row in
-- `user_totp` that still carries an authenticator for such a person is stale: the current Portal would
-- demand a factor the member already removed. Clear it, but only where that audit event is newer than
-- the `user_totp` row -- a credential created later for a code-mode user has no such event, so its
-- enrollment survives.
CREATE OR REPLACE FUNCTION reconcile_user_totp_rollback()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  cleared integer;
BEGIN
  UPDATE user_totp t
     SET sealed = NULL,
         pending_until = NULL,
         counter = -1,
         recovery_digests = '{}',
         failures = 0,
         locked_until = NULL,
         updated_at = now()
    FROM user_credentials c
   WHERE c.user_id = t.user_id
     AND c.tenant_id = t.tenant_id
     AND c.totp_sealed IS NULL
     AND c.totp_pending_until IS NULL
     AND c.totp_counter = -1
     AND cardinality(c.totp_recovery_digests) = 0
     AND c.totp_failures = 0
     AND c.totp_locked_until IS NULL
     AND (t.sealed IS NOT NULL
       OR t.pending_until IS NOT NULL
       OR t.counter <> -1
       OR cardinality(t.recovery_digests) <> 0
       OR t.failures <> 0
       OR t.locked_until IS NOT NULL)
     AND EXISTS (
       SELECT 1 FROM audit_log a
        WHERE a.tenant_id = t.tenant_id
          AND a.action = 'mfa.disabled'
          AND a.target_kind = 'user'
          AND a.target_id = t.user_id
          AND a.created_at > t.updated_at
     );
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RETURN cleared;
END;
$fn$;

ALTER FUNCTION reconcile_user_totp_rollback() OWNER TO portal_admin;
REVOKE ALL ON FUNCTION reconcile_user_totp_rollback() FROM PUBLIC;

SELECT reconcile_user_totp_rollback();

COMMIT;
