import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth';
import { requireRole } from '../../middlewares/rbac';
import { asyncHandler } from '../../utils/async';
import { AppError } from '../../utils/errors';
import { one } from '../../config/db';
import * as service from './service';

export const quizRouter = Router();
quizRouter.use(requireAuth);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw AppError.badRequest('VALIDATION', 'Invalid request', result.error.issues);
  return result.data;
}

const optionSchema = z.object({ body: z.string().min(1).max(2000), isCorrect: z.boolean() });
const questionSchema = z.object({
  type: z.enum(['mcq', 'true_false', 'short_answer']),
  body: z.string().min(1).max(4000),
  marks: z.coerce.number().nonnegative().max(1000),
  explanation: z.string().max(4000).optional(),
  options: z.array(optionSchema).max(20).optional(),
  correctAnswer: z.boolean().optional(),
  acceptedAnswers: z.array(z.string().min(1).max(500)).max(50).optional(),
  keywordMode: z.enum(['any', 'all']).optional(),
});

const quizSchema = z.object({
  courseId: z.string().uuid(),
  title: z.string().min(1).max(200),
  description: z.string().max(4000).optional(),
  totalMarks: z.coerce.number().nonnegative().optional(),
  durationMinutes: z.coerce.number().int().min(1).max(10080),
  startsAt: z.string().min(1),
  endsAt: z.string().min(1),
  attemptsAllowed: z.coerce.number().int().min(1).max(50),
  passingScore: z.coerce.number().min(0).max(100),
  randomizeQuestions: z.boolean().optional(),
  resultVisibility: z.enum(['immediate', 'after_end', 'hidden']).optional(),
  questions: z.array(questionSchema).max(200).optional(),
});

const idParam = z.object({ id: z.string().uuid() });
const attemptParam = z.object({ attemptId: z.string().uuid() });

const doctor = requireRole('doctor');
const student = requireRole('student');
const admin = requireRole('admin');

// --------------------------------------------------------------- doctor ----
quizRouter.get('/doctor/me', doctor, asyncHandler(async (req, res) => {
  res.json({ data: await service.listDoctorQuizzes(req.user!.id) });
}));

quizRouter.get('/doctor/quizzes/:id', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.getDoctorQuiz(req.user!.id, id) });
}));

// -------------------------------------------------------------- student ----
quizRouter.get('/student', student, asyncHandler(async (req, res) => {
  res.json({ data: await service.listStudentQuizzes(req.user!.id) });
}));

quizRouter.get('/student/attempts/:attemptId', student, asyncHandler(async (req, res) => {
  const { attemptId } = parse(attemptParam, req.params);
  res.json({ data: await service.getStudentAttempt(req.user!.id, attemptId) });
}));

quizRouter.post('/student/attempts/:attemptId/submit', student, asyncHandler(async (req, res) => {
  const { attemptId } = parse(attemptParam, req.params);
  const body = parse(
    z.object({
      answers: z.array(
        z.object({
          questionId: z.string().uuid(),
          selectedOptionId: z.string().uuid().nullable().optional(),
          answerText: z.string().max(4000).nullable().optional(),
        }),
      ).max(500),
    }),
    req.body,
  );
  res.json({ data: await service.submitAttempt(req.user!.id, attemptId, body.answers) });
}));

quizRouter.get('/student/:id', student, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.getStudentQuiz(req.user!.id, id) });
}));

quizRouter.post('/student/:id/start', student, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.startAttempt(req.user!.id, id) });
}));

quizRouter.get('/student/:id/attempts', student, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.listStudentAttempts(req.user!.id, id) });
}));

// ---------------------------------------------------------------- admin ----
quizRouter.get('/admin/stats', admin, asyncHandler(async (_req, res) => {
  const totals = await one(
    `SELECT
       (SELECT count(*)::int FROM quizzes) AS quizzes,
       (SELECT count(*)::int FROM quizzes WHERE status='published') AS published,
       (SELECT count(*)::int FROM quiz_attempts WHERE status='submitted') AS submitted_attempts,
       (SELECT round(avg(percentage)::numeric,2)::text FROM quiz_attempts WHERE status='submitted') AS avg_percentage,
       (SELECT count(*)::int FROM quiz_attempts WHERE status='submitted' AND passed) AS passed`,
    [],
  );
  res.json({ data: totals });
}));

// --------------------------------------------------------------- doctor ----
quizRouter.post('/', doctor, asyncHandler(async (req, res) => {
  const body = parse(quizSchema, req.body);
  res.status(201).json({ data: await service.createQuiz(req.user!.id, body) });
}));

quizRouter.put('/:id', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(quizSchema.partial(), req.body);
  res.json({ data: await service.updateQuiz(req.user!.id, id, body) });
}));

quizRouter.delete('/:id', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  await service.deleteQuiz(req.user!.id, id);
  res.status(204).end();
}));

quizRouter.post('/:id/publish', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.publishQuiz(req.user!.id, id) });
}));

quizRouter.post('/:id/unpublish', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.unpublishQuiz(req.user!.id, id) });
}));

quizRouter.get('/:id/attempts', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.listDoctorQuizAttempts(req.user!.id, id) });
}));

quizRouter.get('/:id/stats', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.quizStats(req.user!.id, id) });
}));

quizRouter.get('/:id/students', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.listDoctorQuizStudentSummary(req.user!.id, id) });
}));

quizRouter.get('/:id', doctor, asyncHandler(async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json({ data: await service.getDoctorQuiz(req.user!.id, id) });
}));
