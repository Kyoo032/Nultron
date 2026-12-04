BEGIN;

ALTER TABLE login_otps DROP CONSTRAINT IF EXISTS login_otps_purpose_chk;
ALTER TABLE login_otps ADD CONSTRAINT login_otps_purpose_chk CHECK (
  purpose IN ('activate', 'portal_login')
  OR purpose ~ '^step_up:(gateway_key_change|gateway_key_delete|data_reset):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
);

COMMIT;
