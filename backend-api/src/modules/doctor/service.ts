import { many, one, query, withTransaction } from '../../config/db';
import { AppError } from '../../utils/errors';
import { hashPassword } from '../../utils/password';
import { createNotification } from '../../services/notifications';

export interface DoctorRow {
  id: string;
  user_id: string;
  email: string;
  full_name: string;
  status: string;
  title: string | null;
  profile_picture_url: string | null;
  created_at: string;
  updated_at: string;
}

const DOCTOR_SELECT = `
  SELECT d.id, d.user_id, u.email, u.full_name, u.status, d.title,
         d.profile_picture_url, d.created_at, d.updated_at
    FROM doctors d JOIN users u ON u.id = d.user_id`;

export async function getDoctorByUserId(userId: string): Promise<DoctorRow> {
  const row = await one<DoctorRow>(`${DOCTOR_SELECT} WHERE d.user_id = $1`, [userId]);
  if (!row) throw AppError.notFound('Lecturer profile not found');
  return row;
}

export async function getDoctorById(id: string): Promise<DoctorRow> {
  const row = await one<DoctorRow>(`${DOCTOR_SELECT} WHERE d.id = $1`, [id]);
  if (!row) throw AppError.notFound('Lecturer not found');
  return row;
}

export async function listDoctorCourses(doctorId: string): Promise<Array<{ id: string; code: string; name_ar: string; name_en: string }>> {
  return many(
    `SELECT c.id, c.code, c.name_ar, c.name_en
       FROM doctor_courses dc JOIN courses c ON c.id = dc.course_id
      WHERE dc.doctor_id = $1 AND c.active ORDER BY c.code`,
    [doctorId],
  );
}

export async function isDoctorAssigned(doctorId: string, courseId: string): Promise<boolean> {
  const row = await one<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM doctor_courses dc JOIN courses c ON c.id = dc.course_id
        WHERE dc.doctor_id = $1 AND dc.course_id = $2 AND c.active
     ) AS exists`,
    [doctorId, courseId],
  );
  return row?.exists ?? false;
}

// ---------------------------------------------------------------- admin ----

export async function listDoctors(): Promise<DoctorRow[]> {
  const rows = await many<DoctorRow>(`${DOCTOR_SELECT} WHERE u.deleted_at IS NULL ORDER BY u.created_at DESC`, []);
  return rows;
}

export async function createDoctor(input: {
  email: string;
  fullName: string;
  password: string;
  title?: string;
  profilePictureUrl?: string;
  courseIds?: string[];
}): Promise<DoctorRow> {
  const passwordHash = await hashPassword(input.password);
  return withTransaction(async (client) => {
    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role, status, full_name, must_change_password)
       VALUES ($1, $2, 'doctor', 'active', $3, true) RETURNING id`,
      [input.email.trim().toLowerCase(), passwordHash, input.fullName],
    );
    const userId = userRes.rows[0]!.id;
    const doctorRes = await client.query<{ id: string }>(
      `INSERT INTO doctors (user_id, title, profile_picture_url) VALUES ($1, $2, $3) RETURNING id`,
      [userId, input.title ?? null, input.profilePictureUrl ?? null],
    );
    const doctorId = doctorRes.rows[0]!.id;

    for (const courseId of await verifyCourseIds(client, input.courseIds ?? [])) {
      await client.query(
        `INSERT INTO doctor_courses (doctor_id, course_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [doctorId, courseId],
      );
    }

    const admins = await client.query<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' AND status = 'active'`);
    const row = await client.query<DoctorRow>(
      `${DOCTOR_SELECT} WHERE d.id = $1`,
      [doctorId],
    );
    return { doctor: row.rows[0]!, userId, adminIds: admins.rows.map((a) => a.id) };
  }).then(async ({ doctor, userId, adminIds }) => {
    await createNotification(
      userId,
      'doctor_created',
      'تم إنشاء حسابك',
      'تم إنشاء حساب محاضر لك. سيصلك إسناد المواد بعد أن يُديرها المشرف.',
    );
    for (const adminId of adminIds) {
      await createNotification(adminId, 'doctor_created', 'تم إنشاء محاضر جديد', `تم إنشاء حساب المحاضر ${input.fullName}.`);
    }
    return doctor;
  });
}

export async function updateDoctor(
  id: string,
  patch: { fullName?: string; email?: string; title?: string | null; profilePictureUrl?: string | null; password?: string },
): Promise<DoctorRow> {
  return withTransaction(async (client) => {
    const current = await client.query<{ user_id: string }>('SELECT user_id FROM doctors WHERE id = $1', [id]);
    if (!current.rows[0]) throw AppError.notFound('Lecturer not found');
    const userId = current.rows[0]!.user_id;

    const userSets: string[] = [];
    const userParams: unknown[] = [];
    const push = (sql: string, value: unknown) => {
      userParams.push(value);
      userSets.push(`${sql} = $${userParams.length}`);
    };
    if (patch.fullName !== undefined) push('full_name', patch.fullName);
    if (patch.email !== undefined) push('email', patch.email.trim().toLowerCase());
    if (patch.password !== undefined) push('password_hash', await hashPassword(patch.password));
    if (userSets.length > 0) {
      userParams.push(userId);
      await client.query(`UPDATE users SET ${userSets.join(', ')}, updated_at = now() WHERE id = $${userParams.length}`, userParams);
    }

    const dSets: string[] = [];
    const dParams: unknown[] = [];
    if (patch.title !== undefined) {
      dParams.push(patch.title);
      dSets.push(`title = $${dParams.length}`);
    }
    if (patch.profilePictureUrl !== undefined) {
      dParams.push(patch.profilePictureUrl);
      dSets.push(`profile_picture_url = $${dParams.length}`);
    }
    if (dSets.length > 0) {
      dParams.push(id);
      await client.query(`UPDATE doctors SET ${dSets.join(', ')}, updated_at = now() WHERE id = $${dParams.length}`, dParams);
    }

    const row = await client.query<DoctorRow>(`${DOCTOR_SELECT} WHERE d.id = $1`, [id]);
    return row.rows[0]!;
  });
}

