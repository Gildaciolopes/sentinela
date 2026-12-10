import { describe, expect, it } from 'vitest';
import {
  GAP_MS,
  aggregateProbe,
  detectGaps,
  isOutside,
  nearestWithin,
  summarizeProbe,
  type Sample,
} from '../src/reports/aggregate.js';
import { fmtDuration, fmtNumber, slugify } from '../src/reports/format.js';
import { REPORT_STRINGS } from '../src/reports/strings.js';
import { localParts, reportDays, zonedInstant } from '../src/reports/time.js';

const MIN = 60_000;
const SP = 'America/Sao_Paulo'; // UTC-3 all of 2026 (no DST since 2019)
const NY = 'America/New_York'; // DST: 2026-03-08 and 2026-11-01

const day1 = reportDays('2026-03-01', '2026-03-01', SP)[0]!;
/** A sample `min` minutes after local midnight of `day`, in centi-degrees. */
const at = (day: { startMs: number }, min: number, c: number): Sample => ({
  t: day.startMs + min * MIN,
  c,
});

describe('days and local times', () => {
  it('a Sao Paulo day starts at 03:00 UTC and lasts 24 h; 08:00 and 16:00 are 11:00 and 19:00 UTC', () => {
    expect(day1.startMs).toBe(Date.parse('2026-03-01T03:00:00Z'));
    expect(day1.endMs - day1.startMs).toBe(24 * 60 * MIN);
    expect(day1.at08Ms).toBe(Date.parse('2026-03-01T11:00:00Z'));
    expect(day1.at16Ms).toBe(Date.parse('2026-03-01T19:00:00Z'));
  });

  it('DST: the spring-forward day is 23 h and 08:00 follows the new offset', () => {
    const [before, change, after] = reportDays('2026-03-07', '2026-03-09', NY);
    expect(before!.at08Ms).toBe(Date.parse('2026-03-07T13:00:00Z')); // EST, UTC-5
    expect(change!.endMs - change!.startMs).toBe(23 * 60 * MIN);
    expect(change!.startMs).toBe(Date.parse('2026-03-08T05:00:00Z'));
    expect(change!.at08Ms).toBe(Date.parse('2026-03-08T12:00:00Z')); // EDT, UTC-4
    expect(after!.startMs).toBe(change!.endMs);
  });

  it('DST: the fall-back day is 25 h', () => {
    const [change] = reportDays('2026-11-01', '2026-11-01', NY);
    expect(change!.endMs - change!.startMs).toBe(25 * 60 * MIN);
    expect(change!.at08Ms).toBe(Date.parse('2026-11-01T13:00:00Z')); // EST again
  });

  it('local parts and zonedInstant round-trip, also at the DST change', () => {
    for (const iso of ['2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', '2026-11-01T05:59:00Z']) {
      const ms = Date.parse(iso);
      const p = localParts(ms, NY);
      expect(zonedInstant(NY, p.year, p.month, p.day, p.hour, p.minute)).toBe(ms);
    }
  });

  it('a minute outside the period is not in any day', () => {
    const days = reportDays('2026-03-01', '2026-03-03', SP);
    expect(days.map((d) => d.date)).toEqual(['2026-03-01', '2026-03-02', '2026-03-03']);
    expect(days[1]!.startMs).toBe(days[0]!.endMs);
  });
});

describe('daily min / max / average', () => {
  it('computes the day figures in degrees from centi-degrees; a day without readings is empty', () => {
    const days = reportDays('2026-03-01', '2026-03-02', SP);
    const rows = aggregateProbe(
      [at(day1, 60, 300), at(day1, 120, 500), at(day1, 180, 400)],
      days,
      null,
    );
    expect(rows[0]).toMatchObject({ count: 3, minC: 3, maxC: 5, avgC: 4, minutesOutside: null });
    expect(rows[1]).toMatchObject({ count: 0, minC: null, maxC: null, avgC: null });
  });

  it('readings belong to the local day, not the UTC day', () => {
    // 01:30 UTC on 2 March is 22:30 on 1 March in Sao Paulo.
    const days = reportDays('2026-03-01', '2026-03-02', SP);
    const rows = aggregateProbe([{ t: Date.parse('2026-03-02T01:30:00Z'), c: 450 }], days, null);
    expect(rows.map((r) => r.count)).toEqual([1, 0]);
  });
});

