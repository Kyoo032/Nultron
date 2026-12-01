-- 0019_legacy_password_hash.sql
-- Legacy bcrypt credentials imported from the preceding portal. New credentials remain scrypt;
-- bcrypt exists only so an operator can import a person without knowing their password, and the
-- first successful sign-in replaces it with scrypt in the same CAS-guarded write as any rehash.

BEGIN;

ALTER TABLE user_credentials
  ALTER COLUMN password_salt DROP NOT NULL,
  ALTER COLUMN scrypt_n DROP NOT NULL,
  ALTER COLUMN scrypt_r DROP NOT NULL,
  ALTER COLUMN scrypt_p DROP NOT NULL;

ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_hash_shape_chk;
ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_algo_chk;
ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_hash_len_chk;
ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_salt_len_chk;
ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_scrypt_n_chk;
ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_scrypt_r_chk;
ALTER TABLE user_credentials DROP CONSTRAINT IF EXISTS user_credentials_scrypt_p_chk;

ALTER TABLE user_credentials
  ADD CONSTRAINT user_credentials_algo_chk CHECK (hash_algo IN ('scrypt', 'bcrypt'));

ALTER TABLE user_credentials
  ADD CONSTRAINT user_credentials_hash_shape_chk CHECK (
    (
      hash_algo = 'scrypt'
      AND octet_length(password_hash) BETWEEN 16 AND 64
      AND password_salt IS NOT NULL
      AND octet_length(password_salt) BETWEEN 16 AND 64
      AND scrypt_n IS NOT NULL
      AND scrypt_n BETWEEN 16384 AND 1048576
      AND (scrypt_n & (scrypt_n - 1)) = 0
      AND scrypt_r IS NOT NULL
      AND scrypt_r BETWEEN 1 AND 32
      AND scrypt_p IS NOT NULL
      AND scrypt_p BETWEEN 1 AND 16
    )
    OR
    (
      hash_algo = 'bcrypt'
      AND octet_length(password_hash) = 60
      AND convert_from(password_hash, 'UTF8') ~ '^\$2[aby]\$(1[0-4])\$[./A-Za-z0-9]{53}$'
      AND password_salt IS NULL
      AND scrypt_n IS NULL
      AND scrypt_r IS NULL
      AND scrypt_p IS NULL
    )
  );

COMMENT ON COLUMN user_credentials.password_hash IS
  'scrypt output, or a legacy bcrypt Modular Crypt Format string stored as its exact 60 ASCII bytes.
   Never leaves the store: no row mapper reads it back except the verifier.';
COMMENT ON COLUMN user_credentials.password_salt IS
  'The scrypt salt. NULL on a legacy bcrypt row because bcrypt carries its salt inside the hash.';
COMMENT ON COLUMN user_credentials.scrypt_n IS
  'scrypt CPU/memory cost for a scrypt row; NULL on a legacy bcrypt row.';
COMMENT ON COLUMN user_credentials.scrypt_r IS
  'scrypt block-size parameter for a scrypt row; NULL on a legacy bcrypt row.';
COMMENT ON COLUMN user_credentials.scrypt_p IS
  'scrypt parallelisation parameter for a scrypt row; NULL on a legacy bcrypt row.';
COMMENT ON COLUMN user_credentials.hash_algo IS
  'scrypt for every new or upgraded password; bcrypt only for a legacy import awaiting its first
   successful sign-in.';
COMMENT ON CONSTRAINT user_credentials_hash_shape_chk ON user_credentials IS
  'scrypt rows carry their hash, salt and parameters; bcrypt rows are exactly the 60-byte $2a/$2b/$2y
   form at cost 10..14 and carry no scrypt columns.';

COMMIT;
