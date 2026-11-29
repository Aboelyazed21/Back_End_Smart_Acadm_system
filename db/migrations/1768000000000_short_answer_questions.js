/* eslint-disable */
/**
 * Short-answer questions. Doctor marks accepted keyword(s)/model-answer
 * variants in `accepted_answers`; grading is automatic keyword matching
 * (case/diacritic/spacing-insensitive, Arabic-normalized). keyword_mode:
 *   'any' -> student answer matching at least one accepted keyword/answer
 *   'all' -> every listed keyword must appear in the student answer
 */
exports.up = (pgm) => {
  pgm.sql(`
ALTER TABLE quiz_questions DROP CONSTRAINT IF EXISTS quiz_questions_question_type_check;
ALTER TABLE quiz_questions ADD CONSTRAINT quiz_questions_question_type_check
  CHECK (question_type IN ('mcq','true_false','short_answer'));
ALTER TABLE quiz_questions ADD COLUMN IF NOT EXISTS accepted_answers jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE quiz_questions ADD COLUMN IF NOT EXISTS keyword_mode text NOT NULL DEFAULT 'any' CHECK (keyword_mode IN ('any','all'));
`);
};

exports.down = (pgm) => {
  pgm.sql(`
ALTER TABLE quiz_questions DROP CONSTRAINT IF EXISTS quiz_questions_question_type_check;
ALTER TABLE quiz_questions ADD CONSTRAINT quiz_questions_question_type_check
  CHECK (question_type IN ('mcq','true_false'));
ALTER TABLE quiz_questions DROP COLUMN IF EXISTS accepted_answers;
ALTER TABLE quiz_questions DROP COLUMN IF EXISTS keyword_mode;
`);
};
