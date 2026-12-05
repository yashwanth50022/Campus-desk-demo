import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { authenticate, getActor, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler } from '../middleware/errors.js';
import { validateBody } from '../middleware/validate.js';
import { requireStepUp } from '../middleware/stepUp.js';
import { audit } from '../lib/audit.js';
import { assertSameDepartment, assertSlotFree, conflictFromDatabase, createSlot, loadOfferingForManager, offeringScopeWhere } from '../lib/offerings.js';

export const offeringsRouter = Router();
offeringsRouter.use(authenticate);

const slotSchema = z.object({ weekday: z.number().int().min(1).max(7), period: z.number().int().min(1).max(12), room: z.string().trim().min(1).max(30) });
const createSchema = z.object({
  courseId: z.string().min(1),
  sectionId: z.string().min(1),
  staffId: z.string().min(1),
  academicYear: z.string().regex(/^\d{4}-\d{4}$/),
  slots: z.array(slotSchema).max(30).optional().default([]),
});

offeringsRouter.get('/', requireRole('TEACHER', 'HOD', 'ADMIN'), asyncHandler(async (req, res) => {
  const user = await getActor(req);
  const items = await prisma.courseOffering.findMany({
    where: offeringScopeWhere(user),
    include: {
      course: true,
      section: true,
      staff: { select: { id: true, name: true, employeeId: true, departmentId: true } },
      timetable: { orderBy: [{ weekday: 'asc' }, { period: 'asc' }] },
    },
    orderBy: [{ academicYear: 'desc' }, { section: { semester: 'asc' } }, { course: { code: 'asc' } }],
  });
  res.json({ items });
}));

offeringsRouter.get('/staff', requireRole('HOD', 'ADMIN'), asyncHandler(async (req, res) => {
  const user = await getActor(req);
  const teaching = { user: { role: { in: ['TEACHER', 'HOD'] } } };
  const where = user.role === 'HOD' ? { ...teaching, departmentId: user.staff.departmentId } : teaching;
  const items = await prisma.staff.findMany({ where, select: { id: true, name: true, employeeId: true, departmentId: true }, orderBy: { name: 'asc' } });
  res.json({ items });
}));

offeringsRouter.post('/', requireRole('HOD', 'ADMIN'), requireStepUp('SUBJECT_WRITE'), validateBody(createSchema), asyncHandler(async (req, res) => {
  const actor = await getActor(req);
  const [course, section, staff] = await Promise.all([
    prisma.course.findUnique({ where: { id: req.body.courseId } }),
    prisma.section.findUnique({ where: { id: req.body.sectionId } }),
    prisma.staff.findUnique({ where: { id: req.body.staffId } }),
  ]);
  if (!course || !section || !staff) throw new ApiError(400, 'Select an existing course, section and teacher.');
  await assertSameDepartment(actor, course, section, staff);

  let offering;
  try {
    offering = await prisma.$transaction(async (tx) => {
      const created = await tx.courseOffering.create({
        data: { courseId: course.id, sectionId: section.id, staffId: staff.id, academicYear: req.body.academicYear },
      });
      for (const slot of req.body.slots) await createSlot(tx, created, slot);
      return tx.courseOffering.findUnique({
        where: { id: created.id },
        include: { course: true, section: true, staff: { select: { id: true, name: true } }, timetable: true },
      });
    });
  } catch (error) {
    const conflict = conflictFromDatabase(error);
    if (conflict) throw conflict;
    throw error;
  }

  await audit({
    userId: actor.id, action: 'COURSE_OFFERING_CREATED', tableName: 'course_offerings', recordId: offering.id,
    scope: 'SUBJECT_WRITE', offeringId: offering.id, newValue: offering,
  });
  res.status(201).json({ offering });
}));

