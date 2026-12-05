import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import EmbeddedPostgres from 'embedded-postgres';

const SERVER_DIR = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const DEMO_PASSWORD = 'CampusDesk-Test-2026!';
const state = {};

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

class Agent {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.grants = new Map();
  }

  async request(method, route, body) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ');
    const response = await fetch(`${this.base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (!value) this.cookies.delete(name); else this.cookies.set(name, value);
    }
    const contentType = response.headers.get('content-type') || '';
    const parsed = contentType.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, body: parsed, headers: response.headers };
  }

  get(route) { return this.request('GET', route); }
  post(route, body = {}) { return this.request('POST', route, body); }
  put(route, body = {}) { return this.request('PUT', route, body); }
  patch(route, body = {}) { return this.request('PATCH', route, body); }

  async login(loginId) {
    const result = await this.post('/auth/login', { loginId, password: DEMO_PASSWORD });
    assert.equal(result.status, 200, `login failed for ${loginId}: ${JSON.stringify(result.body)}`);
    return result;
  }
}

function latestMessageCode() {
  const message = state.DevSmsOutbox[state.DevSmsOutbox.length - 1];
  assert.ok(message, 'expected a development SMS to be logged');
  const match = message.message.match(/\b(\d{6})\b/);
  assert.ok(match, `expected an OTP in: ${message.message}`);
  return match[1];
}

async function moveOtpClockBack(userId, scope) {
  // Tests request several codes quickly; simulating the 60s cooldown passing keeps them deterministic.
  await state.prisma.stepUpOtp.updateMany({
    where: { userId, scope, createdAt: { gt: new Date(Date.now() - 60_000) } },
    data: { createdAt: new Date(Date.now() - 120_000) },
  });
}

async function requestOtp(agent, scope) {
  // Each test logs in fresh and may ask for the same scope within 60 seconds of an earlier test.
  await state.prisma.stepUpOtp.updateMany({
    where: { scope, createdAt: { gt: new Date(Date.now() - 60_000) } },
    data: { createdAt: new Date(Date.now() - 120_000) },
  });
  const result = await agent.post('/auth/step-up/request', { scope });
  assert.equal(result.status, 200, `OTP request failed: ${JSON.stringify(result.body)}`);
  return latestMessageCode();
}

async function ensureGrant(agent, scope) {
  if (agent.grants.has(scope)) return agent.grants.get(scope);
  const code = await requestOtp(agent, scope);
  const result = await agent.post('/auth/step-up/verify', { scope, otp: code });
  assert.equal(result.status, 200, `OTP verify failed: ${JSON.stringify(result.body)}`);
  agent.grants.set(scope, result.body.grant);
  return result.body.grant;
}

function recentDateForWeekday(weekday) {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  for (let i = 0; i < 7; i += 1) {
    const iso = date.getUTCDay() === 0 ? 7 : date.getUTCDay();
    if (iso === weekday) return date.toISOString();
    date.setUTCDate(date.getUTCDate() - 1);
  }
  throw new Error('unreachable');
}

before(async () => {
  const port = await freePort();
  const dbPort = await freePort();
  const dataDir = path.join(os.tmpdir(), `campus-desk-test-${crypto.randomBytes(4).toString('hex')}`);
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port: dbPort,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('college_erp');
  state.pg = pg;

  const databaseUrl = `postgresql://postgres:postgres@localhost:${dbPort}/college_erp?schema=public`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    DEMO_PASSWORD,
    SMS_PROVIDER: 'dev',
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-long-enough-12345',
    JWT_REFRESH_SECRET: 'test-refresh-secret-that-is-different-6789',
    CLIENT_ORIGIN: `http://localhost:${port}`,
    STEP_UP_GRANT_TTL_MINUTES: '30',
  });

  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: process.env,
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [path.join(SERVER_DIR, 'prisma/seed.js')], { cwd: SERVER_DIR, env: process.env, stdio: 'pipe' });

  const { app } = await import('../src/app.js');
  const { prisma } = await import('../src/db.js');
  // Seeded accounts must change their temporary password before using the portal (that rule is
  // enforced by the API and stays on). The tests clear the flag so they can exercise the real features.
  await prisma.user.updateMany({ data: { forcePasswordChange: false } });
  const sms = await import('../src/lib/sms.js');
  state.stepUp = await import('../src/lib/stepUp.js');
  state.prisma = prisma;
  state.DevSmsOutbox = sms.devSmsOutbox;

  await new Promise((resolve) => {
    state.server = app.listen(port, '127.0.0.1', resolve);
  });
  state.base = `http://127.0.0.1:${port}/api/v1`;
  state.agent = () => new Agent(state.base);

  const department = await prisma.department.findUnique({ where: { code: 'CSE' } });
  const ece = await prisma.department.findUnique({ where: { code: 'ECE' } });
  const sections = await prisma.section.findMany({ where: { departmentId: department.id } });
  const eceSections = await prisma.section.findMany({ where: { departmentId: ece.id } });
  const staff = await prisma.staff.findMany({ include: { user: true } });
  const courses = await prisma.course.findMany();
  const byCode = (code) => courses.find((course) => course.code === code);
  state.ids = {
    departmentId: department.id,
    eceDepartmentId: ece.id,
    sectionA: sections.find((section) => section.name === 'A').id,
    sectionB: sections.find((section) => section.name === 'B').id,
    eceSectionA: eceSections.find((section) => section.name === 'A').id,
    fac001: staff.find((item) => item.employeeId === 'FAC001'),
    fac002: staff.find((item) => item.employeeId === 'FAC002'),
    fac003: staff.find((item) => item.employeeId === 'FAC003'),
    fac005: staff.find((item) => item.employeeId === 'FAC005'),
    cs401: byCode('CS401').id,
    cs402: byCode('CS402').id,
    cs403: byCode('CS403').id,
    ec401: byCode('EC401').id,
    offering401A: await prisma.courseOffering.findFirst({ where: { courseId: byCode('CS401').id, sectionId: sections.find((section) => section.name === 'A').id }, include: { timetable: true } }),
    offeringEc401A: await prisma.courseOffering.findFirst({ where: { courseId: byCode('EC401').id, sectionId: eceSections.find((section) => section.name === 'A').id }, include: { timetable: true } }),
    studentA: await prisma.student.findFirst({ where: { sectionId: sections.find((section) => section.name === 'A').id }, orderBy: { usn: 'asc' } }),
    studentsA: await prisma.student.findMany({ where: { sectionId: sections.find((section) => section.name === 'A').id }, orderBy: { usn: 'asc' } }),
    eceStudentsA: await prisma.student.findMany({ where: { sectionId: eceSections.find((section) => section.name === 'A').id }, orderBy: { usn: 'asc' } }),
  };
}, { timeout: 240_000 });

