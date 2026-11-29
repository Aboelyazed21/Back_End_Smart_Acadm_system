import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth';
import { requireRole } from '../../middlewares/rbac';
import { asyncHandler } from '../../utils/async';
import { AppError } from '../../utils/errors';
import { parseTerm } from '../../services/term';
import { findAdvisorByUserId } from '../../services/studentContext';
import * as service from './service';

export const registrationRouter = Router();
registrationRouter.use(requireAuth);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw AppError.badRequest('VALIDATION', 'Invalid request', result.error.issues);
  return result.data;
}

const idParam = z.object({ id: z.string().uuid() });

const student = requireRole('student');
const reviewer = requireRole('admin', 'advisor');

/* ------------------------------------------------------------------ student */

// available courses for the current term
registrationRouter.get(
  '/student/courses',
  student,
  asyncHandler(async (req, res) => {
    const term = parseTerm(req.query.term);
    res.json({ data: await service.listAvailableCourses(req.user!.id, term) });
  }),
);

// own requests
registrationRouter.get(
  '/student/requests',
  student,
  asyncHandler(async (req, res) => {
    const term = typeof req.query.term === 'string' ? req.query.term : undefined;
    res.json({ data: await service.listMyRequests(req.user!.id, term) });
  }),
);

// submit request(s)
registrationRouter.post(
  '/student/requests',
  student,
  asyncHandler(async (req, res) => {
    const body = parse(
      z.object({
        term: z.string().max(32).optional(),
        courseIds: z.array(z.string().uuid()).max(200).optional(),
        all: z.boolean().optional(),
      }),
      req.body ?? {},
    );
    res.status(201).json({ data: await service.submitRegistrationRequests(req.user!.id, body) });
  }),
);

// cancel own pending request
registrationRouter.post(
  '/student/requests/:id/cancel',
  student,
  asyncHandler(async (req, res) => {
    const { id } = parse(idParam, req.params);
    await service.cancelRequest(req.user!.id, id);
    res.status(204).end();
  }),
);

/* ---------------------------------------------------------------- reviewer */

registrationRouter.get(
  '/review/pending',
  reviewer,
  asyncHandler(async (req, res) => {
    const role = req.user!.role;
    const actor = { id: req.user!.id, role: role === 'admin' ? ('admin' as const) : ('advisor' as const) };
    res.json({ data: await service.listPendingForReview(actor) });
  }),
);

const decisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(2000).optional(),
});

registrationRouter.post(
  '/review/:id/decision',
  reviewer,
  asyncHandler(async (req, res) => {
    const { id } = parse(idParam, req.params);
    const body = parse(decisionSchema, req.body ?? {});
    const role = req.user!.role;
    const actor = { id: req.user!.id, role: role === 'admin' ? ('admin' as const) : ('advisor' as const) };
    res.json({ data: await service.reviewRequest(actor, id, body.decision, body.note) });
  }),
);

/* ----------------------------------------------------- advisor offerings */

const advisorOnly = requireRole('advisor');

registrationRouter.get(
  '/offerings/courses',
  advisorOnly,
  asyncHandler(async (_req, res) => {
    res.json({ data: await service.listAllCourses() });
  }),
);

registrationRouter.get(
  '/offerings',
  advisorOnly,
  asyncHandler(async (req, res) => {
    const term = typeof req.query.term === 'string' ? req.query.term : '';
    const studentId = typeof req.query.studentId === 'string' ? req.query.studentId : undefined;
    res.json({ data: await service.listAdvisorOfferings(req.user!.id, term, studentId) });
  }),
);

registrationRouter.post(
  '/offerings',
  advisorOnly,
  asyncHandler(async (req, res) => {
    const body = parse(
      z.object({
        studentId: z.string().uuid(),
        courseId: z.string().uuid(),
        term: z.string().min(1).max(32),
      }),
      req.body ?? {},
    );
    await service.addOffering(req.user!.id, body);
    res.status(201).end();
  }),
);

registrationRouter.delete(
  '/offerings/:id',
  advisorOnly,
  asyncHandler(async (req, res) => {
    const { id } = parse(idParam, req.params);
    await service.removeOffering(req.user!.id, id);
    res.status(204).end();
  }),
);

// standalone risk snapshot (admin or assigned advisor)
registrationRouter.get(
  '/students/:studentId/risk',
  reviewer,
  asyncHandler(async (req, res) => {
    const { studentId } = parse(z.object({ studentId: z.string().uuid() }), req.params);
    // enforce scope
    const student = await service.getStudent(studentId);
    const role = req.user!.role;
    if (role !== 'admin') {
      const advisor = await findAdvisorByUserId(req.user!.id);
      if (!advisor || student.advisor_id !== advisor.id) throw AppError.forbidden();
    }
    res.json({ data: await service.academicRisk(studentId) });
  }),
);
