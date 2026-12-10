import { Inject, Injectable } from '@nestjs/common';
import { SystemPrismaService } from '../db/system-prisma.service.js';

export interface OpenAlarmRef {
  id: string;
  tenantId: string;
  openedAt: Date;
}
export interface SiteRef {
  id: string;
  tenantId: string;
  timezone: string;
}
export interface QueuedRef {
  id: string;
  tenantId: string;
  kind: 'OPEN' | 'REMINDER' | 'CLOSE' | 'DIGEST' | 'WEEKLY';
}
export interface TransitionRef {
  id: string;
  tenantId: string;
}

/**
 * SYSTEM CLIENT: the periodic sweeps of the worker (reminders, digests, recovery of lost queue
 * entries) look across every tenant to find work. They return ids and the few fields needed to
 * scope what follows; everything after that (recipients, notification rows, message content)
 * goes through the tenant-scoped client with the row's own tenantId.
 */
@Injectable()
export class SweepDirectory {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  /** Open alarms nobody has acknowledged yet (candidates for a reminder). */
  openUnacknowledged(limit = 2000): Promise<OpenAlarmRef[]> {
    return this.system.client.alarm.findMany({
      where: { state: 'OPEN', ackedAt: null },
      select: { id: true, tenantId: true, openedAt: true },
      orderBy: { openedAt: 'asc' },
      take: limit,
    });
  }

  sites(): Promise<SiteRef[]> {
    return this.system.client.site.findMany({
      select: { id: true, tenantId: true, timezone: true },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Notifications still QUEUED since before `cutoff` (and not older than `oldest`): their mail job
   * is probably lost. Newest first, so a backlog of old rows cannot starve the recent ones.
   */
  staleQueued(cutoff: Date, oldest: Date, limit = 500): Promise<QueuedRef[]> {
    return this.system.client.notification.findMany({
      where: { status: 'QUEUED', createdAt: { lt: cutoff, gte: oldest } },
      select: { id: true, tenantId: true, kind: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  /** QUEUED rows older than `oldest` are given up on: SKIPPED with reason `stale`. */
  async expireStale(oldest: Date): Promise<number> {
    const { count } = await this.system.client.notification.updateMany({
      where: { status: 'QUEUED', createdAt: { lt: oldest } },
      data: { status: 'SKIPPED', reason: 'stale' },
    });
    return count;
  }

  /** Alarms opened since `since` that have no OPEN notification row at all (the event job was lost). */
  openedWithoutNotification(since: Date, before: Date, limit = 500): Promise<TransitionRef[]> {
    return this.system.client.alarm.findMany({
      where: {
        openedAt: { gte: since, lt: before },
        notifications: { none: { kind: 'OPEN' } },
      },
      select: { id: true, tenantId: true },
      take: limit,
    });
  }

  closedWithoutNotification(since: Date, before: Date, limit = 500): Promise<TransitionRef[]> {
    return this.system.client.alarm.findMany({
      where: {
        state: 'CLOSED',
        closedAt: { gte: since, lt: before },
        notifications: { none: { kind: 'CLOSE' } },
      },
      select: { id: true, tenantId: true },
      take: limit,
    });
  }
}
