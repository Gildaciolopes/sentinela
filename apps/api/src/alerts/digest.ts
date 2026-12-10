import { Inject, Injectable } from '@nestjs/common';
import type { AlarmCode } from '@sentinela/schemas';
import { PrismaService } from '../db/prisma.service.js';
import type { MailQueuePort, QueuedNotification } from './planner.js';
import { dayRange, digestWindow } from './schedule.js';
import { SweepDirectory, type SiteRef } from './sweep-directory.js';
import { buildDigestMail, type DigestAlarm, type DigestInput } from './templates.js';
import type { MailContent } from './templates.js';

export interface DigestUser {
  id: string;
  email: string;
  name: string;
  /** null = every site of the tenant (an owner). */
  siteIds: string[] | null;
}

export interface DigestSiteAlarms {
  siteId: string;
  siteName: string;
  alarms: DigestAlarm[];
}

export interface DigestStore {
  sites(): Promise<SiteRef[]>;
  /** Active owners and admins of the tenant (employees get no digest). */
  users(tenantId: string): Promise<DigestUser[]>;
  user(tenantId: string, userId: string): Promise<DigestUser | null>;
  hasDigest(tenantId: string, userId: string, date: string): Promise<boolean>;
  /** Alarms that opened or closed inside [start, end) or are open now, per site, tenant-scoped. */
  alarmsFor(
    tenantId: string,
    siteIds: string[],
    start: Date,
    end: Date,
  ): Promise<DigestSiteAlarms[]>;
  createDigest(
    tenantId: string,
    user: DigestUser,
    date: string,
  ): Promise<QueuedNotification | null>;
}

/**
 * The site a recipient's digest follows: the one with the smallest id among the sites they cover.
 * A recipient with several sites gets ONE digest per date that combines all of them, keyed (and
 * timed) by this first site's time zone: it is created when that zone is between 07:00 and 10:59.
 */
export function firstSite(user: DigestUser, sites: readonly SiteRef[]): SiteRef | null {
  const mine = sites.filter((s) => user.siteIds === null || user.siteIds.includes(s.id));
  return mine.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;
}

const isEmpty = (groups: readonly DigestSiteAlarms[]): boolean =>
  groups.every((g) => g.alarms.length === 0);

/** Daily summary (US4): plans one DIGEST per recipient and date, and composes the message later. */
export class DigestPlanner {
  constructor(
    private readonly store: DigestStore,
    private readonly queue: MailQueuePort,
  ) {}

  /** Returns how many digests were created. Safe to run every hour: the unique key dedupes. */
  async plan(now: Date): Promise<number> {
    const all = await this.store.sites();
    const byTenant = new Map<string, SiteRef[]>();
    for (const s of all) byTenant.set(s.tenantId, [...(byTenant.get(s.tenantId) ?? []), s]);

    let created = 0;
    for (const [tenantId, tenantSites] of byTenant) {
      for (const user of await this.store.users(tenantId)) {
        const first = firstSite(user, tenantSites);
        if (!first) continue;
        const window = digestWindow(now, first.timezone);
        if (!window.eligible) continue;
        if (await this.store.hasDigest(tenantId, user.id, window.date)) continue;
        const siteIds = tenantSites
          .filter((s) => user.siteIds === null || user.siteIds.includes(s.id))
          .map((s) => s.id);
        const groups = await this.store.alarmsFor(tenantId, siteIds, window.start, window.end);
        if (isEmpty(groups)) continue; // nothing happened: no e-mail
        const row = await this.store.createDigest(tenantId, user, window.date);
        if (!row) continue;
        created++;
        await this.queue.enqueue(row);
      }
    }
    return created;
  }

