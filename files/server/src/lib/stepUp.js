import crypto from 'node:crypto';
import { prisma } from '../db.js';
import { ApiError } from '../middleware/errors.js';
import { audit } from './audit.js';
import { buildStepUpMessage, getSmsProvider } from './sms.js';

export const STEP_UP_SCOPES = ['ATTENDANCE_WRITE', 'MARKS_WRITE', 'SUBJECT_WRITE'];
export const OTP_TTL_MS = 5 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;

// A verified grant lasts 30 minutes by default (fixed, never extended by use).
// Set STEP_UP_GRANT_TTL_MINUTES to change it.
export const DEFAULT_GRANT_MINUTES = 30;
export function grantTtlMs() {
  const minutes = Number(process.env.STEP_UP_GRANT_TTL_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_GRANT_MINUTES) * 60 * 1000;
}

function preset() {
  return process.env.STEP_UP_OTP_PEPPER || process.env.JWT_ACCESS_SECRET || 'campus-desk-otp';
}

export function hashOtp(code) {
  return crypto.createHash('sha256').update(`${code}:${preset()}`).digest('hex');
}

export function otpMatches(code, storedHash) {
  const left = Buffer.from(hashOtp(String(code)), 'hex');
  const right = Buffer.from(String(storedHash || ''), 'hex');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function generateOtp() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function maskMobile(number) {
  const digits = String(number || '').replace(/\D/g, '');
  return digits.length >= 4 ? `••••••${digits.slice(-4)}` : '••••';
}

function normaliseScope(scope) {
  if (!STEP_UP_SCOPES.includes(scope)) throw new ApiError(400, 'Unknown step-up scope.');
  return scope;
}

export async function createStepUpOtp({ user, scope, ip }) {
  const normalised = normaliseScope(scope);
  const staff = user.staff;
  if (!staff?.mobileNumber || !staff?.mobileVerifiedAt) {
    throw new ApiError(409, 'Register a verified mobile number with an administrator before using step-up verification.', { scope: normalised }, 'MOBILE_NOT_REGISTERED');
  }

  const recent = await prisma.stepUpOtp.findFirst({
    where: { userId: user.id, scope: normalised, createdAt: { gt: new Date(Date.now() - OTP_RESEND_COOLDOWN_MS) } },
    orderBy: { createdAt: 'desc' },
  });
  if (recent) {
    const retryAfter = Math.max(1, Math.ceil((recent.createdAt.getTime() + OTP_RESEND_COOLDOWN_MS - Date.now()) / 1000));
    throw new ApiError(429, `Please wait ${retryAfter}s before requesting another code.`, { retryAfter, scope: normalised }, 'OTP_COOLDOWN');
  }

  const code = generateOtp();
  const otp = await prisma.stepUpOtp.create({
    data: { userId: user.id, scope: normalised, codeHash: hashOtp(code), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
  });

  try {
    await getSmsProvider().send(staff.mobileNumber, buildStepUpMessage(code), code);
  } catch (error) {
    // An undelivered code must not be usable later.
    await prisma.stepUpOtp.update({ where: { id: otp.id }, data: { usedAt: new Date() } });
    await audit({
      userId: user.id,
      action: 'STEP_UP_OTP_DELIVERY_FAILED',
      tableName: 'step_up_otps',
      recordId: otp.id,
      scope: normalised,
      newValue: { scope: normalised, mobile: maskMobile(staff.mobileNumber), ip: ip ?? null, error: error.message },
    });
    throw new ApiError(502, 'The verification SMS could not be sent. Contact an administrator.', { scope: normalised }, 'SMS_DELIVERY_FAILED');
  }

  await audit({
    userId: user.id,
    action: 'STEP_UP_OTP_REQUESTED',
    tableName: 'step_up_otps',
    recordId: otp.id,
    scope: normalised,
    newValue: { scope: normalised, mobile: maskMobile(staff.mobileNumber), expiresAt: otp.expiresAt, ip: ip ?? null },
  });

  return { scope: normalised, expiresAt: otp.expiresAt, expiresIn: Math.round(OTP_TTL_MS / 1000), mobile: maskMobile(staff.mobileNumber) };
}

export async function verifyStepUpOtp({ user, sessionId, scope, code, ip }) {
  const normalised = normaliseScope(scope);
  if (!sessionId) throw new ApiError(401, 'Sign in again before verifying.');

  const otp = await prisma.stepUpOtp.findFirst({
    where: { userId: user.id, scope: normalised, usedAt: null, lockedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });

  if (!otp) {
    await audit({
      userId: user.id,
      action: 'STEP_UP_OTP_FAILED',
      tableName: 'step_up_otps',
      scope: normalised,
      newValue: { scope: normalised, reason: 'EXPIRED_OR_USED', ip: ip ?? null },
    });
    throw new ApiError(400, 'The code is invalid or has expired. Request a new one.', { scope: normalised }, 'OTP_EXPIRED');
  }

  if (!otpMatches(code, otp.codeHash)) {
    const attempts = otp.attempts + 1;
    const lockedAt = attempts >= OTP_MAX_ATTEMPTS ? new Date() : undefined;
    await prisma.stepUpOtp.update({ where: { id: otp.id }, data: { attempts, ...(lockedAt ? { lockedAt } : {}) } });
    await audit({
      userId: user.id,
      action: attempts >= OTP_MAX_ATTEMPTS ? 'STEP_UP_OTP_LOCKED' : 'STEP_UP_OTP_FAILED',
      tableName: 'step_up_otps',
      recordId: otp.id,
      scope: normalised,
      newValue: { scope: normalised, attempts, locked: Boolean(lockedAt), ip: ip ?? null },
    });
    if (lockedAt) throw new ApiError(423, 'Too many incorrect attempts. This code is locked; request a new one.', { scope: normalised }, 'OTP_LOCKED');
    throw new ApiError(401, 'The code is incorrect.', { scope: normalised, attemptsLeft: OTP_MAX_ATTEMPTS - attempts }, 'OTP_INVALID');
  }

  const expiresAt = new Date(Date.now() + grantTtlMs());
  const [grant] = await prisma.$transaction([
    prisma.stepUpGrant.create({ data: { userId: user.id, sessionId, scope: normalised, expiresAt } }),
    prisma.stepUpOtp.update({ where: { id: otp.id }, data: { usedAt: new Date() } }),
  ]);

  await audit({
    userId: user.id,
    action: 'STEP_UP_OTP_VERIFIED',
    tableName: 'step_up_grants',
    recordId: grant.id,
    scope: normalised,
    newValue: { scope: normalised, expiresAt, sessionId, ip: ip ?? null },
  });

  return { grant: { id: grant.id, scope: grant.scope, expiresAt: grant.expiresAt }, expiresAt };
}

export async function revokeStepUpGrants(userId, sessionId) {
  if (!userId) return;
  await prisma.stepUpGrant.updateMany({
    where: { userId, ...(sessionId ? { sessionId } : {}), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

// Sends a one-time code to the staff member's OLD mobile number before an admin replaces it.
export async function createMobileChangeOtp({ userId, staff, actorId, ip }) {
  if (!staff?.mobileNumber || !staff?.mobileVerifiedAt) throw new ApiError(400, 'This staff member has no registered mobile number yet.');
  const recent = await prisma.stepUpOtp.findFirst({
    where: { userId, scope: 'MOBILE_CHANGE', createdAt: { gt: new Date(Date.now() - OTP_RESEND_COOLDOWN_MS) } },
    orderBy: { createdAt: 'desc' },
  });
  if (recent) {
    const retryAfter = Math.max(1, Math.ceil((recent.createdAt.getTime() + OTP_RESEND_COOLDOWN_MS - Date.now()) / 1000));
    throw new ApiError(429, `Please wait ${retryAfter}s before requesting another code.`, { retryAfter }, 'OTP_COOLDOWN');
  }
  const code = generateOtp();
  const otp = await prisma.stepUpOtp.create({
    data: { userId, scope: 'MOBILE_CHANGE', codeHash: hashOtp(code), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
  });
  try {
    await getSmsProvider().send(staff.mobileNumber, buildStepUpMessage(code), code);
  } catch (error) {
    await prisma.stepUpOtp.update({ where: { id: otp.id }, data: { usedAt: new Date() } });
    throw new ApiError(502, 'The verification SMS could not be sent. Contact an administrator.', undefined, 'SMS_DELIVERY_FAILED');
  }
  await audit({
    userId: actorId,
    action: 'MOBILE_CHANGE_OTP_REQUESTED',
    tableName: 'step_up_otps',
    recordId: otp.id,
    newValue: { targetUserId: userId, mobile: maskMobile(staff.mobileNumber), expiresAt: otp.expiresAt, ip: ip ?? null },
  });
  return { mobile: maskMobile(staff.mobileNumber), expiresIn: Math.round(OTP_TTL_MS / 1000) };
}

// Verifies a one-time code sent to a staff member's OLD mobile number before an admin replaces it.
export async function verifyMobileChangeOtp({ targetUserId, code, ip }) {
  const otp = await prisma.stepUpOtp.findFirst({
    where: { userId: targetUserId, scope: 'MOBILE_CHANGE', usedAt: null, lockedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!otp) throw new ApiError(400, 'The code is invalid or has expired. Request a new one.', undefined, 'OTP_EXPIRED');
  if (!otpMatches(code, otp.codeHash)) {
    const attempts = otp.attempts + 1;
    await prisma.stepUpOtp.update({
      where: { id: otp.id },
      data: { attempts, ...(attempts >= OTP_MAX_ATTEMPTS ? { lockedAt: new Date() } : {}) },
    });
    await audit({ userId: targetUserId, action: 'MOBILE_CHANGE_OTP_FAILED', tableName: 'step_up_otps', recordId: otp.id, newValue: { attempts, ip: ip ?? null } });
    throw new ApiError(attempts >= OTP_MAX_ATTEMPTS ? 423 : 401, attempts >= OTP_MAX_ATTEMPTS ? 'Too many incorrect attempts. This code is locked.' : 'The code is incorrect.', undefined, attempts >= OTP_MAX_ATTEMPTS ? 'OTP_LOCKED' : 'OTP_INVALID');
  }
  await prisma.stepUpOtp.update({ where: { id: otp.id }, data: { usedAt: new Date() } });
}
