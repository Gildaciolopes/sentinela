import { Inject, Injectable } from '@nestjs/common';
import { ACK_TOKEN_TTL_HOURS, type AlarmCode } from '@sentinela/schemas';
import { CONFIG, type WorkerConfig } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import { generateToken } from '../invitations/invitation-token.js';
import { DigestPlanner } from './digest.js';
import { recipientAtSite } from './recipients.js';
import type {
  MailSenderStore,
  MessageLoader,
  NotificationRecord,
  NotificationStatus,
} from './mail-sender.js';
import { ackUrl, buildAlarmMail, type AlarmMailInput, type MailContent } from './templates.js';

/** Notification rows for the sender. Every call carries the tenantId stored on the job. */
@Injectable()
export class PrismaMailSenderStore implements MailSenderStore {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async find(tenantId: string, id: string): Promise<NotificationRecord | null> {
    return this.prisma.client.notification.findFirst({ where: { id, tenantId } });
  }

  async finish(
    tenantId: string,
    id: string,
    status: Exclude<NotificationStatus, 'QUEUED'>,
    reason: string | null,
    sentAt: Date | null,
  ): Promise<boolean> {
    const { count } = await this.prisma.client.notification.updateMany({
      where: { id, tenantId, status: 'QUEUED' },
      data: { status, reason, sentAt },
    });
    return count === 1;
  }
}

/**
 * Builds the e-mail of a notification from its tenant's rows only. For OPEN and REMINDER it creates
 * the recipient's personal acknowledgement link: one AckToken row per notification, valid for 72
 * hours. Every link already delivered stays valid until it expires or is used; using any of them
 * burns all tokens of that (alarm, recipient).
 */
@Injectable()
export class PrismaMessageLoader implements MessageLoader {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(DigestPlanner) private readonly digest: DigestPlanner,
  ) {}

  async load(
    n: NotificationRecord,
    now: Date,
  ): Promise<{ content: MailContent } | { skip: string }> {
    if (n.kind === 'DIGEST') return this.loadDigest(n);
    if (!n.alarmId) return { skip: 'no-alarm' };
    const { tenantId } = n;

    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id: n.alarmId, tenantId },
      include: {
        device: { select: { name: true } },
        site: { select: { name: true, timezone: true } },
      },
    });
    if (!alarm) return { skip: 'alarm-gone' };
    if (n.kind === 'REMINDER' && (alarm.state !== 'OPEN' || alarm.ackedAt !== null)) {
      return { skip: alarm.ackedAt ? 'acknowledged' : 'closed' };
    }

    // Checked again now: the recipient may have been deactivated, deleted or moved off the site
    // since the notification was planned.
    const who = await recipientAtSite(
      this.prisma,
      tenantId,
      alarm.siteId,
      n.recipientKind,
      n.recipientId,
    );
    if (!who) return { skip: 'not-recipient' };
    const recipientName = who.name;

    let link: string | null = null;
    if (n.kind === 'OPEN' || n.kind === 'REMINDER') {
      const { token, tokenHash } = generateToken();
      const expiresAt = new Date(now.getTime() + ACK_TOKEN_TTL_HOURS * 3_600_000);
      // One token per notification, kept even if the send fails (it was never delivered, so it is
      // harmless): a retry of the same job replaces it, a later e-mail never touches this one.
      await this.prisma.client.ackToken.upsert({
        where: { notificationId: n.id, tenantId },
        create: {
          tenantId,
          alarmId: alarm.id,
          recipientKind: n.recipientKind,
          recipientId: n.recipientId,
          notificationId: n.id,
          tokenHash,
          expiresAt,
        },
        update: { tokenHash, expiresAt },
      });
      link = ackUrl(this.config.webUrl, token);
    }

    const input: AlarmMailInput = {
      kind: n.kind,
      sequence: n.sequence,
      reminderMax: this.config.reminderMax,
      recipientName,
      siteId: alarm.siteId,
      siteName: alarm.site.name,
      timezone: alarm.site.timezone,
      deviceName: alarm.device.name,
      code: alarm.code as AlarmCode,
      channel: alarm.channel,
      peakValue: alarm.peakValue,
      threshold: alarm.threshold,
      openedAt: alarm.openedAt,
      closedAt: alarm.closedAt,
      webUrl: this.config.webUrl,
      ackUrl: link,
      ack:
        alarm.ackedAt && alarm.ackedByName ? { name: alarm.ackedByName, at: alarm.ackedAt } : null,
    };
    return { content: buildAlarmMail(input) };
  }

  private async loadDigest(
    n: NotificationRecord,
  ): Promise<{ content: MailContent } | { skip: string }> {
    if (!n.digestDate) return { skip: 'no-date' };
    const date = n.digestDate.toISOString().slice(0, 10);
    const content = await this.digest.compose(n.tenantId, n.recipientId, date, this.config.webUrl);
    return content ? { content } : { skip: 'empty' };
  }
}
