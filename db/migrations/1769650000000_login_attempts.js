/* eslint-disable */
/**
 * Failed sign-in attempts, counted per email hash inside a rolling window.
 * Keyed by a hash of the normalised email, not by user, so an unknown email
 * is counted and answered exactly like a real one and nothing reveals which
 * accounts exist. A row is deleted on a successful sign-in.
 */
exports.up = (pgm) => {
  pgm.sql(`
CREATE TABLE IF NOT EXISTS login_attempts (
  email_hash text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  window_start timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_attempts_updated_idx ON login_attempts (updated_at);
`);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS login_attempts;`);
};
