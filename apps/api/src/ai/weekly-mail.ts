import { Inject, Injectable } from '@nestjs/common';
import { MailQueue } from '../alerts/alerts.runtime.js';
import { RecipientsService } from '../alerts/recipients.js';
import { PrismaService } from '../db/prisma.service.js';
import type { WeeklyMailPlanner } from './jobs.js';

/** Creates the WEEKLY notification rows (owners and the site's admins; employees are not sent it) and queues them. */
@Injectable()
export class PrismaWeeklyMail implements WeeklyMailPlanner {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RecipientsService) private readonly recipients: RecipientsService,
    @Inject(MailQueue) private readonly queue: MailQueue,
  ) {}

  async plan(tenantId: string, siteId: string, reportId: string): Promise<number> {
    const people = (await this.recipients.forSite(tenantId, siteId)).filter(
      (r) => r.kind === 'USER',
    );
    if (people.length === 0) return 0;
    await this.prisma.client.notification.createMany({
      data: people.map((r) => ({
        tenantId,
        weeklyReportId: reportId,
        recipientKind: r.kind,
        recipientId: r.id,
        email: r.email,
        kind: 'WEEKLY' as const,
        sequence: 0,
      })),
      skipDuplicates: true,
    });
    // Includes rows a crashed earlier run created but never queued; job ids make this idempotent.
    const queued = await this.prisma.client.notification.findMany({
      where: { tenantId, weeklyReportId: reportId, kind: 'WEEKLY', status: 'QUEUED' },
      select: { id: true, tenantId: true, kind: true },
      orderBy: { id: 'asc' },
    });
    for (const n of queued) await this.queue.enqueue(n);
    return queued.length;
  }
}
