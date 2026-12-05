import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

if (process.env.NODE_ENV === 'production') throw new Error('Demo seed is disabled in production.');
const db = new PrismaClient();
const password = process.env.DEMO_PASSWORD;
if (!password || password.length < 12 || password.startsWith('replace-')) throw new Error('Set DEMO_PASSWORD to a unique password of at least 12 characters before seeding.');
const passwordHash = await bcrypt.hash(password, 12);

const ACADEMIC_YEAR = '2026-2027';
const DAY_MS = 86400000;

// Demo timetable: section -> [{ course, teacher, weekday, period, room }].
// A teacher deliberately appears in several subjects and sections; no two slots
// share the same teacher+weekday+period or section+weekday+period.
const CS_TEACHING = [
  { code: 'CS401', section: 'A', teacher: 1, weekday: 1, period: 1 },
  { code: 'CS402', section: 'A', teacher: 2, weekday: 1, period: 2 },
  { code: 'CS403', section: 'A', teacher: 1, weekday: 1, period: 3 },
  { code: 'CS401', section: 'B', teacher: 2, weekday: 2, period: 1 },
  { code: 'CS402', section: 'B', teacher: 1, weekday: 2, period: 2 },
  { code: 'CS403', section: 'B', teacher: 2, weekday: 2, period: 3 },
];
const ECE_TEACHING = [
  { code: 'EC401', section: 'A', teacher: 4, weekday: 3, period: 1 },
  { code: 'EC402', section: 'A', teacher: 3, weekday: 3, period: 2 },
  { code: 'EC401', section: 'B', teacher: 3, weekday: 4, period: 1 },
  { code: 'EC402', section: 'B', teacher: 4, weekday: 4, period: 2 },
];

function recentDatesForWeekday(weekday, count = 8) {
  const dates = [];
  const cursor = new Date();
  cursor.setUTCHours(0, 0, 0, 0);
  for (let offset = 0; dates.length < count && offset < 60; offset += 1) {
    const date = new Date(cursor.getTime() - offset * DAY_MS);
    const isoWeekday = date.getUTCDay() === 0 ? 7 : date.getUTCDay();
    if (isoWeekday === weekday) dates.push(date);
  }
  return dates;
}

