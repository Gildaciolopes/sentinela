import { Inject, Injectable } from '@nestjs/common';
import { DeviceConfigBaseSchema, type AlarmCode, type QuestionOutput } from '@sentinela/schemas';
import { SweepDirectory } from '../alerts/sweep-directory.js';
import { PrismaService } from '../db/prisma.service.js';
import type { RawClient } from '../devices/series.sql.js';
import { Prisma } from '../generated/prisma/client.js';
import { ConfiguratorRequestSchema } from '@sentinela/schemas';
import type { DeviceCtx, HelpCtx, SiteCtx, WeeklyCtx } from './context.js';
import { queryDailyAggregates } from './context.sql.js';
import type { AiStore, DiagnosisRecord, HelpStore, SiteRef, WeeklyRecord } from './jobs.js';
import type { BatchItemState, BatchItemStore } from './weekly-batch.js';
import type { UsageRecord, UsageStore } from './runner.js';
import { weekRange } from './week.js';

const DAY_MS = 86_400_000;
/** History the context builders may ask for; the shrink levels cut it down to fit the token budget. */
const DIAGNOSIS_DAYS = 30;
const QUESTION_DAYS = 7;
const ALARM_HISTORY_DAYS = 30;
const MAX_EVENTS = 200;
const MAX_ALARMS = 60;

const startOfUtcMonth = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/**
 * Every query below carries the job's tenantId (the tenant safety net rejects it otherwise);
 * the raw SQL carries it explicitly. The only cross-tenant read is the site list of the weekly
 * sweep, through the SweepDirectory (it returns ids and zones only).
 */
