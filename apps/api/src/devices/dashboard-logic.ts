import type { AlarmCode, RiskRank, SeriesPoint, SeriesRange } from '@sentinela/schemas';
import type { BucketRow } from './series.sql.js';

/** Bucket size and bucket count per chart range (at most 200 points per probe). */
export const RANGES: Record<SeriesRange, { bucketSeconds: number; buckets: number }> = {
  '6h': { bucketSeconds: 300, buckets: 72 },
  '24h': { bucketSeconds: 900, buckets: 96 },
  '7d': { bucketSeconds: 3600, buckets: 168 },
};

/**
 * A reading within this many degrees of the high or the low limit counts as "near limit". The
 * limits are the probe 1 limits of the device's configuration (applied, else desired); a device
 * never configured uses the thresholds of its latest TEMP_HIGH / TEMP_LOW alarm, and one that
 * never alarmed has none and is never "near".
 */
export const NEAR_LIMIT_C = 1.0;

/** Rank of one open alarm code (see RiskRankSchema). */
export function alarmRank(code: AlarmCode): RiskRank {
  switch (code) {
    case 'TEMP_HIGH':
    case 'TEMP_LOW':
    case 'POWER_LOSS':
      return 0;
    case 'DOOR_OPEN':
      return 1;
    case 'PROBE_FAULT':
    case 'DEVICE_SILENT':
    case 'ANOMALY':
      return 2;
  }
}

const SEVERITY: readonly AlarmCode[] = [
  'TEMP_HIGH',
  'TEMP_LOW',
  'POWER_LOSS',
  'DOOR_OPEN',
  'PROBE_FAULT',
  'DEVICE_SILENT',
  'ANOMALY',
];

/** Most urgent open alarm code (rank, then fixed severity order), or null. */
export function worstAlarm(codes: readonly AlarmCode[]): AlarmCode | null {
  let best: AlarmCode | null = null;
  for (const code of codes) {
    if (
      best === null ||
      alarmRank(code) < alarmRank(best) ||
      (alarmRank(code) === alarmRank(best) && SEVERITY.indexOf(code) < SEVERITY.indexOf(best))
    ) {
      best = code;
    }
  }
  return best;
}

export interface RiskInput {
  openCodes: readonly AlarmCode[];
  online: boolean;
  /** Latest probe-1 reading in °C, if any. */
  latestC: number | null;
  highLimitC: number | null;
  lowLimitC?: number | null;
}

/**
 * Degrees between the reading and the nearest known limit (negative when beyond it), or null when
 * the reading or both limits are unknown.
 */
export function limitDistance(
  latestC: number | null,
  highLimitC: number | null,
  lowLimitC: number | null = null,
): number | null {
  if (latestC === null) return null;
  const gaps = [
    ...(highLimitC === null ? [] : [highLimitC - latestC]),
    ...(lowLimitC === null ? [] : [latestC - lowLimitC]),
  ];
  return gaps.length === 0 ? null : Math.min(...gaps);
}

export function deviceRisk(i: RiskInput): RiskRank {
  const worst = worstAlarm(i.openCodes);
  if (worst) return alarmRank(worst);
  if (!i.online) return 3;
  const gap = limitDistance(i.latestC, i.highLimitC, i.lowLimitC ?? null);
  if (gap !== null && gap <= NEAR_LIMIT_C) return 4;
  return 5;
}

/** A site with no devices is normal (5). */
export function siteRisk(deviceRisks: readonly RiskRank[]): RiskRank {
  return deviceRisks.length === 0 ? 5 : (Math.min(...deviceRisks) as RiskRank);
}

/** Orders by (risk, name, id) so ties are stable. */
export function byRiskThenName<T extends { risk: number; name: string; id: string }>(
  a: T,
  b: T,
): number {
  return (
    a.risk - b.risk ||
    a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Orders by risk; within the ranks that carry no alarm (3 and up) the device closest to a known
 * limit comes first (unknown distance last), then name and id. Alarm ranks (0 to 2) order by name.
 */
export function byRiskThenDistance<
  T extends { risk: number; name: string; id: string; distanceC: number | null },
>(a: T, b: T): number {
  if (a.risk !== b.risk) return a.risk - b.risk;
  if (a.risk >= 3) {
    const da = a.distanceC ?? Number.POSITIVE_INFINITY;
    const db = b.distanceC ?? Number.POSITIVE_INFINITY;
    if (da !== db) return da < db ? -1 : 1;
  }
  return byRiskThenName(a, b);
}

export interface Window {
  /** Start of the first bucket. */
  fromMs: number;
  /** Start of the last bucket. */
  lastMs: number;
  bucketMs: number;
  buckets: number;
}

/** The bucket grid that ends at the bucket containing `now`, aligned to the epoch. */
export function windowFor(range: SeriesRange, now: Date): Window {
  const { bucketSeconds, buckets } = RANGES[range];
  const bucketMs = bucketSeconds * 1000;
  const lastMs = Math.floor(now.getTime() / bucketMs) * bucketMs;
  return { fromMs: lastMs - (buckets - 1) * bucketMs, lastMs, bucketMs, buckets };
}

const round2 = (centi: number): number => Math.round(centi) / 100;

/** Fills the whole grid, oldest first; buckets without a valid reading are all-null. */
export function fillSeries(w: Window, rows: readonly BucketRow[]): SeriesPoint[] {
  const byTime = new Map(rows.map((r) => [r.epochMs, r]));
  const out: SeriesPoint[] = [];
  for (let i = 0; i < w.buckets; i++) {
    const t = w.fromMs + i * w.bucketMs;
    const r = byTime.get(t);
    out.push({
      t: new Date(t).toISOString(),
      min: r ? round2(r.minC) : null,
      avg: r ? round2(r.avgC) : null,
      max: r ? round2(r.maxC) : null,
    });
  }
  return out;
}
