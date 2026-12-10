import { Inject, Injectable } from '@nestjs/common';
import type { AckLinkView } from '@sentinela/schemas';
import { AlarmBus } from '../alerts/alarm-bus.js';
import { writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { hashToken } from '../invitations/invitation-token.js';
import { toAck } from './alarm-mapping.js';
import type { AlarmCode } from '../generated/prisma/enums.js';

/** A token is usable while unused and unexpired; everything else is the same 404. */
export function isUsable(
  token: { usedAt: Date | null; expiresAt: Date },
  now: Date = new Date(),
): boolean {
  return token.usedAt === null && token.expiresAt.getTime() > now.getTime();
}

const ALARM_INCLUDE = {
  device: { select: { name: true } },
  site: { select: { name: true, timezone: true } },
} as const;

/**
 * Public, token-based acknowledgement links. The caller has no session and the tenant comes from
 * the token row, so the lookup uses the system client; everything after it (recipient check,
 * the acknowledgement itself) is tenant-scoped. A token that is unknown, expired or used, a
 * recipient that no longer exists, and an alarm that is gone are all the same 404.
 * A GET never changes anything: mail scanners follow links.
 */
@Injectable()
export class AckLinksService {
  constructor(
    @Inject(SystemPrismaService) private readonly system: SystemPrismaService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AlarmBus) private readonly bus: AlarmBus,
  ) {}

  /** SYSTEM CLIENT: public token lookup, no actor and no tenant yet. */
  private findToken(token: string) {
    return this.system.client.ackToken.findUnique({
      where: { tokenHash: hashToken(token) },
      select: {
        id: true,
        tenantId: true,
        alarmId: true,
        recipientKind: true,
        recipientId: true,
        usedAt: true,
        expiresAt: true,
      },
    });
  }

  /** The recipient (still existing and, for users, active) or null. Scoped to the token's tenant. */
  private async recipient(tenantId: string, kind: 'USER' | 'EMPLOYEE', id: string) {
    if (kind === 'USER') {
      const u = await this.prisma.client.user.findFirst({
        where: { id, tenantId, active: true },
        select: { id: true, name: true, role: true },
      });
      return u ? { kind, id: u.id, name: u.name, role: u.role } : null;
    }
    const e = await this.prisma.client.employee.findFirst({
      where: { id, tenantId },
      select: { id: true, name: true },
    });
    return e ? { kind, id: e.id, name: e.name, role: null } : null;
  }

  private async view(
    tenantId: string,
    alarmId: string,
    recipientName: string,
  ): Promise<AckLinkView> {
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id: alarmId, tenantId },
      include: ALARM_INCLUDE,
    });
    if (!alarm) throw notFound();
    return {
      siteName: alarm.site.name,
      deviceName: alarm.device.name,
      code: alarm.code as AlarmCode & AckLinkView['code'],
      channel: alarm.channel,
      state: alarm.state,
      openedAt: alarm.openedAt.toISOString(),
      closedAt: alarm.closedAt?.toISOString() ?? null,
      timezone: alarm.site.timezone,
      peakValue: alarm.peakValue,
      threshold: alarm.threshold,
      recipientName,
      ack: toAck(alarm),
    };
  }

  async lookup(token: string, now: Date = new Date()): Promise<AckLinkView> {
    const row = await this.findToken(token);
    if (!row || !isUsable(row, now)) throw notFound();
    const who = await this.recipient(row.tenantId, row.recipientKind, row.recipientId);
    if (!who) throw notFound();
    return this.view(row.tenantId, row.alarmId, who.name);
  }

  /**
   * Acknowledges as the token's recipient, channel EMAIL_LINK, and burns the token. The
   * conditional update makes it single-use under concurrent requests. When the alarm was already
   * acknowledged the first acknowledgement stays (the token is still spent).
   */
  async acknowledge(token: string, now: Date = new Date()): Promise<AckLinkView> {
    const row = await this.findToken(token);
    if (!row || !isUsable(row, now)) throw notFound();
    const { tenantId, alarmId } = row;
    const who = await this.recipient(tenantId, row.recipientKind, row.recipientId);
    if (!who) throw notFound();

    const acked = await this.prisma.client.$transaction(async (tx) => {
      const burned = await tx.ackToken.updateMany({
        where: { id: row.id, tenantId, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (burned.count !== 1) throw notFound();
      const { count } = await tx.alarm.updateMany({
        where: { id: alarmId, tenantId, ackedAt: null },
        data: {
          ackedAt: now,
          ackedByUserId: who.kind === 'USER' ? who.id : null,
          ackedByEmployeeId: who.kind === 'EMPLOYEE' ? who.id : null,
          ackedByName: who.name,
          ackChannel: 'EMAIL_LINK',
          ackNote: null,
        },
      });
      // Users are audited like any dashboard acknowledgement. Employees have no role to record
      // in the audit log; the alarm row itself keeps who, when and through which channel.
      if (count === 1 && who.kind === 'USER' && who.role) {
        await writeAudit(tx, {
          tenantId,
          actorUserId: who.id,
          actorRole: who.role,
          action: 'alarm.ack',
          entityType: 'Alarm',
          entityId: alarmId,
          data: { channel: 'EMAIL_LINK' },
        });
      }
      return count === 1;
    });
    if (acked) await this.bus.publish(tenantId, { type: 'acknowledged', alarmId });
    return this.view(tenantId, alarmId, who.name);
  }
}
