import { Inject, Injectable } from '@nestjs/common';
import type { Alarm, AlarmDetail, AlarmQuery } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { forbidden, notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import type { AlarmCode } from '../generated/prisma/enums.js';
import { PolicyService } from '../policy/policy.service.js';

interface AlarmRow {
  id: string;
  siteId: string;
  deviceId: string;
  code: AlarmCode;
  channel: number;
  state: 'OPEN' | 'CLOSED';
  openedAt: Date;
  closedAt: Date | null;
  peakValue: number | null;
  threshold: number | null;
  device: { name: string };
}

const toAlarm = (a: AlarmRow): Alarm => ({
  id: a.id,
  siteId: a.siteId,
  deviceId: a.deviceId,
  deviceName: a.device.name,
  // UNKNOWN codes are kept as raw events only and never open an alarm.
  code: a.code as Alarm['code'],
  channel: a.channel,
  state: a.state,
  openedAt: a.openedAt.toISOString(),
  closedAt: a.closedAt?.toISOString() ?? null,
  peakValue: a.peakValue,
  threshold: a.threshold,
});

const WITH_DEVICE = { device: { select: { name: true } } } as const;

@Injectable()
export class AlarmsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
  ) {}

  /** Newest first, within the actor's scope; `siteId` narrows it and is checked like any site. */
  async list(actor: Actor, query: AlarmQuery): Promise<Alarm[]> {
    const scope = query.siteId
      ? {
          tenantId: (await this.policy.assertSiteAccess(actor, query.siteId)).tenantId,
          siteId: query.siteId,
        }
      : this.policy.scopeSiteData(actor);
    const rows = await this.prisma.client.alarm.findMany({
      where: { ...scope, ...(query.state ? { state: query.state } : {}) },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: query.limit,
      include: WITH_DEVICE,
    });
    return rows.map(toAlarm);
  }

  async get(actor: Actor, id: string): Promise<AlarmDetail> {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id, tenantId: actor.tenantId },
      include: WITH_DEVICE,
    });
    if (!alarm) throw notFound();
    if (!this.policy.canReachSite(actor, alarm.siteId)) {
      throw forbidden('This alarm is outside your scope');
    }
    // The raw events of this episode: same device, code and channel, from the raise to the clear.
    const events = await this.prisma.client.alarmEvent.findMany({
      where: {
        tenantId: alarm.tenantId,
        deviceId: alarm.deviceId,
        code: alarm.code,
        channel: alarm.channel,
        receivedAt: { gte: alarm.openedAt, ...(alarm.closedAt ? { lte: alarm.closedAt } : {}) },
      },
      orderBy: [{ receivedAt: 'asc' }, { eventId: 'asc' }],
      take: 200,
    });
    return {
      ...toAlarm(alarm),
      events: events
        .filter((e) => e.kind !== 'UNKNOWN')
        .map((e) => ({
          kind: e.kind as 'RAISE' | 'CLEAR',
          value: e.value,
          deviceTime: e.deviceTime?.toISOString() ?? null,
          receivedAt: e.receivedAt.toISOString(),
        })),
    };
  }
}