describe('readings nearest to 08:00 and 16:00', () => {
  const target = day1.at08Ms;

  it('picks the nearest reading within 30 minutes, either side', () => {
    const s: Sample[] = [
      { t: target - 20 * MIN, c: 100 },
      { t: target + 10 * MIN, c: 200 },
    ];
    expect(nearestWithin(s, target)?.c).toBe(200);
  });

  it('exactly 30 minutes still counts; 31 minutes does not', () => {
    expect(nearestWithin([{ t: target - 30 * MIN, c: 1 }], target)?.c).toBe(1);
    expect(nearestWithin([{ t: target + 30 * MIN, c: 1 }], target)?.c).toBe(1);
    expect(nearestWithin([{ t: target + 31 * MIN, c: 1 }], target)).toBeNull();
    expect(nearestWithin([], target)).toBeNull();
  });

  it('a tie goes to the earlier reading', () => {
    const s: Sample[] = [
      { t: target - 5 * MIN, c: 111 },
      { t: target + 5 * MIN, c: 222 },
    ];
    expect(nearestWithin(s, target)?.c).toBe(111);
  });

  it('the row shows them, or nothing when the device was silent around that time', () => {
    const [row] = aggregateProbe(
      [at(day1, 8 * 60 - 12, 310), at(day1, 16 * 60 + 45, 420)],
      [day1],
      null,
    );
    expect(row).toMatchObject({ at08C: 3.1, at16C: null });
  });
});

describe('minutes outside the limits', () => {
  const limits = { highC: 8, lowC: 0 };
  const days = reportDays('2026-03-01', '2026-03-02', SP);
  const minute = (m: number, c: number) => at(days[0]!, m, c);

  it('integrates the held value between consecutive readings', () => {
    // Above 8 from minute 100 to 110: two 5 min intervals, then back inside.
    const s = [
      minute(95, 700),
      minute(100, 900),
      minute(105, 950),
      minute(110, 700),
      minute(115, 700),
    ];
    expect(aggregateProbe(s, days, limits)[0]!.minutesOutside).toBe(10);
  });

  it('strictly above the high limit and strictly below the low one', () => {
    expect(isOutside(800, limits)).toBe(false);
    expect(isOutside(801, limits)).toBe(true);
    expect(isOutside(0, limits)).toBe(false);
    expect(isOutside(-1, limits)).toBe(true);
    expect(isOutside(900, { highC: null, lowC: null })).toBe(false);
    expect(isOutside(-500, { highC: 8, lowC: null })).toBe(false);
  });

  it('an interval of a gap or more counts nothing (the silence is reported as a gap)', () => {
    const s = [minute(60, 900), minute(60 + GAP_MS / MIN, 900), minute(120, 700)];
    // 15 min interval (>= gap): not counted; the next 45 min one is a gap too.
    const row = aggregateProbe(s, days, limits)[0]!;
    expect(row.minutesOutside).toBe(1); // the reading itself is outside: shows at least 1 min
    expect(row.anyOutside).toBe(true);
  });

  it('splits an excursion at local midnight', () => {
    const s = [at(days[0]!, 24 * 60 - 3, 900), at(days[1]!, 2, 900), at(days[1]!, 4, 700)];
    // 23:57 -> 00:02 is 5 min (3 on day 1, 2 on day 2); 00:02 -> 00:04 adds 2 more on day 2.
    const rows = aggregateProbe(s, days, limits);
    expect(rows[0]!.minutesOutside).toBe(3);
    expect(rows[1]!.minutesOutside).toBe(4);
  });

  it('counts the value held from before the first day (margin samples)', () => {
    const s = [{ t: days[0]!.startMs - 5 * MIN, c: 900 }, at(days[0]!, 5, 700)];
    expect(aggregateProbe(s, days, limits)[0]!.minutesOutside).toBe(5);
  });

  it('is null without limits, and a clean day is 0', () => {
    const s = [minute(10, 500), minute(15, 500)];
    expect(aggregateProbe(s, days, null)[0]!.minutesOutside).toBeNull();
    expect(aggregateProbe(s, days, { highC: null, lowC: null })[0]!.minutesOutside).toBeNull();
    expect(aggregateProbe(s, days, limits)[0]!.minutesOutside).toBe(0);
  });

  it('rounds up: a short excursion never shows as a clean day', () => {
    const s = [minute(10, 900), { t: minute(10, 0).t + 5_000, c: 700 }];
    expect(aggregateProbe(s, days, limits)[0]!.minutesOutside).toBe(1);
  });

  it('works across the 23 h DST day', () => {
    const ny = reportDays('2026-03-08', '2026-03-08', NY);
    const start = ny[0]!.startMs;
    const rows = aggregateProbe(
      [
        { t: start + 600 * MIN, c: 900 },
        { t: start + 610 * MIN, c: 700 },
      ],
      ny,
      limits,
    );
    expect(rows[0]!.minutesOutside).toBe(10);
  });
});

