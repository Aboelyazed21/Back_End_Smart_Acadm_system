/* eslint-disable */
/**
 * Course registration requests. A student asks to register one or more courses;
 * an admin or the assigned advisor reviews and approves/rejects. Approval
 * inserts a real `in_progress` enrollment. Nothing is registered automatically.
 */
exports.up = (pgm) => {
  pgm.sql(`
CREATE TABLE IF NOT EXISTS registration_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  offering_id uuid REFERENCES course_offerings(id) ON DELETE SET NULL,
  term text NOT NULL,
  academic_year text NOT NULL,
  season text NOT NULL CHECK (season IN ('fall','spring','summer')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS registration_requests_student_idx ON registration_requests(student_id, status);
CREATE INDEX IF NOT EXISTS registration_requests_status_idx ON registration_requests(status, created_at);
CREATE INDEX IF NOT EXISTS registration_requests_course_idx ON registration_requests(course_id);
-- one open (pending) request per student+course+term
CREATE UNIQUE INDEX IF NOT EXISTS registration_requests_open_unique
  ON registration_requests(student_id, course_id, term) WHERE status = 'pending';
`);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS registration_requests;`);
};
