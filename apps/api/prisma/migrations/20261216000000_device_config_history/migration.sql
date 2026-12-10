-- Limits history for the temperature report (feature 008): every configuration a device confirmed,
-- with the time it applied it, so the report uses the limits in force at each reading.

-- CreateTable
CREATE TABLE "DeviceConfigHistory" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "version" BIGINT NOT NULL,
    "values" JSONB NOT NULL,
    "appliedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeviceConfigHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeviceConfigHistory_deviceId_appliedAt_idx" ON "DeviceConfigHistory"("deviceId", "appliedAt");

-- CreateIndex
CREATE INDEX "DeviceConfigHistory_tenantId_idx" ON "DeviceConfigHistory"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceConfigHistory_deviceId_version_key" ON "DeviceConfigHistory"("deviceId", "version");

-- Backfill: the configuration each device currently runs, from the time it confirmed it.
INSERT INTO "DeviceConfigHistory" ("id", "tenantId", "deviceId", "version", "values", "appliedAt")
SELECT 'bf-' || c."id", c."tenantId", c."deviceId", c."appliedVersion", c."appliedValues", c."appliedAt"
FROM "DeviceConfig" c
WHERE c."appliedVersion" IS NOT NULL AND c."appliedValues" IS NOT NULL AND c."appliedAt" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "DeviceConfigHistory" ADD CONSTRAINT "DeviceConfigHistory_tenantId_deviceId_fkey" FOREIGN KEY ("tenantId", "deviceId") REFERENCES "Device"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