describe('summary', () => {
  it('counts days within limits, outside, and without data; totals the shown minutes', () => {
    const limits = { highC: 8, lowC: null };
    const days = reportDays('2026-03-01', '2026-03-03', SP);
    const rows = aggregateProbe(
      [at(days[0]!, 60, 400), at(days[1]!, 60, 900), at(days[1]!, 65, 400)],
      days,
      limits,
    );
    expect(summarizeProbe(rows, limits)).toEqual({
      daysWithData: 2,
      daysWithinLimits: 1,
      daysOutside: 1,
      daysWithoutData: 1,
      minutesOutside: 5,
    });
    expect(summarizeProbe(rows, null).minutesOutside).toBeNull();
  });
});

describe('silence gaps', () => {
  const from = Date.parse('2026-03-01T03:00:00Z');
  const to = from + 24 * 60 * MIN;
  const t = (m: number) => from + m * MIN;

  it('lists silences of at least 15 minutes between readings', () => {
    const gaps = detectGaps([t(0), t(5), t(20), t(40), t(41)], from, to, 0);
    // 5 -> 20 is exactly 15 min: a gap; 20 -> 40 is 20 min; the end of the period is 1399 min away.
    expect(gaps).toEqual([
      { fromMs: t(5), toMs: t(20) },
      { fromMs: t(20), toMs: t(40) },
      { fromMs: t(41), toMs: to },
    ]);
  });

  it('14 minutes is not a gap', () => {
    expect(detectGaps([t(0), t(14), t(28)], from, t(29), 0)).toEqual([]);
  });

  it('a device with no reading at all is silent for the whole period (since the claim)', () => {
    expect(detectGaps([], from, to, 0)).toEqual([{ fromMs: from, toMs: to }]);
    expect(detectGaps([], from, to, t(600))).toEqual([{ fromMs: t(600), toMs: to }]);
    expect(detectGaps([], from, to, to)).toEqual([]);
  });

  it('is clipped to the period; readings outside it do not matter', () => {
    const gaps = detectGaps([t(-30), t(100)], from, to, 0);
    expect(gaps).toEqual([
      { fromMs: from, toMs: t(100) },
      { fromMs: t(100), toMs: to },
    ]);
  });
});

describe('formats', () => {
  it('numbers use the locale decimal separator and never print -0', () => {
    expect(fmtNumber('pt-BR', 8)).toBe('8,0');
    expect(fmtNumber('en', 8)).toBe('8.0');
    expect(fmtNumber('pt-BR', -17.74)).toBe('-17,7');
    expect(fmtNumber('en', -0.04)).toBe('0.0');
    expect(fmtNumber('en', null)).toBe('—');
  });

  it('durations and slugs', () => {
    const s = REPORT_STRINGS.en;
    expect(fmtDuration(s, 45 * MIN)).toBe('45 min');
    expect(fmtDuration(s, 120 * MIN)).toBe('2 h');
    expect(fmtDuration(s, 135 * MIN)).toBe('2 h 15 min');
    expect(slugify('Padaria Fábrica nº 2')).toBe('padaria-fabrica-n-2');
    expect(slugify('***')).toBe('site');
  });
});
