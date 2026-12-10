import { describe, expect, it } from 'vitest';
import {
  aggregateProbe,
  constantTimeline,
  detectGaps,
  isOutside,
  limitsAt,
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

  it('a silence counts the held value for 15 minutes only (the rest is reported as a gap)', () => {
    // 12 C at minute 60, then nothing for 3 h: 15 min outside, not 180.
    const s = [minute(60, 1200), minute(240, 700)];
    const row = aggregateProbe(s, days, limits)[0]!;
    expect(row.minutesOutside).toBe(15);
    expect(row.anyOutside).toBe(true);
  });

  it('a shorter interval counts whole; the last reading holds 15 minutes, up to the data end', () => {
    expect(
      aggregateProbe([minute(60, 900), minute(70, 700)], days, limits)[0]!.minutesOutside,
    ).toBe(10);
    expect(aggregateProbe([minute(60, 900)], days, limits)[0]!.minutesOutside).toBe(15);
    expect(
      aggregateProbe([minute(60, 900)], days, limits, { untilMs: minute(60, 0).t + 4 * MIN })[0]!
        .minutesOutside,
    ).toBe(4);
  });

  describe('limits that change during the period', () => {
    // Until minute 100 the high limit is 5 C, from then on 12 C.
    const change = minute(100, 0).t;
    const timeline = [
      { fromMs: -Infinity, limits: { highC: 5, lowC: null } },
      { fromMs: change, limits: { highC: 12, lowC: null } },
    ];

    it('limitsAt picks the limits in force at a time', () => {
      expect(limitsAt(timeline, change - 1)).toEqual({ highC: 5, lowC: null });
      expect(limitsAt(timeline, change)).toEqual({ highC: 12, lowC: null });
      expect(limitsAt(constantTimeline(null), change)).toBeNull();
      expect(
        limitsAt([{ fromMs: change, limits: { highC: 1, lowC: null } }], change - 1),
      ).toBeNull();
    });

    it('counts minutes against the right limit on each side of the change', () => {
      // 8 C from minute 90 to 110: outside the 5 C limit until 100, inside the 12 C one after.
      const s = [minute(90, 800), minute(100, 800), minute(110, 800), minute(115, 400)];
      const [row] = aggregateProbe(s, days, timeline);
      expect(row!.minutesOutside).toBe(10);
      // The reverse: 8 C while the limit is 12 C, then the limit is lowered to 5 C.
      const lowered = [
        { fromMs: -Infinity, limits: { highC: 12, lowC: null } },
        { fromMs: change, limits: { highC: 5, lowC: null } },
      ];
      expect(aggregateProbe(s, days, lowered)[0]!.minutesOutside).toBe(15);
    });

    it('an interval that spans the change is split at it', () => {
      const [row] = aggregateProbe(
        [minute(95, 800), minute(105, 800), minute(115, 400)],
        days,
        timeline,
      );
      expect(row!.minutesOutside).toBe(5); // 95 -> 100 outside; 100 -> 115 inside
    });

    it('marks each figure with the limits in force at its own reading', () => {
      // 8 C at minute 50 is outside (limit 5 C); the same 8 C at 07:50 is inside (limit 12 C).
      const s = [minute(50, 800), minute(120, 300), minute(8 * 60 - 10, 800)];
      const [row] = aggregateProbe(s, days, timeline);
      expect(row!.outside).toEqual({ min: false, max: true, at08: false, at16: false });
      const [after] = aggregateProbe([minute(120, 800)], days, timeline);
      expect(after!.outside.max).toBe(false);
      expect(after!.anyOutside).toBe(false);
    });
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
    expect(summarizeProbe(rows, true)).toEqual({
      daysWithData: 2,
      daysWithinLimits: 1,
      daysOutside: 1,
      daysWithoutData: 1,
      minutesOutside: 5,
    });
    expect(summarizeProbe(rows, false).minutesOutside).toBeNull();
  });
});

describe('silence gaps', () => {
  const from = Date.parse('2026-03-01T03:00:00Z');
  const to = from + 24 * 60 * MIN;
  const t = (m: number) => from + m * MIN;
  const win = (over: Partial<Parameters<typeof detectGaps>[1]> = {}) => ({
    fromMs: from,
    toMs: to,
    sinceMs: 0,
    ...over,
  });

  it('lists silences of at least 15 minutes between readings', () => {
    const gaps = detectGaps([t(0), t(5), t(20), t(40), t(41)], win());
    // 5 -> 20 is exactly 15 min: a gap; 20 -> 40 is 20 min; the end of the period is 1399 min away.
    expect(gaps).toEqual([
      { fromMs: t(5), toMs: t(20) },
      { fromMs: t(20), toMs: t(40) },
      { fromMs: t(41), toMs: to },
    ]);
  });

  it('14 minutes is not a gap', () => {
    expect(detectGaps([t(0), t(14), t(28)], win({ toMs: t(29) }))).toEqual([]);
  });

  it('a device with no reading at all is silent for the whole period (since the claim)', () => {
    expect(detectGaps([], win())).toEqual([{ fromMs: from, toMs: to }]);
    expect(detectGaps([], win({ sinceMs: t(600) }))).toEqual([{ fromMs: t(600), toMs: to }]);
    expect(detectGaps([], win({ sinceMs: to }))).toEqual([]);
  });

  it('is clipped to the period', () => {
    const gaps = detectGaps([t(-30), t(100)], win());
    expect(gaps).toEqual([
      { fromMs: from, toMs: t(100) },
      { fromMs: t(100), toMs: to },
    ]);
  });

  describe('across the boundaries', () => {
    it('start: a silence that began before the period is measured whole, reported from the start', () => {
      // Last reading 10 min before the period, next 10 min after it: 20 min of silence, 10 inside.
      expect(detectGaps([t(-10), t(10)], win({ toMs: t(20) }))).toEqual([
        { fromMs: from, toMs: t(10) },
      ]);
      // 14 min in total across the start is not a gap.
      expect(detectGaps([t(-10), t(4)], win({ toMs: t(10) }))).toEqual([]);
    });

    it('start: no reading in the margin means the last one is older, so the silence counts', () => {
      const known = { knownFromMs: t(-15) };
      expect(detectGaps([t(5)], win({ ...known, toMs: t(10) }))).toEqual([
        { fromMs: from, toMs: t(5) },
      ]);
      // ...but not before the device existed.
      expect(detectGaps([t(5)], win({ ...known, toMs: t(10), sinceMs: t(0) }))).toEqual([]);
    });

    it('end: a silence that ends after the period is reported up to the end', () => {
      // Last reading 5 min before the end, next 12 min after it: 17 min, 5 inside.
      expect(
        detectGaps([t(1430), t(1435), t(1452)], win({ toMs: t(1440), sinceMs: t(1430) })),
      ).toEqual([{ fromMs: t(1435), toMs: t(1440) }]);
      // 10 min in total across the end is not a gap.
      expect(
        detectGaps([t(1430), t(1435), t(1445)], win({ toMs: t(1440), sinceMs: t(1430) })),
      ).toEqual([]);
    });

    it('end: no reading in the margin means the next one is later, so the silence counts', () => {
      const known = { knownUntilMs: t(1440 + 15) };
      const since = { sinceMs: t(1430) };
      expect(detectGaps([t(1436)], win({ ...known, ...since, toMs: t(1440) }))).toEqual([
        { fromMs: t(1436), toMs: t(1440) },
      ]);
      // A period still running (end = now) has no later reading to wait for.
      expect(
        detectGaps([t(1436)], win({ ...since, toMs: t(1440), knownUntilMs: t(1440) })),
      ).toEqual([]);
    });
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
