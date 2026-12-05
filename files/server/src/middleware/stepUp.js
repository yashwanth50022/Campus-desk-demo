import { prisma } from '../db.js';
import { ApiError, asyncHandler } from './errors.js';

// Every sensitive write must present a live grant for exactly this scope, for this
// user, in this login session. Grants last 30 minutes, are never extended by use, and
// are revoked when the session ends (logout / password reset).
export function requireStepUp(scope) {
  return asyncHandler(async (req, _res, next) => {
    const auth = req.auth;
    if (!auth || !['TEACHER', 'HOD', 'ADMIN'].includes(auth.role)) {
      throw new ApiError(403, 'A staff session with mobile verification is required for this action.', { scope }, 'STEP_UP_REQUIRED');
    }
    if (!auth.sid) throw new ApiError(403, 'Sign in again to verify your mobile number.', { scope }, 'STEP_UP_REQUIRED');

    const grant = await prisma.stepUpGrant.findFirst({
      where: { userId: auth.sub, sessionId: auth.sid, scope, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!grant) {
      throw new ApiError(403, `Verify your mobile number to continue (${scope}).`, { scope }, 'STEP_UP_REQUIRED');
    }
    req.stepUp = grant;
    next();
  });
}
