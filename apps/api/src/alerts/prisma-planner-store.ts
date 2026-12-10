import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { NewNotification, PlannerAlarm, PlannerStore, QueuedNotification } from './planner.js';
import { RecipientsService, type Recipient } from './recipients.js';

/** Every query below carries the alarm's tenantId (the tenant safety net rejects it otherwise). */
@Injectable()
export class PrismaPlannerStore implements PlannerStore {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RecipientsService) private readonly recipientsService: RecipientsService,
  ) {}

  async loadAlarm(tenantId: string, alarmId: string): Promise<PlannerAlarm | null> {
    const a = await this.prisma.client.alarm.findFirst({
      where: { id: alarmId, tenantId },
      select: {
        id: true,
        tenantId: true,
        siteId: true,
        state: true,
        openedAt: true,
        ackedAt: true,
      },
    });
    return a;
  }

  recipients(tenantId: string, siteId: string): Promise<Recipient[]> {
    return this.recipientsService.forSite(tenantId, siteId);
  }

  async createNotifications(rows: NewNotification[]): Promise<QueuedNotification[]> {
    if (rows.length === 0) return [];
    const created = await this.prisma.client.notification.createManyAndReturn({
      data: rows,
      skipDuplicates: true, // the unique constraint is the dedupe
      select: { id: true, tenantId: true, kind: true },
    });
    return created;
  }

  async queuedFor(
    tenantId: string,
    alarmId: string,
    kind: NewNotification['kind'],
    sequence: number,
  ): Promise<QueuedNotification[]> {
    return this.prisma.client.notification.findMany({
      where: { tenantId, alarmId, kind, sequence, status: 'QUEUED' },
      select: { id: true, tenantId: true, kind: true },
      orderBy: { id: 'asc' },
    });
  }
}
