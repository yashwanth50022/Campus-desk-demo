
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import {
  authenticate,
  assertOfferingAccess,
  getActor,
  requireRole
} from '../middleware/auth.js';
import { ApiError, asyncHandler } from '../middleware/errors.js';
import { validateBody } from '../middleware/validate.js';
import { requireStepUp } from '../middleware/stepUp.js';
import { audit } from '../lib/audit.js';

export const attendanceRouter = Router();

attendanceRouter.use(authenticate);

const CAMPUS_TIME_ZONE = 'Asia/Kolkata';

function campusToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CAMPUS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

const markSchema = z.object({
  offeringId: z.string().min(1),
  slotId: z.string().min(1),
  date: z.string().datetime(),
  records: z.array(
    z.object({
      studentId: z.string().min(1),
      status: z.enum(['PRESENT', 'ABSENT', 'LATE'])
    })
  ).min(1).max(200)
});

async function attendanceCutoff() {
  const setting = await prisma.academicSetting.findUnique({
    where: { key: 'attendanceCutoff' }
  });

  return Math.min(100, Math.max(1, Number(setting?.value) || 75));
}

// Only historical attendance submissions require step-up verification.
const historicalAttendanceStepUp = (req, res, next) => {
  const selectedDate = new Date(req.body.date)
    .toISOString()
    .slice(0, 10);

  if (selectedDate < campusToday()) {
    return requireStepUp('ATTENDANCE_WRITE')(req, res, next);
  }

  return next();
};

// Student attendance overview.
attendanceRouter.get(
  '/me',
  requireRole('STUDENT'),
  asyncHandler(async (req, res) => {
    const user = await getActor(req);

    const [offerings, cutoff] = await Promise.all([
      prisma.courseOffering.findMany({
        where: {
          sectionId: user.student.sectionId,
          section: { semester: user.student.semester }
        },
        include: {
          course: true,
          section: true,
          staff: { select: { name: true } }
        },
        orderBy: { course: { code: 'asc' } }
      }),
      attendanceCutoff()
    ]);

    const records = await prisma.attendance.findMany({
      where: {
        studentId: user.student.id,
        offeringId: {
          in: offerings.map(offering => offering.id)
        }
      },
      orderBy: { date: 'desc' },
      take: 250
    });

    const byOffering = new Map();

    for (const row of records) {
      const bucket = byOffering.get(row.offeringId) ?? {
        held: 0,
        attended: 0
      };

      bucket.held += 1;

      if (row.status !== 'ABSENT') {
        bucket.attended += 1;
      }

      byOffering.set(row.offeringId, bucket);
    }

    const items = offerings.map(offering => {
      const bucket = byOffering.get(offering.id) ?? {
        held: 0,
        attended: 0
      };

      const percentage = bucket.held
        ? Math.round((bucket.attended / bucket.held) * 100)
        : 0;

      return {
        offeringId: offering.id,
        subject: offering.course.name,
        code: offering.course.code,
        sectionId: offering.sectionId,
        section: offering.section.name,
        semester: offering.section.semester,
        academicYear: offering.academicYear,
        teacher: offering.staff?.name ?? null,
        classesHeld: bucket.held,
        classesAttended: bucket.attended,
        percentage,
        belowCutoff: bucket.held > 0 && percentage < cutoff
      };
    });

    res.json({
      items,
      cutoff,
      history: records.map(row => {
        const offering = offerings.find(
          item => item.id === row.offeringId
        );

        return {
          id: row.id,
          date: row.date,
          period: row.period,
          status: row.status,
          offeringId: row.offeringId,
          subject: offering?.course.name ?? null,
          code: offering?.course.code ?? null
        };
      })
    });
  })
);

// Class roster, attendance totals and optionally saved statuses
// for a particular date and timetable slot.
attendanceRouter.get(
  '/class/:offeringId',
  requireRole('TEACHER', 'HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const user = await getActor(req);
    const offering = await assertOfferingAccess(
      user,
      req.params.offeringId
    );

    const cutoff = await attendanceCutoff();

    let selectedDate = null;
    let selectedSlot = null;
    let selectedRecords = [];

    const hasDate = Boolean(req.query.date);
    const hasSlot = Boolean(req.query.slotId);

    if (hasDate !== hasSlot) {
      throw new ApiError(
        400,
        'Both date and slotId are required to load saved attendance.'
      );
    }

    if (hasDate && hasSlot) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
        throw new ApiError(400, 'Invalid attendance date.');
      }

      selectedDate = new Date(`${req.query.date}T00:00:00.000Z`);

      if (
        Number.isNaN(selectedDate.getTime()) ||
        selectedDate.toISOString().slice(0, 10) !== req.query.date
      ) {
        throw new ApiError(400, 'Invalid attendance date.');
      }

      selectedSlot = await prisma.timetableSlot.findUnique({
        where: { id: req.query.slotId }
      });

      if (
        !selectedSlot ||
        selectedSlot.offeringId !== offering.id
      ) {
        throw new ApiError(
          400,
          'Select a valid timetable slot for this offering.'
        );
      }

      selectedRecords = await prisma.attendance.findMany({
        where: {
          offeringId: offering.id,
          date: selectedDate,
          period: selectedSlot.period
        },
        select: {
          studentId: true,
          status: true
        }
      });
    }

    const students = await prisma.student.findMany({
      where: { sectionId: offering.sectionId },
      include: {
        attendance: {
          where: { offeringId: offering.id }
        }
      },
      orderBy: { usn: 'asc' }
    });

    const selectedStatus = new Map(
      selectedRecords.map(record => [
        record.studentId,
        record.status
      ])
    );

    res.json({
      cutoff,
      offering: {
        id: offering.id,
        code: offering.course.code,
        subject: offering.course.name,
        section: offering.section.name,
        semester: offering.section.semester,
        teacher: offering.staff?.name ?? null
      },
      selectedDate: req.query.date ?? null,
      selectedPeriod: selectedSlot?.period ?? null,
      items: students.map(student => {
        const present = student.attendance.filter(
          entry => entry.status !== 'ABSENT'
        ).length;

        const total = student.attendance.length;

        return {
          id: student.id,
          usn: student.usn,
          name: student.name,
          present,
          total,
          percentage: total
            ? Math.round((present / total) * 100)
            : 0,
          status: selectedStatus.get(student.id) ?? null
        };
      })
    });
  })
);

