/* eslint-disable */
/**
 * Reference data becomes per faculty, and the default faculty gets its real name.
 *
 * grade_scale, regulation_rules and policy_documents were global. A second
 * faculty has its own grading scale, its own articles and its own regulation
 * document, so each gains a faculty_id and its primary key becomes
 * (faculty_id, ...). Existing rows stay on the default faculty, and the column
 * keeps the default, so nothing that inserts without a faculty changes.
 */
const AIDM_FACULTY_ID = 'a1d00000-0000-4000-8000-000000000001';

exports.up = (pgm) => {
  pgm.sql(`
UPDATE faculties
   SET name_ar = 'كلية الذكاء الاصطناعي وإدارة البيانات',
       name_en = 'Faculty of Artificial Intelligence and Data Management'
 WHERE code = 'AIDM';

ALTER TABLE grade_scale ADD COLUMN IF NOT EXISTS faculty_id uuid NOT NULL DEFAULT '${AIDM_FACULTY_ID}' REFERENCES faculties(id) ON DELETE RESTRICT;
ALTER TABLE grade_scale DROP CONSTRAINT IF EXISTS grade_scale_pkey;
ALTER TABLE grade_scale ADD PRIMARY KEY (faculty_id, letter);
CREATE INDEX IF NOT EXISTS grade_scale_faculty_idx ON grade_scale (faculty_id);

ALTER TABLE regulation_rules ADD COLUMN IF NOT EXISTS faculty_id uuid NOT NULL DEFAULT '${AIDM_FACULTY_ID}' REFERENCES faculties(id) ON DELETE RESTRICT;
ALTER TABLE regulation_rules DROP CONSTRAINT IF EXISTS regulation_rules_pkey;
ALTER TABLE regulation_rules ADD PRIMARY KEY (faculty_id, rule_code);
CREATE INDEX IF NOT EXISTS regulation_rules_faculty_idx ON regulation_rules (faculty_id);

ALTER TABLE policy_documents ADD COLUMN IF NOT EXISTS faculty_id uuid NOT NULL DEFAULT '${AIDM_FACULTY_ID}' REFERENCES faculties(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS policy_documents_faculty_idx ON policy_documents (faculty_id);
`);
};

exports.down = (pgm) => {
  pgm.sql(`
DROP INDEX IF EXISTS policy_documents_faculty_idx;
ALTER TABLE policy_documents DROP COLUMN IF EXISTS faculty_id;

DROP INDEX IF EXISTS regulation_rules_faculty_idx;
ALTER TABLE regulation_rules DROP CONSTRAINT IF EXISTS regulation_rules_pkey;
ALTER TABLE regulation_rules ADD PRIMARY KEY (rule_code);
ALTER TABLE regulation_rules DROP COLUMN IF EXISTS faculty_id;

DROP INDEX IF EXISTS grade_scale_faculty_idx;
ALTER TABLE grade_scale DROP CONSTRAINT IF EXISTS grade_scale_pkey;
ALTER TABLE grade_scale ADD PRIMARY KEY (letter);
ALTER TABLE grade_scale DROP COLUMN IF EXISTS faculty_id;

UPDATE faculties
   SET name_ar = 'كلية الحاسبات والمعلومات',
       name_en = 'Faculty of Computers and Information'
 WHERE code = 'AIDM';
`);
};
