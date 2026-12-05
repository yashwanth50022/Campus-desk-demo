import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../db.js';
import { authenticate, getActor, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler } from '../middleware/errors.js';
import { validateBody } from '../middleware/validate.js';
import { requireStepUp } from '../middleware/stepUp.js';
import { audit } from '../lib/audit.js';
import { maskMobile, createMobileChangeOtp, verifyMobileChangeOtp } from '../lib/stepUp.js';

export const adminRouter = Router();
adminRouter.use(authenticate, requireRole('ADMIN'));

adminRouter.get('/overview', asyncHandler(async (_req,res) => {
  const [students, staff, departments, courses, sections, unpaid] = await Promise.all([
    prisma.student.count(), prisma.staff.count({ where: { user: { role: { in: ['TEACHER', 'HOD'] } } } }), prisma.department.count({ where: { code: { not: 'ADM' } } }), prisma.course.count(), prisma.section.count(),
    prisma.student.findMany({ include: { department: { include: { feeStructures: { where: { year: Number(process.env.ACADEMIC_YEAR_START)||new Date().getFullYear() } } } }, feePayments: { where: { feeStructure: { year: Number(process.env.ACADEMIC_YEAR_START)||new Date().getFullYear() } } } } }),
  ]);
  const due = unpaid.reduce((sum, student) => sum + student.department.feeStructures.filter((f) => f.year === (Number(process.env.ACADEMIC_YEAR_START)||new Date().getFullYear())).reduce((subtotal, f) => subtotal + f.amount, 0) - student.feePayments.reduce((subtotal, p) => subtotal + p.amount, 0), 0);
  res.json({ students, staff, departments, courses, sections, feeDue: Math.max(0, due) });
}));
adminRouter.get('/users', asyncHandler(async (_req,res) => {
  const items = await prisma.user.findMany({ select: { id: true, loginId: true, role: true, email: true, isActive: true, createdAt: true, student: { select: { name: true, usn: true } }, staff: { select: { id:true, name: true, employeeId: true, departmentId:true, designation:true, mobileNumber: true, mobileVerifiedAt: true } } }, orderBy: { createdAt: 'desc' }, take: 300 });
  res.json({ items });
}));
adminRouter.post('/users', validateBody(z.object({ loginId: z.string().trim().min(3).max(40), password: z.string().min(12).max(128), role: z.enum(['STUDENT','TEACHER','HOD','ADMIN']), email: z.string().email().optional(), name: z.string().trim().min(2).max(100), usn: z.string().trim().optional(), employeeId: z.string().trim().optional(), departmentId: z.string().optional(), sectionId: z.string().optional(), semester: z.number().int().min(1).max(8).optional(), admissionYear: z.number().int().optional(), designation: z.string().trim().optional(), mobileNumber: z.string().trim().regex(/^\+[1-9]\d{9,14}$/).optional() })), asyncHandler(async (req,res) => {
  const actor = await getActor(req); const input = req.body;
  if (input.role === 'STUDENT' && (!input.usn || !input.departmentId || !input.sectionId || !input.semester || !input.admissionYear)) throw new ApiError(400, 'Student USN, department, section, semester, and admission year are required.');
  if (['TEACHER','HOD'].includes(input.role) && (!input.employeeId || !input.departmentId)) throw new ApiError(400, 'Staff employee ID and department are required.');
  const passwordHash = await bcrypt.hash(input.password, 12);
  if (input.role === 'STUDENT') {
    const section = await prisma.section.findUnique({ where: { id: input.sectionId } });
    if (!section || section.departmentId !== input.departmentId || section.semester !== input.semester) throw new ApiError(400, 'Student department, section, and semester must match.');
  }
  if (['TEACHER','HOD'].includes(input.role) && !await prisma.department.findUnique({where:{id:input.departmentId}})) throw new ApiError(400, 'Select an existing department.');
  // Admins need a verified mobile for step-up OTPs, which lives on a staff row in the Administration department.
  const adminDept = input.role === 'ADMIN' && input.mobileNumber
    ? await prisma.department.upsert({ where: { code: 'ADM' }, update: {}, create: { code: 'ADM', name: 'Administration' } })
    : null;
  const user = await prisma.user.create({ data: { loginId: input.loginId, passwordHash, role: input.role, email: input.email, forcePasswordChange: true,
    ...(adminDept ? { staff: { create: { employeeId: input.employeeId || input.loginId, name: input.name, designation: 'Administrator', departmentId: adminDept.id, mobileNumber: input.mobileNumber, mobileVerifiedAt: new Date() } } } : {}),
    ...(input.role === 'STUDENT' ? { student: { create: { usn: input.usn, name: input.name, departmentId: input.departmentId, sectionId: input.sectionId, semester: input.semester, admissionYear: input.admissionYear } } } : {}),
    ...(['TEACHER','HOD'].includes(input.role) ? { staff: { create: { employeeId: input.employeeId, name: input.name, designation: input.designation || input.role, departmentId: input.departmentId, mobileNumber: input.mobileNumber, mobileVerifiedAt: input.mobileNumber ? new Date() : null } } } : {}),
  }, select: { id:true, loginId:true, role:true, email:true, isActive:true, forcePasswordChange:true, student:{select:{id:true,usn:true,name:true,departmentId:true,sectionId:true,semester:true,admissionYear:true}}, staff:{select:{id:true,employeeId:true,name:true,designation:true,departmentId:true,mobileNumber:true,mobileVerifiedAt:true}} } });
  if(input.role==='HOD'&&user.staff)await prisma.department.update({where:{id:input.departmentId},data:{hodStaffId:user.staff.id}});
  await audit({ userId: actor.id, action: 'USER_CREATED', tableName: 'users', recordId: user.id, newValue: user });
  res.status(201).json({ user });
}));
adminRouter.patch('/users/:id/status', validateBody(z.object({ isActive: z.boolean() })), asyncHandler(async (req,res) => {
  const actor = await getActor(req);
  if (req.params.id === actor.id && !req.body.isActive) throw new ApiError(400, 'You cannot deactivate your own account.');
  const old = await prisma.user.findUnique({ where: { id: req.params.id }, select: { isActive: true } });
  if (!old) throw new ApiError(404, 'User not found.');
  const user = await prisma.user.update({ where: { id: req.params.id }, data: { isActive: req.body.isActive, refreshTokenHash: req.body.isActive ? undefined : null }, select: { id:true, loginId:true, role:true, isActive:true } });
  await audit({ userId: actor.id, action: 'USER_STATUS_CHANGED', tableName: 'users', recordId: user.id, oldValue: old, newValue: { isActive: user.isActive } });
  res.json({ user });
}));
adminRouter.get('/departments', asyncHandler(async (_req,res) => res.json({ items: await prisma.department.findMany({ include: { feeStructures:true, _count: { select: { students:true, staff:true, courses:true } } }, orderBy: { name:'asc' } }) })));
adminRouter.post('/departments', validateBody(z.object({ code:z.string().trim().min(2).max(12).toUpperCase(), name:z.string().trim().min(2).max(100) })), asyncHandler(async (req,res) => {
  const user = await getActor(req); const department = await prisma.department.create({ data:req.body });
  await audit({ userId:user.id, action:'DEPARTMENT_CREATED', tableName:'departments', recordId:department.id, newValue:department });
  res.status(201).json({ department });
}));
adminRouter.get('/courses', asyncHandler(async (_req,res) => res.json({ items: await prisma.course.findMany({ include:{ department:true }, orderBy:{ code:'asc' } }) })));
adminRouter.post('/courses', requireStepUp('SUBJECT_WRITE'), validateBody(z.object({ code:z.string().trim().min(2).max(20).toUpperCase(), name:z.string().trim().min(2).max(120), credits:z.number().int().min(1).max(10), semester:z.number().int().min(1).max(8), departmentId:z.string() })), asyncHandler(async (req,res) => {
 const actor=await getActor(req);const course=await prisma.course.create({ data:req.body });await audit({userId:actor.id,action:'COURSE_CREATED',tableName:'courses',recordId:course.id,scope:'SUBJECT_WRITE',newValue:course});res.status(201).json({ course });
}));
adminRouter.get('/sections', asyncHandler(async (_req,res) => res.json({ items: await prisma.section.findMany({ include:{ department:true, _count:{select:{students:true}} }, orderBy:[{semester:'asc'},{name:'asc'}] }) })));
adminRouter.post('/sections', validateBody(z.object({ name:z.string().trim().min(1).max(20), semester:z.number().int().min(1).max(8), departmentId:z.string() })), asyncHandler(async (req,res) => {
 const actor=await getActor(req);const section=await prisma.section.create({ data:req.body });await audit({userId:actor.id,action:'SECTION_CREATED',tableName:'sections',recordId:section.id,newValue:section});res.status(201).json({ section });
}));
adminRouter.post('/offerings', requireStepUp('SUBJECT_WRITE'), validateBody(z.object({ courseId:z.string(), sectionId:z.string(), staffId:z.string(), academicYear:z.string().regex(/^\d{4}-\d{4}$/) })), asyncHandler(async (req,res) => {
 const actor=await getActor(req);const [course,section,staff]=await Promise.all([prisma.course.findUnique({where:{id:req.body.courseId}}),prisma.section.findUnique({where:{id:req.body.sectionId}}),prisma.staff.findUnique({where:{id:req.body.staffId}})]);if(!course||!section||!staff||course.departmentId!==section.departmentId||course.departmentId!==staff.departmentId||course.semester!==section.semester)throw new ApiError(400,'Course, section, and faculty must belong to the same department and semester.');const offering=await prisma.courseOffering.create({ data:req.body });await audit({userId:actor.id,action:'COURSE_OFFERING_CREATED',tableName:'course_offerings',recordId:offering.id,scope:'SUBJECT_WRITE',offeringId:offering.id,newValue:offering});res.status(201).json({ offering });
}));

