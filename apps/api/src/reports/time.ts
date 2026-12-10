/**
 * Wall-clock helpers for the temperature report: calendar days, 08:00 and 16:00 of a site's time
 * zone as UTC instants, and local time parts. Only `Intl` time-zone data is used (no locale data),
 * so the output does not depend on the ICU locale tables of the Node build.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
}

/** The wall-clock parts of a UTC instant in `timeZone`. */
export function localParts(ms: number, timeZone: string): LocalParts {
  const out: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year!,
    month: out.month!,
    day: out.day!,
    hour: out.hour! % 24,
    minute: out.minute!,
  };
}

/** Local minus UTC, in milliseconds, at the UTC instant `ms` (whole seconds). */
function offsetMs(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(ms / 60_000) * 60_000;
}

/**
 * The UTC instant at which the wall clock of `timeZone` shows the given date and time. A local time
 * skipped by a DST jump resolves to the instant after the jump; one that occurs twice resolves to
 * the first occurrence.
 */
export function zonedInstant(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  let t = naive - offsetMs(naive, timeZone);
  t = naive - offsetMs(t, timeZone);
  // A second refinement settles the cases where the first guess crossed a transition.
  return naive - offsetMs(t, timeZone);
}

export interface ReportDay {
  /** `YYYY-MM-DD` in the site's time zone. */
  date: string;
  year: number;
  month: number;
  day: number;
  /** First instant of the local day (inclusive) and of the next one (exclusive). */
  startMs: number;
  endMs: number;
  /** 08:00 and 16:00 local, as UTC instants. */
  at08Ms: number;
  at16Ms: number;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Every calendar day from `from` to `to` (`YYYY-MM-DD`, both included) in `timeZone`. */
export function reportDays(from: string, to: string, timeZone: string): ReportDay[] {
  const days: ReportDay[] = [];
  const last = Date.parse(`${to}T00:00:00Z`);
  for (let cursor = Date.parse(`${from}T00:00:00Z`); cursor <= last; cursor += 86_400_000) {
    const d = new Date(cursor);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const next = new Date(cursor + 86_400_000);
    days.push({
      date: `${pad(year, 4)}-${pad(month)}-${pad(day)}`,
      year,
      month,
      day,
      startMs: zonedInstant(timeZone, year, month, day),
      endMs: zonedInstant(
        timeZone,
        next.getUTCFullYear(),
        next.getUTCMonth() + 1,
        next.getUTCDate(),
      ),
      at08Ms: zonedInstant(timeZone, year, month, day, 8, 0),
      at16Ms: zonedInstant(timeZone, year, month, day, 16, 0),
    });
  }
  return days;
}

/** True when `timeZone` is an IANA zone this runtime knows. */
export function isKnownTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}
