import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth';
import { requireRole } from '../../middlewares/rbac';
import { asyncHandler } from '../../utils/async';
import { AppError } from '../../utils/errors';
import * as service from './service';
import { defaultTerm } from '../../services/term';

export const doctorRouter = Router();

doctorRouter.use(requireAuth, requireRole('doctor'));

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw AppError.badRequest('VALIDATION', 'Invalid request', result.error.issues);
  return result.data;
}

doctorRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json({ data: await service.getDoctorByUserId(req.user!.id) });
  }),
);

doctorRouter.patch(
  '/me/profile-picture',
  asyncHandler(async (req, res) => {
    const body = parse(z.object({ profilePictureUrl: z.string().url().max(2000).nullable() }), req.body);
    const doctor = await service.getDoctorByUserId(req.user!.id);
    res.json({ data: await service.updateDoctor(doctor.id, { profilePictureUrl: body.profilePictureUrl }) });
  }),
);

doctorRouter.get(
  '/courses',
  asyncHandler(async (req, res) => {
    const doctor = await service.getDoctorByUserId(req.user!.id);
    res.json({ data: await service.listDoctorCourses(doctor.id) });
  }),
);

doctorRouter.get(
  '/courses/:courseId/students',
  asyncHandler(async (req, res) => {
    const { courseId } = parse(z.object({ courseId: z.string().uuid() }), req.params);
    const { term } = parse(z.object({ term: z.string().min(1).max(32).optional() }), req.query);
    const doctor = await service.getDoctorByUserId(req.user!.id);
    res.json({ data: await service.listCourseStudents(doctor.id, courseId, term ?? defaultTerm().term) });
  }),
);
