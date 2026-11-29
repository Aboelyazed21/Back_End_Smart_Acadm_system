import type { PoolClient } from 'pg';
import { many, one, query, withTransaction } from '../../config/db';
import { AppError } from '../../utils/errors';
import { createNotification } from '../../services/notifications';
import { notify } from '../../services/escalations';
import { getDoctorByUserId, isDoctorAssigned, type DoctorRow } from '../doctor/service';

export type QuestionType = 'mcq' | 'true_false' | 'short_answer';

export interface QuestionInput {
  type: QuestionType;
  body: string;
  marks: number;
  explanation?: string;
  // MCQ:
  options?: Array<{ body: string; isCorrect: boolean }>;
  // True/False:
  correctAnswer?: boolean;
  // Short answer: accepted keywords / model-answer variants; auto-graded by keyword matching.
  acceptedAnswers?: string[];
  keywordMode?: 'any' | 'all';
}

export interface QuizInput {
  courseId: string;
  title: string;
  description?: string;
  totalMarks?: number;
  durationMinutes: number;
  startsAt: string;
  endsAt: string;
  attemptsAllowed: number;
  passingScore: number;
  randomizeQuestions?: boolean;
  resultVisibility?: 'immediate' | 'after_end' | 'hidden';
  questions?: QuestionInput[];
}

// ---------------------------------------------------------------- helpers ----

async function getDoctorForUser(userId: string): Promise<DoctorRow> {
  return getDoctorByUserId(userId);
}

async function getStudentIdForUser(userId: string): Promise<string> {
  const row = await one<{ id: string }>('SELECT id FROM students WHERE user_id = $1', [userId]);
  if (!row) throw AppError.notFound('Student profile not found');
  return row.id;
}

