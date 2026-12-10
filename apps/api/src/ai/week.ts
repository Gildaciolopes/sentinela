import { localMidnightUtc, zonedParts } from '../alerts/schedule.js';

/** Local hours (inclusive) of a Monday in which a site's weekly report may be created: 08:00 plus a grace. */
export const WEEKLY_HOUR_FROM = 8;
export const WEEKLY_HOUR_TO = 11;

export interface WeekWindow {
  /** It is Monday in the site's zone and inside the hours reports are created. */
  eligible: boolean;
  /** Monday of the previous week, `YYYY-MM-DD`. */
  weekStart: string;
  /** This Monday (exclusive end of the reported week). */
  weekEnd: string;
  /** [start, end) as UTC instants. */
  start: Date;
  end: Date;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const ymd = (d: Date): string =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** The previous Mon-Sun week of a zone, and whether `now` is Monday 08:00-11:59 there. */
export function weekWindow(now: Date, timeZone: string): WeekWindow {
  let zone = timeZone;
  let p: ReturnType<typeof zonedParts>;
  try {
    p = zonedParts(now, zone);
  } catch {
    zone = 'UTC';
    p = zonedParts(now, zone);
  }
  const today = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const sinceMonday = (today.getUTCDay() + 6) % 7; // Monday = 0
  const thisMonday = new Date(today.getTime() - sinceMonday * 86_400_000);
  const prevMonday = new Date(thisMonday.getTime() - 7 * 86_400_000);
  return {
    eligible: sinceMonday === 0 && p.h >= WEEKLY_HOUR_FROM && p.h <= WEEKLY_HOUR_TO,
    weekStart: ymd(prevMonday),
    weekEnd: ymd(thisMonday),
    start: localMidnightUtc(
      prevMonday.getUTCFullYear(),
      prevMonday.getUTCMonth() + 1,
      prevMonday.getUTCDate(),
      zone,
    ),
    end: localMidnightUtc(
      thisMonday.getUTCFullYear(),
      thisMonday.getUTCMonth() + 1,
      thisMonday.getUTCDate(),
      zone,
    ),
  };
}

/** [start, end) UTC instants of the week starting on Monday `weekStart` in a zone. */
export function weekRange(weekStart: string, timeZone: string): { start: Date; end: Date } {
  const [y, m, d] = weekStart.split('-').map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d) + 7 * 86_400_000);
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  return {
    start: localMidnightUtc(y, m, d, zone),
    end: localMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), zone),
  };
}
