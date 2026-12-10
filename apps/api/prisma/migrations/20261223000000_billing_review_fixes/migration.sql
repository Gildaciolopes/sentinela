-- The checkout reserves the subscription row before it calls the gateway.
ALTER TABLE "Subscription" ALTER COLUMN "providerCustomerId" DROP NOT NULL;
ALTER TABLE "Subscription" ALTER COLUMN "providerSubscriptionId" DROP NOT NULL;

ALTER TABLE "Subscription"
  ADD COLUMN "chargedCents" INTEGER,
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "pendingKind" TEXT,
  ADD COLUMN "pendingTargetQuantity" INTEGER,
  ADD COLUMN "pendingRequestId" TEXT,
  ADD COLUMN "pendingAt" TIMESTAMP(3),
  ADD COLUMN "needsAttention" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "attentionReason" TEXT;

CREATE INDEX "Subscription_pendingAt_idx" ON "Subscription"("pendingAt");

ALTER TABLE "Invoice" ADD COLUMN "lastReceivedAt" TIMESTAMP(3);

-- Tenants that claimed devices before billing existed keep them: without a subscription their
-- pool is the pilot pool, which must not be below what they already hold.
UPDATE "Tenant" t
SET "pilotDevicePool" = GREATEST(
  t."pilotDevicePool",
  (SELECT COUNT(*) FROM "Device" d WHERE d."tenantId" = t."id")
)
WHERE NOT EXISTS (SELECT 1 FROM "Subscription" s WHERE s."tenantId" = t."id");
