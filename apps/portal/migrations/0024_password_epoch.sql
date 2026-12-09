-- Password rotation as a clock-free epoch.
--
-- A password change revokes outstanding codes and sessions, but a code already being exchanged can
-- still be holding its row lock. Comparing timestamps cannot close that race (the app clock and the
-- database clock are not the same clock); a counter can. Every authorization code and device grant
-- records the credential's epoch when it is issued, a password change increments the epoch in the
-- same transaction that writes the new hash, and an exchange or poll that presents an older epoch is
-- refused. Same transaction per file, IF NOT EXISTS, and every table stays in its existing RLS shape.

ALTER TABLE user_credentials ADD COLUMN IF NOT EXISTS password_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE auth_codes      ADD COLUMN IF NOT EXISTS password_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE device_codes    ADD COLUMN IF NOT EXISTS password_epoch integer;