@Injectable()
export class PrismaAiStore implements AiStore, HelpStore, UsageStore, BatchItemStore {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SweepDirectory) private readonly directory: SweepDirectory,
  ) {}

  // --- Context ---------------------------------------------------------------------------------

  private async deviceContext(
    tenantId: string,
    deviceId: string,
    timeZone: string,
    from: Date,
    to: Date,
    historyFrom: Date,
  ): Promise<DeviceCtx | null> {
    const device = await this.prisma.client.device.findFirst({
      where: { id: deviceId, tenantId },
      select: {
        name: true,
        fwVersion: true,
        provisioned: { select: { probeCount: true, hasDoor: true } },
        config: { select: { appliedValues: true } },
      },
    });
    if (!device) return null;
    const [daily, events, alarms] = await Promise.all([
      queryDailyAggregates(this.prisma.client as unknown as RawClient, {
        tenantId,
        deviceId,
        from,
        to,
        timeZone,
      }),
      this.prisma.client.alarmEvent.findMany({
        where: {
          tenantId,
          deviceId,
          code: { not: 'UNKNOWN' },
          receivedAt: { gte: historyFrom, lt: to },
        },
        orderBy: [{ receivedAt: 'desc' }, { eventId: 'desc' }],
        take: MAX_EVENTS,
        select: { code: true, channel: true, kind: true, value: true, receivedAt: true },
      }),
      this.prisma.client.alarm.findMany({
        where: {
          tenantId,
          deviceId,
          code: { not: 'UNKNOWN' },
          openedAt: { gte: historyFrom, lt: to },
        },
        orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
        take: MAX_ALARMS,
        select: {
          code: true,
          channel: true,
          openedAt: true,
          closedAt: true,
          peakValue: true,
          threshold: true,
          ackedAt: true,
        },
      }),
    ]);
    const parsed = DeviceConfigBaseSchema.safeParse(device.config?.appliedValues);
    return {
      name: device.name,
      probeCount: device.provisioned.probeCount,
      hasDoor: device.provisioned.hasDoor,
      fwVersion: device.fwVersion,
      limits: parsed.success
        ? parsed.data.probes.map((p, i) => ({ probe: i, highC: p.highC, lowC: p.lowC }))
        : null,
      daily,
      events: events.flatMap((e) =>
        e.kind === 'UNKNOWN'
          ? []
          : [
              {
                code: e.code as AlarmCode,
                channel: e.channel,
                kind: e.kind,
                value: e.value,
                at: e.receivedAt,
              },
            ],
      ),
      alarms: alarms.map((a) => ({
        code: a.code as AlarmCode,
        channel: a.channel,
        openedAt: a.openedAt,
        closedAt: a.closedAt,
        peakValue: a.peakValue,
        threshold: a.threshold,
        acknowledged: a.ackedAt !== null,
      })),
    };
  }

  async diagnosisContext(tenantId: string, alarmId: string) {
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id: alarmId, tenantId },
      include: { site: { select: { name: true, timezone: true } } },
    });
    if (!alarm) return null;
    const to = new Date(alarm.openedAt.getTime() + 60_000);
    const device = await this.deviceContext(
      tenantId,
      alarm.deviceId,
      alarm.site.timezone,
      new Date(alarm.openedAt.getTime() - DIAGNOSIS_DAYS * DAY_MS),
      to,
      new Date(alarm.openedAt.getTime() - ALARM_HISTORY_DAYS * DAY_MS),
    );
    if (!device) return null;
    return {
      trigger: {
        code: alarm.code as AlarmCode,
        channel: alarm.channel,
        openedAt: alarm.openedAt,
        peakValue: alarm.peakValue,
        threshold: alarm.threshold,
      },
      site: alarm.site,
      device,
    };
  }

  async questionContext(
    tenantId: string,
    deviceId: string,
  ): Promise<{ site: SiteCtx; device: DeviceCtx } | null> {
    const row = await this.prisma.client.device.findFirst({
      where: { id: deviceId, tenantId },
      select: { site: { select: { name: true, timezone: true } } },
    });
    if (!row) return null;
    const now = new Date();
    const device = await this.deviceContext(
      tenantId,
      deviceId,
      row.site.timezone,
      new Date(now.getTime() - QUESTION_DAYS * DAY_MS),
      now,
      new Date(now.getTime() - 14 * DAY_MS),
    );
    return device ? { site: row.site, device } : null;
  }

  async weeklyContext(
    tenantId: string,
    siteId: string,
    weekStart: string,
  ): Promise<WeeklyCtx | null> {
    const site = await this.prisma.client.site.findFirst({
      where: { id: siteId, tenantId },
      select: { name: true, timezone: true },
    });
    if (!site) return null;
    const { start, end } = weekRange(weekStart, site.timezone);
    const devices = await this.prisma.client.device.findMany({
      where: { tenantId, siteId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true },
      take: 30,
    });
    const contexts: DeviceCtx[] = [];
    for (const d of devices) {
      const ctx = await this.deviceContext(tenantId, d.id, site.timezone, start, end, start);
      if (ctx) contexts.push(ctx);
    }
    const [y, m, d] = weekStart.split('-').map(Number) as [number, number, number];
    const weekEnd = new Date(Date.UTC(y, m - 1, d) + 7 * DAY_MS).toISOString().slice(0, 10);
    return { site, weekStart, weekEnd, devices: contexts };
  }

  // --- Diagnosis -------------------------------------------------------------------------------

  async saveDiagnosis(tenantId: string, alarmId: string, r: DiagnosisRecord): Promise<boolean> {
    const o = r.output;
    const { count } = await this.prisma.client.aiDiagnosis.createMany({
      data: [
        {
          tenantId,
          alarmId,
          status: r.status,
          failureReason: r.failureReason,
          causeCategory: o?.causeCategory ?? null,
          likelyCause: o?.likelyCause ?? null,
          urgency: o?.urgency ?? null,
          recommendedAction: o?.recommendedAction ?? null,
          confidence: o?.confidence ?? null,
          evidence: o?.evidence ?? [],
          model: r.model,
          escalated: r.escalated,
        },
      ],
      skipDuplicates: true, // one diagnosis per alarm: the unique key is the dedupe
    });
    return count === 1;
  }

  // --- Weekly reports --------------------------------------------------------------------------

  allSites(): Promise<SiteRef[]> {
    return this.directory.sites();
  }

  async weeklyReportExists(tenantId: string, siteId: string, weekStart: string): Promise<boolean> {
    const n = await this.prisma.client.weeklyReport.count({
      where: { tenantId, siteId, weekStart: new Date(`${weekStart}T00:00:00Z`) },
    });
    return n > 0;
  }

  async weeklyReportRef(tenantId: string, siteId: string, weekStart: string) {
    return this.prisma.client.weeklyReport.findFirst({
      where: { tenantId, siteId, weekStart: new Date(`${weekStart}T00:00:00Z`) },
      select: { id: true, status: true },
    });
  }

  async saveWeeklyReport(
    tenantId: string,
    siteId: string,
    weekStart: string,
    r: WeeklyRecord,
  ): Promise<string | null> {
    const o = r.status === 'ok' ? r.output : null;
    const rows = await this.prisma.client.weeklyReport.createManyAndReturn({
      data: [
        {
          tenantId,
          siteId,
          weekStart: new Date(`${weekStart}T00:00:00Z`),
          status: r.status,
          failureReason: r.status === 'ok' ? (r.factCheckWarning ?? null) : r.failureReason,
          summary: o?.summary ?? '',
          highlights: o?.highlights ?? [],
          risks: o?.risks ?? [],
          actions: o?.actions ?? [],
          equipment: o?.equipment ?? [],
          model: r.model,
          escalated: r.escalated,
        },
      ],
      skipDuplicates: true,
      select: { id: true },
    });
    return rows[0]?.id ?? null;
  }

  // --- Batch items (tenant-owned) ----------------------------------------------------------------

  async batchItemExists(tenantId: string, siteId: string, weekStart: string): Promise<boolean> {
    const n = await this.prisma.client.aiBatchItem.count({
      where: { tenantId, siteId, weekStart: new Date(`${weekStart}T00:00:00Z`) },
    });
    return n > 0;
  }

  async addBatchItems(
    tenantId: string,
    batchId: string,
    rows: { siteId: string; weekStart: string }[],
  ): Promise<{ id: string; siteId: string; weekStart: string }[]> {
    const created = await this.prisma.client.aiBatchItem.createManyAndReturn({
      data: rows.map((r) => ({
        tenantId,
        batchId,
        siteId: r.siteId,
        weekStart: new Date(`${r.weekStart}T00:00:00Z`),
      })),
      skipDuplicates: true,
      select: { id: true, siteId: true },
    });
    const week = new Map(rows.map((r) => [r.siteId, r.weekStart]));
    return created.map((c) => ({
      id: c.id,
      siteId: c.siteId,
      weekStart: week.get(c.siteId) ?? '',
    }));
  }

  async setBatchItemState(tenantId: string, id: string, state: BatchItemState): Promise<void> {
    await this.prisma.client.aiBatchItem.updateMany({ where: { id, tenantId }, data: { state } });
  }

  async recordBatchItemFailure(tenantId: string, id: string): Promise<number> {
    await this.prisma.client.aiBatchItem.updateMany({
      where: { id, tenantId },
      data: { failures: { increment: 1 } },
    });
    const row = await this.prisma.client.aiBatchItem.findFirst({
      where: { id, tenantId },
      select: { failures: true },
    });
    return row?.failures ?? 0;
  }

  // --- Questions -------------------------------------------------------------------------------

  async question(tenantId: string, id: string) {
    return this.prisma.client.aiQuestion.findFirst({
      where: { id, tenantId },
      select: { id: true, deviceId: true, question: true, status: true },
    });
  }

  async finishQuestion(
    tenantId: string,
    id: string,
    status: 'answered' | 'failed' | 'budget_exceeded',
    answer: QuestionOutput | null,
    failureReason: string | null,
    now: Date,
  ): Promise<void> {
    await this.prisma.client.aiQuestion.updateMany({
      where: { id, tenantId, status: 'pending' },
      data: {
        status,
        failureReason,
        answeredAt: now,
        ...(answer ? { answer } : {}),
      },
    });
  }

  // --- Checkout help (billing) -------------------------------------------------------------------

  async helpRequest(tenantId: string, id: string) {
    const row = await this.prisma.client.billingHelp.findFirst({
      where: { id, tenantId },
      select: { id: true, question: true, status: true, quote: true },
    });
    if (!row) return null;
    const quote = ConfiguratorRequestSchema.safeParse(row.quote);
    return { ...row, quote: quote.success ? quote.data : null };
  }

  /** The price list is platform data (no tenant): the same for every question. */
  async helpPricing(): Promise<Pick<HelpCtx, 'tiers' | 'illustrative'>> {
    const plan = await this.prisma.client.plan.findUnique({
      where: { code: 'default' },
      include: { tiers: { orderBy: { fromDevices: 'asc' } } },
    });
    return {
      illustrative: plan?.illustrative ?? true,
      tiers: (plan?.tiers ?? []).map((t) => ({
        from: t.fromDevices,
        to: t.toDevices,
        unitCents: t.unitCents,
      })),
    };
  }

  async finishHelp(
    tenantId: string,
    id: string,
    status: 'answered' | 'failed' | 'budget_exceeded',
    answer: QuestionOutput | null,
    failureReason: string | null,
    now: Date,
  ): Promise<void> {
    await this.prisma.client.billingHelp.updateMany({
      where: { id, tenantId, status: 'pending' },
      data: { status, failureReason, answeredAt: now, ...(answer ? { answer } : {}) },
    });
  }

  // --- Usage -----------------------------------------------------------------------------------

  async monthSpendUsd(tenantId: string, now: Date): Promise<number> {
    const from = startOfUtcMonth(now);
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const sum = await this.prisma.client.aiUsage.aggregate({
      where: { tenantId, createdAt: { gte: from, lt: to } },
      _sum: { costUsd: true },
    });
    return Number(sum._sum.costUsd ?? 0);
  }

  async record(row: UsageRecord): Promise<void> {
    await this.prisma.client.aiUsage.createMany({
      skipDuplicates: true, // the unique jobKey: a retry after a recorded call records nothing new
      data: [
        {
          tenantId: row.tenantId,
          task: row.task,
          model: row.model,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          costUsd: new Prisma.Decimal(row.costUsd.toFixed(6)),
          escalated: row.escalated,
          batch: row.batch === true,
          jobKey: row.jobKey ?? null,
        },
      ],
    });
  }
}
