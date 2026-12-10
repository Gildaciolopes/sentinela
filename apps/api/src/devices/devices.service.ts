import { Inject, Injectable } from '@nestjs/common';
import {
  NO_READING,
  type DeviceSummary,
  type Reading,
  type ReadingQuery,
  type UpdateDevice,
} from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound, validation } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import type { DoorState, PowerSource } from '../generated/prisma/enums.js';
import { PolicyService } from '../policy/policy.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Everything a DeviceSummary needs, read together so a list is one query. */
export const SUMMARY_ARGS = {
  include: {
    readings: { orderBy: { receivedAt: 'desc' }, take: 1 },
    _count: { select: { alarms: { where: { state: 'OPEN' } } } },
  },
} as const;

interface ReadingRow {
  receivedAt: Date;
  deviceTime: Date | null;
  temps: number[];
  door: DoorState | null;
  power: PowerSource;
  batteryMv: number;
}

const tempsC = (temps: number[]): (number | null)[] =>
  [0, 1, 2, 3].map((i) => {
    const c = temps[i];
    return c === undefined || c === NO_READING ? null : c / 100;
  });
const doorOf = (door: DoorState | null): 'closed' | 'open' | null =>
  door === null ? null : door === 'OPEN' ? 'open' : 'closed';
const powerOf = (power: PowerSource): 'mains' | 'battery' =>
  power === 'BATTERY' ? 'battery' : 'mains';

export interface DeviceRow {
  id: string;
  deviceId: string;
  name: string;
  siteId: string;
  online: boolean;
  lastSeenAt: Date | null;
  fwVersion: string | null;
  readings: ReadingRow[];
  _count: { alarms: number };
}

export function toSummary(d: DeviceRow): DeviceSummary {
  const last = d.readings[0];
  return {
    id: d.id,
    deviceId: d.deviceId,
    name: d.name,
    siteId: d.siteId,
    online: d.online,
    lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
    fwVersion: d.fwVersion,
    lastReading: last
      ? {
          receivedAt: last.receivedAt.toISOString(),
          tempsC: tempsC(last.temps),
          door: doorOf(last.door),
          power: powerOf(last.power),
        }
      : null,
    openAlarms: d._count.alarms,
  };
}

export function toReading(r: ReadingRow): Reading {
  return {
    receivedAt: r.receivedAt.toISOString(),
    deviceTime: r.deviceTime?.toISOString() ?? null,
    tempsC: tempsC(r.temps),
    door: doorOf(r.door),
    power: powerOf(r.power),
    batteryMv: r.batteryMv,
  };
}

@Injectable()
export class DevicesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
  ) {}

  /** Devices in the actor's scope, optionally of one site (404/403 like any site access). */
  async list(actor: Actor, siteId?: string): Promise<DeviceSummary[]> {
    const where = siteId
      ? { tenantId: (await this.policy.assertSiteAccess(actor, siteId)).tenantId, siteId }
      : this.policy.scopeSiteData(actor);
    const rows = await this.prisma.client.device.findMany({
      where,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      ...SUMMARY_ARGS,
    });
    return rows.map(toSummary);
  }

  /** For the site page; the caller has already checked access to the site. */
  async listForSite(tenantId: string, siteId: string): Promise<DeviceSummary[]> {
    const rows = await this.prisma.client.device.findMany({
      where: { tenantId, siteId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      ...SUMMARY_ARGS,
    });
    return rows.map(toSummary);
  }

  async get(actor: Actor, id: string): Promise<DeviceSummary> {
    const device = await this.policy.assertDeviceAccess(actor, id);
    return this.summary(device.tenantId, device.id);
  }

  async summary(tenantId: string, id: string): Promise<DeviceSummary> {
    const row = await this.prisma.client.device.findFirst({
      where: { id, tenantId },
      ...SUMMARY_ARGS,
    });
    if (!row) throw notFound();
    return toSummary(row);
  }

  async rename(actor: Actor, id: string, input: UpdateDevice): Promise<DeviceSummary> {
    const device = await this.policy.assertDeviceAccess(actor, id);
    await this.prisma.client.$transaction(async (tx) => {
      await tx.device.update({
        where: { id: device.id, tenantId: device.tenantId },
        data: { name: input.name },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'device.rename',
          entityType: 'Device',
          entityId: device.id,
          data: { from: device.name, to: input.name },
        }),
      );
    });
    return this.summary(device.tenantId, device.id);
  }

  /** Newest first; default window is the last 24 hours. */
  async readings(actor: Actor, id: string, query: ReadingQuery): Promise<Reading[]> {
    const device = await this.policy.assertDeviceAccess(actor, id);
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - DAY_MS);
    if (from > to) throw validation('from: must not be after to');
    const rows = await this.prisma.client.reading.findMany({
      where: {
        tenantId: device.tenantId,
        deviceId: device.id,
        receivedAt: { gte: from, lte: to },
      },
      orderBy: { receivedAt: 'desc' },
      take: query.limit,
    });
    return rows.map(toReading);
  }
}
