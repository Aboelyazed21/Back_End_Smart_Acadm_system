/* eslint-disable */
/**
 * Multi-faculty support, backward compatible.
 *
 * Adds a faculties table with one seeded default faculty (AIDM) and a
 * faculty_id on departments, courses, students and advisors. Existing rows are
 * backfilled to the default faculty, and the column keeps a DEFAULT of that
 * faculty id so inserts that do not mention a faculty keep working exactly as
 * before.
 *
 * It also adds the tables a per-faculty regulation needs (programs and
 * regulation_versions) and relaxes the hard-coded AIDM assumptions that would
 * block a second faculty:
 *   - course codes had to be exactly 3 letters + 4 digits (PHAR1101 is not)
 *   - course and department codes were unique across the whole database
 *   - students.program and program_requirements.program were limited to
 *     CS/IT/AI/DS
 *   - levels were limited to 1..4 (a 5-year faculty needs 5)
 */
const AIDM_FACULTY_ID = 'a1d00000-0000-4000-8000-000000000001';

exports.up = (pgm) => {
  pgm.sql(`
-- ---------------------------------------------------------------------------
-- faculties
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS faculties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z]{2,8}$'),
  name_ar text NOT NULL,
  name_en text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO faculties (id, code, name_ar, name_en)
VALUES ('${AIDM_FACULTY_ID}', 'AIDM', 'كلية الذكاء الاصطناعي وإدارة البيانات', 'Faculty of Artificial Intelligence and Data Management')
ON CONFLICT (code) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM faculties WHERE id = '${AIDM_FACULTY_ID}') THEN
    RAISE EXCEPTION 'Default faculty id ${AIDM_FACULTY_ID} is taken by another row; cannot continue';
  END IF;
END $$;

DROP TRIGGER IF EXISTS faculties_updated_at ON faculties;
CREATE TRIGGER faculties_updated_at BEFORE UPDATE ON faculties
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- faculty_id on the existing academic tables (backfilled, defaulted, NOT NULL)
-- ---------------------------------------------------------------------------
ALTER TABLE departments ADD COLUMN IF NOT EXISTS faculty_id uuid REFERENCES faculties(id) ON DELETE RESTRICT;
UPDATE departments SET faculty_id = '${AIDM_FACULTY_ID}' WHERE faculty_id IS NULL;
ALTER TABLE departments ALTER COLUMN faculty_id SET DEFAULT '${AIDM_FACULTY_ID}';
ALTER TABLE departments ALTER COLUMN faculty_id SET NOT NULL;
ALTER TABLE departments DROP CONSTRAINT IF EXISTS departments_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS departments_faculty_code_uniq ON departments (faculty_id, code);
CREATE INDEX IF NOT EXISTS departments_faculty_idx ON departments (faculty_id);

ALTER TABLE courses ADD COLUMN IF NOT EXISTS faculty_id uuid REFERENCES faculties(id) ON DELETE RESTRICT;
UPDATE courses SET faculty_id = '${AIDM_FACULTY_ID}' WHERE faculty_id IS NULL;
ALTER TABLE courses ALTER COLUMN faculty_id SET DEFAULT '${AIDM_FACULTY_ID}';
ALTER TABLE courses ALTER COLUMN faculty_id SET NOT NULL;
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS courses_faculty_code_uniq ON courses (faculty_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS courses_faculty_idx ON courses (faculty_id);

ALTER TABLE advisors ADD COLUMN IF NOT EXISTS faculty_id uuid REFERENCES faculties(id) ON DELETE RESTRICT;
UPDATE advisors SET faculty_id = '${AIDM_FACULTY_ID}' WHERE faculty_id IS NULL;
ALTER TABLE advisors ALTER COLUMN faculty_id SET DEFAULT '${AIDM_FACULTY_ID}';
ALTER TABLE advisors ALTER COLUMN faculty_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS advisors_faculty_idx ON advisors (faculty_id);

ALTER TABLE students ADD COLUMN IF NOT EXISTS faculty_id uuid REFERENCES faculties(id) ON DELETE RESTRICT;
UPDATE students SET faculty_id = '${AIDM_FACULTY_ID}' WHERE faculty_id IS NULL;
ALTER TABLE students ALTER COLUMN faculty_id SET DEFAULT '${AIDM_FACULTY_ID}';
ALTER TABLE students ALTER COLUMN faculty_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS students_faculty_idx ON students (faculty_id);

-- ---------------------------------------------------------------------------
-- relax the AIDM-only assumptions
-- ---------------------------------------------------------------------------
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_code_check;
ALTER TABLE courses ADD CONSTRAINT courses_code_format_check CHECK (code ~ '^[A-Z]{2,6}[0-9]{3,5}$');
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_level_hint_check;
ALTER TABLE courses ADD CONSTRAINT courses_level_hint_check CHECK (level_hint BETWEEN 1 AND 7);

ALTER TABLE students DROP CONSTRAINT IF EXISTS students_program_check;
ALTER TABLE students ADD CONSTRAINT students_program_format_check CHECK (program ~ '^[A-Z]{2,8}$');
ALTER TABLE students DROP CONSTRAINT IF EXISTS students_level_check;
ALTER TABLE students ADD CONSTRAINT students_level_check CHECK (level BETWEEN 1 AND 7);

ALTER TABLE program_requirements DROP CONSTRAINT IF EXISTS program_requirements_program_check;
ALTER TABLE program_requirements ADD CONSTRAINT program_requirements_program_format_check CHECK (program ~ '^[A-Z]{2,8}$');

-- ---------------------------------------------------------------------------
-- programs: a program belongs to a faculty (CS/IT/AI/DS seeded for AIDM)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS programs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  faculty_id uuid NOT NULL DEFAULT '${AIDM_FACULTY_ID}' REFERENCES faculties(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[A-Z]{2,8}$'),
  name_ar text NOT NULL,
  name_en text NOT NULL,
  levels integer NOT NULL DEFAULT 4 CHECK (levels BETWEEN 1 AND 7),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (faculty_id, code)
);
CREATE INDEX IF NOT EXISTS programs_faculty_idx ON programs (faculty_id);

INSERT INTO programs (faculty_id, code, name_ar, name_en, levels) VALUES
  ('${AIDM_FACULTY_ID}', 'CS', 'علوم الحاسب', 'Computer Science', 4),
  ('${AIDM_FACULTY_ID}', 'IT', 'تكنولوجيا المعلومات', 'Information Technology', 4),
  ('${AIDM_FACULTY_ID}', 'AI', 'الذكاء الاصطناعي', 'Artificial Intelligence', 4),
  ('${AIDM_FACULTY_ID}', 'DS', 'علوم البيانات', 'Data Science', 4)
ON CONFLICT (faculty_id, code) DO NOTHING;

DROP TRIGGER IF EXISTS programs_updated_at ON programs;
CREATE TRIGGER programs_updated_at BEFORE UPDATE ON programs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- regulation_versions: one strict JSON regulation per faculty and version
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS regulation_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  faculty_id uuid NOT NULL REFERENCES faculties(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','validated','approved','archived')),
  payload jsonb NOT NULL,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_filename text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (faculty_id, version)
);
CREATE INDEX IF NOT EXISTS regulation_versions_faculty_idx ON regulation_versions (faculty_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS regulation_versions_one_approved
  ON regulation_versions (faculty_id) WHERE status = 'approved';

DROP TRIGGER IF EXISTS regulation_versions_updated_at ON regulation_versions;
CREATE TRIGGER regulation_versions_updated_at BEFORE UPDATE ON regulation_versions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
`);
};

