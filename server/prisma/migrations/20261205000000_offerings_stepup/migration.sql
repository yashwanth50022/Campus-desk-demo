-- Upgrade for course offerings, per-slot attendance and mobile step-up OTPs.
-- Existing rows are preserved: new slot columns are added nullable, backfilled from the
-- offering that already owns each slot, then made NOT NULL.

-- CreateEnum
CREATE TYPE "StepUpScope" AS ENUM ('ATTENDANCE_WRITE', 'MARKS_WRITE', 'SUBJECT_WRITE', 'MOBILE_CHANGE');

-- AlterTable: session binding for step-up grants
ALTER TABLE "User" ADD COLUMN "sessionId" TEXT;

-- AlterTable: admin-managed verified mobile number for staff
ALTER TABLE "Staff" ADD COLUMN "mobileNumber" TEXT,
ADD COLUMN "mobileVerifiedAt" TIMESTAMP(3);

-- AlterTable: attendance records can reference the exact timetable slot
ALTER TABLE "Attendance" ADD COLUMN "slotId" TEXT;

-- AlterTable: slot ownership is denormalised so the database can enforce double-booking rules
ALTER TABLE "TimetableSlot" ADD COLUMN "sectionId" TEXT,
ADD COLUMN "staffId" TEXT;

UPDATE "TimetableSlot" AS slot
SET "staffId" = offering."staffId",
    "sectionId" = offering."sectionId"
FROM "CourseOffering" AS offering
WHERE slot."offeringId" = offering."id";

ALTER TABLE "TimetableSlot" ALTER COLUMN "sectionId" SET NOT NULL,
ALTER COLUMN "staffId" SET NOT NULL;

-- Backfill the slot reference on attendance rows that match an existing slot.
-- Legacy rows with no matching slot stay linked to their offering (slotId remains NULL).
UPDATE "Attendance" AS attendance
SET "slotId" = slot."id"
FROM "TimetableSlot" AS slot
WHERE attendance."slotId" IS NULL
  AND slot."offeringId" = attendance."offeringId"
  AND slot."period" = attendance."period"
  AND slot."weekday" = EXTRACT(ISODOW FROM attendance."date")::int;

-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN "offeringId" TEXT,
ADD COLUMN "scope" "StepUpScope";

-- CreateTable
CREATE TABLE "StepUpOtp" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" "StepUpScope" NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "lockedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StepUpOtp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StepUpGrant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "scope" "StepUpScope" NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StepUpGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StepUpOtp_userId_scope_createdAt_idx" ON "StepUpOtp"("userId", "scope", "createdAt");

-- CreateIndex
CREATE INDEX "StepUpGrant_userId_sessionId_scope_expiresAt_idx" ON "StepUpGrant"("userId", "sessionId", "scope", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Staff_mobileNumber_key" ON "Staff"("mobileNumber");

-- CreateIndex
CREATE INDEX "Attendance_slotId_idx" ON "Attendance"("slotId");

-- Data safety: refuse to create the double-booking indexes while legacy conflicts exist.
-- Nothing is deleted; an administrator must resolve the listed conflicts and rerun the migration.
DO $$
DECLARE
  conflicts TEXT;
BEGIN
  SELECT string_agg(conflict, '; ')
  INTO conflicts
  FROM (
    SELECT format('teacher %s at weekday %s period %s', "staffId", "weekday", "period") AS conflict
    FROM "TimetableSlot"
    GROUP BY "staffId", "weekday", "period"
    HAVING count(*) > 1
  ) teacher_conflicts;

  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'Existing timetable teacher clashes must be resolved first: %', conflicts;
  END IF;

  SELECT string_agg(conflict, '; ')
  INTO conflicts
  FROM (
    SELECT format('section %s at weekday %s period %s', "sectionId", "weekday", "period") AS conflict
    FROM "TimetableSlot"
    GROUP BY "sectionId", "weekday", "period"
    HAVING count(*) > 1
  ) section_conflicts;

  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'Existing timetable section clashes must be resolved first: %', conflicts;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "TimetableSlot_staffId_weekday_period_key" ON "TimetableSlot"("staffId", "weekday", "period");

-- CreateIndex
CREATE UNIQUE INDEX "TimetableSlot_sectionId_weekday_period_key" ON "TimetableSlot"("sectionId", "weekday", "period");

-- CreateIndex
CREATE INDEX "AuditLog_offeringId_at_idx" ON "AuditLog"("offeringId", "at");

-- AddForeignKey
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "TimetableSlot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimetableSlot" ADD CONSTRAINT "TimetableSlot_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimetableSlot" ADD CONSTRAINT "TimetableSlot_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "Section"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StepUpOtp" ADD CONSTRAINT "StepUpOtp_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StepUpGrant" ADD CONSTRAINT "StepUpGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