after(async () => {
  if (state.server) await new Promise((resolve) => state.server.close(resolve));
  if (state.prisma) await state.prisma.$disconnect();
  if (state.pg) await state.pg.stop();
});

test('1. student attendance is per subject and has no overall percentage', async () => {
  const student = state.agent();
  await student.login(state.ids.studentA.usn);
  const result = await student.get('/attendance/me');
  assert.equal(result.status, 200);
  const body = result.body;
  assert.equal(Object.hasOwn(body, 'overall'), false);
  assert.equal(Object.hasOwn(body, 'overallPercentage'), false);
  assert.equal(Object.hasOwn(body, 'average'), false);
  assert.ok(Array.isArray(body.items) && body.items.length >= 3);
  for (const item of body.items) {
    assert.ok(item.subject && item.code);
    assert.equal(typeof item.classesHeld, 'number');
    assert.equal(typeof item.classesAttended, 'number');
    assert.equal(typeof item.percentage, 'number');
    assert.equal(Object.hasOwn(item, 'overall'), false);
  }
  const codes = body.items.map((item) => item.code);
  assert.deepEqual([...new Set(codes)].sort(), ['CS401', 'CS402', 'CS403']);
  assert.equal(typeof body.cutoff, 'number');
});

test('2. one teacher holds three subjects across three sections; clashes are 409; ownership is enforced', async () => {
  const admin = state.agent();
  await admin.login('ADMIN001');
  await ensureGrant(admin, 'SUBJECT_WRITE');

  const sectionC = await admin.post('/admin/sections', { name: 'C', semester: 4, departmentId: state.ids.departmentId });
  assert.equal(sectionC.status, 201);
  const sectionD = await admin.post('/admin/sections', { name: 'D', semester: 4, departmentId: state.ids.departmentId });
  assert.equal(sectionD.status, 201);

  const created = {};
  for (const [key, code] of [['c401', 'CS401'], ['c402', 'CS402'], ['c403', 'CS403']]) {
    const result = await admin.post('/offerings', { courseId: state.ids[code.toLowerCase()], sectionId: sectionC.body.section.id, staffId: state.ids.fac002.id, academicYear: '2026-2027', slots: [] });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    created[key] = result.body.offering;
  }
  const teacherOfferings = await state.prisma.courseOffering.findMany({ where: { staffId: state.ids.fac002.id }, include: { course: true } });
  assert.ok(new Set(teacherOfferings.map((item) => item.courseId)).size >= 3);
  assert.ok(new Set(teacherOfferings.map((item) => item.sectionId)).size >= 3);

  // Friday (weekday 5) is free in the seeded timetable, so these slots cannot collide with demo data.
  const slot1 = await admin.post(`/offerings/${created.c401.id}/slots`, { weekday: 5, period: 1, room: 'CSE-301' });
  assert.equal(slot1.status, 201, JSON.stringify(slot1.body));
  const teacherClash = await admin.post(`/offerings/${created.c402.id}/slots`, { weekday: 5, period: 1, room: 'CSE-302' });
  assert.equal(teacherClash.status, 409);
  assert.equal(teacherClash.body.error.code, 'TEACHER_SLOT_CLASH');

  // Different teacher in the same section/time is a section clash.
  const dOffering = await admin.post('/offerings', { courseId: state.ids.cs401, sectionId: sectionD.body.section.id, staffId: state.ids.fac003.id, academicYear: '2026-2027', slots: [] });
  assert.equal(dOffering.status, 201);
  const dSlot = await admin.post(`/offerings/${dOffering.body.offering.id}/slots`, { weekday: 5, period: 1, room: 'CSE-401' });
  assert.equal(dSlot.status, 201);
  // A third teacher who is free at that time, so only the section can clash.
  const dSecond = await admin.post('/offerings', { courseId: state.ids.cs402, sectionId: sectionD.body.section.id, staffId: state.ids.fac001.id, academicYear: '2026-2027', slots: [] });
  assert.equal(dSecond.status, 201);
  const sectionClash = await admin.post(`/offerings/${dSecond.body.offering.id}/slots`, { weekday: 5, period: 1, room: 'CSE-402' });
  assert.equal(sectionClash.status, 409);
  assert.equal(sectionClash.body.error.code, 'SECTION_SLOT_CLASH');

  // A teacher with a valid step-up grant still cannot write to another teacher's offering.
  const other = state.agent();
  await other.login('FAC003');
  await ensureGrant(other, 'ATTENDANCE_WRITE');
  const foreign = await other.post('/attendance', {
    offeringId: created.c401.id,
    slotId: slot1.body.item.id,
    date: recentDateForWeekday(5),
    records: [{ studentId: state.ids.studentA.id, status: 'PRESENT' }],
  });
  assert.equal(foreign.status, 403);
  assert.match(foreign.body.error.message, /not assigned/i);
});

