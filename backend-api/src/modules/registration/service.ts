import { PoolClient } from 'pg';
import { many, one, query, withTransaction } from '../../config/db';
import { requireStudentById, requireStudentByUserId, StudentRow } from '../../services/studentContext';
import { defaultTerm, Term } from '../../services/term';
import { notify } from '../../services/escalations';
import { AppError } from '../../utils/errors';

/** ------------------------------------------------------------------ types */

export type RegistrationStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface CourseOption {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  credits: number;
  level_hint: number;
  term_hint: number;
  has_offering: boolean;
  already_passed: boolean;
  already_requested: boolean;
}

/** Lowest academic standing, surfaced to admin/advisor for a decision. */
export interface AcademicRisk {
  cgpa: number | null;
  passed_credits: number;
  /** Lowest recorded grade_points among completed, GPA-counting courses. */
  lowest_grade_points: number | null;
  lowest_grade_letter: string | null;
  lowest_course_code: string | null;
  /** Lowest recent SGPA, if any academic standing rows exist. */
  lowest_sgpa: number | null;
  warning_no: number;
  total_warnings: number;
  /** True when the lowest grade is weak (failed / < 1.0) or warnings exist. */
  needs_attention: boolean;
}

export interface RegistrationRequestRow {
  id: string;
  student_id: string;
  offering_id?: string | null;
  student_code: string;
  student_name: string;
  student_program: string;
  student_level: number;
  advisor_id: string | null;
  course_id: string;
  course_code: string;
  course_name_ar: string;
  course_name_en: string;
  credits: number;
  term: string;
  academic_year: string;
  season: string;
  status: RegistrationStatus;
  requested_at: Date | string;
  reviewed_at: Date | string | null;
  decision_note: string | null;
}

export type ReviewActor = { id: string; role: 'admin' | 'advisor' };

/** ----------------------------------------------------------------- helpers */

const COMPLETED = ['passed', 'failed', 'withdrawn', 'incomplete', 'continued', 'absent'];

async function findOffering(
  client: PoolClient | null,
  courseId: string,
  term: Term,
): Promise<{ id: string } | null> {
  const run = async (sql: string, params: unknown[]) => {
    if (client) return (await client.query<{ id: string }>(sql, params)).rows[0] ?? null;
    return one<{ id: string }>(sql, params);
  };
  return run(
    `SELECT id FROM course_offerings
      WHERE course_id = $1 AND academic_year = $2 AND season = $3 AND status = 'open'
      LIMIT 1`,
    [courseId, term.academicYear, term.season],
  );
}

/** Compute the student's lowest-grade / standing snapshot. */
export async function academicRisk(studentId: string): Promise<AcademicRisk> {
  const student = await one<{ current_cgpa: string | number; passed_credits: number }>(
    'SELECT current_cgpa, passed_credits FROM students WHERE id = $1',
    [studentId],
  );

  const lowest = await one<{
    grade_points: string | number | null;
    grade_letter: string | null;
    code: string | null;
  }>(
    `SELECT e.grade_points, e.grade_letter, c.code
       FROM enrollments e JOIN courses c ON c.id = e.course_id
      WHERE e.student_id = $1
        AND e.counts_in_gpa AND e.grade_points IS NOT NULL
        AND e.status = ANY($2::text[])
      ORDER BY e.grade_points ASC, e.academic_year ASC, c.code ASC
      LIMIT 1`,
    [studentId, COMPLETED],
  );

  const standing = await one<{
    sgpa: string | number;
    warning_no: number;
    total_warnings: number;
  }>(
    `SELECT sgpa, warning_no, total_warnings FROM academic_standing
      WHERE student_id = $1 ORDER BY created_at DESC`,
    [studentId],
  );

  const lowestSgpa = await one<{ min_sgpa: string | number | null }>(
    `SELECT min(sgpa) AS min_sgpa FROM academic_standing WHERE student_id = $1`,
    [studentId],
  );

  const lowestPoints = lowest?.grade_points == null ? null : Number(lowest.grade_points);
  const lowestSgpaVal = lowestSgpa?.min_sgpa == null ? null : Number(lowestSgpa.min_sgpa);
  const cgpa = student?.current_cgpa == null ? null : Number(student.current_cgpa);
  const warnings = standing?.total_warnings ?? 0;
  const warningNo = standing?.warning_no ?? 0;

  const needsAttention =
    warnings > 0 ||
    warningNo > 0 ||
    (lowestPoints !== null && lowestPoints < 1) ||
    (lowestSgpaVal !== null && lowestSgpaVal < 1.0);

  return {
    cgpa,
    passed_credits: student?.passed_credits ?? 0,
    lowest_grade_points: lowestPoints,
    lowest_grade_letter: lowest?.grade_letter ?? null,
    lowest_course_code: lowest?.code ?? null,
    lowest_sgpa: lowestSgpaVal,
    warning_no: warningNo,
    total_warnings: warnings,
    needs_attention: needsAttention,
  };
}

