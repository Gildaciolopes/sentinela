import type { ReportLocale } from '@sentinela/schemas';
import {
  aggregateProbe,
  detectGaps,
  hasLimits,
  summarizeProbe,
  type DayRow,
  type Gap,
  type Limits,
  type ProbeSummary,
  type Sample,
} from './aggregate.js';
import { hasSlotValue, type ReadingRow } from './reports.sql.js';
import { reportDays } from './time.js';

/** Assembles the report data from rows already read: pure, so the reference test can drive it. */

export type LimitsSource = 'config' | 'alarm' | 'none';

export interface DeviceInput {
  id: string;
  /** The serial printed on the device (`deviceId` column). */
  serial: string;
  name: string;
  probeCount: number;
  /** When the device was claimed into the site: nothing before it counts as silence. */
  since: Date;
  /** Limits of the applied configuration per probe, null when none is in force. */
  configLimits: readonly { highC: number; lowC: number | null }[] | null;
  /** Latest alarm thresholds per probe channel (fallback). */
  highByChannel: ReadonlyMap<number, number>;
  lowByChannel: ReadonlyMap<number, number>;
}

export interface AlarmInput {
  deviceId: string;
  deviceName: string;
  code: string;
  channel: number;
  openedAt: Date;
  closedAt: Date | null;
  peakValue: number | null;
  threshold: number | null;
  ackedAt: Date | null;
  ackedByName: string | null;
  ackChannel: 'DASHBOARD' | 'EMAIL_LINK' | null;
}

export interface BuildInput {
  generatedAt: Date;
  locale: ReportLocale;
  tenantName: string;
  siteName: string;
  timeZone: string;
  /** Calendar dates `YYYY-MM-DD` in the site's time zone, both included. */
  from: string;
  to: string;
  devices: readonly DeviceInput[];
  /** Readings of the devices, oldest first per device, from a little before the period to a little after. */
  readings: readonly ReadingRow[];
  alarms: readonly AlarmInput[];
}

export interface ReportProbe {
  /** 1-based, as printed on the device. */
  probe: number;
  limits: Limits;
  source: LimitsSource;
  rows: DayRow[];
  summary: ProbeSummary;
}

export interface ReportDevice {
  name: string;
  serial: string;
  probes: ReportProbe[];
  gaps: Gap[];
}

export interface ReportAlarm {
  deviceName: string;
  code: string;
  /** 1-based probe for temperature and probe-fault alarms, else null. */
  probe: number | null;
  openedAtMs: number;
  closedAtMs: number | null;
  peakC: number | null;
  thresholdC: number | null;
  ack: { atMs: number; byName: string; viaEmail: boolean } | null;
}

export interface TemperatureReport {
  locale: ReportLocale;
  generatedAtMs: number;
  tenantName: string;
  siteName: string;
  timeZone: string;
  from: string;
  to: string;
  dayCount: number;
  devices: ReportDevice[];
  alarms: ReportAlarm[];
  totals: {
    probes: number;
    minutesOutside: number;
    gaps: number;
    gapMs: number;
    alarms: number;
    unacknowledged: number;
  };
}

/** Codes whose `channel` is a probe slot. */
const PROBE_CODES = new Set(['TEMP_HIGH', 'TEMP_LOW', 'PROBE_FAULT']);

/** Samples read before and after the period, so the value held across a boundary is known. */
export const READING_MARGIN_MS = 15 * 60_000;

export function buildTemperatureReport(input: BuildInput): TemperatureReport {
  const days = reportDays(input.from, input.to, input.timeZone);
  const periodStart = days[0]!.startMs;
  const periodEnd = days[days.length - 1]!.endMs;
  const gapEnd = Math.min(periodEnd, input.generatedAt.getTime());

  const byDevice = new Map<string, ReadingRow[]>();
  for (const r of input.readings) {
    const list = byDevice.get(r.deviceId);
    if (list) list.push(r);
    else byDevice.set(r.deviceId, [r]);
  }

  const devices: ReportDevice[] = input.devices.map((d) => {
    const rows = byDevice.get(d.id) ?? [];
    const probeCount = Math.min(4, Math.max(1, d.probeCount));
    const probes: ReportProbe[] = [];
    for (let p = 0; p < probeCount; p++) {
      const samples: Sample[] = [];
      for (const r of rows) {
        const c = r.temps[p];
        if (hasSlotValue(c)) samples.push({ t: r.epochMs, c });
      }
      const { limits, source } = limitsOf(d, p);
      const dayRows = aggregateProbe(samples, days, hasLimits(limits) ? limits : null);
      probes.push({
        probe: p + 1,
        limits,
        source,
        rows: dayRows,
        summary: summarizeProbe(dayRows, limits),
      });
    }
    const gaps = detectGaps(
      rows.map((r) => r.epochMs),
      periodStart,
      gapEnd,
      d.since.getTime(),
    );
    return { name: d.name, serial: d.serial, probes, gaps };
  });

  const alarms: ReportAlarm[] = input.alarms
    .map((a) => ({
      deviceName: a.deviceName,
      code: a.code,
      probe: PROBE_CODES.has(a.code) ? a.channel + 1 : null,
      openedAtMs: a.openedAt.getTime(),
      closedAtMs: a.closedAt?.getTime() ?? null,
      peakC: a.peakValue,
      thresholdC: a.threshold,
      ack: a.ackedAt
        ? {
            atMs: a.ackedAt.getTime(),
            byName: a.ackedByName ?? '',
            viaEmail: a.ackChannel === 'EMAIL_LINK',
          }
        : null,
    }))
    .sort((x, y) => x.openedAtMs - y.openedAtMs);

  const allProbes = devices.flatMap((d) => d.probes);
  const allGaps = devices.flatMap((d) => d.gaps);
  return {
    locale: input.locale,
    generatedAtMs: input.generatedAt.getTime(),
    tenantName: input.tenantName,
    siteName: input.siteName,
    timeZone: input.timeZone,
    from: input.from,
    to: input.to,
    dayCount: days.length,
    devices,
    alarms,
    totals: {
      probes: allProbes.length,
      minutesOutside: allProbes.reduce((n, p) => n + (p.summary.minutesOutside ?? 0), 0),
      gaps: allGaps.length,
      gapMs: allGaps.reduce((n, g) => n + (g.toMs - g.fromMs), 0),
      alarms: alarms.length,
      unacknowledged: alarms.filter((a) => !a.ack).length,
    },
  };
}

/**
 * The applied configuration wins; else the latest alarm thresholds of the probe; else none. A
 * configuration without a low limit means "no low limit" and does not fall back to old alarms.
 */
function limitsOf(d: DeviceInput, probe: number): { limits: Limits; source: LimitsSource } {
  const cfg = d.configLimits?.[probe];
  if (cfg) return { limits: { highC: cfg.highC, lowC: cfg.lowC }, source: 'config' };
  const highC = d.highByChannel.get(probe) ?? null;
  const lowC = d.lowByChannel.get(probe) ?? null;
  if (highC === null && lowC === null) return { limits: { highC, lowC }, source: 'none' };
  return { limits: { highC, lowC }, source: 'alarm' };
}
