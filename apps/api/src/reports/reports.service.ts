import { Inject, Injectable } from '@nestjs/common';
import { DeviceConfigBaseSchema, type TemperatureReportQuery } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { PrismaService } from '../db/prisma.service.js';
import { rateLimited, validation } from '../common/api-error.js';
import { Throttle } from '../common/throttle.js';
import type { RawClient } from '../devices/series.sql.js';
import { PolicyService } from '../policy/policy.service.js';
import { buildTemperatureReport, READING_MARGIN_MS, type DeviceInput } from './build.js';
import { slugify } from './format.js';
import { renderTemperatureReport } from './render.js';
import {
  MAX_REPORT_READINGS,
  countReadings,
  queryReadings,
  queryThresholds,
} from './reports.sql.js';
import { isKnownTimeZone, reportDays } from './time.js';

export interface GeneratedReport {
  pdf: Buffer;
  filename: string;
}

/** Reports one actor may start per minute. */
export const REPORTS_PER_MINUTE = 10;

@Injectable()
export class ReportsService {
  /** Actors with a report being built: one at a time each (a report is heavy). */
  private readonly running = new Set<string>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(Throttle) private readonly throttle: Throttle,
  ) {}

  /**
   * The temperature log of one site and period. 404 for another tenant's (or an unknown) site,
   * 403 for an ADMIN's unassigned site; both come from the policy service before any data is read.
   */
  async temperature(
    actor: Actor,
    q: TemperatureReportQuery,
    now = new Date(),
  ): Promise<GeneratedReport> {
    this.throttle.hit(`report:${actor.userId}`, REPORTS_PER_MINUTE);
    if (this.running.has(actor.userId)) throw rateLimited();
    this.running.add(actor.userId);
    try {
      return await this.build(actor, q, now);
    } finally {
      this.running.delete(actor.userId);
    }
  }

  private async build(
    actor: Actor,
    q: TemperatureReportQuery,
    now: Date,
  ): Promise<GeneratedReport> {
    const site = await this.policy.assertSiteAccess(actor, q.siteId);
    const tenantId = site.tenantId;
    const timeZone = isKnownTimeZone(site.timezone) ? site.timezone : 'UTC';
    const days = reportDays(q.from, q.to, timeZone);
    const periodStart = new Date(days[0]!.startMs);
    const periodEnd = new Date(days[days.length - 1]!.endMs);

    const devices = await this.prisma.client.device.findMany({
      where: { tenantId, siteId: site.id },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        deviceId: true,
        name: true,
        createdAt: true,
        provisioned: { select: { probeCount: true, claimedAt: true } },
      },
    });
    const deviceIds = devices.map((d) => d.id);
    const raw = this.prisma.client as unknown as RawClient;

    const readingsQuery = {
      tenantId,
      siteId: site.id,
      deviceIds,
      from: new Date(periodStart.getTime() - READING_MARGIN_MS),
      to: new Date(periodEnd.getTime() + READING_MARGIN_MS),
    };
    // Count first: a report that would read too many rows is refused before any is loaded.
    if ((await countReadings(raw, readingsQuery)) > MAX_REPORT_READINGS) {
      throw validation('Too many readings in this period for one report: choose a shorter period');
    }

    const [readings, thresholds, history, alarms] = await Promise.all([
      queryReadings(raw, readingsQuery),
      queryThresholds(raw, { tenantId, deviceIds, periodEnd }),
      this.prisma.client.deviceConfigHistory.findMany({
        where: { tenantId, deviceId: { in: deviceIds }, appliedAt: { lt: periodEnd } },
        orderBy: [{ appliedAt: 'asc' }, { version: 'asc' }],
        select: { deviceId: true, appliedAt: true, values: true },
      }),
      this.prisma.client.alarm.findMany({
        where: {
          tenantId,
          siteId: site.id,
          code: { not: 'UNKNOWN' },
          openedAt: { lt: periodEnd },
          OR: [{ closedAt: null }, { closedAt: { gte: periodStart } }],
        },
        orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
        include: { device: { select: { name: true } } },
      }),
    ]);

    const inputs: DeviceInput[] = devices.map((d) => {
      const high = new Map<number, number>();
      const low = new Map<number, number>();
      for (const t of thresholds) {
        if (t.deviceId === d.id) (t.code === 'TEMP_HIGH' ? high : low).set(t.channel, t.threshold);
      }
      return {
        id: d.id,
        serial: d.deviceId,
        name: d.name,
        probeCount: d.provisioned.probeCount,
        since: d.provisioned.claimedAt ?? d.createdAt,
        configHistory: history
          .filter((h) => h.deviceId === d.id)
          .map((h) => {
            // Only what the device confirmed counts: a stored value that does not parse has no limits.
            const parsed = DeviceConfigBaseSchema.safeParse(h.values);
            return {
              appliedAt: h.appliedAt,
              probes: parsed.success
                ? parsed.data.probes.map((p) => ({ highC: p.highC, lowC: p.lowC }))
                : [],
            };
          }),
        highByChannel: high,
        lowByChannel: low,
      };
    });

    const report = buildTemperatureReport({
      generatedAt: now,
      locale: q.locale,
      tenantName: actor.tenant?.name ?? '',
      siteName: site.name,
      timeZone,
      from: q.from,
      to: q.to,
      devices: inputs,
      readings,
      alarms: alarms.map((a) => ({
        deviceId: a.deviceId,
        deviceName: a.device.name,
        code: a.code,
        channel: a.channel,
        openedAt: a.openedAt,
        closedAt: a.closedAt,
        peakValue: a.peakValue,
        threshold: a.threshold,
        ackedAt: a.ackedAt,
        ackedByName: a.ackedByName,
        ackChannel: a.ackChannel,
      })),
    });
    const pdf = await renderTemperatureReport(report);

    await writeAudit(
      this.prisma.client,
      auditAs(actor, {
        action: 'report.temperature',
        entityType: 'Site',
        entityId: site.id,
        data: { from: q.from, to: q.to, locale: q.locale },
      }),
    );
    return { pdf, filename: `sentinela-${slugify(site.name)}-${q.from}-${q.to}.pdf` };
  }
}