async function notifyAdminsAndAdvisor(
  client: PoolClient,
  student: StudentRow,
  type: string,
  title: string,
  body: string,
): Promise<void> {
  const admins = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND deleted_at IS NULL`,
  );
  const recipients = new Set<string>(admins.rows.map((r) => r.id));
  if (student.advisor_id) {
    const advisor = await client.query<{ id: string }>(
      `SELECT user_id AS id FROM advisors WHERE id = $1`,
      [student.advisor_id],
    );
    if (advisor.rows[0]?.id) recipients.add(advisor.rows[0].id);
  }
  for (const userId of recipients) {
    await notify(userId, type, title, body, client);
  }
}

/** --------------------------------------------------------------- student */

/**
 * Only courses the assigned advisor explicitly opened for registration for
 * THIS student + term are shown. Nothing from the full multi-year catalogue.
 */
export async function listAvailableCourses(studentUserId: string, term: Term): Promise<CourseOption[]> {
  const student = await requireStudentByUserId(studentUserId);
  if (!student.advisor_id) return [];
  return many<CourseOption>(
    `SELECT c.id, c.code, c.name_ar, c.name_en, c.credits, c.level_hint, c.term_hint,
            EXISTS (
              SELECT 1 FROM course_offerings o
               WHERE o.course_id = c.id AND o.academic_year = $2 AND o.season = $3 AND o.status = 'open'
            ) AS has_offering,
            EXISTS (
              SELECT 1 FROM enrollments e
               WHERE e.student_id = $1 AND e.course_id = c.id AND e.status = 'passed'
            ) AS already_passed,
            EXISTS (
              SELECT 1 FROM registration_requests r
               WHERE r.student_id = $1 AND r.course_id = c.id AND r.term = $4 AND r.status = 'pending'
            ) AS already_requested
       FROM courses c
       JOIN registration_offerings ro
         ON ro.course_id = c.id AND ro.student_id = $1 AND ro.term = $4 AND ro.advisor_id = $5
      WHERE c.active AND c.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM enrollments e
           WHERE e.student_id = $1 AND e.course_id = c.id AND e.status = 'in_progress' AND e.term = $4
        )
      ORDER BY c.code`,
    [student.id, term.academicYear, term.season, term.term, student.advisor_id],
  );
}

export async function submitRegistrationRequests(
  studentUserId: string,
  input: { term?: string; courseIds?: string[]; all?: boolean },
): Promise<{ created: number; requests: RegistrationRequestRow[] }> {
  const student = await requireStudentByUserId(studentUserId);
  const term = resolveTerm(input.term);

  // Validate ids up front.
  const requestedIds = (input.courseIds ?? []).filter(Boolean);
  const idPattern = /^[0-9a-fA-F-]{36}$/;
  for (const id of requestedIds) {
    if (!idPattern.test(id)) throw AppError.badRequest('INVALID_COURSE', 'Invalid course id');
  }

  const created = await withTransaction(async (client) => {
    let courseIds = [...new Set(requestedIds)];

    if (input.all) {
      const available = await listAvailableCourses(studentUserId, term);
      const pickable = available.filter((c) => !c.already_passed && !c.already_requested);
      courseIds = [...new Set([...courseIds, ...pickable.map((c) => c.id)])];
    }

    if (courseIds.length === 0) {
      throw AppError.badRequest('NO_COURSES', 'No courses to request');
    }

    // verify courses exist + active + not already passed
    const courses = await client.query<{ id: string }>(
      `SELECT id FROM courses WHERE id = ANY($1::uuid[]) AND active AND deleted_at IS NULL`,
      [courseIds],
    );
    const activeIds = courses.rows.map((c) => c.id);
    // only courses the assigned advisor opened for THIS student + term may be requested
    const curated = await client.query<{ course_id: string }>(
      `SELECT course_id::text FROM registration_offerings
        WHERE student_id = $1 AND term = $2 AND course_id = ANY($3::uuid[])
          AND advisor_id = (SELECT advisor_id FROM students WHERE id = $1)`,
      [student.id, term.term, activeIds],
    );
    const curatedSet = new Set(curated.rows.map((c) => c.course_id));
    const validIds = activeIds.filter((id) => curatedSet.has(id));
    if (validIds.length === 0) {
      throw AppError.badRequest('NOT_OFFERED', 'Course is not opened for registration by your advisor');
    }

    const inserted: RegistrationRequestRow[] = [];
    for (const courseId of validIds) {
      // skip already-passed / already in-progress / already pending instead of failing the batch
      const blocked = await client.query(
        `SELECT 1 FROM enrollments e
          WHERE e.student_id = $1 AND e.course_id = $2
            AND (e.status = 'passed' OR (e.status = 'in_progress' AND e.term = $3)) LIMIT 1`,
        [student.id, courseId, term.term],
      );
      if (blocked.rows[0]) continue;
      const dup = await client.query(
        `SELECT 1 FROM registration_requests
          WHERE student_id = $1 AND course_id = $2 AND term = $3 AND status = 'pending' LIMIT 1`,
        [student.id, courseId, term.term],
      );
      if (dup.rows[0]) continue;

      const offering = await findOffering(client, courseId, term);
      const res = await client.query<RegistrationRequestRow>(
        `INSERT INTO registration_requests
           (student_id, course_id, offering_id, term, academic_year, season, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending')
         RETURNING id, student_id, course_id, offering_id::text, term, academic_year, season, status,
                   requested_at, reviewed_at, decision_note,
                   ''::text AS student_code, ''::text AS student_name, ''::text AS student_program,
                   0 AS student_level, NULL::text AS advisor_id, ''::text AS course_code,
                   ''::text AS course_name_ar, ''::text AS course_name_en, 0 AS credits`,
        [student.id, courseId, offering?.id ?? null, term.term, term.academicYear, term.season],
      );
      inserted.push(res.rows[0]!);
    }

    // Notify admin + assigned advisor once per request batch, with risk snapshot.
    if (inserted.length > 0) {
      const risk = await academicRisk(student.id);
      const riskText = riskSummaryAr(risk);
      const count = inserted.length;
      await notifyAdminsAndAdvisor(
        client,
        student,
        'registration_request',
        `طلب تسجيل جديد: ${student.full_name}`,
        `${student.full_name} (${student.student_code}) قدّم طلب تسجيل لـ ${count} مقرر في ${term.term}. ${riskText}`,
      );
    }

    return inserted;
  });

  return { created: created.length, requests: created };
}

function riskSummaryAr(risk: AcademicRisk): string {
  const parts: string[] = [`المعدل التراكمي ${risk.cgpa ?? '—'}`];
  if (risk.lowest_grade_points !== null) {
    parts.push(`أقل تقدير ${risk.lowest_grade_points.toFixed(2)} (${risk.lowest_grade_letter ?? '—'})${risk.lowest_course_code ? ` في ${risk.lowest_course_code}` : ''}`);
  }
  if (risk.total_warnings > 0) parts.push(`${risk.total_warnings} إنذار`);
  if (risk.needs_attention) parts.push('⚠️ يحتاج متابعة');
  return parts.join(' · ');
}

export async function listMyRequests(studentUserId: string, term?: string): Promise<RegistrationRequestRow[]> {
  const student = await requireStudentByUserId(studentUserId);
  const params: unknown[] = [student.id];
  let clause = '';
  if (term) {
    params.push(term);
    clause = `AND r.term = $${params.length}`;
  }
  return many<RegistrationRequestRow>(
    `${REQUEST_SELECT} WHERE r.student_id = $1 ${clause} ORDER BY r.requested_at DESC`,
    params,
  );
}

export async function cancelRequest(studentUserId: string, requestId: string): Promise<void> {
  const student = await requireStudentByUserId(studentUserId);
  const res = await query(
    `UPDATE registration_requests SET status = 'cancelled', updated_at = now()
      WHERE id = $1 AND student_id = $2 AND status = 'pending'`,
    [requestId, student.id],
  );
  if (res.rowCount === 0) throw AppError.notFound('Request not found or not pending');
}

/** -------------------------------------------------------------- reviewer */

const REQUEST_SELECT = `
  SELECT r.id, r.student_id, s.student_code, u.full_name AS student_name, s.program AS student_program,
         s.level AS student_level, s.advisor_id::text AS advisor_id,
         r.course_id::text AS course_id, c.code AS course_code, c.name_ar AS course_name_ar,
         c.name_en AS course_name_en, c.credits, r.term, r.academic_year, r.season, r.status,
         r.requested_at, r.reviewed_at, r.decision_note
    FROM registration_requests r
    JOIN students s ON s.id = r.student_id
    JOIN users u ON u.id = s.user_id
    JOIN courses c ON c.id = r.course_id
`;

export interface PendingRequest extends RegistrationRequestRow {
  risk: AcademicRisk;
}

export async function listPendingForReview(actor: ReviewActor): Promise<PendingRequest[]> {
  const params: unknown[] = [];
  let clause = `WHERE r.status = 'pending'`;
  if (actor.role === 'advisor') {
    const advisor = await one<{ id: string }>('SELECT id FROM advisors WHERE user_id = $1', [actor.id]);
    if (!advisor) throw AppError.forbidden('No advisor profile is linked to this account');
    params.push(advisor.id);
    clause += ` AND s.advisor_id = $${params.length}`;
  }
  const rows = await many<RegistrationRequestRow>(
    `${REQUEST_SELECT} ${clause} ORDER BY r.requested_at ASC`,
    params,
  );

  // attach risk snapshot per student
  const riskCache = new Map<string, AcademicRisk>();
  const out: PendingRequest[] = [];
  for (const row of rows) {
    let risk = riskCache.get(row.student_id);
    if (!risk) {
      risk = await academicRisk(row.student_id);
      riskCache.set(row.student_id, risk);
    }
    out.push({ ...row, risk });
  }
  return out;
}

async function assertReviewScope(client: PoolClient, actor: ReviewActor, studentId: string): Promise<void> {
  if (actor.role === 'admin') return;
  const advisor = await client.query<{ id: string }>('SELECT id FROM advisors WHERE user_id = $1', [actor.id]);
  const advisorId = advisor.rows[0]?.id;
  if (!advisorId) throw AppError.forbidden('No advisor profile is linked to this account');
  const student = await client.query<{ advisor_id: string | null }>(
    'SELECT advisor_id FROM students WHERE id = $1',
    [studentId],
  );
  if (student.rows[0]?.advisor_id !== advisorId) throw AppError.forbidden('Student is not assigned to you');
}

export async function reviewRequest(
  actor: ReviewActor,
  requestId: string,
  decision: 'approved' | 'rejected',
  note?: string,
): Promise<RegistrationRequestRow> {
  if (!/^[0-9a-fA-F-]{36}$/.test(requestId)) throw AppError.badRequest('INVALID_ID', 'Invalid request id');

  return withTransaction(async (client) => {
    const cur = await client.query<RegistrationRequestRow & { student_user_id: string }>(
      `SELECT r.*, s.user_id AS student_user_id
         FROM registration_requests r JOIN students s ON s.id = r.student_id
        WHERE r.id = $1 FOR UPDATE`,
      [requestId],
    );
    const req = cur.rows[0];
    if (!req) throw AppError.notFound('Request not found');
    if (req.status !== 'pending') throw AppError.conflict('NOT_PENDING', 'Request already reviewed');

    await assertReviewScope(client, actor, req.student_id);

    if (decision === 'approved') {
      // don't duplicate an active enrollment
      const existing = await client.query(
        `SELECT 1 FROM enrollments
          WHERE student_id = $1 AND course_id = $2 AND status = 'in_progress' AND term = $3 LIMIT 1`,
        [req.student_id, req.course_id, req.term],
      );
      if (existing.rows[0]) {
        throw AppError.conflict('ALREADY_ENROLLED', 'Student already enrolled in this course');
      }
      const attempt = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM enrollments WHERE student_id = $1 AND course_id = $2 AND term = $3`,
        [req.student_id, req.course_id, req.term],
      );
      const attemptNo = Number(attempt.rows[0]?.n ?? 0) + 1;
      await client.query(
        `INSERT INTO enrollments
           (student_id, course_id, offering_id, term, academic_year, season, status, attempt_no)
         VALUES ($1, $2, $3, $4, $5, $6, 'in_progress', $7)`,
        [req.student_id, req.course_id, req.offering_id ?? null, req.term, req.academic_year, req.season, attemptNo],
      );
    }

    const updated = await client.query<RegistrationRequestRow>(
      `UPDATE registration_requests
          SET status = $2, reviewed_by = $3, reviewed_at = now(), decision_note = $4, updated_at = now()
        WHERE id = $1
      RETURNING id, student_id::text AS student_id, course_id::text AS course_id, term, academic_year, season,
                status, requested_at, reviewed_at, decision_note,
                ''::text AS student_code, ''::text AS student_name, ''::text AS student_program, 0 AS student_level,
                NULL::text AS advisor_id, ''::text AS course_code, ''::text AS course_name_ar, ''::text AS course_name_en, 0 AS credits`,
      [requestId, decision, actor.id, note ?? null],
    );

    const isApproved = decision === 'approved';
    await notify(
      req.student_user_id,
      isApproved ? 'registration_approved' : 'registration_rejected',
      isApproved ? 'تمت الموافقة على تسجيلك' : 'تم رفض طلب التسجيل',
      `طلبك لتسجيل المقرر ${req.term} ${isApproved ? 'تمت الموافقة عليه' : 'تم رفضه'}${note ? ` — ${note}` : ''}.`,
      client,
    );

    return updated.rows[0]!;
  });
}

