import { prisma } from '../db.js';

export async function audit({ userId, action, tableName, recordId, scope, offeringId, oldValue, newValue }) {
  await prisma.auditLog.create({ data: {
    userId: userId ?? null,
    action,
    tableName,
    recordId: recordId ?? null,
    scope: scope ?? null,
    offeringId: offeringId ?? null,
    oldValue: oldValue ?? undefined,
    newValue: newValue ?? undefined,
  } });
}
