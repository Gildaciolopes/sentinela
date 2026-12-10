-- CreateEnum
CREATE TYPE "AckChannel" AS ENUM ('DASHBOARD', 'EMAIL_LINK');

-- CreateEnum
CREATE TYPE "RecipientKind" AS ENUM ('USER', 'EMPLOYEE');

-- CreateEnum
CREATE TYPE "NotificationKind" AS ENUM ('OPEN', 'REMINDER', 'CLOSE', 'DIGEST');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('QUEUED', 'SENT', 'SKIPPED', 'FAILED');

-- AlterTable
ALTER TABLE "Alarm" ADD COLUMN     "ackChannel" "AckChannel",
ADD COLUMN     "ackNote" TEXT,
ADD COLUMN     "ackedAt" TIMESTAMP(3),
ADD COLUMN     "ackedByEmployeeId" TEXT,
ADD COLUMN     "ackedByName" TEXT,
ADD COLUMN     "ackedByUserId" TEXT;

-- CreateTable
CREATE TABLE "AckToken" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "alarmId" TEXT NOT NULL,
    "recipientKind" "RecipientKind" NOT NULL,
    "recipientId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AckToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "alarmId" TEXT,
    "recipientKind" "RecipientKind" NOT NULL,
    "recipientId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "kind" "NotificationKind" NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "digestDate" DATE,
    "status" "NotificationStatus" NOT NULL DEFAULT 'QUEUED',
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AckToken_tokenHash_key" ON "AckToken"("tokenHash");

-- CreateIndex
CREATE INDEX "AckToken_tenantId_idx" ON "AckToken"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AckToken_alarmId_recipientKind_recipientId_key" ON "AckToken"("alarmId", "recipientKind", "recipientId");

-- CreateIndex
CREATE INDEX "Notification_tenantId_idx" ON "Notification"("tenantId");

-- CreateIndex
CREATE INDEX "Notification_status_createdAt_idx" ON "Notification"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_alarmId_recipientKind_recipientId_kind_sequenc_key" ON "Notification"("alarmId", "recipientKind", "recipientId", "kind", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_recipientKind_recipientId_kind_digestDate_key" ON "Notification"("recipientKind", "recipientId", "kind", "digestDate");

-- CreateIndex
CREATE UNIQUE INDEX "Alarm_tenantId_id_key" ON "Alarm"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "Alarm" ADD CONSTRAINT "Alarm_ackedByUserId_fkey" FOREIGN KEY ("ackedByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Alarm" ADD CONSTRAINT "Alarm_tenantId_ackedByEmployeeId_fkey" FOREIGN KEY ("tenantId", "ackedByEmployeeId") REFERENCES "Employee"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AckToken" ADD CONSTRAINT "AckToken_tenantId_alarmId_fkey" FOREIGN KEY ("tenantId", "alarmId") REFERENCES "Alarm"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_tenantId_alarmId_fkey" FOREIGN KEY ("tenantId", "alarmId") REFERENCES "Alarm"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