/** expose requireStudentById for callers/tests */
export async function getStudent(studentId: string): Promise<StudentRow> {
  return requireStudentById(studentId);
}

export function resolveTerm(value?: string): Term {
  if (!value) return defaultTerm();
  // accept 2026-2027-fall style; fall back to default on parse error
  const m = /^(\d{4})-(\d{4})-(fall|spring|summer)$/.exec(value);
  if (!m) return defaultTerm();
  const [, start, end, season] = m;
  if (Number(end) !== Number(start) + 1) return defaultTerm();
  return {
    season: season as Term['season'],
    academicYear: `${start}-${end}`,
    term: `${start}-${end}-${season}`,
    week: 1,
    isFirstSemester: season === 'fall',
  };
}

/* ------------------------------------------------------------- offerings */

export interface RegistrationOfferingRow {
  id: string;
  advisor_id: string;
  student_id: string;
  student_code: string;
  student_name: string;
  course_id: string;
  course_code: string;
  course_name_ar: string;
  course_name_en: string;
  credits: number;
  term: string;
  created_at: Date | string;
}

export interface CatalogCourse {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  credits: number;
  level_hint: number;
}

async function requireAdvisor(actorUserId: string): Promise<{ id: string }> {
  const advisor = await one<{ id: string }>('SELECT id FROM advisors WHERE user_id = $1', [actorUserId]);
  if (!advisor) throw AppError.forbidden('No advisor profile is linked to this account');
  return advisor;
}

