-- Model routing: which model produced the final answer is already in "model"; these say whether it
-- was the escalated (second, bigger-model) call. Existing rows were single calls.
ALTER TABLE "AiUsage" ADD COLUMN "escalated" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AiDiagnosis" ADD COLUMN "escalated" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WeeklyReport" ADD COLUMN "escalated" BOOLEAN NOT NULL DEFAULT false;