  /** The message of a DIGEST notification, or null when it is moot (recipient gone or empty day). */
  async compose(
    tenantId: string,
    userId: string,
    date: string,
    webUrl: string,
  ): Promise<MailContent | null> {
    const user = await this.store.user(tenantId, userId);
    if (!user) return null;
    const sites = (await this.store.sites()).filter((s) => s.tenantId === tenantId);
    const first = firstSite(user, sites);
    if (!first) return null;
    const { start, end } = dayRange(date, first.timezone);
    const siteIds = sites
      .filter((s) => user.siteIds === null || user.siteIds.includes(s.id))
      .map((s) => s.id);
    const groups = (await this.store.alarmsFor(tenantId, siteIds, start, end)).filter(
      (g) => g.alarms.length > 0,
    );
    if (groups.length === 0) return null;
    const input: DigestInput = {
      recipientName: user.name,
      date,
      timezone: first.timezone,
      webUrl,
      sites: groups,
    };
    return buildDigestMail(input);
  }
}

@Injectable()
export class PrismaDigestStore implements DigestStore {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SweepDirectory) private readonly directory: SweepDirectory,
  ) {}

  sites(): Promise<SiteRef[]> {
    return this.directory.sites();
  }

  async users(tenantId: string): Promise<DigestUser[]> {
    const rows = await this.prisma.client.user.findMany({
      where: { tenantId, active: true, role: { in: ['OWNER', 'ADMIN'] } },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        assignments: { select: { siteId: true } },
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      siteIds: u.role === 'OWNER' ? null : u.assignments.map((a) => a.siteId),
    }));
  }

  async user(tenantId: string, userId: string): Promise<DigestUser | null> {
    const u = await this.prisma.client.user.findFirst({
      where: { id: userId, tenantId, active: true, role: { in: ['OWNER', 'ADMIN'] } },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        assignments: { select: { siteId: true } },
      },
    });
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      siteIds: u.role === 'OWNER' ? null : u.assignments.map((a) => a.siteId),
    };
  }

  async hasDigest(tenantId: string, userId: string, date: string): Promise<boolean> {
    const row = await this.prisma.client.notification.findFirst({
      where: {
        tenantId,
        kind: 'DIGEST',
        recipientKind: 'USER',
        recipientId: userId,
        digestDate: new Date(`${date}T00:00:00Z`),
      },
      select: { id: true },
    });
    return row !== null;
  }

  async alarmsFor(
    tenantId: string,
    siteIds: string[],
    start: Date,
    end: Date,
  ): Promise<DigestSiteAlarms[]> {
    if (siteIds.length === 0) return [];
    const rows = await this.prisma.client.alarm.findMany({
      where: {
        tenantId,
        siteId: { in: siteIds },
        OR: [
          { openedAt: { gte: start, lt: end } },
          { closedAt: { gte: start, lt: end } },
          { state: 'OPEN', openedAt: { lt: end } },
        ],
      },
      select: {
        siteId: true,
        code: true,
        channel: true,
        openedAt: true,
        closedAt: true,
        ackedByName: true,
        device: { select: { name: true } },
        site: { select: { name: true } },
      },
      orderBy: [{ siteId: 'asc' }, { openedAt: 'asc' }],
      take: 1000,
    });
    const groups = new Map<string, DigestSiteAlarms>();
    for (const r of rows) {
      const group = groups.get(r.siteId) ?? {
        siteId: r.siteId,
        siteName: r.site.name,
        alarms: [],
      };
      group.alarms.push({
        code: r.code as AlarmCode,
        deviceName: r.device.name,
        channel: r.channel,
        openedAt: r.openedAt,
        closedAt: r.closedAt,
        openedInDay: r.openedAt >= start && r.openedAt < end,
        closedInDay: r.closedAt !== null && r.closedAt >= start && r.closedAt < end,
        ackedByName: r.ackedByName,
      });
      groups.set(r.siteId, group);
    }
    return [...groups.values()];
  }

  async createDigest(
    tenantId: string,
    user: DigestUser,
    date: string,
  ): Promise<QueuedNotification | null> {
    const created = await this.prisma.client.notification.createManyAndReturn({
      data: [
        {
          tenantId,
          alarmId: null,
          recipientKind: 'USER',
          recipientId: user.id,
          email: user.email,
          kind: 'DIGEST',
          sequence: 0,
          digestDate: new Date(`${date}T00:00:00Z`),
        },
      ],
      skipDuplicates: true,
      select: { id: true, tenantId: true, kind: true },
    });
    return created[0] ?? null;
  }
}