test('3. sensitive writes require step-up and succeed after verification', async () => {
  const teacher = state.agent();
  await teacher.login('FAC002');
  const offering = state.ids.offering401A;
  const slot = offering.timetable[0];
  const records = state.ids.studentsA.map((student) => ({ studentId: student.id, status: 'PRESENT' }));
  const attendancePayload = { offeringId: offering.id, slotId: slot.id, date: recentDateForWeekday(slot.weekday), records };

  const beforeAttendance = await teacher.post('/attendance', attendancePayload);
  assert.equal(beforeAttendance.status, 403);
  assert.equal(beforeAttendance.body.error.code, 'STEP_UP_REQUIRED');
  const beforeMarks = await teacher.put('/marks', { offeringId: offering.id, studentId: state.ids.studentsA[0].id, component: 'IA1', score: 20, maxScore: 25 });
  assert.equal(beforeMarks.status, 403);
  assert.equal(beforeMarks.body.error.code, 'STEP_UP_REQUIRED');

  const admin = state.agent();
  await admin.login('ADMIN001');
  const beforeSubject = await admin.post('/admin/courses', { code: 'TEST101', name: 'Step Up Subject', credits: 3, semester: 4, departmentId: state.ids.departmentId });
  assert.equal(beforeSubject.status, 403);
  assert.equal(beforeSubject.body.error.code, 'STEP_UP_REQUIRED');

  await ensureGrant(teacher, 'ATTENDANCE_WRITE');
  const afterAttendance = await teacher.post('/attendance', attendancePayload);
  assert.equal(afterAttendance.status, 200, JSON.stringify(afterAttendance.body));

  await ensureGrant(teacher, 'MARKS_WRITE');
  const afterMarks = await teacher.put('/marks', { offeringId: offering.id, studentId: state.ids.studentsA[0].id, component: 'IA1', score: 22, maxScore: 25 });
  assert.equal(afterMarks.status, 200, JSON.stringify(afterMarks.body));

  await ensureGrant(admin, 'SUBJECT_WRITE');
  const afterSubject = await admin.post('/admin/courses', { code: 'TEST101', name: 'Step Up Subject', credits: 3, semester: 4, departmentId: state.ids.departmentId });
  assert.equal(afterSubject.status, 201, JSON.stringify(afterSubject.body));
});

