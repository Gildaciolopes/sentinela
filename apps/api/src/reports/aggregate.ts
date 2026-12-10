import type { ReportDay } from './time.js';

/**
 * Pure aggregation of the temperature report: no database, no clock, no I/O. Readings are
 * centi-degrees (as stored), times are UTC epoch milliseconds, days come from `reportDays`.
 */

/** Silence of at least this long between two telemetry frames is a gap (FR-002). */
export const GAP_MS = 15 * 60_000;
/** A reading at 08:00 / 16:00 must be at most this far from the target time. */
export const NEAREST_TOLERANCE_MS = 30 * 60_000;

export interface Sample {
  /** Epoch milliseconds (when the server received the frame). */
  t: number;
  /** Centi-degrees Celsius. */
  c: number;
}

export interface Limits {
  highC: number | null;
  lowC: number | null;
}

export interface DayRow {
  date: string;
  count: number;
  /** °C, null for a day without readings. */
  minC: number | null;
  maxC: number | null;
  avgC: number | null;
  /** The reading nearest to 08:00 / 16:00 local within ±30 min, else null. */
  at08C: number | null;
  at16C: number | null;
  /**
   * Minutes spent outside the limits, rounded up (a 5 s excursion shows as 1 min, so a day is
   * never reported clean when it was not). null when the probe has no limits or the day no data.
   */
  minutesOutside: number | null;
  /** Whether any reading of the day is outside the limits. */
  anyOutside: boolean;
}

const toC = (centi: number): number => centi / 100;
const toCenti = (c: number): number => Math.round(c * 100);

/** Outside means strictly above the high limit or strictly below the low one. */
export function isOutside(centi: number, limits: Limits | null): boolean {
  if (!limits) return false;
  if (limits.highC !== null && centi > toCenti(limits.highC)) return true;
  return limits.lowC !== null && centi < toCenti(limits.lowC);
}

export const hasLimits = (limits: Limits | null): limits is Limits =>
  limits !== null && (limits.highC !== null || limits.lowC !== null);

/** Index of the first sample with `t >= target` (samples sorted by `t`). */
function lowerBound(samples: readonly Sample[], target: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.t < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The sample nearest to `target` within the tolerance; the earlier one wins a tie. */
export function nearestWithin(
  samples: readonly Sample[],
  target: number,
  toleranceMs = NEAREST_TOLERANCE_MS,
): Sample | null {
  const i = lowerBound(samples, target);
  const before = i > 0 ? samples[i - 1]! : null;
  const after = i < samples.length ? samples[i]! : null;
  let best: Sample | null = null;
  for (const s of [before, after]) {
    if (!s) continue;
    const d = Math.abs(s.t - target);
    if (d > toleranceMs) continue;
    if (!best || d < Math.abs(best.t - target)) best = s;
  }
  return best;
}

/**
 * One row per day for one probe. `samples` may reach a little beyond the period at both ends: the
 * value held across the first and last boundary counts toward the minutes outside.
 *
 * Minutes outside integrate the held value: each reading holds until the next one, and an interval
 * counts only when it is shorter than a gap (a longer silence says nothing about the temperature
 * and shows up in the gap list instead). Intervals are split at midnight of the site's time zone.
 */
export function aggregateProbe(
  samples: readonly Sample[],
  days: readonly ReportDay[],
  limits: Limits | null,
): DayRow[] {
  const measured = hasLimits(limits);
  const outsideMs = days.map(() => 0);

  if (measured) {
    let d = 0;
    for (let i = 0; i + 1 < samples.length; i++) {
      const a = samples[i]!;
      const b = samples[i + 1]!;
      if (b.t - a.t >= GAP_MS || !isOutside(a.c, limits)) continue;
      while (d < days.length && days[d]!.endMs <= a.t) d++;
      for (let j = d; j < days.length && days[j]!.startMs < b.t; j++) {
        const from = Math.max(a.t, days[j]!.startMs);
        const to = Math.min(b.t, days[j]!.endMs);
        if (to > from) outsideMs[j]! += to - from;
      }
    }
  }

  return days.map((day, idx) => {
    const lo = lowerBound(samples, day.startMs);
    const hi = lowerBound(samples, day.endMs);
    const inDay = samples.slice(lo, hi);
    if (inDay.length === 0) {
      return {
        date: day.date,
        count: 0,
        minC: null,
        maxC: null,
        avgC: null,
        at08C: null,
        at16C: null,
        minutesOutside: null,
        anyOutside: false,
      };
    }
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let anyOutside = false;
    for (const s of inDay) {
      if (s.c < min) min = s.c;
      if (s.c > max) max = s.c;
      sum += s.c;
      if (measured && isOutside(s.c, limits)) anyOutside = true;
    }
    const at08 = nearestWithin(samples, day.at08Ms);
    const at16 = nearestWithin(samples, day.at16Ms);
    const minutes = measured ? Math.ceil(outsideMs[idx]! / 60_000) : null;
    return {
      date: day.date,
      count: inDay.length,
      minC: toC(min),
      maxC: toC(max),
      avgC: toC(sum / inDay.length),
      at08C: at08 ? toC(at08.c) : null,
      at16C: at16 ? toC(at16.c) : null,
      // A single out-of-limit reading always shows (at least 1 min), even when its interval was a gap.
      minutesOutside: minutes === null ? null : anyOutside ? Math.max(minutes, 1) : minutes,
      anyOutside,
    };
  });
}

export interface Gap {
  fromMs: number;
  toMs: number;
}

/**
 * Silences of at least {@link GAP_MS} within `[fromMs, toMs]`, clipped to it. `sinceMs` is when
 * the device started to exist (its claim): nothing before it counts as silence. Without any
 * reading in the window the whole window is one gap.
 */
export function detectGaps(
  timestamps: readonly number[],
  fromMs: number,
  toMs: number,
  sinceMs: number,
): Gap[] {
  const start = Math.max(fromMs, sinceMs);
  if (toMs - start < GAP_MS) return [];
  const gaps: Gap[] = [];
  let prev = start;
  const consider = (to: number) => {
    if (to - prev >= GAP_MS) gaps.push({ fromMs: prev, toMs: to });
  };
  for (const t of timestamps) {
    if (t <= start) {
      prev = start;
      continue;
    }
    if (t > toMs) break;
    consider(t);
    prev = t;
  }
  consider(toMs);
  return gaps;
}

export interface ProbeSummary {
  daysWithData: number;
  daysWithinLimits: number;
  daysOutside: number;
  daysWithoutData: number;
  /** Sum of the daily minutes shown in the table; null without limits. */
  minutesOutside: number | null;
}

export function summarizeProbe(rows: readonly DayRow[], limits: Limits | null): ProbeSummary {
  const withData = rows.filter((r) => r.count > 0);
  const measured = hasLimits(limits);
  const outside = measured
    ? withData.filter((r) => r.anyOutside || (r.minutesOutside ?? 0) > 0).length
    : 0;
  return {
    daysWithData: withData.length,
    daysWithinLimits: measured ? withData.length - outside : 0,
    daysOutside: outside,
    daysWithoutData: rows.length - withData.length,
    minutesOutside: measured ? withData.reduce((n, r) => n + (r.minutesOutside ?? 0), 0) : null,
  };
}
