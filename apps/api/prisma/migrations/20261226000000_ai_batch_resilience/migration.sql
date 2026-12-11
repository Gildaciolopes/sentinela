-- Batch resilience: a batch past 24 hours is cancelled and polled until it ends (so billed results are
-- stored), and an item that keeps failing to store is given up on after 3 polls.
ALTER TABLE "AiBatch" ADD COLUMN "canceledAt" TIMESTAMP(3);
ALTER TABLE "AiBatchItem" ADD COLUMN "failures" INTEGER NOT NULL DEFAULT 0;
