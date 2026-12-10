import { Inject, Injectable } from '@nestjs/common';
import type { TemperatureReportQuery } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { PrismaService } from '../db/prisma.service.js';
import { probeLimitsFromConfig, toNumber } from '../devices/config-logic.js';
import type { RawClient } from '../devices/series.sql.js';
import { PolicyService } from '../policy/policy.service.js';
import { buildTemperatureReport, READING_MARGIN_MS, type DeviceInput } from './build.js';
import { slugify } from './format.js';
import { renderTemperatureReport } from './render.js';
import { queryReadings, queryThresholds } from './reports.sql.js';
import { isKnownTimeZone, reportDays } from './time.js';

export interface GeneratedReport {
  pdf: Buffer;
  filename: string;
}

@Injectable()
export class ReportsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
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
        configVersion: true,
        provisioned: { select: { probeCount: true, claimedAt: true } },
        config: { select: { appliedVersion: true, appliedValues: true } },
      },
    });
    const deviceIds = devices.map((d) => d.id);
    const raw = this.prisma.client as unknown as RawClient;

    const [readings, thresholds, alarms] = await Promise.all([
      queryReadings(raw, {
        tenantId,
        deviceIds,
        from: new Date(periodStart.getTime() - READING_MARGIN_MS),
        to: new Date(periodEnd.getTime() + READING_MARGIN_MS),
      }),
      queryThresholds(raw, { tenantId, deviceIds }),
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
        configLimits: probeLimitsFromConfig(
          d.config
            ? {
                appliedValues: d.config.appliedValues,
                appliedVersion:
                  d.config.appliedVersion === null ? null : toNumber(d.config.appliedVersion),
                deviceConfigVersion: toNumber(d.configVersion),
              }
            : null,
        ),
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
