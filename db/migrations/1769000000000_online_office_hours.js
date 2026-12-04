/* eslint-disable */
/**
 * Online office hours: a slot can be in person or online (with a meeting
 * link), and each request is for one specific date. A unique index stops two
 * pending or approved requests for the same slot and date.
 */
exports.up = (pgm) => {
  pgm.sql(`
ALTER TABLE office_hour_slots ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'in_person' CHECK (mode IN ('in_person','online'));
ALTER TABLE office_hour_slots ADD COLUMN IF NOT EXISTS meeting_url text;
ALTER TABLE office_hour_requests ADD COLUMN IF NOT EXISTS meeting_date date;
CREATE UNIQUE INDEX IF NOT EXISTS office_hour_requests_slot_date_uniq
  ON office_hour_requests (slot_id, meeting_date)
  WHERE meeting_date IS NOT NULL AND status IN ('pending','approved');
`);
};

exports.down = (pgm) => {
  pgm.sql(`
DROP INDEX IF EXISTS office_hour_requests_slot_date_uniq;
ALTER TABLE office_hour_requests DROP COLUMN IF EXISTS meeting_date;
ALTER TABLE office_hour_slots DROP COLUMN IF EXISTS meeting_url;
ALTER TABLE office_hour_slots DROP COLUMN IF EXISTS mode;
`);
};
