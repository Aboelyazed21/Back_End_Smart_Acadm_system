import { AppError } from '../../utils/errors';
import { many, one, withTransaction } from '../../config/db';
import { writeAudit } from '../../utils/audit';
import { sanitizeText } from '../../utils/sanitize';
import { RegulationIssue, RegulationPayload, validateRegulation } from './regulationTemplate';

/**
 * A faculty's regulation is uploaded as one JSON document, checked as a whole,
 * stored as a version, and only written into the live curriculum tables when it
 * is approved. Drafts and rejected uploads never touch the tables the student
 * and advisor pages read.
 */

export async function listRegulationVersions(facultyId?: string) {
  return many(
    `SELECT r.id, r.faculty_id, f.code AS faculty_code, f.name_en AS faculty_name_en,
            r.version, r.status, r.source_filename,
            jsonb_array_length(r.errors) AS error_count, r.approved_at, r.created_at
       FROM regulation_versions r
       JOIN faculties f ON f.id = r.faculty_id
      WHERE ($1::uuid IS NULL OR r.faculty_id = $1)
      ORDER BY f.code, r.version DESC`,
    [facultyId ?? null],
  );
}

export async function getRegulationVersion(id: string) {
  const row = await one(
    `SELECT r.id, r.faculty_id, f.code AS faculty_code, f.name_ar AS faculty_name_ar, f.name_en AS faculty_name_en,
            r.version, r.status, r.payload, r.errors, r.source_filename, r.approved_at, r.created_at
       FROM regulation_versions r
       JOIN faculties f ON f.id = r.faculty_id
      WHERE r.id = $1`,
    [id],
  );
  if (!row) throw AppError.notFound('Regulation version not found');
  return row;
}

export interface RegulationUploadResult {
  ok: boolean;
  issues: RegulationIssue[];
  version: Record<string, unknown> | null;
}

export async function createRegulationVersion(
  input: { payload: unknown; sourceFilename?: string },
  actorId: string,
): Promise<RegulationUploadResult> {
  const checked = validateRegulation(input.payload);
  if (!checked.data) return { ok: false, issues: checked.issues, version: null };
  const payload = checked.data;

  return withTransaction(async (client) => {
    const existing = await client.query<{ id: string }>('SELECT id FROM faculties WHERE code = $1', [
      payload.faculty.code,
    ]);
    let facultyId = existing.rows[0]?.id ?? null;
    if (!facultyId) {
      if (!checked.ok) {
        // Nothing is created from an upload that does not pass, not even the faculty.
        return { ok: false, issues: checked.issues, version: null };
      }
      const created = await client.query<{ id: string }>(
        'INSERT INTO faculties (code, name_ar, name_en) VALUES ($1,$2,$3) RETURNING id',
        [payload.faculty.code, sanitizeText(payload.faculty.nameAr, 200), sanitizeText(payload.faculty.nameEn, 200)],
      );
      facultyId = created.rows[0]!.id;
    }

    const next = await client.query<{ version: string }>(
      'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM regulation_versions WHERE faculty_id = $1',
      [facultyId],
    );
    const version = Number(next.rows[0]!.version);

    const inserted = await client.query(
      `INSERT INTO regulation_versions (faculty_id, version, status, payload, errors, source_filename, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, faculty_id, version, status, source_filename, created_at`,
      [
        facultyId,
        version,
        checked.ok ? 'validated' : 'draft',
        JSON.stringify(payload),
        JSON.stringify(checked.issues),
        input.sourceFilename ? sanitizeText(input.sourceFilename, 200) : null,
        actorId,
      ],
    );

    await writeAudit({
      actorId,
      action: 'REGULATION_UPLOADED',
      entityType: 'regulation_version',
      entityId: String(inserted.rows[0].id),
      after: {
        facultyCode: payload.faculty.code,
        version,
        ok: checked.ok,
        issueCount: checked.issues.length,
        courses: payload.courses.length,
      },
    });

    return { ok: checked.ok, issues: checked.issues, version: inserted.rows[0] as Record<string, unknown> };
  });
}

/**
 * Writes an approved regulation into the live curriculum tables for its faculty.
 * Idempotent: re-approving the same document leaves the same rows.
 */