test('4. OTP attempts lock, expiry and reuse fail, and grants are scope-bound', async () => {
  const agent = state.agent();
  await agent.login('FAC001');

  const lockedCode = await requestOtp(agent, 'ATTENDANCE_WRITE');
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await agent.post('/auth/step-up/verify', { scope: 'ATTENDANCE_WRITE', otp: lockedCode === '000000' ? '111111' : '000000' });
    assert.equal(wrong.status, 401, `attempt ${attempt}: ${JSON.stringify(wrong.body)}`);
    assert.equal(wrong.body.error.code, 'OTP_INVALID');
  }
  const fifth = await agent.post('/auth/step-up/verify', { scope: 'ATTENDANCE_WRITE', otp: lockedCode === '000000' ? '111111' : '000000' });
  assert.equal(fifth.status, 423);
  assert.equal(fifth.body.error.code, 'OTP_LOCKED');
  const afterLock = await agent.post('/auth/step-up/verify', { scope: 'ATTENDANCE_WRITE', otp: lockedCode });
  assert.equal(afterLock.status, 400);
  assert.equal(afterLock.body.error.code, 'OTP_EXPIRED');

  await moveOtpClockBack(state.ids.fac001.userId, 'ATTENDANCE_WRITE');
  const expiredCode = await requestOtp(agent, 'ATTENDANCE_WRITE');
  const latest = await state.prisma.stepUpOtp.findFirst({ where: { userId: state.ids.fac001.userId, scope: 'ATTENDANCE_WRITE' }, orderBy: { createdAt: 'desc' } });
  await state.prisma.stepUpOtp.update({ where: { id: latest.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const expired = await agent.post('/auth/step-up/verify', { scope: 'ATTENDANCE_WRITE', otp: expiredCode });
  assert.equal(expired.status, 400);
  assert.equal(expired.body.error.code, 'OTP_EXPIRED');

  await moveOtpClockBack(state.ids.fac001.userId, 'MARKS_WRITE');
  const marksCode = await requestOtp(agent, 'MARKS_WRITE');
  const marksGrant = await agent.post('/auth/step-up/verify', { scope: 'MARKS_WRITE', otp: marksCode });
  assert.equal(marksGrant.status, 200);
  const reused = await agent.post('/auth/step-up/verify', { scope: 'MARKS_WRITE', otp: marksCode });
  assert.equal(reused.status, 400);
  assert.equal(reused.body.error.code, 'OTP_EXPIRED');

  const crossScope = await agent.post('/attendance', {
    offeringId: state.ids.offering401A.id,
    slotId: state.ids.offering401A.timetable[0].id,
    date: recentDateForWeekday(state.ids.offering401A.timetable[0].weekday),
    records: [{ studentId: state.ids.studentA.id, status: 'PRESENT' }],
  });
  assert.equal(crossScope.status, 403);
  assert.equal(crossScope.body.error.code, 'STEP_UP_REQUIRED');
});

test('5. a student token is rejected on every protected route even with a copied grant', async () => {
  const teacher = state.agent();
  await teacher.login('FAC002');
  const grant = await ensureGrant(teacher, 'ATTENDANCE_WRITE');
  const student = state.agent();
  await student.login(state.ids.studentA.usn);
  student.cookies.set('x-step-up-grant', grant.id);

  const attempts = [
    ['POST', '/attendance', { offeringId: state.ids.offering401A.id, slotId: state.ids.offering401A.timetable[0].id, date: recentDateForWeekday(1), records: [{ studentId: state.ids.studentA.id, status: 'PRESENT' }] }],
    ['PUT', '/marks', { offeringId: state.ids.offering401A.id, studentId: state.ids.studentA.id, component: 'IA1', score: 10, maxScore: 25 }],
    ['POST', '/admin/courses', { code: 'NOPE101', name: 'Nope', credits: 3, semester: 4, departmentId: state.ids.departmentId }],
    ['POST', '/offerings', { courseId: state.ids.cs401, sectionId: state.ids.sectionA, staffId: state.ids.fac001.id, academicYear: '2026-2027', slots: [] }],
  ];
  for (const [method, route, body] of attempts) {
    const result = await student.request(method, route, body);
    assert.equal(result.status, 403, `${method} ${route} returned ${result.status}`);
  }
});

test('6. grant lifetime, no extension on reuse, and logout revocation', async () => {
  const agent = state.agent();
  await agent.login('FAC005');
  const grant = await ensureGrant(agent, 'ATTENDANCE_WRITE');
  const stored = await state.prisma.stepUpGrant.findUnique({ where: { id: grant.id } });
  const ttlMinutes = (stored.expiresAt.getTime() - stored.createdAt.getTime()) / 60_000;
  assert.ok(ttlMinutes >= 29.5 && ttlMinutes <= 30.5, `expected a 30-minute test grant, got ${ttlMinutes}`);
  const offering = state.ids.offeringEc401A;
  const slot = offering.timetable[0];
  const payload = {
    offeringId: offering.id,
    slotId: slot.id,
    date: recentDateForWeekday(slot.weekday),
    records: state.ids.eceStudentsA.map((student) => ({ studentId: student.id, status: 'PRESENT' })),
  };

  // Minute 29 of a 30-minute grant: still valid.
  await state.prisma.stepUpGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() + 29 * 60_000) } });
  const at29 = await agent.post('/attendance', payload);
  assert.equal(at29.status, 200, JSON.stringify(at29.body));

  // Repeated use does not slide the expiry.
  const beforeRepeat = (await state.prisma.stepUpGrant.findUnique({ where: { id: grant.id } })).expiresAt.getTime();
  await agent.post('/attendance', payload);
  await agent.post('/attendance', payload);
  const afterRepeat = (await state.prisma.stepUpGrant.findUnique({ where: { id: grant.id } })).expiresAt.getTime();
  assert.equal(afterRepeat, beforeRepeat);

  // Minute 31 of the original 30-minute window: expired.
  await state.prisma.stepUpGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  const at31 = await agent.post('/attendance', payload);
  assert.equal(at31.status, 403);
  assert.equal(at31.body.error.code, 'STEP_UP_REQUIRED');

  // Refresh the grant, then log out: the session and its grant are revoked.
  await state.prisma.stepUpGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() + 10 * 60_000) } });
  const loggedOut = await agent.post('/auth/logout', {});
  assert.equal(loggedOut.status, 200);
  const revoked = await state.prisma.stepUpGrant.findUnique({ where: { id: grant.id } });
  assert.ok(revoked.revokedAt, 'grant should be revoked on logout');
  const afterLogout = await agent.post('/attendance', payload);
  assert.equal(afterLogout.status, 401);
});

test('7. a verified grant lasts 30 minutes by default', async () => {
  const saved = process.env.STEP_UP_GRANT_TTL_MINUTES;
  delete process.env.STEP_UP_GRANT_TTL_MINUTES;
  try {
    assert.equal(state.stepUp.grantTtlMs(), 30 * 60 * 1000);
  } finally {
    if (saved !== undefined) process.env.STEP_UP_GRANT_TTL_MINUTES = saved;
  }
});

test('8. HOD marks approval needs OTP verification', async () => {
  const hod = state.agent();
  await hod.login('FAC001');
  const offering = state.ids.offering401A;
  const before = await hod.post(`/marks/approve/${offering.id}`, {});
  assert.equal(before.status, 403);
  assert.equal(before.body.error.code, 'STEP_UP_REQUIRED');

  await moveOtpClockBack(state.ids.fac001.userId, 'MARKS_WRITE');
  await ensureGrant(hod, 'MARKS_WRITE');
  const after = await hod.post(`/marks/approve/${offering.id}`, {});
  // With the grant the request reaches the approval rules. 409 means marks are incomplete, which is fine here.
  assert.ok([200, 409].includes(after.status), JSON.stringify(after.body));
});
