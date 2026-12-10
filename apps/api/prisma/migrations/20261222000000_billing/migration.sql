-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('NONE', 'PENDING', 'ACTIVE', 'OVERDUE', 'CANCELED');

-- CreateEnum
CREATE TYPE "BillingType" AS ENUM ('UNDEFINED', 'PIX', 'BOLETO', 'CREDIT_CARD');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('PENDING', 'CONFIRMED', 'RECEIVED', 'OVERDUE', 'REFUNDED', 'CANCELED');

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "pilotDevicePool" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Plan" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BRL',
    "illustrative" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceTier" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "fromDevices" INTEGER NOT NULL,
    "toDevices" INTEGER,
    "unitCents" INTEGER NOT NULL,

    CONSTRAINT "PriceTier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'PENDING',
    "quantity" INTEGER NOT NULL,
    "scheduledQuantity" INTEGER,
    "providerCustomerId" TEXT NOT NULL,
    "providerSubscriptionId" TEXT NOT NULL,
    "billingType" "BillingType" NOT NULL DEFAULT 'UNDEFINED',
    "nextDueDate" DATE,
    "cycleAnchor" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteAllocation" (
    "tenantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "devices" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteAllocation_pkey" PRIMARY KEY ("tenantId","siteId")
);

-- CreateTable
CREATE TABLE "Invoice" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "providerPaymentId" TEXT NOT NULL,
    "dueDate" DATE NOT NULL,
    "valueCents" INTEGER NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'PENDING',
    "paymentUrl" TEXT,
    "perSite" JSONB NOT NULL,
    "lastEventAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingEvent" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerEventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "tenantId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "BillingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingHelp" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "quote" JSONB,
    "status" "AiQuestionStatus" NOT NULL DEFAULT 'pending',
    "failureReason" TEXT,
    "answer" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "BillingHelp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Plan_code_key" ON "Plan"("code");

-- CreateIndex
CREATE UNIQUE INDEX "PriceTier_planId_fromDevices_key" ON "PriceTier"("planId", "fromDevices");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_tenantId_key" ON "Subscription"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_providerSubscriptionId_key" ON "Subscription"("providerSubscriptionId");

-- CreateIndex
CREATE INDEX "Subscription_status_nextDueDate_idx" ON "Subscription"("status", "nextDueDate");

-- CreateIndex
CREATE INDEX "SiteAllocation_tenantId_idx" ON "SiteAllocation"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_providerPaymentId_key" ON "Invoice"("providerPaymentId");

-- CreateIndex
CREATE INDEX "Invoice_tenantId_dueDate_idx" ON "Invoice"("tenantId", "dueDate");

-- CreateIndex
CREATE UNIQUE INDEX "BillingEvent_providerEventId_key" ON "BillingEvent"("providerEventId");

-- CreateIndex
CREATE INDEX "BillingEvent_processedAt_receivedAt_idx" ON "BillingEvent"("processedAt", "receivedAt");

-- CreateIndex
CREATE INDEX "SupportRequest_tenantId_createdAt_idx" ON "SupportRequest"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "BillingHelp_tenantId_userId_createdAt_idx" ON "BillingHelp"("tenantId", "userId", "createdAt");

-- AddForeignKey
ALTER TABLE "PriceTier" ADD CONSTRAINT "PriceTier_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SiteAllocation" ADD CONSTRAINT "SiteAllocation_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingHelp" ADD CONSTRAINT "BillingHelp_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingHelp" ADD CONSTRAINT "BillingHelp_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Integrity the schema language cannot express
ALTER TABLE "SiteAllocation" ADD CONSTRAINT "SiteAllocation_devices_nonnegative" CHECK ("devices" >= 0);
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_quantity_positive" CHECK ("quantity" >= 1);
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_scheduled_positive" CHECK ("scheduledQuantity" IS NULL OR "scheduledQuantity" >= 1);
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_pilotDevicePool_nonnegative" CHECK ("pilotDevicePool" >= 0);
ALTER TABLE "PriceTier" ADD CONSTRAINT "PriceTier_range_valid" CHECK ("fromDevices" >= 1 AND ("toDevices" IS NULL OR "toDevices" >= "fromDevices") AND "unitCents" >= 0);

-- Default price list: ILLUSTRATIVE until validated with customers (docs/architecture.md, Billing).
-- Marginal volume tiers: devices 1-5 at R$ 49, 6-20 at R$ 39, 21+ at R$ 29, per device per month.
INSERT INTO "Plan" ("id", "code", "name", "currency", "illustrative", "updatedAt")
VALUES ('plan_default', 'default', 'Sentinela', 'BRL', true, CURRENT_TIMESTAMP);
INSERT INTO "PriceTier" ("id", "planId", "fromDevices", "toDevices", "unitCents") VALUES
  ('tier_default_1', 'plan_default', 1, 5, 4900),
  ('tier_default_2', 'plan_default', 6, 20, 3900),
  ('tier_default_3', 'plan_default', 21, NULL, 2900);
