-- config_version is a u32 on the wire (up to 4294967295); INTEGER holds only 2147483647, so a
-- HELLO above that would fail its transaction. Widen every column that stores one, and count the
-- sends of a desired version for the resend backoff.

-- AlterTable
ALTER TABLE "Device" ALTER COLUMN "configVersion" SET DATA TYPE BIGINT;

-- AlterTable
ALTER TABLE "DeviceConfig" ALTER COLUMN "version" SET DATA TYPE BIGINT,
ALTER COLUMN "appliedVersion" SET DATA TYPE BIGINT,
ALTER COLUMN "lastResultVersion" SET DATA TYPE BIGINT,
ADD COLUMN     "sendAttempts" INTEGER NOT NULL DEFAULT 0;
