import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth';
import { requireRole } from '../../middlewares/rbac';
import { asyncHandler } from '../../utils/async';
import { AppError } from '../../utils/errors';
import * as service from './service';

export const adminDoctorsRouter = Router();

adminDoctorsRouter.use(requireAuth, requireRole('admin'));

const createSchema = z.object({
  email: z.string().email().max(255),
  fullName: z.string().min(2).max(200),
  password: z.string().min(12).max(200),
  title: z.string().max(120).optional(),
  profilePictureUrl: z.string().url().max(2000).optional(),
  courseIds: z.array(z.string().uuid()).max(100).optional(),
});

const updateSchema = z.object({
  email: z.string().email().max(255).optional(),
  fullName: z.string().min(2).max(200).optional(),
  password: z.string().min(12).max(200).optional(),
  title: z.string().max(120).nullable().optional(),
  profilePictureUrl: z.string().url().max(2000).nullable().optional(),
});

const statusSchema = z.object({ status: z.enum(['active', 'inactive', 'suspended']) });
const coursesSchema = z.object({ courseIds: z.array(z.string().uuid()).max(100) });
const idSchema = z.object({ id: z.string().uuid() });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw AppError.badRequest('VALIDATION', 'Invalid request', result.error.issues);
  return result.data;
}

adminDoctorsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const rows = await service.listDoctors();
    const withCourses = await Promise.all(
      rows.map(async (d) => ({ ...d, courses: await service.listDoctorCourses(d.id) })),
    );
    res.json({ data: withCourses });
  }),
);

adminDoctorsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = parse(createSchema, req.body);
    res.status(201).json({ data: await service.createDoctor(body) });
  }),
);

adminDoctorsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = parse(idSchema, req.params);
    const doctor = await service.getDoctorById(id);
    res.json({ data: { ...doctor, courses: await service.listDoctorCourses(id) } });
  }),
);

adminDoctorsRouter.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = parse(idSchema, req.params);
    const body = parse(updateSchema, req.body);
    res.json({ data: await service.updateDoctor(id, body) });
  }),
);

adminDoctorsRouter.patch(
  '/:id/status',
  asyncHandler(async (req, res) => {
    const { id } = parse(idSchema, req.params);
    const { status } = parse(statusSchema, req.body);
    res.json({ data: await service.setDoctorStatus(id, status) });
  }),
);

adminDoctorsRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = parse(idSchema, req.params);
    await service.deleteDoctor(id);
    res.status(204).end();
  }),
);

adminDoctorsRouter.get(
  '/:id/courses',
  asyncHandler(async (req, res) => {
    const { id } = parse(idSchema, req.params);
    res.json({ data: await service.listDoctorCourses(id) });
  }),
);

adminDoctorsRouter.put(
  '/:id/courses',
  asyncHandler(async (req, res) => {
    const { id } = parse(idSchema, req.params);
    const { courseIds } = parse(coursesSchema, req.body);
    res.json({ data: await service.setDoctorCourses(id, courseIds) });
  }),
);
