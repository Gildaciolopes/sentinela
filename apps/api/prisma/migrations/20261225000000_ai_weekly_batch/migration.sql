-- Weekly reports through the Message Batches API (billed at 50%): the batch (platform-level), one
-- item per site and week (tenant-owned), and a flag on usage rows made through a batch.
ALTER TABLE "AiUsage" ADD COLUMN "batch" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "AiBatch" (
    "id" TEXT NOT NULL,
    "providerBatchId" TEXT,
    "task" TEXT NOT NULL,
    "week" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "requestCount" INTEGER NOT NULL,
    "error" TEXT,

    CONSTRAINT "AiBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AiBatchItem" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "weekStart" DATE NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'submitted',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiBatchItem_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiBatch_providerBatchId_key" ON "AiBatch"("providerBatchId");
CREATE INDEX "AiBatch_status_idx" ON "AiBatch"("status");
CREATE UNIQUE INDEX "AiBatchItem_siteId_weekStart_key" ON "AiBatchItem"("siteId", "weekStart");
CREATE INDEX "AiBatchItem_batchId_idx" ON "AiBatchItem"("batchId");
CREATE INDEX "AiBatchItem_tenantId_siteId_weekStart_idx" ON "AiBatchItem"("tenantId", "siteId", "weekStart");

ALTER TABLE "AiBatchItem" ADD CONSTRAINT "AiBatchItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "AiBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AiBatchItem" ADD CONSTRAINT "AiBatchItem_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
