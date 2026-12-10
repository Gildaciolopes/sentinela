-- Remote threshold configuration (feature 007): the desired configuration of a device, what it
-- reported back, and the config_version from its last HELLO.

-- CreateEnum
CREATE TYPE "ConfigResultKind" AS ENUM ('APPLIED', 'REJECTED', 'STALE');

-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "configVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "DeviceConfig" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "values" JSONB NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedVersion" INTEGER,
    "appliedAt" TIMESTAMP(3),
    "appliedValues" JSONB,
    "lastResultVersion" INTEGER,
    "lastResult" "ConfigResultKind",
    "lastResultAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),

    CONSTRAINT "DeviceConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeviceConfig_deviceId_key" ON "DeviceConfig"("deviceId");

-- CreateIndex
CREATE INDEX "DeviceConfig_tenantId_idx" ON "DeviceConfig"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceConfig_tenantId_deviceId_key" ON "DeviceConfig"("tenantId", "deviceId");

-- AddForeignKey
ALTER TABLE "DeviceConfig" ADD CONSTRAINT "DeviceConfig_tenantId_deviceId_fkey" FOREIGN KEY ("tenantId", "deviceId") REFERENCES "Device"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceConfig" ADD CONSTRAINT "DeviceConfig_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

