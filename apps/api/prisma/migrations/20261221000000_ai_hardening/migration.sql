-- AlterTable
ALTER TABLE "AiUsage" ADD COLUMN     "jobKey" TEXT;

-- AlterTable
ALTER TABLE "WeeklyReport" ADD COLUMN     "failureReason" TEXT,
ADD COLUMN     "status" "AiStatus" NOT NULL DEFAULT 'ok';

-- CreateIndex
CREATE UNIQUE INDEX "AiUsage_jobKey_key" ON "AiUsage"("jobKey");