exports.down = (pgm) => {
  pgm.sql(`
DROP TRIGGER IF EXISTS regulation_versions_updated_at ON regulation_versions;
DROP TABLE IF EXISTS regulation_versions;
DROP TRIGGER IF EXISTS programs_updated_at ON programs;
DROP TABLE IF EXISTS programs;

ALTER TABLE program_requirements DROP CONSTRAINT IF EXISTS program_requirements_program_format_check;
ALTER TABLE program_requirements ADD CONSTRAINT program_requirements_program_check
  CHECK (program IN ('CS','IT','AI','DS'));

ALTER TABLE students DROP CONSTRAINT IF EXISTS students_level_check;
ALTER TABLE students ADD CONSTRAINT students_level_check CHECK (level BETWEEN 1 AND 4);
ALTER TABLE students DROP CONSTRAINT IF EXISTS students_program_format_check;
ALTER TABLE students ADD CONSTRAINT students_program_check CHECK (program IN ('CS','IT','AI','DS'));

ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_level_hint_check;
ALTER TABLE courses ADD CONSTRAINT courses_level_hint_check CHECK (level_hint BETWEEN 1 AND 4);
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_code_format_check;
ALTER TABLE courses ADD CONSTRAINT courses_code_check CHECK (code ~ '^[A-Z]{3}[0-9]{4}$');

DROP INDEX IF EXISTS students_faculty_idx;
ALTER TABLE students DROP COLUMN IF EXISTS faculty_id;
DROP INDEX IF EXISTS advisors_faculty_idx;
ALTER TABLE advisors DROP COLUMN IF EXISTS faculty_id;
DROP INDEX IF EXISTS courses_faculty_idx;
DROP INDEX IF EXISTS courses_faculty_code_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS courses_code_key ON courses (code);
ALTER TABLE courses DROP COLUMN IF EXISTS faculty_id;
DROP INDEX IF EXISTS departments_faculty_idx;
DROP INDEX IF EXISTS departments_faculty_code_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS departments_code_key ON departments (code);
ALTER TABLE departments DROP COLUMN IF EXISTS faculty_id;

DROP TRIGGER IF EXISTS faculties_updated_at ON faculties;
DROP TABLE IF EXISTS faculties;
`);
};
