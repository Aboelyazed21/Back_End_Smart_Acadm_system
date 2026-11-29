/* eslint-disable */
/**
 * Per-student, per-term list of courses an advisor has opened for registration.
 * Students may only request courses that appear here. Nothing is shown from the
 * full multi-year catalogue unless the advisor adds it.
 */
exports.up = (pgm) => {
  pgm.sql(`
CREATE TABLE IF NOT EXISTS registration_offerings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advisor_id uuid NOT NULL REFERENCES advisors(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  term text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (student_id, course_id, term)
);
CREATE INDEX IF NOT EXISTS registration_offerings_advisor_idx ON registration_offerings(advisor_id, term);
CREATE INDEX IF NOT EXISTS registration_offerings_student_idx ON registration_offerings(student_id, term);
CREATE INDEX IF NOT EXISTS registration_offerings_course_idx ON registration_offerings(course_id);
`);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS registration_offerings;`);
};