// Save attendance. Historical dates require a valid 30-minute grant.
attendanceRouter.post(
  '/',
  requireRole('TEACHER', 'HOD', 'ADMIN'),
  validateBody(markSchema),
  historicalAttendanceStepUp,
  asyncHandler(async (req, res) => {
    const user = await getActor(req);

    const offering = await assertOfferingAccess(
      user,
      req.body.offeringId
    );

    const slot = await prisma.timetableSlot.findUnique({
      where: { id: req.body.slotId }
    });

    if (!slot || slot.offeringId !== offering.id) {
      throw new ApiError(
        400,
        'Select a valid timetable slot for this offering.'
      );
    }

    const date = new Date(req.body.date);

    if (Number.isNaN(date.getTime())) {
      throw new ApiError(400, 'Invalid attendance date.');
    }

    // SQL DATE values are stored at UTC midnight.
    date.setUTCHours(0, 0, 0, 0);

    const selectedDate = date.toISOString().slice(0, 10);
    const today = campusToday();

    if (selectedDate > today) {
      throw new ApiError(
        400,
        'Attendance cannot be marked for a future date.'
      );
    }

    const isoWeekday = date.getUTCDay() === 0
      ? 7
      : date.getUTCDay();

    if (isoWeekday !== slot.weekday) {
      throw new ApiError(
        400,
        `This slot is scheduled for weekday ${slot.weekday}; the selected date is weekday ${isoWeekday}.`
      );
    }

    const studentIds = req.body.records.map(
      record => record.studentId
    );

    const students = await prisma.student.findMany({
      where: {
        id: { in: studentIds },
        sectionId: offering.sectionId
      },
      select: { id: true }
    });

    if (
      students.length !== req.body.records.length ||
      new Set(studentIds).size !== students.length
    ) {
      throw new ApiError(
        400,
        'Attendance includes duplicate or unassigned students.'
      );
    }

    const existing = await prisma.attendance.findMany({
      where: {
        offeringId: offering.id,
        studentId: { in: studentIds },
        date,
        period: slot.period
      }
    });

    const result = await prisma.$transaction(
      req.body.records.map(record =>
        prisma.attendance.upsert({
          where: {
            offeringId_studentId_date_period: {
              offeringId: offering.id,
              studentId: record.studentId,
              date,
              period: slot.period
            }
          },
          update: {
            status: record.status,
            markedById: user.id,
            slotId: slot.id
          },
          create: {
            offeringId: offering.id,
            studentId: record.studentId,
            date,
            period: slot.period,
            status: record.status,
            markedById: user.id,
            slotId: slot.id
          }
        })
      )
    );

    await audit({
      userId: user.id,
      action: 'ATTENDANCE_MARKED',
      tableName: 'attendance',
      scope: 'ATTENDANCE_WRITE',
      offeringId: offering.id,
      oldValue: existing.map(({ studentId, status }) => ({
        studentId,
        status
      })),
      newValue: {
        offeringId: offering.id,
        offering: offering.course.code,
        slotId: slot.id,
        date,
        period: slot.period,
        records: req.body.records
      }
    });

    res.json({
      ok: true,
      count: result.length,
      historical: selectedDate < today
    });
  })
);

// Available classes for the current staff member.
attendanceRouter.get(
  '/classes',
  requireRole('TEACHER', 'HOD', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const user = await getActor(req);

    const where = user.role === 'TEACHER'
      ? { staffId: user.staff.id }
      : user.role === 'HOD'
      ? { course: { departmentId: user.staff.departmentId } }
      : {};

    const items = await prisma.courseOffering.findMany({
      where,
      include: {
        course: true,
        section: true,
        staff: { select: { id: true, name: true } },
        timetable: {
          orderBy: [
            { weekday: 'asc' },
            { period: 'asc' }
          ]
        }
      },
      orderBy: [
        { section: { semester: 'asc' } },
        { course: { code: 'asc' } },
        { section: { name: 'asc' } }
      ]
    });

    res.json({ items });
  })
);