// Admin-managed verified mobile number. Changing an existing number requires a code
// sent to the OLD number; staff can never edit it themselves.
adminRouter.post('/staff/:staffId/mobile/request', asyncHandler(async (req,res) => {
  const actor = await getActor(req);
  const staff = await prisma.staff.findUnique({ where: { id: req.params.staffId }, include: { user: true } });
  if (!staff) throw new ApiError(404, 'Staff member not found.');
  if (!staff.mobileNumber || !staff.mobileVerifiedAt) throw new ApiError(400, 'This staff member has no registered mobile number yet.');
  const result = await createMobileChangeOtp({ userId: staff.userId, staff, actorId: actor.id, ip: req.ip });
  res.json({ ok: true, ...result });
}));
adminRouter.patch('/staff/:staffId/mobile', validateBody(z.object({ mobileNumber: z.string().trim().regex(/^\+[1-9]\d{9,14}$/), otp: z.string().regex(/^\d{6}$/).optional() })), asyncHandler(async (req,res) => {
  const actor = await getActor(req);
  const staff = await prisma.staff.findUnique({ where: { id: req.params.staffId } });
  if (!staff) throw new ApiError(404, 'Staff member not found.');
  const hasExisting = Boolean(staff.mobileNumber && staff.mobileVerifiedAt);
  if (hasExisting && staff.mobileNumber !== req.body.mobileNumber) {
    if (!req.body.otp) throw new ApiError(400, 'Enter the OTP sent to the old mobile number.', { mobileMasked: maskMobile(staff.mobileNumber) }, 'MOBILE_CHANGE_OTP_REQUIRED');
    await verifyMobileChangeOtp({ targetUserId: staff.userId, code: req.body.otp, ip: req.ip });
  }
  const updated = await prisma.staff.update({ where: { id: staff.id }, data: { mobileNumber: req.body.mobileNumber, mobileVerifiedAt: new Date() } });
  await audit({ userId: actor.id, action: hasExisting ? 'STAFF_MOBILE_CHANGED' : 'STAFF_MOBILE_SET', tableName: 'staff', recordId: staff.id, oldValue: hasExisting ? { mobile: maskMobile(staff.mobileNumber) } : null, newValue: { mobile: maskMobile(updated.mobileNumber) } });
  res.json({ staff: { id: updated.id, name: updated.name, mobileMasked: maskMobile(updated.mobileNumber), mobileVerifiedAt: updated.mobileVerifiedAt } });
}));
adminRouter.get('/audit', asyncHandler(async (req,res) => {
 const items=await prisma.auditLog.findMany({ include:{user:{select:{loginId:true,role:true}}}, orderBy:{at:'desc'}, take:200 }); res.json({items});
}));
adminRouter.get('/settings', asyncHandler(async (_req,res)=>{const items=await prisma.academicSetting.findMany({orderBy:{key:'asc'}});res.json({items:Object.fromEntries(items.map(({key,value})=>[key,value]))});}));
adminRouter.put('/settings', validateBody(z.object({ attendanceCutoff:z.number().min(1).max(100), gradingScale:z.string().max(1000), academicYear:z.string().regex(/^\d{4}-\d{4}$/) })), asyncHandler(async (req,res) => {
 const user=await getActor(req); const pairs=Object.entries(req.body);
 await prisma.$transaction(pairs.map(([key,value])=>prisma.academicSetting.upsert({where:{key},update:{value:String(value)},create:{key,value:String(value)}})));
 await audit({userId:user.id,action:'ACADEMIC_SETTINGS_UPDATED',tableName:'academic_settings',newValue:req.body}); res.json({ok:true});
}));
