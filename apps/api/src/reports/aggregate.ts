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
  /** Which printed figures were outside the limits in force at the time of their reading. */
  outside: { min: boolean; max: boolean; at08: boolean; at16: boolean };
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

/** The limits in force from `fromMs` on (until the next point); the first point starts at -Infinity. */
export interface LimitsPoint {
  fromMs: number;
  /** null = not configured. */
  limits: Limits | null;
}
export type LimitsTimeline = readonly LimitsPoint[];

export const constantTimeline = (limits: Limits | null): LimitsTimeline => [
  { fromMs: -Infinity, limits },
];

/** The limits in force at `t`; null before the first point or when none are configured. */
export function limitsAt(timeline: LimitsTimeline, t: number): Limits | null {
  let found: Limits | null = null;
  for (const p of timeline) {
    if (p.fromMs > t) break;
    found = p.limits;
  }
  return found;
}

/** Whether any limit was ever in force on the timeline (else minutes outside are not computed). */
export const timelineMeasured = (timeline: LimitsTimeline): boolean =>
  timeline.some((p) => hasLimits(p.limits));

export interface AggregateOptions {
  /** The time up to which the data is known (the generation time): the last reading holds no longer. */
  untilMs?: number;
}

/**
 * One row per day for one probe. `samples` may reach a little beyond the period at both ends: the
 * value held across the first and last boundary counts toward the minutes outside.
 *
 * Minutes outside integrate the held value against the limits in force at each moment (`limits`
 * is one fixed pair or a timeline of limit changes): each reading holds until the next one, but at
 * most {@link GAP_MS}. Past that a silence says nothing about the temperature and shows up in the
 * gap list instead. Intervals are split at midnight of the site's time zone and at every change
 * of limits.
 */
export function aggregateProbe(
  samples: readonly Sample[],
  days: readonly ReportDay[],
  limits: Limits | null | LimitsTimeline,
  options: AggregateOptions = {},
): DayRow[] {
  const timeline: LimitsTimeline = Array.isArray(limits)
    ? (limits as LimitsTimeline)
    : constantTimeline(limits as Limits | null);
  const measured = timelineMeasured(timeline);
  const outsideMs = days.map(() => 0);

  if (measured) {
    let d = 0;
    let k = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = samples[i]!;
      const next = samples[i + 1];
      const end = Math.min(next ? next.t : (options.untilMs ?? Infinity), a.t + GAP_MS);
      let t = a.t;
      while (t < end) {
        while (k + 1 < timeline.length && timeline[k + 1]!.fromMs <= t) k++;
        while (d < days.length && days[d]!.endMs <= t) d++;
        if (d >= days.length) break;
        if (t < days[d]!.startMs) {
          t = days[d]!.startMs;
          continue;
        }
        let stop = Math.min(end, days[d]!.endMs);
        if (k + 1 < timeline.length) stop = Math.min(stop, timeline[k + 1]!.fromMs);
        const here = timeline[k]!.fromMs <= t ? timeline[k]!.limits : null;
        if (isOutside(a.c, here)) outsideMs[d]! += stop - t;
        t = stop;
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
        outside: { min: false, max: false, at08: false, at16: false },
      };
    }
    let min = Infinity;
    let max = -Infinity;
    let minOut = false;
    let maxOut = false;
    let sum = 0;
    let anyOutside = false;
    for (const s of inDay) {
      const out = measured && isOutside(s.c, limitsAt(timeline, s.t));
      if (s.c < min) {
        min = s.c;
        minOut = out;
      } else if (s.c === min) minOut ||= out;
      if (s.c > max) {
        max = s.c;
        maxOut = out;
      } else if (s.c === max) maxOut ||= out;
      sum += s.c;
      if (out) anyOutside = true;
    }
    const at08 = nearestWithin(samples, day.at08Ms);
    const at16 = nearestWithin(samples, day.at16Ms);
    const flag = (s: Sample | null) =>
      s !== null && measured && isOutside(s.c, limitsAt(timeline, s.t));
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
      outside: { min: minOut, max: maxOut, at08: flag(at08), at16: flag(at16) },
    };
  });
}

export interface Gap {
  fromMs: number;
  toMs: number;
}

export interface GapWindow {
  /** The period (clipped to the generation time at the end). */
  fromMs: number;
  toMs: number;
  /** When the device started to exist (its claim): nothing before it counts as silence. */
  sinceMs: number;
  /**
   * The span the readings were fetched for (the period plus a margin each side). A silence that
   * reaches past a boundary is measured up to these bounds: with no reading before `fromMs` the
   * last one is at least that old, with none after `toMs` the next one is at least that far.
   */
  knownFromMs?: number;
  knownUntilMs?: number;
}

/**
 * Silences of at least {@link GAP_MS} within the window, clipped to it. Readings just outside the
 * window are part of `timestamps`: a silence that starts before the window or ends after it is
 * measured whole and reported only for its part inside. Without any reading the whole window is
 * one gap.
 */
export function detectGaps(timestamps: readonly number[], w: GapWindow): Gap[] {
  const knownFrom = w.knownFromMs ?? w.fromMs;
  const knownUntil = w.knownUntilMs ?? w.toMs;
  const gaps: Gap[] = [];
  const consider = (prev: number, next: number) => {
    if (next - prev < GAP_MS) return;
    const from = Math.max(prev, w.fromMs, w.sinceMs);
    const to = Math.min(next, w.toMs);
    if (to > from) gaps.push({ fromMs: from, toMs: to });
  };

  // The last reading before the window; without one, a bound on it.
  let prev = Math.max(w.sinceMs, knownFrom);
  for (const t of timestamps) {
    if (t >= w.fromMs) break;
    prev = Math.max(t, w.sinceMs);
  }
  for (const t of timestamps) {
    if (t < w.fromMs) continue;
    if (t >= w.toMs) {
      consider(prev, t);
      return gaps;
    }
    consider(prev, t);
    prev = t;
  }
  consider(prev, Math.max(knownUntil, w.toMs));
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

export function summarizeProbe(rows: readonly DayRow[], measured: boolean): ProbeSummary {
  const withData = rows.filter((r) => r.count > 0);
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