export async function listAllCourses(): Promise<CatalogCourse[]> {
  return many<CatalogCourse>(
    `SELECT id, code, name_ar, name_en, credits, level_hint
       FROM courses WHERE active AND deleted_at IS NULL ORDER BY code`,
  );
}

export async function listAdvisorOfferings(
  actorUserId: string,
  term: string,
  studentId?: string,
): Promise<RegistrationOfferingRow[]> {
  const advisor = await requireAdvisor(actorUserId);
  const params: unknown[] = [advisor.id, term];
  let clause = '';
  if (studentId) {
    params.push(studentId);
    clause = `AND ro.student_id = $${params.length}`;
  }
  return many<RegistrationOfferingRow>(
    `SELECT ro.id, ro.advisor_id::text AS advisor_id, ro.student_id::text AS student_id,
            s.student_code, u.full_name AS student_name,
            ro.course_id::text AS course_id, c.code AS course_code, c.name_ar AS course_name_ar,
            c.name_en AS course_name_en, c.credits, ro.term, ro.created_at
       FROM registration_offerings ro
       JOIN students s ON s.id = ro.student_id
       JOIN users u ON u.id = s.user_id
       JOIN courses c ON c.id = ro.course_id
      WHERE ro.advisor_id = $1 AND ro.term = $2 ${clause}
      ORDER BY c.code, s.student_code`,
    params,
  );
}

export async function addOffering(
  actorUserId: string,
  input: { studentId: string; courseId: string; term: string },
): Promise<void> {
  const advisor = await requireAdvisor(actorUserId);
  const student = await requireStudentById(input.studentId);
  if (student.advisor_id !== advisor.id) throw AppError.forbidden('Student is not assigned to you');
  const course = await one<{ id: string }>(
    `SELECT id FROM courses WHERE id = $1 AND active AND deleted_at IS NULL`,
    [input.courseId],
  );
  if (!course) throw AppError.badRequest('INVALID_COURSE', 'Unknown course');
  await query(
    `INSERT INTO registration_offerings (advisor_id, student_id, course_id, term)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (student_id, course_id, term) DO NOTHING`,
    [advisor.id, input.studentId, input.courseId, input.term],
  );
}

export async function removeOffering(actorUserId: string, offeringId: string): Promise<void> {
  const advisor = await requireAdvisor(actorUserId);
  const res = await query(
    `DELETE FROM registration_offerings WHERE id = $1 AND advisor_id = $2`,
    [offeringId, advisor.id],
  );
  if (res.rowCount === 0) throw AppError.notFound('Offering not found');
}
