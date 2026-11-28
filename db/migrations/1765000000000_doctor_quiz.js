/* eslint-disable */
/**
 * Doctor accounts + full quiz management system.
 *
 * Adds a `doctor` role, a `doctors` profile table, `doctor_courses`
 * (admin-assigned subject authorization), and a complete quiz schema:
 * quizzes, quiz_questions, quiz_options, quiz_attempts, student_answers,
 * quiz_results. Subjects reuse the existing `courses` table; student
 * enrollment reuses the existing `enrollments` table. Notifications reuse
 * the existing `notifications` table.
 *
 * Additive and idempotent: existing records are untouched.
 */

exports.up = (pgm) => {
  pgm.sql(`
    -- 1) New user role -----------------------------------------------------
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
    ALTER TABLE users ADD CONSTRAINT users_role_check
      CHECK (role IN ('student','advisor','admin','doctor'));

    -- 2) Doctor profile ----------------------------------------------------
    CREATE TABLE IF NOT EXISTS doctors (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      title text,
      profile_picture_url text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    -- 3) Admin-assigned subject authorization ------------------------------
    CREATE TABLE IF NOT EXISTS doctor_courses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      doctor_id uuid NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
      course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (doctor_id, course_id)
    );
    CREATE INDEX IF NOT EXISTS doctor_courses_course_idx ON doctor_courses(course_id);
    CREATE INDEX IF NOT EXISTS doctor_courses_doctor_idx ON doctor_courses(doctor_id);

    -- 4) Quizzes -----------------------------------------------------------
    CREATE TABLE IF NOT EXISTS quizzes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
      created_by_doctor_id uuid NOT NULL REFERENCES doctors(id) ON DELETE RESTRICT,
      title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
      description text,
      total_marks numeric(8,2) NOT NULL DEFAULT 0 CHECK (total_marks >= 0),
      duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 1 AND 10080),
      starts_at timestamptz NOT NULL,
      ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
      attempts_allowed integer NOT NULL DEFAULT 1 CHECK (attempts_allowed BETWEEN 1 AND 50),
      passing_score numeric(5,2) NOT NULL DEFAULT 50 CHECK (passing_score BETWEEN 0 AND 100),
      status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','closed')),
      randomize_questions boolean NOT NULL DEFAULT false,
      result_visibility text NOT NULL DEFAULT 'immediate'
        CHECK (result_visibility IN ('immediate','after_end','hidden')),
      reminder_sent_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS quizzes_course_idx ON quizzes(course_id, status);
    CREATE INDEX IF NOT EXISTS quizzes_doctor_idx ON quizzes(created_by_doctor_id);
    CREATE INDEX IF NOT EXISTS quizzes_window_idx ON quizzes(starts_at, ends_at);

    -- 5) Questions ---------------------------------------------------------
    CREATE TABLE IF NOT EXISTS quiz_questions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      quiz_id uuid NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
      question_type text NOT NULL CHECK (question_type IN ('mcq','true_false')),
      body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 4000),
      marks numeric(6,2) NOT NULL DEFAULT 1 CHECK (marks >= 0),
      explanation text,
      order_index integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS quiz_questions_quiz_idx ON quiz_questions(quiz_id, order_index);

    -- 6) Answer options (also used for True/False: two options + one correct)
    CREATE TABLE IF NOT EXISTS quiz_options (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      question_id uuid NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
      body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 2000),
      is_correct boolean NOT NULL DEFAULT false,
      order_index integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS quiz_options_question_idx ON quiz_options(question_id, order_index);

    -- 7) Attempts ----------------------------------------------------------
    CREATE TABLE IF NOT EXISTS quiz_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      quiz_id uuid NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
      student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      attempt_no integer NOT NULL CHECK (attempt_no >= 1),
      status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','expired')),
      started_at timestamptz NOT NULL DEFAULT now(),
      submitted_at timestamptz,
      expires_at timestamptz NOT NULL,
      score numeric(8,2),
      total_marks numeric(8,2),
      percentage numeric(5,2),
      passed boolean,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (quiz_id, student_id, attempt_no)
    );
    CREATE INDEX IF NOT EXISTS quiz_attempts_quiz_idx ON quiz_attempts(quiz_id, student_id);
    CREATE INDEX IF NOT EXISTS quiz_attempts_student_idx ON quiz_attempts(student_id, quiz_id);
    CREATE UNIQUE INDEX IF NOT EXISTS quiz_attempts_one_in_progress
      ON quiz_attempts(quiz_id, student_id) WHERE status = 'in_progress';

    -- 8) Student answers ---------------------------------------------------
    CREATE TABLE IF NOT EXISTS student_answers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      attempt_id uuid NOT NULL REFERENCES quiz_attempts(id) ON DELETE CASCADE,
      question_id uuid NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
      selected_option_id uuid REFERENCES quiz_options(id) ON DELETE SET NULL,
      answer_text text,
      is_correct boolean,
      marks_awarded numeric(6,2),
      answered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (attempt_id, question_id)
    );
    CREATE INDEX IF NOT EXISTS student_answers_attempt_idx ON student_answers(attempt_id);

    -- 9) Results -----------------------------------------------------------
    CREATE TABLE IF NOT EXISTS quiz_results (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      attempt_id uuid NOT NULL UNIQUE REFERENCES quiz_attempts(id) ON DELETE CASCADE,
      quiz_id uuid NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
      student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      score numeric(8,2) NOT NULL,
      total_marks numeric(8,2) NOT NULL,
      percentage numeric(5,2) NOT NULL,
      passed boolean NOT NULL,
      graded_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS quiz_results_quiz_idx ON quiz_results(quiz_id, student_id);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS quiz_results;
    DROP TABLE IF EXISTS student_answers;
    DROP TABLE IF EXISTS quiz_attempts;
    DROP TABLE IF EXISTS quiz_options;
    DROP TABLE IF EXISTS quiz_questions;
    DROP TABLE IF EXISTS quizzes;
    DROP TABLE IF EXISTS doctor_courses;
    DROP TABLE IF EXISTS doctors;

    DELETE FROM users WHERE role = 'doctor';
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
    ALTER TABLE users ADD CONSTRAINT users_role_check
      CHECK (role IN ('student','advisor','admin'));
  `);
};
