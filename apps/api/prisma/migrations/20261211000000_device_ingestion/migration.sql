-- CreateEnum
CREATE TYPE "AlarmCode" AS ENUM ('TEMP_HIGH', 'TEMP_LOW', 'PROBE_FAULT', 'DOOR_OPEN', 'POWER_LOSS', 'DEVICE_SILENT', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AlarmEventKind" AS ENUM ('RAISE', 'CLEAR', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AlarmState" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "DoorState" AS ENUM ('CLOSED', 'OPEN');

-- CreateEnum
CREATE TYPE "PowerSource" AS ENUM ('MAINS', 'BATTERY');

-- CreateTable
CREATE TABLE "ProvisionedDevice" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "claimCodeHash" TEXT NOT NULL,
    "probeCount" INTEGER NOT NULL,
    "hasDoor" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),

    CONSTRAINT "ProvisionedDevice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Device" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "provisionedId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "online" BOOLEAN NOT NULL DEFAULT false,
    "lastSeenAt" TIMESTAMP(3),
    "fwVersion" TEXT,
    "bootId" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Reading" (
    "id" BIGSERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deviceTime" TIMESTAMP(3),
    "bootId" BIGINT NOT NULL,
    "counter" BIGINT NOT NULL,
    "temps" INTEGER[],
    "door" "DoorState",
    "power" "PowerSource" NOT NULL,
    "batteryMv" INTEGER NOT NULL,
    "activeAlarms" INTEGER NOT NULL,

    CONSTRAINT "Reading_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlarmEvent" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "bootId" BIGINT NOT NULL,
    "eventId" BIGINT NOT NULL,
    "code" "AlarmCode" NOT NULL,
    "channel" INTEGER NOT NULL,
    "kind" "AlarmEventKind" NOT NULL,
    "value" DOUBLE PRECISION,
    "threshold" DOUBLE PRECISION,
    "deviceTime" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "raw" BYTEA,

    CONSTRAINT "AlarmEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Alarm" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "code" "AlarmCode" NOT NULL,
    "channel" INTEGER NOT NULL,
    "state" "AlarmState" NOT NULL DEFAULT 'OPEN',
    "openedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "peakValue" DOUBLE PRECISION,
    "threshold" DOUBLE PRECISION,
    "openBootId" BIGINT NOT NULL,
    "openEventId" BIGINT NOT NULL,
    "closeEventId" BIGINT,

    CONSTRAINT "Alarm_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProvisionedDevice_deviceId_key" ON "ProvisionedDevice"("deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "Device_provisionedId_key" ON "Device"("provisionedId");

-- CreateIndex
CREATE UNIQUE INDEX "Device_deviceId_key" ON "Device"("deviceId");

-- CreateIndex
CREATE INDEX "Device_tenantId_siteId_idx" ON "Device"("tenantId", "siteId");

-- CreateIndex
CREATE INDEX "Device_lastSeenAt_idx" ON "Device"("lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "Device_tenantId_id_key" ON "Device"("tenantId", "id");

-- CreateIndex
CREATE INDEX "Reading_deviceId_receivedAt_idx" ON "Reading"("deviceId", "receivedAt");

-- CreateIndex
CREATE INDEX "Reading_tenantId_idx" ON "Reading"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "Reading_deviceId_bootId_counter_key" ON "Reading"("deviceId", "bootId", "counter");

-- CreateIndex
CREATE INDEX "AlarmEvent_deviceId_code_channel_receivedAt_idx" ON "AlarmEvent"("deviceId", "code", "channel", "receivedAt");

-- CreateIndex
CREATE INDEX "AlarmEvent_tenantId_idx" ON "AlarmEvent"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AlarmEvent_deviceId_bootId_eventId_key" ON "AlarmEvent"("deviceId", "bootId", "eventId");

-- CreateIndex
CREATE INDEX "Alarm_tenantId_state_openedAt_idx" ON "Alarm"("tenantId", "state", "openedAt");

-- CreateIndex
CREATE INDEX "Alarm_deviceId_state_idx" ON "Alarm"("deviceId", "state");

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_provisionedId_fkey" FOREIGN KEY ("provisionedId") REFERENCES "ProvisionedDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reading" ADD CONSTRAINT "Reading_tenantId_deviceId_fkey" FOREIGN KEY ("tenantId", "deviceId") REFERENCES "Device"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reading" ADD CONSTRAINT "Reading_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlarmEvent" ADD CONSTRAINT "AlarmEvent_tenantId_deviceId_fkey" FOREIGN KEY ("tenantId", "deviceId") REFERENCES "Device"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlarmEvent" ADD CONSTRAINT "AlarmEvent_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Alarm" ADD CONSTRAINT "Alarm_tenantId_deviceId_fkey" FOREIGN KEY ("tenantId", "deviceId") REFERENCES "Device"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Alarm" ADD CONSTRAINT "Alarm_tenantId_siteId_fkey" FOREIGN KEY ("tenantId", "siteId") REFERENCES "Site"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- At most one OPEN alarm per (device, code, channel). Prisma cannot express a partial unique
-- index, so it lives here; the ingestion worker relies on it (ON CONFLICT DO NOTHING).
CREATE UNIQUE INDEX "Alarm_one_open_per_key" ON "Alarm"("deviceId", "code", "channel") WHERE "state" = 'OPEN';
