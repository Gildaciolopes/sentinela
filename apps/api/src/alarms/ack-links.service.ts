import { Inject, Injectable } from '@nestjs/common';
import type { AckLinkView } from '@sentinela/schemas';
import { AlarmBus } from '../alerts/alarm-bus.js';
import { recipientAtSite } from '../alerts/recipients.js';
import { writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { hashToken } from '../invitations/invitation-token.js';
import { toAck } from './alarm-mapping.js';
import type { Prisma } from '../generated/prisma/client.js';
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

type AlarmWithNames = Prisma.AlarmGetPayload<{ include: typeof ALARM_INCLUDE }>;

function viewOf(alarm: AlarmWithNames, recipientName: string): AckLinkView {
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

/**
 * Public, token-based acknowledgement links. The caller has no session and the tenant comes from
 * the token row, so the lookup uses the system client; everything after it (recipient check,
 * the acknowledgement itself) is tenant-scoped. A token that is unknown, expired or used, a
 * recipient that no longer exists or no longer belongs to the alarm's site, and an alarm that is
 * gone are all the same 404. A GET never changes anything: mail scanners follow links.
 * Every e-mail has its own token; acknowledging with any of them burns all tokens of that
 * (alarm, recipient), so an older link cannot be used after a newer one.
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

  /** The alarm and the recipient, who must still belong to the alarm's site; else 404. */
  private async resolve(row: {
    tenantId: string;
    alarmId: string;
    recipientKind: 'USER' | 'EMPLOYEE';
    recipientId: string;
  }) {
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id: row.alarmId, tenantId: row.tenantId },
      include: ALARM_INCLUDE,
    });
    if (!alarm) throw notFound();
    const who = await recipientAtSite(
      this.prisma,
      row.tenantId,
      alarm.siteId,
      row.recipientKind,
      row.recipientId,
    );
    if (!who) throw notFound();
    return { alarm, who };
  }

  async lookup(token: string, now: Date = new Date()): Promise<AckLinkView> {
    const row = await this.findToken(token);
    if (!row || !isUsable(row, now)) throw notFound();
    const { alarm, who } = await this.resolve(row);
    return viewOf(alarm, who.name);
  }

  /**
   * Acknowledges as the token's recipient, channel EMAIL_LINK, and burns the tokens. The
   * conditional update on this token makes it single-use under concurrent requests; the other
   * tokens of the same (alarm, recipient) are burned in the same transaction. When the alarm was
   * already acknowledged the first acknowledgement stays (the tokens are still spent).
   */
  async acknowledge(token: string, now: Date = new Date()): Promise<AckLinkView> {
    const row = await this.findToken(token);
    if (!row || !isUsable(row, now)) throw notFound();
    const { tenantId, alarmId } = row;
    const { who } = await this.resolve(row);
    const kind = row.recipientKind;

    const acked = await this.prisma.client.$transaction(async (tx) => {
      const burned = await tx.ackToken.updateMany({
        where: { id: row.id, tenantId, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (burned.count !== 1) throw notFound();
      await tx.ackToken.updateMany({
        where: {
          tenantId,
          alarmId,
          recipientKind: kind,
          recipientId: row.recipientId,
          usedAt: null,
        },
        data: { usedAt: now },
      });
      const { count } = await tx.alarm.updateMany({
        where: { id: alarmId, tenantId, ackedAt: null },
        data: {
          ackedAt: now,
          ackedByUserId: kind === 'USER' ? who.id : null,
          ackedByEmployeeId: kind === 'EMPLOYEE' ? who.id : null,
          ackedByName: who.name,
          ackChannel: 'EMAIL_LINK',
          ackNote: null,
        },
      });
      if (count === 1) {
        // A user is audited like any dashboard acknowledgement. An employee has no account and
        // no role: the audit row has no actor and names the employee in its data.
        await writeAudit(
          tx,
          kind === 'USER'
            ? {
                tenantId,
                actorUserId: who.id,
                actorRole: who.role,
                action: 'alarm.ack',
                entityType: 'Alarm',
                entityId: alarmId,
                data: { channel: 'EMAIL_LINK' },
              }
            : {
                tenantId,
                actorUserId: null,
                actorRole: null,
                action: 'alarm.ack',
                entityType: 'Alarm',
                entityId: alarmId,
                data: { employeeId: who.id, channel: 'EMAIL_LINK' },
              },
        );
      }
      return count === 1;
    });
    if (acked) await this.bus.publish(tenantId, { type: 'acknowledged', alarmId });
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id: alarmId, tenantId },
      include: ALARM_INCLUDE,
    });
    if (!alarm) throw notFound();
    return viewOf(alarm, who.name);
  }
}
