-- Public website leads (feature 009). Platform data: not tenant-owned, no tenantId.

-- CreateEnum
CREATE TYPE "LeadKind" AS ENUM ('WAITLIST', 'CONTACT');

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
    "kind" "LeadKind" NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "businessType" TEXT,
    "units" INTEGER,
    "city" TEXT,
    "message" TEXT,
    "locale" TEXT NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "ipHash" TEXT NOT NULL,
    "userAgentFamily" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Lead_kind_createdAt_idx" ON "Lead"("kind", "createdAt");

-- One waitlist row per e-mail (repeat sign-ups update it); contact messages may repeat.
-- Partial index: not expressible in schema.prisma.
CREATE UNIQUE INDEX "Lead_waitlist_email_key" ON "Lead"("email") WHERE "kind" = 'WAITLIST';
