import { prisma } from '../db.js';
import { ApiError } from '../middleware/errors.js';

export function offeringScopeWhere(user) {
  if (user.role === 'TEACHER') return { staffId: user.staff?.id ?? '__none__' };
  if (user.role === 'HOD') return { course: { departmentId: user.staff?.departmentId ?? '__none__' } };
  return {};
}

export async function loadOfferingForManager(user, offeringId) {
  const offering = await prisma.courseOffering.findUnique({
    where: { id: offeringId },
    include: { course: true, section: true, staff: true, timetable: { orderBy: [{ weekday: 'asc' }, { period: 'asc' }] } },
  });
  if (!offering) throw new ApiError(404, 'Class not found.');
  if (user.role === 'HOD' && offering.course.departmentId !== user.staff?.departmentId) {
    throw new ApiError(403, 'This class is outside your department.');
  }
  if (!['HOD', 'ADMIN'].includes(user.role)) throw new ApiError(403, 'You cannot manage course offerings.');
  return offering;
}

export async function assertSameDepartment(user, course, section, staff) {
  if (course.departmentId !== section.departmentId || course.semester !== section.semester) {
    throw new ApiError(400, 'Course and section must belong to the same department and semester.');
  }
  if (staff.departmentId !== course.departmentId) {
    throw new ApiError(400, 'The teacher must belong to the course department.');
  }
  if (user.role === 'HOD' && course.departmentId !== user.staff?.departmentId) {
    throw new ApiError(403, 'You can only assign classes in your own department.');
  }
}

export async function assertSlotFree(client, { staffId, sectionId, weekday, period, excludeSlotId }) {
  const clash = await client.timetableSlot.findFirst({
    where: {
      weekday,
      period,
      ...(excludeSlotId ? { id: { not: excludeSlotId } } : {}),
      OR: [{ staffId }, { sectionId }],
    },
    include: { staff: { select: { name: true } }, offering: { include: { course: true, section: true } } },
  });
  if (!clash) return;
  if (clash.staffId === staffId) {
    throw new ApiError(
      409,
      `Teacher clash: ${clash.staff.name} already teaches ${clash.offering.course.code} for section ${clash.offering.section.name} at weekday ${weekday}, period ${period}.`,
      { weekday, period, conflictingSlotId: clash.id },
      'TEACHER_SLOT_CLASH',
    );
  }
  throw new ApiError(
    409,
    `Section clash: section ${clash.offering.section.name} already has ${clash.offering.course.code} at weekday ${weekday}, period ${period}.`,
    { weekday, period, conflictingSlotId: clash.id },
    'SECTION_SLOT_CLASH',
  );
}

export async function createSlot(client, offering, { weekday, period, room }, excludeSlotId) {
  await assertSlotFree(client, { staffId: offering.staffId, sectionId: offering.sectionId, weekday, period, excludeSlotId });
  return client.timetableSlot.create({
    data: { offeringId: offering.id, staffId: offering.staffId, sectionId: offering.sectionId, weekday, period, room },
  });
}

export function conflictFromDatabase(error) {
  if (error?.code !== 'P2002') return null;
  const target = Array.isArray(error.meta?.target) ? error.meta.target.join(', ') : String(error.meta?.target || '');
  if (target.includes('staffId')) {
    return new ApiError(409, 'Teacher clash: this teacher is already scheduled in that period.', undefined, 'TEACHER_SLOT_CLASH');
  }
  if (target.includes('sectionId')) {
    return new ApiError(409, 'Section clash: this section already has a class in that period.', undefined, 'SECTION_SLOT_CLASH');
  }
  return new ApiError(409, 'This record conflicts with an existing one.', undefined, 'CONFLICT');
}