export async function approveRegulationVersion(id: string, actorId: string) {
  const version = await one<{
    id: string;
    faculty_id: string;
    status: string;
    payload: RegulationPayload;
    errors: RegulationIssue[];
  }>('SELECT id, faculty_id, status, payload, errors FROM regulation_versions WHERE id = $1', [id]);
  if (!version) throw AppError.notFound('Regulation version not found');
  if (version.status === 'approved') throw AppError.badRequest('ALREADY_APPROVED', 'This version is already approved');
  if (Array.isArray(version.errors) && version.errors.length > 0) {
    throw AppError.badRequest('REGULATION_HAS_ERRORS', 'Fix the validation errors before approving');
  }
  const checked = validateRegulation(version.payload);
  if (!checked.ok || !checked.data) {
    throw AppError.badRequest('REGULATION_HAS_ERRORS', 'This version no longer passes validation');
  }
  const payload = checked.data;
  const facultyId = version.faculty_id;

  return withTransaction(async (client) => {
    await client.query('UPDATE faculties SET name_ar = $2, name_en = $3 WHERE id = $1', [
      facultyId,
      sanitizeText(payload.faculty.nameAr, 200),
      sanitizeText(payload.faculty.nameEn, 200),
    ]);

    for (const department of payload.departments) {
      await client.query(
        `INSERT INTO departments (faculty_id, code, name_ar, name_en) VALUES ($1,$2,$3,$4)
         ON CONFLICT (faculty_id, code) DO UPDATE SET name_ar = EXCLUDED.name_ar, name_en = EXCLUDED.name_en`,
        [facultyId, department.code, sanitizeText(department.nameAr, 200), sanitizeText(department.nameEn, 200)],
      );
    }

    for (const program of payload.programs) {
      await client.query(
        `INSERT INTO programs (faculty_id, code, name_ar, name_en, levels) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (faculty_id, code) DO UPDATE SET
           name_ar = EXCLUDED.name_ar, name_en = EXCLUDED.name_en, levels = EXCLUDED.levels`,
        [
          facultyId,
          program.code,
          sanitizeText(program.nameAr, 200),
          sanitizeText(program.nameEn, 200),
          program.levels,
        ],
      );
    }

    const courseIds = new Map<string, string>();
    for (const course of payload.courses) {
      const row = await client.query<{ id: string }>(
        `INSERT INTO courses
           (faculty_id, code, name_ar, name_en, credits, category, counts_in_gpa, level_hint, term_hint)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (faculty_id, code) WHERE deleted_at IS NULL DO UPDATE SET
           name_ar = EXCLUDED.name_ar, name_en = EXCLUDED.name_en, credits = EXCLUDED.credits,
           category = EXCLUDED.category, counts_in_gpa = EXCLUDED.counts_in_gpa,
           level_hint = EXCLUDED.level_hint, term_hint = EXCLUDED.term_hint, active = true
         RETURNING id`,
        [
          facultyId,
          course.code,
          sanitizeText(course.nameAr, 200),
          sanitizeText(course.nameEn, 200),
          course.credits,
          course.category,
          course.countsInGpa,
          course.levelHint,
          course.termHint,
        ],
      );
      courseIds.set(course.code, row.rows[0]!.id);
    }

    const ids = [...courseIds.values()];
    await client.query('DELETE FROM course_prerequisites WHERE course_id = ANY($1::uuid[])', [ids]);
    await client.query('DELETE FROM program_requirements WHERE course_id = ANY($1::uuid[])', [ids]);

    let prerequisiteCount = 0;
    for (const course of payload.courses) {
      const courseId = courseIds.get(course.code)!;
      for (const required of course.prerequisites?.allOf ?? []) {
        const requiredId = courseIds.get(required);
        if (!requiredId) continue;
        await client.query(
          `INSERT INTO course_prerequisites (course_id, type, required_course_id) VALUES ($1,'prerequisite',$2)
           ON CONFLICT DO NOTHING`,
          [courseId, requiredId],
        );
        prerequisiteCount += 1;
      }
      if (course.prerequisites?.minPassedCreditHours != null) {
        await client.query(
          `INSERT INTO course_prerequisites (course_id, type, min_passed_credit_hours) VALUES ($1,'hours_required',$2)`,
          [courseId, course.prerequisites.minPassedCreditHours],
        );
        prerequisiteCount += 1;
      }
    }

    let requirementCount = 0;
    const requirementKeys = new Set<string>();
    const addRequirement = async (program: string, code: string, role: string): Promise<void> => {
      const courseId = courseIds.get(code);
      if (!courseId) return;
      const key = `${program}|${courseId}|${role}`;
      if (requirementKeys.has(key)) return;
      requirementKeys.add(key);
      await client.query('INSERT INTO program_requirements (program, course_id, role) VALUES ($1,$2,$3)', [
        program,
        courseId,
        role,
      ]);
      requirementCount += 1;
    };

    for (const program of payload.programs) {
      for (const code of program.compulsory) await addRequirement(program.code, code, 'compulsory');
      for (const code of program.labs) await addRequirement(program.code, code, 'lab');
      for (const code of program.project) await addRequirement(program.code, code, 'project');
      if (program.fieldTraining) await addRequirement(program.code, program.fieldTraining, 'field_training');
      if (program.selectedTopic) await addRequirement(program.code, program.selectedTopic, 'selected_topic');
    }
    for (const course of payload.courses) {
      for (const [program, role] of Object.entries(course.roles ?? {})) {
        await addRequirement(program, course.code, role);
      }
    }

    for (const grade of payload.gradeScale) {
      await client.query(
        `INSERT INTO grade_scale (faculty_id, letter, min_pct, max_pct_exclusive, points, counts_in_gpa, passed)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (faculty_id, letter) DO UPDATE SET
           min_pct = EXCLUDED.min_pct, max_pct_exclusive = EXCLUDED.max_pct_exclusive,
           points = EXCLUDED.points, counts_in_gpa = EXCLUDED.counts_in_gpa, passed = EXCLUDED.passed`,
        [
          facultyId,
          grade.letter,
          grade.minPct,
          grade.maxPctExclusive ?? null,
          grade.points,
          grade.countsInGpa,
          grade.passed,
        ],
      );
    }

    await client.query(
      `UPDATE regulation_versions SET status = 'archived'
        WHERE faculty_id = $1 AND status = 'approved' AND id <> $2`,
      [facultyId, id],
    );
    await client.query(
      `UPDATE regulation_versions SET status = 'approved', approved_by = $2, approved_at = now(), errors = '[]'::jsonb
        WHERE id = $1`,
      [id, actorId],
    );

    await writeAudit({
      actorId,
      action: 'REGULATION_APPROVED',
      entityType: 'regulation_version',
      entityId: id,
      after: {
        facultyId,
        courses: payload.courses.length,
        prerequisites: prerequisiteCount,
        requirements: requirementCount,
      },
    });

    return {
      facultyId,
      counts: {
        departments: payload.departments.length,
        programs: payload.programs.length,
        courses: payload.courses.length,
        prerequisites: prerequisiteCount,
        requirements: requirementCount,
        grades: payload.gradeScale.length,
      },
    };
  });
}