async function assertEnrolled(studentId: string, courseId: string): Promise<void> {
  const row = await one<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM enrollments
        WHERE student_id = $1 AND course_id = $2 AND status <> 'withdrawn'
     ) AS exists`,
    [studentId, courseId],
  );
  if (!row?.exists) throw AppError.forbidden('You are not enrolled in this subject');
}

async function assertDoctorCourse(doctorId: string, courseId: string): Promise<void> {
  if (!(await isDoctorAssigned(doctorId, courseId))) {
    throw AppError.forbidden('You are not authorized to manage this subject');
  }
}

function validateQuestion(q: QuestionInput): void {
  if (q.type === 'mcq') {
    const options = q.options ?? [];
    if (options.length < 2) throw AppError.badRequest('QUESTION_OPTIONS', 'MCQ questions need at least two options');
    const correct = options.filter((o) => o.isCorrect).length;
    if (correct !== 1) throw AppError.badRequest('QUESTION_CORRECT', 'Exactly one correct answer must be defined');
  } else if (q.type === 'true_false') {
    if (typeof q.correctAnswer !== 'boolean') throw AppError.badRequest('QUESTION_CORRECT', 'correctAnswer (boolean) is required');
  } else if (q.type === 'short_answer') {
    const accepted = (q.acceptedAnswers ?? []).map((s) => s.trim()).filter(Boolean);
    if (accepted.length === 0) throw AppError.badRequest('QUESTION_KEYWORDS', 'Short-answer questions need at least one accepted keyword / model answer');
    if (q.keywordMode && q.keywordMode !== 'any' && q.keywordMode !== 'all') throw AppError.badRequest('KEYWORD_MODE', 'keywordMode must be any or all');
  }
}

// ------------------------------------------------------------- quiz CRUD ----

export async function listDoctorQuizzes(userId: string) {
  const doctor = await getDoctorForUser(userId);
  return many(
    `SELECT q.*, c.code AS course_code, c.name_ar AS course_name_ar, c.name_en AS course_name_en,
            (SELECT count(*)::int FROM quiz_questions WHERE quiz_id = q.id) AS question_count,
            (SELECT count(*)::int FROM quiz_attempts WHERE quiz_id = q.id AND status = 'submitted') AS submitted_count
       FROM quizzes q JOIN courses c ON c.id = q.course_id
      WHERE q.created_by_doctor_id = $1
      ORDER BY q.created_at DESC`,
    [doctor.id],
  );
}

export async function getDoctorQuiz(userId: string, quizId: string) {
  const doctor = await getDoctorForUser(userId);
  const quiz = await one<{ created_by_doctor_id: string }>('SELECT created_by_doctor_id FROM quizzes WHERE id = $1', [quizId]);
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.created_by_doctor_id !== doctor.id) throw AppError.forbidden();
  return loadDoctorQuiz(quizId);
}

async function loadDoctorQuiz(quizId: string) {
  const quiz = await one<Record<string, unknown>>('SELECT * FROM quizzes WHERE id = $1', [quizId]);
  if (!quiz) throw AppError.notFound('Quiz not found');
  const questions = await many(
    `SELECT id, question_type, body, marks, explanation, order_index, accepted_answers, keyword_mode FROM quiz_questions WHERE quiz_id = $1 ORDER BY order_index`,
    [quizId],
  );
  const withOptions = await Promise.all(
    questions.map(async (q) => ({
      ...q,
      options: await many(
        `SELECT id, body, is_correct, order_index FROM quiz_options WHERE question_id = $1 ORDER BY order_index`,
        [(q as { id: string }).id],
      ),
    })),
  );
  return { ...quiz, questions: withOptions };
}

export async function createQuiz(userId: string, input: QuizInput) {
  const doctor = await getDoctorForUser(userId);
  await assertDoctorCourse(doctor.id, input.courseId);
  const startsAt = new Date(input.startsAt);
  const endsAt = new Date(input.endsAt);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) throw AppError.badRequest('VALIDATION', 'Invalid dates');
  if (endsAt.getTime() <= startsAt.getTime()) throw AppError.badRequest('VALIDATION', 'endsAt must be after startsAt');

  const questions = input.questions ?? [];
  questions.forEach(validateQuestion);
  const totalMarks = questions.length > 0
    ? questions.reduce((sum, q) => sum + q.marks, 0)
    : (input.totalMarks ?? 0);

  let quizId = '';
  await withTransaction(async (client) => {
    const quiz = await client.query<{ id: string }>(
      `INSERT INTO quizzes
        (course_id, created_by_doctor_id, title, description, total_marks, duration_minutes,
         starts_at, ends_at, attempts_allowed, passing_score, status, randomize_questions, result_visibility)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11,$12) RETURNING id`,
      [
        input.courseId, doctor.id, input.title.trim(), input.description ?? null, totalMarks, input.durationMinutes,
        startsAt.toISOString(), endsAt.toISOString(), input.attemptsAllowed, input.passingScore,
        input.randomizeQuestions ?? false, input.resultVisibility ?? 'immediate',
      ],
    );
    quizId = quiz.rows[0]!.id;
    await insertQuestions(client, quizId, questions);
  });
  return loadDoctorQuiz(quizId);
}

export async function updateQuiz(userId: string, quizId: string, patch: Partial<QuizInput>) {
  const doctor = await getDoctorForUser(userId);
  const quiz = await one<{ created_by_doctor_id: string; course_id: string }>(
    'SELECT created_by_doctor_id, course_id FROM quizzes WHERE id = $1',
    [quizId],
  );
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.created_by_doctor_id !== doctor.id) throw AppError.forbidden();

  const courseId = patch.courseId ?? quiz.course_id;
  await assertDoctorCourse(doctor.id, courseId);

  await withTransaction(async (client) => {
    const startsAt = patch.startsAt ? new Date(patch.startsAt) : null;
    const endsAt = patch.endsAt ? new Date(patch.endsAt) : null;
    if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw AppError.badRequest('VALIDATION', 'endsAt must be after startsAt');
    }

    await client.query(
      `UPDATE quizzes SET
         course_id = COALESCE($1, course_id),
         title = COALESCE($2, title),
         description = COALESCE($3, description),
         duration_minutes = COALESCE($4, duration_minutes),
         starts_at = COALESCE($5, starts_at),
         ends_at = COALESCE($6, ends_at),
         attempts_allowed = COALESCE($7, attempts_allowed),
         passing_score = COALESCE($8, passing_score),
         randomize_questions = COALESCE($9, randomize_questions),
         result_visibility = COALESCE($10, result_visibility),
         total_marks = COALESCE($11, total_marks),
         updated_at = now()
       WHERE id = $12`,
      [
        patch.courseId ?? null, patch.title ?? null, patch.description ?? null, patch.durationMinutes ?? null,
        startsAt ? startsAt.toISOString() : null, endsAt ? endsAt.toISOString() : null,
        patch.attemptsAllowed ?? null, patch.passingScore ?? null, patch.randomizeQuestions ?? null,
        patch.resultVisibility ?? null, patch.totalMarks ?? null, quizId,
      ],
    );

    if (patch.questions !== undefined) {
      patch.questions.forEach(validateQuestion);
      await client.query('DELETE FROM quiz_questions WHERE quiz_id = $1', [quizId]);
      await insertQuestions(client, quizId, patch.questions);
      const total = patch.questions.reduce((sum, q) => sum + q.marks, 0);
      await client.query('UPDATE quizzes SET total_marks = $1, updated_at = now() WHERE id = $2', [total, quizId]);
    }
  });
  return loadDoctorQuiz(quizId);
}

async function insertQuestions(
  client: PoolClient,
  quizId: string,
  questions: QuestionInput[],
): Promise<void> {
  let index = 0;
  for (const q of questions) {
    const acceptedAnswers =
      q.type === 'short_answer' ? (q.acceptedAnswers ?? []).map((s) => s.trim()).filter(Boolean) : [];
    const keywordMode = q.keywordMode === 'all' ? 'all' : 'any';
    const created = await client.query<{ id: string }>(
      `INSERT INTO quiz_questions (quiz_id, question_type, body, marks, explanation, order_index, accepted_answers, keyword_mode)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING id`,
      [quizId, q.type, q.body.trim(), q.marks, q.explanation ?? null, index++, JSON.stringify(acceptedAnswers), keywordMode],
    );
    const questionId = created.rows[0]!.id;

    if (q.type === 'mcq') {
      let optionIndex = 0;
      for (const option of q.options ?? []) {
        await client.query(
          `INSERT INTO quiz_options (question_id, body, is_correct, order_index) VALUES ($1,$2,$3,$4)`,
          [questionId, option.body.trim(), option.isCorrect, optionIndex++],
        );
      }
    } else if (q.type === 'true_false') {
      await client.query(`INSERT INTO quiz_options (question_id, body, is_correct, order_index) VALUES ($1,'True',$2,0)`, [questionId, q.correctAnswer === true]);
      await client.query(`INSERT INTO quiz_options (question_id, body, is_correct, order_index) VALUES ($1,'False',$2,1)`, [questionId, q.correctAnswer === false]);
    }
    // short_answer: no options; graded by keyword matching against accepted_answers.
  }
}

export async function deleteQuiz(userId: string, quizId: string): Promise<void> {
  const doctor = await getDoctorForUser(userId);
  const result = await query('DELETE FROM quizzes WHERE id = $1 AND created_by_doctor_id = $2 RETURNING id', [quizId, doctor.id]);
  if ((result.rowCount ?? 0) === 0) throw AppError.notFound('Quiz not found');
}

// --------------------------------------------------------- publish/unpublish

async function setQuizStatus(userId: string, quizId: string, status: 'draft' | 'published' | 'closed') {
  const doctor = await getDoctorForUser(userId);
  const quiz = await one<{ created_by_doctor_id: string; course_id: string }>(
    'SELECT created_by_doctor_id, course_id FROM quizzes WHERE id = $1',
    [quizId],
  );
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.created_by_doctor_id !== doctor.id) throw AppError.forbidden();

  if (status === 'published') {
    const checks = await one<{ questions: string; missing_correct: string; total_marks: string }>(
      `SELECT
         (SELECT count(*)::text FROM quiz_questions WHERE quiz_id = $1) AS questions,
         (SELECT count(*)::text FROM quiz_questions q
            WHERE q.quiz_id = $1
              AND q.question_type <> 'short_answer'
              AND (SELECT count(*) FROM quiz_options o WHERE o.question_id = q.id AND o.is_correct) <> 1) AS missing_correct,
         (SELECT total_marks::text FROM quizzes WHERE id = $1) AS total_marks`,
      [quizId],
    );
    if (Number(checks?.questions ?? 0) === 0) throw AppError.unprocessable('NO_QUESTIONS', 'Add at least one question before publishing');
    if (Number(checks?.missing_correct ?? 0) > 0) throw AppError.unprocessable('NO_CORRECT_ANSWER', 'Every question must have exactly one correct answer before publishing');
  }

  await query('UPDATE quizzes SET status = $1, updated_at = now() WHERE id = $2', [status, quizId]);

  let notifications: Array<{ userId: string; type: string; title: string; body: string }> = [];
  if (status === 'published') {
    const students = await many<{ user_id: string }>(
      `SELECT DISTINCT s.user_id FROM enrollments e JOIN students s ON s.id = e.student_id
        WHERE e.course_id = $1 AND e.status <> 'withdrawn'`,
      [quiz.course_id],
    );
    notifications = students.map((s) => ({
      userId: s.user_id, type: 'quiz_published', title: 'كويز جديد منشور', body: 'تم نشر كويز جديد لمادتك. راجع قسم الكويزات.',
    }));
  }

  for (const n of notifications) await createNotification(n.userId, n.type, n.title, n.body);
  return getDoctorQuiz(userId, quizId);
}

export async function publishQuiz(userId: string, quizId: string) {
  return setQuizStatus(userId, quizId, 'published');
}
export async function unpublishQuiz(userId: string, quizId: string) {
  return setQuizStatus(userId, quizId, 'draft');
}

// ------------------------------------------------------ student visibility --

export async function listStudentQuizzes(userId: string) {
  const studentId = await getStudentIdForUser(userId);
  const now = new Date().toISOString();
  return many(
    `SELECT q.id, q.course_id, q.title, q.description, q.total_marks, q.duration_minutes, q.starts_at, q.ends_at,
            q.attempts_allowed, q.passing_score, q.status, q.randomize_questions, q.result_visibility,
            c.code AS course_code, c.name_ar AS course_name_ar, c.name_en AS course_name_en,
            (SELECT count(*)::int FROM quiz_questions WHERE quiz_id = q.id) AS question_count,
            (SELECT count(*)::int FROM quiz_attempts WHERE quiz_id = q.id AND student_id = $1 AND status IN ('submitted','expired')) AS attempts_used,
            (SELECT count(*)::int FROM quiz_attempts WHERE quiz_id = q.id AND student_id = $1 AND status = 'in_progress') AS in_progress,
            (SELECT count(*)::int FROM quiz_attempts WHERE quiz_id = q.id AND student_id = $1 AND status = 'submitted') AS my_submitted,
            (SELECT round(max(score) FILTER (WHERE status = 'submitted')::numeric, 2)::text FROM quiz_attempts WHERE quiz_id = q.id AND student_id = $1) AS my_best_score,
            (SELECT round(max(percentage) FILTER (WHERE status = 'submitted')::numeric, 2)::text FROM quiz_attempts WHERE quiz_id = q.id AND student_id = $1) AS my_best_percentage,
            (SELECT bool_or(passed) FILTER (WHERE status = 'submitted') FROM quiz_attempts WHERE quiz_id = q.id AND student_id = $1) AS my_passed
       FROM quizzes q JOIN courses c ON c.id = q.course_id
      WHERE q.status = 'published'
        AND EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id = $1 AND e.course_id = q.course_id AND e.status <> 'withdrawn')
      ORDER BY q.starts_at ASC`,
    [studentId],
  ).then((rows) => rows.map((r) => {
    // Score is revealed to the student only if they submitted AND result visibility allows.
    const scoreVisible =
      (r.my_submitted ?? 0) > 0 &&
      r.result_visibility !== 'hidden' &&
      (r.result_visibility === 'immediate' ||
        (r.result_visibility === 'after_end' && now >= r.ends_at));
    return {
      ...r,
      can_start: r.attempts_used < r.attempts_allowed && now >= r.starts_at && now <= r.ends_at,
      score_visible: scoreVisible,
      my_best_score: scoreVisible ? r.my_best_score : null,
      my_best_percentage: scoreVisible ? r.my_best_percentage : null,
      my_passed: scoreVisible ? r.my_passed : null,
    };
  }));
}

async function safeQuestions(quizId: string, randomize: boolean) {
  const questions = await many<{ id: string; question_type: string; body: string; marks: string; order_index: number }>(
    `SELECT id, question_type, body, marks, order_index FROM quiz_questions WHERE quiz_id = $1 ORDER BY order_index`,
    [quizId],
  );
  const withOptions = await Promise.all(
    questions.map(async (q) => ({
      id: q.id, question_type: q.question_type, body: q.body, marks: q.marks,
      options: (await many<{ id: string; body: string }>(`SELECT id, body FROM quiz_options WHERE question_id = $1 ORDER BY order_index`, [q.id]))
        .map((o) => ({ id: o.id, body: o.body })),
    })),
  );
  if (randomize) {
    for (let i = withOptions.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [withOptions[i]!, withOptions[j]!] = [withOptions[j]!, withOptions[i]!];
    }
  }
  return withOptions;
}

export async function getStudentQuiz(userId: string, quizId: string) {
  const studentId = await getStudentIdForUser(userId);
  const quiz = await one<{ course_id: string; status: string; randomize_questions: boolean; starts_at: string; ends_at: string }>(
    `SELECT id, course_id, title, description, total_marks, duration_minutes, starts_at, ends_at, attempts_allowed,
            passing_score, status, randomize_questions, result_visibility
       FROM quizzes WHERE id = $1`,
    [quizId],
  );
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.status !== 'published') throw AppError.forbidden('Quiz is not published');
  await assertEnrolled(studentId, quiz.course_id);
  // Never expose correct answers.
  return { ...quiz, questions: await safeQuestions(quizId, quiz.randomize_questions) };
}

// ---------------------------------------------------------------- attempts --

export async function startAttempt(userId: string, quizId: string) {
  const studentId = await getStudentIdForUser(userId);

  const attempt = await withTransaction(async (client) => {
    const quizRes = await client.query<{
      course_id: string; status: string; starts_at: string; ends_at: string; duration_minutes: number; attempts_allowed: number; randomize_questions: boolean;
    }>(
      `SELECT course_id, status, starts_at, ends_at, duration_minutes, attempts_allowed, randomize_questions
         FROM quizzes WHERE id = $1 FOR UPDATE`,
      [quizId],
    );
    const quiz = quizRes.rows[0];
    if (!quiz) throw AppError.notFound('Quiz not found');
    if (quiz.status !== 'published') throw AppError.forbidden('Quiz is not published');

    const enrolled = await client.query<{ exists: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM enrollments WHERE student_id=$1 AND course_id=$2 AND status <> 'withdrawn') AS exists`,
      [studentId, quiz.course_id],
    );
    if (!enrolled.rows[0]?.exists) throw AppError.forbidden('You are not enrolled in this subject');

    const now = new Date();
    if (now.getTime() < new Date(quiz.starts_at).getTime()) throw AppError.forbidden('Quiz has not started yet');
    if (now.getTime() > new Date(quiz.ends_at).getTime()) throw AppError.forbidden('Quiz has ended');

    // Recover an expired in-progress attempt.
    await client.query(
      `UPDATE quiz_attempts SET status='expired' WHERE quiz_id=$1 AND student_id=$2 AND status='in_progress' AND expires_at < now()`,
      [quizId, studentId],
    );

    // Resume an existing in-progress attempt.
    const existing = await client.query<{ id: string; attempt_no: number; expires_at: string }>(
      `SELECT id, attempt_no, expires_at FROM quiz_attempts WHERE quiz_id=$1 AND student_id=$2 AND status='in_progress' FOR UPDATE`,
      [quizId, studentId],
    );
    if (existing.rows[0]) {
      return { id: existing.rows[0].id, attemptNo: existing.rows[0].attempt_no, expiresAt: existing.rows[0].expires_at, resumed: true, randomize: quiz.randomize_questions };
    }

    const used = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM quiz_attempts WHERE quiz_id=$1 AND student_id=$2 AND status IN ('submitted','expired')`,
      [quizId, studentId],
    );
    if (Number(used.rows[0]!.count) >= quiz.attempts_allowed) throw AppError.forbidden('No attempts remaining');

    const maxNo = await client.query<{ max: string | null }>(
      `SELECT max(attempt_no)::text AS max FROM quiz_attempts WHERE quiz_id=$1 AND student_id=$2`,
      [quizId, studentId],
    );
    const attemptNo = Number(maxNo.rows[0]?.max ?? 0) + 1;

    const durationMs = quiz.duration_minutes * 60_000;
    const quizEnd = new Date(quiz.ends_at).getTime();
    const expiresAt = new Date(Math.min(now.getTime() + durationMs, quizEnd)).toISOString();

    const created = await client.query<{ id: string }>(
      `INSERT INTO quiz_attempts (quiz_id, student_id, attempt_no, status, started_at, expires_at)
       VALUES ($1,$2,$3,'in_progress', now(), $4) RETURNING id`,
      [quizId, studentId, attemptNo, expiresAt],
    );
    return { id: created.rows[0]!.id, attemptNo, expiresAt, resumed: false, randomize: quiz.randomize_questions };
  });

  return {
    attemptId: attempt.id,
    attemptNo: attempt.attemptNo,
    expiresAt: attempt.expiresAt,
    resumed: attempt.resumed,
    questions: await safeQuestions(quizId, attempt.randomize),
  };
}

// --------------------------------------------------- keyword matching ----

/** Normalize text for keyword matching: lowercase, strip diacritics/tatweel,
 *  fold Arabic letter variants, unify punctuation/spacing. */
export function normalizeAnswerText(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // harakat + tatweel
    .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627') // alef variants -> ا
    .replace(/\u0629/g, '\u0647') // taa marbuta -> ه
    .replace(/\u0649/g, '\u064A') // alef maqsura -> ي
    .replace(/[\u0643]/g, '\u0643') // kaf (noop, keep)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ') // punctuation -> space
    .replace(/\s+/g, ' ')
    .trim();
}

function keywordPresent(normalizedAnswer: string, keyword: string): boolean {
  const k = normalizeAnswerText(keyword);
  if (!k) return false;
  return normalizedAnswer.includes(k);
}

/** Short-answer grading. mode 'any' = at least one accepted keyword/answer
 *  present; 'all' = every listed keyword present. */
export function matchShortAnswer(answer: string, accepted: string[], mode: 'any' | 'all'): boolean {
  const list = accepted.map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return false;
  const normalized = normalizeAnswerText(answer);
  if (!normalized) return false;
  if (mode === 'all') return list.every((k) => keywordPresent(normalized, k));
  return list.some((k) => keywordPresent(normalized, k));
}

interface SubmittedAnswer {
  questionId: string;
  selectedOptionId?: string | null;
  answerText?: string | null;
}

export async function submitAttempt(userId: string, attemptId: string, answers: SubmittedAnswer[]) {
  const studentId = await getStudentIdForUser(userId);

  const result = await withTransaction(async (client) => {
    const attemptRes = await client.query<{
      id: string; quiz_id: string; student_id: string; status: string; expires_at: string; attempt_no: number;
    }>('SELECT id, quiz_id, student_id, status, expires_at, attempt_no FROM quiz_attempts WHERE id = $1 FOR UPDATE', [attemptId]);
    const attempt = attemptRes.rows[0];
    if (!attempt) throw AppError.notFound('Attempt not found');
    if (attempt.student_id !== studentId) throw AppError.forbidden();
    if (attempt.status !== 'in_progress') return { kind: 'duplicate' as const };

    const quizRes = await client.query<{ course_id: string; ends_at: string; passing_score: string; created_by_doctor_id: string; result_visibility: string }>(
      `SELECT course_id, ends_at, passing_score::text, created_by_doctor_id, result_visibility FROM quizzes WHERE id = $1`,
      [attempt.quiz_id],
    );
    const quiz = quizRes.rows[0];
    if (!quiz) throw AppError.notFound('Quiz not found');

    const now = new Date();
    if (now.getTime() > new Date(attempt.expires_at).getTime() || now.getTime() > new Date(quiz.ends_at).getTime()) {
      await client.query(`UPDATE quiz_attempts SET status='expired' WHERE id=$1`, [attemptId]);
      return { kind: 'expired' as const };
    }

    // Questions + correct options (server side only).
    const questions = await client.query<{
      id: string; marks: string; question_type: string;
      accepted_answers: unknown; keyword_mode: string | null;
    }>(
      `SELECT id, marks::text, question_type, accepted_answers, keyword_mode FROM quiz_questions WHERE quiz_id = $1`,
      [attempt.quiz_id],
    );
    const questionIds = new Set(questions.rows.map((q) => q.id));
    const correctOptions = await client.query<{ id: string; question_id: string }>(
      `SELECT o.id, o.question_id FROM quiz_options o JOIN quiz_questions q ON q.id = o.question_id
        WHERE q.quiz_id = $1 AND o.is_correct`,
      [attempt.quiz_id],
    );
    const correctByQuestion = new Map<string, string>();
    for (const row of correctOptions.rows) correctByQuestion.set(row.question_id, row.id);

    // Validate options belong to questions.
    const optionsByQuestion = await client.query<{ id: string; question_id: string }>(
      `SELECT o.id, o.question_id FROM quiz_options o JOIN quiz_questions q ON q.id = o.question_id WHERE q.quiz_id = $1`,
      [attempt.quiz_id],
    );
    const optionToQuestion = new Map<string, string>();
    for (const row of optionsByQuestion.rows) optionToQuestion.set(row.id, row.question_id);

    const seen = new Set<string>();
    const answerByQuestion = new Map<string, SubmittedAnswer>();
    for (const answer of answers) {
      if (!questionIds.has(answer.questionId)) throw AppError.badRequest('VALIDATION', 'Unknown questionId');
      if (seen.has(answer.questionId)) throw AppError.badRequest('VALIDATION', 'Duplicate answer for question');
      seen.add(answer.questionId);
      if (answer.selectedOptionId != null) {
        if (optionToQuestion.get(answer.selectedOptionId) !== answer.questionId) {
          throw AppError.badRequest('VALIDATION', 'selectedOptionId does not belong to the question');
        }
      }
      answerByQuestion.set(answer.questionId, answer);
    }

    let score = 0;
    let total = 0;
    const answerRows: Array<{ questionId: string; selectedOptionId: string | null; answerText: string | null; isCorrect: boolean; marksAwarded: number }> = [];

    for (const q of questions.rows) {
      const marks = Number(q.marks);
      total += marks;
      const answer = answerByQuestion.get(q.id);
      const selectedOptionId = answer?.selectedOptionId ?? null;
      let isCorrect: boolean;
      if (q.question_type === 'short_answer') {
        const accepted = Array.isArray(q.accepted_answers) ? (q.accepted_answers as string[]) : [];
        const mode = q.keyword_mode === 'all' ? 'all' : 'any';
        isCorrect = matchShortAnswer(answer?.answerText ?? '', accepted, mode);
      } else {
        const correct = correctByQuestion.get(q.id);
        isCorrect = selectedOptionId != null && correct != null && selectedOptionId === correct;
      }
      const marksAwarded = isCorrect ? marks : 0;
      score += marksAwarded;
      answerRows.push({
        questionId: q.id, selectedOptionId, answerText: answer?.answerText ?? null, isCorrect, marksAwarded,
      });
    }

    for (const row of answerRows) {
      await client.query(
        `INSERT INTO student_answers (attempt_id, question_id, selected_option_id, answer_text, is_correct, marks_awarded)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (attempt_id, question_id) DO UPDATE SET
           selected_option_id = EXCLUDED.selected_option_id, answer_text = EXCLUDED.answer_text,
           is_correct = EXCLUDED.is_correct, marks_awarded = EXCLUDED.marks_awarded`,
        [attemptId, row.questionId, row.selectedOptionId, row.answerText, row.isCorrect, row.marksAwarded],
      );
    }

    const percentage = total > 0 ? Math.round((score / total) * 10000) / 100 : 0;
    const passed = percentage >= Number(quiz.passing_score);

    await client.query(
      `UPDATE quiz_attempts SET status='submitted', submitted_at=now(), score=$1, total_marks=$2, percentage=$3, passed=$4 WHERE id=$5`,
      [score, total, percentage, passed, attemptId],
    );
    await client.query(
      `INSERT INTO quiz_results (attempt_id, quiz_id, student_id, score, total_marks, percentage, passed)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (attempt_id) DO UPDATE SET score=EXCLUDED.score, total_marks=EXCLUDED.total_marks,
         percentage=EXCLUDED.percentage, passed=EXCLUDED.passed, graded_at=now()`,
      [attemptId, attempt.quiz_id, studentId, score, total, percentage, passed],
    );

    return {
      kind: 'ok' as const,
      score, total, percentage, passed,
      visibility: quiz.result_visibility,
      endsAt: quiz.ends_at,
      doctorUserId: quiz.created_by_doctor_id,
      quizId: attempt.quiz_id,
    };
  });

  if (result.kind === 'duplicate') throw AppError.conflict('ALREADY_SUBMITTED', 'This attempt has already been submitted');
  if (result.kind === 'expired') throw AppError.unprocessable('QUIZ_EXPIRED', 'Quiz deadline has passed; submission rejected');

  // Notifications (after commit).
  const studentUser = await one<{ user_id: string }>('SELECT user_id FROM students WHERE id = $1', [studentId]);
  if (studentUser) {
    await createNotification(studentUser.user_id, 'quiz_submitted', 'تم تسليم الكويز', 'تم استلام إجاباتك وتصحيحها تلقائيًا.');
    await createNotification(
      studentUser.user_id, 'quiz_results_available', 'نتيجتك متاحة',
      `النتيجة: ${result.score}/${result.total} (${result.percentage}%) — ${result.passed ? 'ناجح' : 'راسب'}.`,
    );
  }
  const doctorUser = await one<{ user_id: string }>('SELECT user_id FROM doctors WHERE id = $1', [result.doctorUserId]);
  if (doctorUser) {
    await createNotification(doctorUser.user_id, 'quiz_submitted', 'طالب سلّم الكويز', `تم تسليم محاولة جديدة بدرجة ${result.percentage}%.`);
  }

  const reviewAllowed =
    result.visibility === 'immediate' ||
    (result.visibility === 'after_end' && Date.now() >= new Date(result.endsAt).getTime());

  const review = reviewAllowed ? await loadReview(attemptId) : undefined;

  return {
    score: result.score, total: result.total, percentage: result.percentage, passed: result.passed,
    reviewVisibility: result.visibility, review,
  };
}

async function loadReview(attemptId: string) {
  const answers = await many(
    `SELECT q.id AS question_id, q.question_type, q.body, q.marks::text AS marks, q.explanation,
            q.accepted_answers, q.keyword_mode,
            sa.selected_option_id, sa.answer_text, sa.is_correct, sa.marks_awarded::text AS marks_awarded
       FROM quiz_questions q
       LEFT JOIN student_answers sa ON sa.question_id = q.id AND sa.attempt_id = $1
       JOIN quiz_attempts a ON a.quiz_id = q.quiz_id AND a.id = $1
      ORDER BY q.order_index`,
    [attemptId],
  );
  return Promise.all(
    answers.map(async (a) => ({
      ...a,
      options: await many(
        `SELECT id, body, is_correct FROM quiz_options WHERE question_id = $1 ORDER BY order_index`,
        [(a as { question_id: string }).question_id],
      ),
    })),
  );
}

// ------------------------------------------------------------- attempt reads

export async function listStudentAttempts(userId: string, quizId: string) {
  const studentId = await getStudentIdForUser(userId);
  return many(
    `SELECT id, attempt_no, status, started_at, submitted_at, expires_at, score::text, total_marks::text,
            percentage::text, passed
       FROM quiz_attempts WHERE quiz_id = $1 AND student_id = $2 ORDER BY attempt_no DESC`,
    [quizId, studentId],
  );
}

export async function getStudentAttempt(userId: string, attemptId: string) {
  const studentId = await getStudentIdForUser(userId);
  const attempt = await one<{ id: string; student_id: string; quiz_id: string; status: string }>(
    'SELECT id, student_id, quiz_id, status FROM quiz_attempts WHERE id = $1',
    [attemptId],
  );
  if (!attempt) throw AppError.notFound('Attempt not found');
  if (attempt.student_id !== studentId) throw AppError.forbidden();

  const quiz = await one<{ result_visibility: string; ends_at: string }>(
    'SELECT result_visibility, ends_at FROM quizzes WHERE id = $1',
    [attempt.quiz_id],
  );
  const base = await one(
    `SELECT id, quiz_id, attempt_no, status, started_at, submitted_at, expires_at, score::text, total_marks::text,
            percentage::text, passed FROM quiz_attempts WHERE id = $1`,
    [attemptId],
  );

  let review;
  if (attempt.status === 'submitted') {
    const allowed =
      quiz?.result_visibility === 'immediate' ||
      (quiz?.result_visibility === 'after_end' && quiz.ends_at && Date.now() >= new Date(quiz.ends_at).getTime());
    if (allowed) review = await loadReview(attemptId);
  }
  return { ...base, review };
}

// --------------------------------------------------------------- statistics

export async function listDoctorQuizAttempts(userId: string, quizId: string) {
  const doctor = await getDoctorForUser(userId);
  const quiz = await one<{ created_by_doctor_id: string }>('SELECT created_by_doctor_id FROM quizzes WHERE id = $1', [quizId]);
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.created_by_doctor_id !== doctor.id) throw AppError.forbidden();
  return many(
    `SELECT a.id, a.attempt_no, a.status, a.started_at, a.submitted_at, a.expires_at,
            a.score::text, a.total_marks::text, a.percentage::text, a.passed,
            s.student_code, u.full_name, u.email
       FROM quiz_attempts a
       JOIN students s ON s.id = a.student_id
       JOIN users u ON u.id = s.user_id
      WHERE a.quiz_id = $1 ORDER BY a.submitted_at DESC NULLS LAST, a.started_at DESC`,
    [quizId],
  );
}

export async function quizStats(userId: string, quizId: string) {
  const doctor = await getDoctorForUser(userId);
  const quiz = await one<{ created_by_doctor_id: string }>('SELECT created_by_doctor_id FROM quizzes WHERE id = $1', [quizId]);
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.created_by_doctor_id !== doctor.id) throw AppError.forbidden();
  const row = await one<Record<string, string | number | null>>(
    `SELECT
       (SELECT count(*) FROM quiz_attempts WHERE quiz_id = $1 AND status = 'in_progress')::int AS in_progress,
       (SELECT count(*) FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted')::int AS submitted,
       (SELECT count(*) FROM quiz_attempts WHERE quiz_id = $1 AND status = 'expired')::int AS expired,
       (SELECT count(DISTINCT student_id) FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted')::int AS unique_students,
       (SELECT count(DISTINCT student_id) FROM quiz_attempts WHERE quiz_id = $1)::int AS unique_entered,
       (SELECT count(*) FROM quiz_attempts WHERE quiz_id = $1)::int AS total_attempts,
       (SELECT round(avg(percentage)::numeric, 2)::text FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted') AS avg_percentage,
       (SELECT round(avg(score)::numeric, 2)::text FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted') AS avg_score,
       (SELECT max(percentage)::text FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted') AS max_percentage,
       (SELECT min(percentage)::text FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted') AS min_percentage,
       (SELECT count(*) FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted' AND passed)::int AS passed,
       (SELECT count(*) FROM quiz_attempts WHERE quiz_id = $1 AND status = 'submitted' AND NOT passed)::int AS failed`,
    [quizId],
  );
  return row;
}

/** One row per student: attempts, best score, latest activity. */
export async function listDoctorQuizStudentSummary(userId: string, quizId: string) {
  const doctor = await getDoctorForUser(userId);
  const quiz = await one<{ created_by_doctor_id: string }>('SELECT created_by_doctor_id FROM quizzes WHERE id = $1', [quizId]);
  if (!quiz) throw AppError.notFound('Quiz not found');
  if (quiz.created_by_doctor_id !== doctor.id) throw AppError.forbidden();
  return many(
    `SELECT s.id AS student_id, s.student_code, u.full_name, u.email,
            count(a.id)::int AS attempts,
            count(a.id) FILTER (WHERE a.status = 'submitted')::int AS submitted,
            bool_or(a.passed) FILTER (WHERE a.status = 'submitted') AS passed,
            round(max(a.score) FILTER (WHERE a.status = 'submitted')::numeric, 2)::text AS best_score,
            round(max(a.percentage) FILTER (WHERE a.status = 'submitted')::numeric, 2)::text AS best_percentage,
            max(a.total_marks) FILTER (WHERE a.status = 'submitted')::text AS total_marks,
            max(a.submitted_at) AS last_submitted_at
       FROM quiz_attempts a
       JOIN students s ON s.id = a.student_id
       JOIN users u ON u.id = s.user_id
      WHERE a.quiz_id = $1
      GROUP BY s.id, s.student_code, u.full_name, u.email
      ORDER BY u.full_name`,
    [quizId],
  );
}

/** Send "upcoming deadline" reminders for quizzes ending within 24h. */
export async function sendDeadlineReminders(): Promise<number> {
  return withTransaction(async (client) => {
    const due = await client.query<{ id: string; course_id: string; title: string }>(
      `SELECT id, course_id, title FROM quizzes
        WHERE status = 'published' AND reminder_sent_at IS NULL
          AND ends_at > now() AND ends_at <= now() + interval '24 hours'
        ORDER BY ends_at LIMIT 100 FOR UPDATE SKIP LOCKED`,
    );
    let count = 0;
    for (const q of due.rows) {
      const students = await client.query<{ user_id: string }>(
        `SELECT DISTINCT s.user_id FROM enrollments e JOIN students s ON s.id = e.student_id
          WHERE e.course_id = $1 AND e.status <> 'withdrawn'`,
        [q.course_id],
      );
      for (const st of students.rows) {
        await notify(st.user_id, 'quiz_deadline', 'موعد تسليم كويز قريب', `الكويز «${q.title}» ينتهي قريبًا. تأكد من تسليمك.`, client);
      }
      await client.query('UPDATE quizzes SET reminder_sent_at = now() WHERE id = $1', [q.id]);
      count += 1;
    }
    return count;
  });
}
