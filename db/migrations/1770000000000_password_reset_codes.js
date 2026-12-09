/* eslint-disable */
/**
 * Password reset moves from a link to a 6-digit code.
 *
 * The row keeps its shape: one row per issued reset, single use, expires, and
 * the value the user types is stored only as a hash. `code_hash` is the hash of
 * "<user id>:<code>", so the same code issued to two accounts cannot collide and
 * a leaked hash cannot be replayed against another user. `attempts` counts wrong
 * guesses for that specific code; the row is burned on success or when the count
 * reaches the configured maximum.
 */
exports.up = (pgm) => {
  pgm.sql(`
ALTER TABLE password_resets ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE password_resets ADD COLUMN IF NOT EXISTS code_hash text;
ALTER TABLE password_resets ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS password_resets_code_hash_key
  ON password_resets (code_hash) WHERE code_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS password_resets_user_created_idx
  ON password_resets (user_id, created_at DESC);
`);
};

exports.down = (pgm) => {
  pgm.sql(`
DROP INDEX IF EXISTS password_resets_user_created_idx;
DROP INDEX IF EXISTS password_resets_code_hash_key;
ALTER TABLE password_resets DROP COLUMN IF EXISTS attempts;
ALTER TABLE password_resets DROP COLUMN IF EXISTS code_hash;
`);
};
