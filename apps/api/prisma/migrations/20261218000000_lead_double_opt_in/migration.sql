-- Waitlist double opt-in and per-address confirmation throttle (feature 009 review fixes).

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN "confirmedAt" TIMESTAMP(3),
ADD COLUMN "confirmationTokenHash" TEXT,
ADD COLUMN "confirmationExpiresAt" TIMESTAMP(3),
ADD COLUMN "lastConfirmationSentAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Lead_confirmationTokenHash_key" ON "Lead"("confirmationTokenHash");

-- CreateIndex
CREATE INDEX "Lead_ipHash_createdAt_idx" ON "Lead"("ipHash", "createdAt");