try {
  const cs = await db.department.upsert({ where: { code: 'CSE' }, update: { name: 'Computer Science & Engineering' }, create: { code: 'CSE', name: 'Computer Science & Engineering' } });
  const ece = await db.department.upsert({ where: { code: 'ECE' }, update: { name: 'Electronics & Communication' }, create: { code: 'ECE', name: 'Electronics & Communication' } });
  const sections = {};
  for (const [department, name] of [[cs, 'A'], [cs, 'B'], [ece, 'A'], [ece, 'B']]) {
    sections[`${department.code}-${name}`] = await db.section.upsert({
      where: { name_semester_departmentId: { name, semester: 4, departmentId: department.id } },
      update: {},
      create: { name, semester: 4, departmentId: department.id },
    });
  }

  // Mobile numbers are admin-provisioned step-up credentials in the demo.
  const faculty = [
    { loginId: 'FAC001', employeeId: 'FAC001', name: 'Ananya Rao', designation: 'Professor', department: cs, mobile: '+919000000001' },
    { loginId: 'FAC002', employeeId: 'FAC002', name: 'Rohan Mehta', designation: 'Associate Professor', department: cs, mobile: '+919000000002' },
    { loginId: 'FAC003', employeeId: 'FAC003', name: 'Priya Nair', designation: 'Assistant Professor', department: cs, mobile: '+919000000003' },
    { loginId: 'FAC004', employeeId: 'FAC004', name: 'Vikram Das', designation: 'Professor', department: ece, mobile: '+919000000004' },
    { loginId: 'FAC005', employeeId: 'FAC005', name: 'Meera Shah', designation: 'Assistant Professor', department: ece, mobile: '+919000000005' },
  ];
  const staffRows = [];
  for (const [i, f] of faculty.entries()) {
    let user = await db.user.findUnique({ where: { loginId: f.loginId } });
    if (!user) user = await db.user.create({ data: { loginId: f.loginId, passwordHash, role: i === 0 || i === 3 ? 'HOD' : 'TEACHER', email: `${f.loginId.toLowerCase()}@demo.college.edu`, forcePasswordChange: true } });
    let staff = await db.staff.findUnique({ where: { employeeId: f.employeeId } });
    if (!staff) staff = await db.staff.create({ data: { userId: user.id, employeeId: f.employeeId, name: f.name, designation: f.designation, departmentId: f.department.id, mobileNumber: f.mobile, mobileVerifiedAt: new Date() } });
    else staff = await db.staff.update({ where: { id: staff.id }, data: { mobileNumber: f.mobile, mobileVerifiedAt: staff.mobileVerifiedAt ?? new Date() } });
    staffRows.push(staff);
  }
  await db.department.update({ where: { id: cs.id }, data: { hodStaffId: staffRows[0].id } });
  await db.department.update({ where: { id: ece.id }, data: { hodStaffId: staffRows[3].id } });
  if (!(await db.user.findUnique({ where: { loginId: 'ADMIN001' } }))) await db.user.create({ data: { loginId: 'ADMIN001', passwordHash, role: 'ADMIN', email: 'admin@demo.college.edu', forcePasswordChange: true } });

  // Admins also use mobile step-up (subject changes), so the admin needs a verified mobile on file.
  // Staff rows need a department, so admins live in a non-teaching "Administration" department.
  const adminUser = await db.user.findUnique({ where: { loginId: 'ADMIN001' } });
  const adminDept = await db.department.upsert({ where: { code: 'ADM' }, update: {}, create: { code: 'ADM', name: 'Administration' } });
  if (!(await db.staff.findUnique({ where: { userId: adminUser.id } }))) {
    await db.staff.create({ data: { userId: adminUser.id, employeeId: 'ADM001', name: 'System Administrator', designation: 'Administrator', departmentId: adminDept.id, mobileNumber: '+919000000000', mobileVerifiedAt: new Date() } });
  }

  // Split each department across two sections so the same course has different teachers.
  const students = [];
  for (let i = 1; i <= 20; i += 1) {
    const isCs = i <= 10;
    const department = isCs ? cs : ece;
    const roll = isCs ? i : i - 10;
    const sectionName = roll <= 5 ? 'A' : 'B';
    const section = sections[`${department.code}-${sectionName}`];
    const usn = `1MJ24${isCs ? 'CS' : 'EC'}${String(roll).padStart(3, '0')}`;
    let student = await db.student.findUnique({ where: { usn } });
    if (!student) {
      const user = await db.user.create({ data: { loginId: usn, passwordHash, role: 'STUDENT', email: `${usn.toLowerCase()}@demo.college.edu`, forcePasswordChange: true } });
      student = await db.student.create({ data: { userId: user.id, usn, name: `${isCs ? 'CSE' : 'ECE'} Student ${String(roll).padStart(2, '0')}`, departmentId: department.id, sectionId: section.id, semester: 4, admissionYear: 2024, phone: `+91 90000${String(i).padStart(5, '0')}` } });
    } else if (student.sectionId !== section.id) {
      student = await db.student.update({ where: { id: student.id }, data: { sectionId: section.id, departmentId: department.id } });
    }
    students.push(student);
  }

  const courses = new Map();
  for (const [department, items] of [[cs, [['CS401', 'Design and Analysis of Algorithms', 4], ['CS402', 'Operating Systems', 4], ['CS403', 'Database Systems', 3]]], [ece, [['EC401', 'Digital Signal Processing', 4], ['EC402', 'Communication Systems', 4]]]]) {
    for (const [code, name, credits] of items) {
      const course = await db.course.upsert({ where: { code }, update: {}, create: { code, name, credits, semester: 4, departmentId: department.id } });
      courses.set(code, course);
    }
  }

  const offerings = [];
  for (const [department, plan] of [[cs, CS_TEACHING], [ece, ECE_TEACHING]]) {
    for (const entry of plan) {
      const course = courses.get(entry.code);
      const section = sections[`${department.code}-${entry.section}`];
      const teacher = staffRows[entry.teacher];
      const offering = await db.courseOffering.upsert({
        where: { courseId_sectionId_academicYear: { courseId: course.id, sectionId: section.id, academicYear: ACADEMIC_YEAR } },
        update: { staffId: teacher.id },
        create: { courseId: course.id, sectionId: section.id, staffId: teacher.id, academicYear: ACADEMIC_YEAR },
      });
      const slot = await db.timetableSlot.upsert({
        where: { offeringId_weekday_period: { offeringId: offering.id, weekday: entry.weekday, period: entry.period } },
        update: { room: `${department.code}-${200 + entry.period}`, staffId: teacher.id, sectionId: section.id },
        create: { offeringId: offering.id, staffId: teacher.id, sectionId: section.id, weekday: entry.weekday, period: entry.period, room: `${department.code}-${200 + entry.period}` },
      });
      offerings.push({ offering, slot, teacher, course, section });
    }
  }

  for (const [index, student] of students.entries()) {
    const suitable = offerings.filter((entry) => entry.offering.sectionId === student.sectionId);
    for (const entry of suitable) {
      for (const date of recentDatesForWeekday(entry.slot.weekday)) {
        await db.attendance.upsert({
          where: { offeringId_studentId_date_period: { offeringId: entry.offering.id, studentId: student.id, date, period: entry.slot.period } },
          update: { slotId: entry.slot.id, markedById: entry.teacher.userId },
          create: { offeringId: entry.offering.id, studentId: student.id, slotId: entry.slot.id, date, period: entry.slot.period, status: (index + date.getUTCDate()) % 9 === 0 ? 'ABSENT' : 'PRESENT', markedById: entry.teacher.userId },
        });
      }
      for (const component of ['IA1', 'IA2']) {
        await db.mark.upsert({
          where: { offeringId_studentId_component: { offeringId: entry.offering.id, studentId: student.id, component } },
          update: {},
          create: { offeringId: entry.offering.id, studentId: student.id, component, score: 15 + (index * 3) % 10, maxScore: 25 },
        });
      }
    }
  }

  for (const department of [cs, ece]) {
    await db.feeStructure.upsert({ where: { departmentId_year_head: { departmentId: department.id, year: 2026, head: 'Tuition Fee' } }, update: {}, create: { departmentId: department.id, year: 2026, head: 'Tuition Fee', amount: 65000 } });
  }
  const admin = await db.user.findUnique({ where: { loginId: 'ADMIN001' } });
  await db.notice.upsert({ where: { id: 'demo-notice-welcome' }, update: {}, create: { id: 'demo-notice-welcome', title: 'Welcome to the new semester', body: 'Check your timetable and course enrollment. Faculty will publish attendance and marks here.', audience: 'ALL', postedById: admin.id } });
  for (const [key, value] of [['attendanceCutoff', '75'], ['academicYear', ACADEMIC_YEAR], ['gradingScale', 'S:90-100, A:80-89, B:70-79, C:60-69, D:50-59, F:0-49']]) {
    await db.academicSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
  }
  console.info(`Seed complete: ${students.length} students, ${faculty.length} faculty, 4 sections, ${courses.size} courses, ${offerings.length} offerings.`);
  console.info('Demo logins: ADMIN001, FAC001–FAC005; all demo accounts use DEMO_PASSWORD.');
  console.info('FAC002 teaches CS401-A, CS402-B and CS403-A; FAC003 teaches CS401-B, CS402-A and CS403-B.');
  console.info(`Student USNs: ${students.map((s) => s.usn).join(', ')}`);
} finally {
  await db.$disconnect();
}
