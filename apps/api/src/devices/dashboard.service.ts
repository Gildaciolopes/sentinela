import { Inject, Injectable } from '@nestjs/common';
import {
  STORED_ALARM_CODES,
  type AlarmCode,
  type DeviceSeries,
  type Overview,
  type OverviewDevice,
  type OverviewSite,
  type SeriesRange,
} from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import {
  RANGES,
  byRiskThenName,
  deviceRisk,
  fillSeries,
  siteRisk,
  windowFor,
  worstAlarm,
} from './dashboard-logic.js';
import { SUMMARY_ARGS, toSummary } from './devices.service.js';
import { queryBuckets, type BucketRow, type RawClient } from './series.sql.js';

const SPARK_RANGE: SeriesRange = '6h';
/** Probe 1 on the label = slot 0 = alarm channel 0. */
const MAIN_PROBE = 0;

const isStored = (code: string): code is AlarmCode =>
  (STORED_ALARM_CODES as readonly string[]).includes(code);

@Injectable()
export class DashboardService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
  ) {}

  /** Latest threshold of one alarm code on the main probe, per device. */
  private async limits(
    tenantId: string,
    deviceIds: string[],
    code: 'TEMP_HIGH' | 'TEMP_LOW',
  ): Promise<Map<string, number>> {
    if (deviceIds.length === 0) return new Map();
    const rows = await this.prisma.client.alarm.findMany({
      where: {
        tenantId,
        deviceId: { in: deviceIds },
        code,
        channel: MAIN_PROBE,
        threshold: { not: null },
      },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      distinct: ['deviceId'],
      select: { deviceId: true, threshold: true },
    });
    const out = new Map<string, number>();
    for (const r of rows) if (r.threshold !== null) out.set(r.deviceId, r.threshold);
    return out;
  }

  async overview(actor: Actor, now = new Date()): Promise<Overview> {
    const siteScope = this.policy.scopeSites(actor);
    const dataScope = this.policy.scopeSiteData(actor);
    const [sites, devices, openAlarms] = await Promise.all([
      this.prisma.client.site.findMany({
        where: siteScope,
        select: { id: true, name: true, timezone: true },
      }),
      this.prisma.client.device.findMany({ where: dataScope, ...SUMMARY_ARGS }),
      this.prisma.client.alarm.findMany({
        where: { ...dataScope, state: 'OPEN' },
        select: { deviceId: true, code: true },
      }),
    ]);
    const deviceIds = devices.map((d) => d.id);
    const w = windowFor(SPARK_RANGE, now);
    const [highs, buckets] = await Promise.all([
      this.limits(dataScope.tenantId, deviceIds, 'TEMP_HIGH'),
      queryBuckets(this.prisma.client as unknown as RawClient, {
        tenantId: dataScope.tenantId,
        deviceIds,
        probes: [MAIN_PROBE],
        from: new Date(w.fromMs),
        to: now,
        bucketSeconds: RANGES[SPARK_RANGE].bucketSeconds,
      }),
    ]);

    const codesByDevice = new Map<string, AlarmCode[]>();
    for (const a of openAlarms) {
      if (!isStored(a.code)) continue;
      codesByDevice.set(a.deviceId, [...(codesByDevice.get(a.deviceId) ?? []), a.code]);
    }
    const bucketsByDevice = new Map<string, BucketRow[]>();
    for (const b of buckets) {
      bucketsByDevice.set(b.deviceId, [...(bucketsByDevice.get(b.deviceId) ?? []), b]);
    }

    const bySite = new Map<string, OverviewDevice[]>();
    for (const d of devices) {
      const summary = toSummary(d);
      const codes = codesByDevice.get(d.id) ?? [];
      const highLimitC = highs.get(d.id) ?? null;
      const device: OverviewDevice = {
        ...summary,
        risk: deviceRisk({
          openCodes: codes,
          online: d.online,
          latestC: summary.lastReading?.tempsC[MAIN_PROBE] ?? null,
          highLimitC,
        }),
        worstAlarm: worstAlarm(codes),
        highLimitC,
        spark: fillSeries(w, bucketsByDevice.get(d.id) ?? []),
      };
      bySite.set(d.siteId, [...(bySite.get(d.siteId) ?? []), device]);
    }

    const out: OverviewSite[] = sites.map((s) => {
      const list = (bySite.get(s.id) ?? []).sort(byRiskThenName);
      return {
        id: s.id,
        name: s.name,
        timezone: s.timezone,
        risk: siteRisk(list.map((d) => d.risk)),
        openAlarms: list.reduce((n, d) => n + d.openAlarms, 0),
        devices: list,
      };
    });
    out.sort(byRiskThenName);
    return { sites: out, generatedAt: now.toISOString() };
  }

  async series(
    actor: Actor,
    id: string,
    range: SeriesRange,
    now = new Date(),
  ): Promise<DeviceSeries> {
    const access = await this.policy.assertDeviceAccess(actor, id);
    const device = await this.prisma.client.device.findFirst({
      where: { id: access.id, tenantId: access.tenantId },
      include: { provisioned: { select: { probeCount: true } } },
    });
    if (!device) throw notFound();
    const probeCount = Math.min(4, Math.max(0, device.provisioned.probeCount));
    const probes = Array.from({ length: probeCount }, (_, i) => i);
    const w = windowFor(range, now);
    const from = new Date(w.fromMs);

    const [rows, highs, lows, alarms] = await Promise.all([
      queryBuckets(this.prisma.client as unknown as RawClient, {
        tenantId: device.tenantId,
        deviceIds: [device.id],
        probes,
        from,
        to: now,
        bucketSeconds: RANGES[range].bucketSeconds,
      }),
      this.limits(device.tenantId, [device.id], 'TEMP_HIGH'),
      this.limits(device.tenantId, [device.id], 'TEMP_LOW'),
      this.prisma.client.alarm.findMany({
        where: {
          tenantId: device.tenantId,
          deviceId: device.id,
          openedAt: { lte: now },
          OR: [{ closedAt: null }, { closedAt: { gte: from } }],
        },
        orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
        select: { code: true, channel: true, openedAt: true, closedAt: true },
      }),
    ]);

    return {
      range,
      from: from.toISOString(),
      to: now.toISOString(),
      probes: probes.map((p) =>
        fillSeries(
          w,
          rows.filter((r) => r.probe === p),
        ),
      ),
      highLimitC: highs.get(device.id) ?? null,
      lowLimitC: lows.get(device.id) ?? null,
      alarms: alarms.flatMap((a) =>
        isStored(a.code)
          ? [
              {
                code: a.code,
                channel: a.channel,
                from: a.openedAt.toISOString(),
                to: a.closedAt?.toISOString() ?? null,
              },
            ]
          : [],
      ),
    };
  }
}