export async function setDoctorStatus(id: string, status: 'active' | 'inactive' | 'suspended'): Promise<DoctorRow> {
  const current = await getDoctorById(id);
  await query('UPDATE users SET status = $1, updated_at = now() WHERE id = $2', [status, current.user_id]);
  return getDoctorById(id);
}

export async function deleteDoctor(id: string): Promise<void> {
  // Hard-deleting a user would break the append-only audit_logs chain
  // (users.deleted_at + ON DELETE SET NULL is not permitted), so deletion is
  // a soft delete: the account is disabled, login is blocked, data is kept.
  const current = await one<{ user_id: string }>('SELECT user_id FROM doctors WHERE id = $1', [id]);
  if (!current) throw AppError.notFound('Lecturer not found');
  await query(`UPDATE users SET deleted_at = now(), status = 'inactive', updated_at = now() WHERE id = $1`, [current.user_id]);
}

export async function setDoctorCourses(id: string, courseIds: string[]): Promise<Array<{ id: string; code: string; name_ar: string; name_en: string }>> {
  const doctor = await getDoctorById(id);
  return withTransaction(async (client) => {
    const verified = await verifyCourseIds(client, courseIds);
    await client.query('DELETE FROM doctor_courses WHERE doctor_id = $1', [id]);
    for (const courseId of verified) {
      await client.query(
        `INSERT INTO doctor_courses (doctor_id, course_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, courseId],
      );
    }
    const rows = await client.query<{ id: string; code: string; name_ar: string; name_en: string }>(
      `SELECT c.id, c.code, c.name_ar, c.name_en
         FROM doctor_courses dc JOIN courses c ON c.id = dc.course_id
        WHERE dc.doctor_id = $1 AND c.active ORDER BY c.code`,
      [id],
    );
    return rows.rows;
  }).then(async (rows) => {
    await createNotification(
      doctor.user_id,
      'doctor_courses_updated',
      'تم تحديث موادك',
      `المواد المسندة إليك الآن: ${rows.map((r) => r.code).join('، ') || 'لا توجد مواد'}.`,
    );
    return rows;
  });
}

type QueryClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ id: string }> }> };

async function verifyCourseIds(client: QueryClient, courseIds: string[]): Promise<string[]> {
  const unique = [...new Set(courseIds.filter(Boolean))];
  if (unique.length === 0) return [];
  const result = await client.query(
    `SELECT id FROM courses WHERE id = ANY($1::uuid[]) AND active`,
    [unique],
  );
  if (result.rows.length !== unique.length) throw AppError.badRequest('UNKNOWN_COURSE', 'One or more courses do not exist');
  return result.rows.map((r) => r.id);
}

export interface CourseStudentRow {
  studentId: string;
  studentCode: string;
  fullName: string;
  program: string;
  level: number;
  enrollmentStatus: string;
  term: string;
}

/**
 * Students enrolled in one of the doctor's own courses for a term.
 * Privacy: only identity and enrollment fields are exposed (no CGPA, grades, email or phone).
 */
export async function listCourseStudents(doctorId: string, courseId: string, term: string) {
  if (!(await isDoctorAssigned(doctorId, courseId))) {
    throw AppError.forbidden('This course is not assigned to you');
  }
  const course = await one<{ id: string; code: string; name_ar: string; name_en: string }>(
    'SELECT id, code, name_ar, name_en FROM courses WHERE id = $1',
    [courseId],
  );
  const students = await many<{
    student_id: string; student_code: string; full_name: string; program: string; level: number; status: string; term: string;
  }>(
    `SELECT s.id AS student_id, s.student_code, u.full_name, s.program, s.level, e.status, e.term
       FROM enrollments e
       JOIN students s ON s.id = e.student_id
       JOIN users u ON u.id = s.user_id
      WHERE e.course_id = $1 AND e.term = $2 AND e.status <> 'withdrawn'
      ORDER BY s.student_code`,
    [courseId, term],
  );
  const terms = await many<{ term: string }>(
    'SELECT DISTINCT term FROM enrollments WHERE course_id = $1 ORDER BY term DESC',
    [courseId],
  );
  return {
    course,
    term,
    availableTerms: terms.map((t) => t.term),
    count: students.length,
    students: students.map(
      (r): CourseStudentRow => ({
        studentId: r.student_id,
        studentCode: r.student_code,
        fullName: r.full_name,
        program: r.program,
        level: r.level,
        enrollmentStatus: r.status,
        term: r.term,
      }),
    ),
  };
}
