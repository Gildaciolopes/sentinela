/** Pure scheduling rules of the alert pipeline: reminders, digest window and mail budget. */

/**
 * The reminder number due for an unacknowledged alarm: `min(max, floor(elapsed / interval))`, 0
 * when none yet. Reminder k is due once `now - openedAt >= k * interval`. After a long pause only
 * the latest due number is returned (the sweep sends one catch-up reminder, not a burst).
 */
export function dueReminder(openedAt: Date, now: Date, intervalMin: number, max: number): number {
  if (max <= 0) return 0;
  const elapsed = now.getTime() - openedAt.getTime();
  if (elapsed < 0) return 0;
  return Math.min(max, Math.floor(elapsed / (intervalMin * 60_000)));
}

/** Local hours (inclusive) in which a site's digest may be created: 07:00 plus a grace of 4 hours. */
export const DIGEST_HOUR_FROM = 7;
export const DIGEST_HOUR_TO = 10;

export function zonedParts(
  at: Date,
  timeZone: string,
): { y: number; m: number; d: number; h: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') };
}

/** Offset of the zone from UTC at an instant, in ms (local wall clock read as UTC, minus the instant). */
function offsetMs(at: Date, timeZone: string): number {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const g = (type: string): number => Number(p.find((x) => x.type === type)?.value);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The UTC instant at which local midnight of `y-m-d` starts in the zone. */
export function localMidnightUtc(y: number, m: number, d: number, timeZone: string): Date {
  const naive = Date.UTC(y, m - 1, d);
  let guess = naive - offsetMs(new Date(naive), timeZone);
  guess = naive - offsetMs(new Date(guess), timeZone); // settles across a DST change
  return new Date(guess);
}

const pad = (n: number): string => String(n).padStart(2, '0');

export interface DigestWindow {
  /** The zone's local hour is inside the digest hours (07:00 to 10:59). */
  eligible: boolean;
  /** The previous local day, `YYYY-MM-DD`. */
  date: string;
  /** [start, end) of that local day as UTC instants. */
  start: Date;
  end: Date;
}

/** The previous local day of a zone and whether `now` is inside the hours digests are created. */
export function digestWindow(now: Date, timeZone: string): DigestWindow {
  let zone = timeZone;
  let p: ReturnType<typeof zonedParts>;
  try {
    p = zonedParts(now, zone);
  } catch {
    zone = 'UTC'; // an unknown zone name must not stop the sweep
    p = zonedParts(now, zone);
  }
  const today = Date.UTC(p.y, p.m - 1, p.d);
  const prev = new Date(today - 86_400_000);
  const [py, pm, pd] = [prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate()];
  return {
    eligible: p.h >= DIGEST_HOUR_FROM && p.h <= DIGEST_HOUR_TO,
    date: `${py}-${pad(pm)}-${pad(pd)}`,
    start: localMidnightUtc(py, pm, pd, zone),
    end: localMidnightUtc(p.y, p.m, p.d, zone),
  };
}

/** [start, end) of the local day `YYYY-MM-DD` in a zone, as UTC instants. */
export function dayRange(date: string, timeZone: string): { start: Date; end: Date } {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d) + 86_400_000);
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

export type MailKind = 'OPEN' | 'REMINDER' | 'CLOSE' | 'DIGEST' | 'WEEKLY';

/** BullMQ priority: lower numbers run first. OPEN > CLOSE > REMINDER > DIGEST. */
export const MAIL_PRIORITY: Record<MailKind, number> = {
  OPEN: 1,
  CLOSE: 2,
  REMINDER: 3,
  DIGEST: 4,
  /** The weekly AI report is as optional as a digest. */
  WEEKLY: 4,
};

/** Share of the daily cap after which REMINDER and DIGEST are skipped. */
export const SOFT_CAP_RATIO = 0.9;

/**
 * How many e-mails may already have been sent today for this kind to still go out:
 * OPEN and CLOSE until the cap itself; REMINDER, DIGEST and WEEKLY until 90% of it. A message is sent when
 * the count so far is below its limit, so the (cap)th e-mail is the last one of the day.
 */
export function dailyLimitFor(kind: MailKind, cap: number): number {
  return kind === 'REMINDER' || kind === 'DIGEST' || kind === 'WEEKLY'
    ? Math.floor(cap * SOFT_CAP_RATIO)
    : cap;
}

/** UTC day key of the Redis counters, `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}
