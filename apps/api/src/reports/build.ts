import type { ReportLocale } from '@sentinela/schemas';
import {
  aggregateProbe,
  detectGaps,
  summarizeProbe,
  type DayRow,
  type Gap,
  type Limits,
  type LimitsTimeline,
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
  /**
   * Every configuration the device confirmed, with the limits of each probe and the time it
   * applied them: the limits in force over time. Any order.
   */
  configHistory: readonly ConfigHistoryInput[];
  /**
   * The latest alarm thresholds per probe channel seen before the first applied configuration:
   * the limits of the time the history does not cover.
   */
  highByChannel: ReadonlyMap<number, number>;
  lowByChannel: ReadonlyMap<number, number>;
}

export interface ConfigHistoryInput {
  appliedAt: Date;
  /** Limits per probe slot; a probe without an entry has none configured. */
  probes: readonly { highC: number; lowC: number | null }[];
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

/** Limits in force during part of the period (clipped to it). */
export interface LimitsSegment {
  fromMs: number;
  toMs: number;
  limits: Limits;
  source: LimitsSource;
}

export interface ReportProbe {
  /** 1-based, as printed on the device. */
  probe: number;
  /** The limits in force at the end of the period. */
  limits: Limits;
  source: LimitsSource;
  /** The limits in force over the period, in order; more than one when they changed within it. */
  segments: LimitsSegment[];
  /** Whether any limit was in force during the period (else minutes outside are not computed). */
  measured: boolean;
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
  /** ANOMALY only: 0 sound, 1 vibration. */
  channel?: number;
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
      const { timeline, segments } = limitsOver(d, p, periodStart, periodEnd);
      const measured = segments.some((g) => hasAnyLimit(g.limits));
      const dayRows = aggregateProbe(samples, days, measured ? timeline : null, {
        untilMs: input.generatedAt.getTime(),
      });
      const last = segments[segments.length - 1]!;
      probes.push({
        probe: p + 1,
        limits: last.limits,
        source: last.source,
        segments,
        measured,
        rows: dayRows,
        summary: summarizeProbe(dayRows, measured),
      });
    }
    const gaps = detectGaps(
      rows.map((r) => r.epochMs),
      {
        fromMs: periodStart,
        toMs: gapEnd,
        sinceMs: d.since.getTime(),
        knownFromMs: periodStart - READING_MARGIN_MS,
        knownUntilMs: Math.min(periodEnd + READING_MARGIN_MS, input.generatedAt.getTime()),
      },
    );
    return { name: d.name, serial: d.serial, probes, gaps };
  });

  const alarms: ReportAlarm[] = input.alarms
    .map((a) => ({
      deviceName: a.deviceName,
      code: a.code,
      probe: PROBE_CODES.has(a.code) ? a.channel + 1 : null,
      ...(a.code === 'ANOMALY' ? { channel: a.channel } : {}),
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

const hasAnyLimit = (l: Limits): boolean => l.highC !== null || l.lowC !== null;
const NO_LIMITS: Limits = { highC: null, lowC: null };

interface RawSegment {
  fromMs: number;
  limits: Limits;
  source: LimitsSource;
}

/**
 * The limits in force over time for one probe. Until the first applied configuration of the
 * device they are the latest alarm thresholds of the probe (else none); from each applied
 * configuration on they are its limits (a configuration without a low limit means no low limit,
 * and a probe it does not cover has none). A new configuration with the same limits is not a
 * change. Returns the timeline for the aggregation and the segments that touch the period.
 */
function limitsOver(
  d: DeviceInput,
  probe: number,
  periodStart: number,
  periodEnd: number,
): { timeline: LimitsTimeline; segments: LimitsSegment[] } {
  const highC = d.highByChannel.get(probe) ?? null;
  const lowC = d.lowByChannel.get(probe) ?? null;
  const raw: RawSegment[] = [
    {
      fromMs: -Infinity,
      limits: { highC, lowC },
      source: highC === null && lowC === null ? 'none' : 'alarm',
    },
  ];
  const history = [...d.configHistory].sort(
    (x, y) => x.appliedAt.getTime() - y.appliedAt.getTime(),
  );
  for (const h of history) {
    const cfg = h.probes[probe];
    raw.push({
      fromMs: h.appliedAt.getTime(),
      limits: cfg ? { highC: cfg.highC, lowC: cfg.lowC } : NO_LIMITS,
      source: cfg ? 'config' : 'none',
    });
  }
  // Merge neighbours with equal limits: only a real change of limits starts a new segment.
  const merged: RawSegment[] = [];
  for (const seg of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.limits.highC === seg.limits.highC && prev.limits.lowC === seg.limits.lowC) {
      prev.source = seg.source;
    } else merged.push({ ...seg });
  }
  const timeline = merged.map((m) => ({
    fromMs: m.fromMs,
    limits: hasAnyLimit(m.limits) ? m.limits : null,
  }));
  const segments: LimitsSegment[] = [];
  merged.forEach((m, i) => {
    const end = merged[i + 1]?.fromMs ?? Infinity;
    if (end <= periodStart || m.fromMs >= periodEnd) return;
    segments.push({
      fromMs: Math.max(m.fromMs, periodStart),
      toMs: Math.min(end, periodEnd),
      limits: m.limits,
      source: m.source,
    });
  });
  return { timeline, segments };
}
