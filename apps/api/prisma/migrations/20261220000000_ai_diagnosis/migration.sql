-- CreateEnum
CREATE TYPE "AiStatus" AS ENUM ('ok', 'failed', 'refused', 'budget_exceeded');

-- CreateEnum
CREATE TYPE "AiQuestionStatus" AS ENUM ('pending', 'answered', 'failed', 'budget_exceeded');

-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'WEEKLY';

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "weeklyReportId" TEXT;

-- CreateTable
CREATE TABLE "AiDiagnosis" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "alarmId" TEXT NOT NULL,
    "status" "AiStatus" NOT NULL,
    "failureReason" TEXT,
    "causeCategory" TEXT,
    "likelyCause" TEXT,
    "urgency" TEXT,
    "recommendedAction" TEXT,
    "confidence" DOUBLE PRECISION,
    "evidence" TEXT[],
    "model" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiDiagnosis_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WeeklyReport" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "weekStart" DATE NOT NULL,
    "summary" TEXT NOT NULL,
    "highlights" JSONB NOT NULL,
    "risks" JSONB NOT NULL,
    "actions" JSONB NOT NULL,
    "equipment" JSONB NOT NULL,
    "model" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WeeklyReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiQuestion" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "status" "AiQuestionStatus" NOT NULL DEFAULT 'pending',
    "failureReason" TEXT,
    "answer" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "AiQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiUsage" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cacheReadTokens" INTEGER NOT NULL,
    "cacheWriteTokens" INTEGER NOT NULL,
    "costUsd" DECIMAL(12,6) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiDiagnosis_tenantId_idx" ON "AiDiagnosis"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AiDiagnosis_alarmId_key" ON "AiDiagnosis"("alarmId");

-- CreateIndex
CREATE UNIQUE INDEX "AiDiagnosis_tenantId_alarmId_key" ON "AiDiagnosis"("tenantId", "alarmId");

-- CreateIndex
CREATE INDEX "WeeklyReport_tenantId_siteId_weekStart_idx" ON "WeeklyReport"("tenantId", "siteId", "weekStart");

-- CreateIndex
CREATE UNIQUE INDEX "WeeklyReport_siteId_weekStart_key" ON "WeeklyReport"("siteId", "weekStart");

-- CreateIndex
CREATE UNIQUE INDEX "WeeklyReport_tenantId_id_key" ON "WeeklyReport"("tenantId", "id");

-- CreateIndex
CREATE INDEX "AiQuestion_tenantId_deviceId_createdAt_idx" ON "AiQuestion"("tenantId", "deviceId", "createdAt");

-- CreateIndex
CREATE INDEX "AiQuestion_tenantId_userId_createdAt_idx" ON "AiQuestion"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "AiUsage_tenantId_createdAt_idx" ON "AiUsage"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "AiUsage_createdAt_idx" ON "AiUsage"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_weeklyReportId_recipientKind_recipientId_key" ON "Notification"("weeklyReportId", "recipientKind", "recipientId");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_tenantId_weeklyReportId_fkey" FOREIGN KEY ("tenantId", "weeklyReportId") REFERENCES "WeeklyReport"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiDiagnosis" ADD CONSTRAINT "AiDiagnosis_tenantId_alarmId_fkey" FOREIGN KEY ("tenantId", "alarmId") REFERENCES "Alarm"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WeeklyReport" ADD CONSTRAINT "WeeklyReport_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiQuestion" ADD CONSTRAINT "AiQuestion_tenantId_deviceId_fkey" FOREIGN KEY ("tenantId", "deviceId") REFERENCES "Device"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiQuestion" ADD CONSTRAINT "AiQuestion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

