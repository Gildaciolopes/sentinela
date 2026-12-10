-- One acknowledgement token per notification (a delivered link is never replaced), and an audit
-- row without a role for employee acknowledgements.

-- DropIndex
DROP INDEX "AckToken_alarmId_recipientKind_recipientId_key";

-- AlterTable
ALTER TABLE "AckToken" ADD COLUMN     "notificationId" TEXT;

-- AlterTable
ALTER TABLE "AuditLog" ALTER COLUMN "actorRole" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "AckToken_notificationId_key" ON "AckToken"("notificationId");

-- CreateIndex
CREATE INDEX "AckToken_alarmId_recipientKind_recipientId_idx" ON "AckToken"("alarmId", "recipientKind", "recipientId");

-- AddForeignKey
ALTER TABLE "AckToken" ADD CONSTRAINT "AckToken_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "Notification"("id") ON DELETE SET NULL ON UPDATE CASCADE;