// Reassign the teacher for an offering and, atomically, every slot it owns.
offeringsRouter.patch('/:id/teacher', requireRole('HOD', 'ADMIN'), requireStepUp('SUBJECT_WRITE'), validateBody(z.object({ staffId: z.string().min(1) })), asyncHandler(async (req, res) => {
  const actor = await getActor(req);
  const offering = await loadOfferingForManager(actor, req.params.id);
  const staff = await prisma.staff.findUnique({ where: { id: req.body.staffId } });
  if (!staff) throw new ApiError(404, 'Teacher not found.');
  if (staff.departmentId !== offering.course.departmentId) throw new ApiError(400, 'The teacher must belong to the course department.');
  if (staff.id === offering.staffId) return res.json({ offering });

  try {
    const updated = await prisma.$transaction(async (tx) => {
      for (const slot of offering.timetable) {
        await assertSlotFree(tx, { staffId: staff.id, sectionId: offering.sectionId, weekday: slot.weekday, period: slot.period, excludeSlotId: slot.id });
        await tx.timetableSlot.update({ where: { id: slot.id }, data: { staffId: staff.id } });
      }
      return tx.courseOffering.update({
        where: { id: offering.id },
        data: { staffId: staff.id },
        include: { course: true, section: true, staff: { select: { id: true, name: true } }, timetable: true },
      });
    });
    await audit({
      userId: actor.id, action: 'COURSE_OFFERING_TEACHER_REASSIGNED', tableName: 'course_offerings', recordId: offering.id,
      scope: 'SUBJECT_WRITE', offeringId: offering.id,
      oldValue: { staffId: offering.staffId, teacher: offering.staff.name },
      newValue: { staffId: staff.id, teacher: staff.name },
    });
    res.json({ offering: updated });
  } catch (error) {
    const conflict = conflictFromDatabase(error);
    if (conflict) throw conflict;
    throw error;
  }
}));

offeringsRouter.post('/:id/slots', requireRole('HOD', 'ADMIN'), requireStepUp('SUBJECT_WRITE'), validateBody(slotSchema), asyncHandler(async (req, res) => {
  const actor = await getActor(req);
  const offering = await loadOfferingForManager(actor, req.params.id);
  let item;
  try {
    item = await createSlot(prisma, offering, req.body);
  } catch (error) {
    const conflict = conflictFromDatabase(error);
    if (conflict) throw conflict;
    throw error;
  }
  await audit({
    userId: actor.id, action: 'TIMETABLE_SLOT_CREATED', tableName: 'timetable_slots', recordId: item.id,
    scope: 'SUBJECT_WRITE', offeringId: offering.id, newValue: item,
  });
  res.status(201).json({ item });
}));

offeringsRouter.patch('/slots/:slotId', requireRole('HOD', 'ADMIN'), requireStepUp('SUBJECT_WRITE'), validateBody(slotSchema.partial().extend({ room: z.string().trim().min(1).max(30).optional() })), asyncHandler(async (req, res) => {
  const actor = await getActor(req);
  const slot = await prisma.timetableSlot.findUnique({ where: { id: req.params.slotId }, include: { offering: { include: { course: true, section: true } } } });
  if (!slot) throw new ApiError(404, 'Timetable slot not found.');
  const offering = await loadOfferingForManager(actor, slot.offeringId);
  const next = { weekday: req.body.weekday ?? slot.weekday, period: req.body.period ?? slot.period, room: req.body.room ?? slot.room };
  try {
    await assertSlotFree(prisma, { staffId: slot.staffId, sectionId: slot.sectionId, weekday: next.weekday, period: next.period, excludeSlotId: slot.id });
    const item = await prisma.timetableSlot.update({ where: { id: slot.id }, data: next });
    await audit({
      userId: actor.id, action: 'TIMETABLE_SLOT_UPDATED', tableName: 'timetable_slots', recordId: item.id,
      scope: 'SUBJECT_WRITE', offeringId: offering.id, oldValue: slot, newValue: item,
    });
    res.json({ item });
  } catch (error) {
    const conflict = conflictFromDatabase(error);
    if (conflict) throw conflict;
    throw error;
  }
}));

offeringsRouter.delete('/slots/:slotId', requireRole('HOD', 'ADMIN'), requireStepUp('SUBJECT_WRITE'), asyncHandler(async (req, res) => {
  const actor = await getActor(req);
  const slot = await prisma.timetableSlot.findUnique({ where: { id: req.params.slotId } });
  if (!slot) throw new ApiError(404, 'Timetable slot not found.');
  const offering = await loadOfferingForManager(actor, slot.offeringId);
  await prisma.timetableSlot.delete({ where: { id: slot.id } });
  await audit({
    userId: actor.id, action: 'TIMETABLE_SLOT_DELETED', tableName: 'timetable_slots', recordId: slot.id,
    scope: 'SUBJECT_WRITE', offeringId: offering.id, oldValue: slot,
  });
  res.json({ ok: true });
}));
