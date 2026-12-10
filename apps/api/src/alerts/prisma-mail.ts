import { Inject, Injectable } from '@nestjs/common';
import {
  ACK_TOKEN_TTL_HOURS,
  WeeklyReportOutputSchema,
  type AlarmCode,
  type DiagnosisOutput,
} from '@sentinela/schemas';
import { buildWeeklyMail } from '../ai/weekly-template.js';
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
    if (n.kind === 'WEEKLY') return this.loadWeekly(n);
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

    // Only a stored, successful diagnosis; a missing one never delays the e-mail.
    const diagnosis = n.kind === 'CLOSE' ? await this.diagnosisOf(tenantId, alarm.id) : null;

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
      diagnosis,
    };
    return { content: buildAlarmMail(input) };
  }

  private async diagnosisOf(tenantId: string, alarmId: string): Promise<DiagnosisOutput | null> {
    const d = await this.prisma.client.aiDiagnosis.findFirst({
      where: { tenantId, alarmId, status: 'ok' },
    });
    if (!d || !d.causeCategory || !d.likelyCause || !d.urgency || !d.recommendedAction) return null;
    if (d.confidence === null) return null;
    return {
      causeCategory: d.causeCategory as DiagnosisOutput['causeCategory'],
      likelyCause: d.likelyCause,
      urgency: d.urgency as DiagnosisOutput['urgency'],
      recommendedAction: d.recommendedAction,
      confidence: d.confidence,
      evidence: d.evidence,
    };
  }

  private async loadWeekly(
    n: NotificationRecord,
  ): Promise<{ content: MailContent } | { skip: string }> {
    const { tenantId } = n;
    if (!n.weeklyReportId) return { skip: 'no-report' };
    const report = await this.prisma.client.weeklyReport.findFirst({
      where: { id: n.weeklyReportId, tenantId },
      include: { site: { select: { name: true } } },
    });
    if (!report) return { skip: 'report-gone' };
    if (report.status !== 'ok') return { skip: 'report-unavailable' };
    const who = await recipientAtSite(
      this.prisma,
      tenantId,
      report.siteId,
      n.recipientKind,
      n.recipientId,
    );
    if (!who) return { skip: 'not-recipient' };
    const parsed = WeeklyReportOutputSchema.safeParse(report);
    if (!parsed.success) return { skip: 'bad-report' };
    return {
      content: buildWeeklyMail({
        recipientName: who.name,
        siteId: report.siteId,
        siteName: report.site.name,
        weekStart: report.weekStart.toISOString().slice(0, 10),
        webUrl: this.config.webUrl,
        report: parsed.data,
      }),
    };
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
