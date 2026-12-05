import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { authenticate, getActor, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler } from '../middleware/errors.js';
import { validateBody } from '../middleware/validate.js';
import { requireStepUp } from '../middleware/stepUp.js';
import { audit } from '../lib/audit.js';
import { conflictFromDatabase, createSlot, loadOfferingForManager } from '../lib/offerings.js';

export const timetableRouter = Router();
timetableRouter.use(authenticate);

timetableRouter.get('/me', asyncHandler(async (req, res) => {
  const user = await getActor(req);
  const where = user.role === 'STUDENT'
    ? { offering: { sectionId: user.student.sectionId, section: { semester: user.student.semester } } }
    : user.role === 'TEACHER'
      ? { staffId: user.staff.id }
      : user.role === 'HOD'
        ? { offering: { course: { departmentId: user.staff.departmentId } } }
        : {};
  const items = await prisma.timetableSlot.findMany({
    where,
    include: { offering: { include: { course: true, section: true, staff: { select: { name: true } } } } },
    orderBy: [{ weekday: 'asc' }, { period: 'asc' }],
  });
  res.json({ items });
}));

// Slot creation is an edit to a course offering, so it needs SUBJECT_WRITE step-up.
timetableRouter.post('/', requireRole('HOD', 'ADMIN'), requireStepUp('SUBJECT_WRITE'), validateBody(z.object({
  offeringId: z.string(),
  weekday: z.number().int().min(1).max(7),
  period: z.number().int().min(1).max(12),
  room: z.string().trim().min(1).max(30),
})), asyncHandler(async (req, res) => {
  const actor = await getActor(req);
  const offering = await loadOfferingForManager(actor, req.body.offeringId);
  let item;
  try {
    item = await createSlot(prisma, offering, req.body);
  } catch (error) {
    const conflict = conflictFromDatabase(error);
    if (conflict) throw conflict;
    throw error;
  }
  await audit({
    userId: actor.id,
    action: 'TIMETABLE_SLOT_CREATED',
    tableName: 'timetable_slots',
    recordId: item.id,
    scope: 'SUBJECT_WRITE',
    offeringId: offering.id,
    newValue: item,
  });
  res.status(201).json({ item });
}));
