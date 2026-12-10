import type { SeriesPoint } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';

import { buildChart, niceTicks, seriesStats, toChartPoints, valueDomain } from '@/lib/chart';

const pad = { top: 10, right: 10, bottom: 20, left: 40 };
const base = { from: 0, to: 100, width: 140, height: 130, pad };
const pts = (...v: (number | null)[]) => v.map((value, i) => ({ t: i * 10, v: value }));

describe('envelope and domain with min / max', () => {
  const env = (...p: [number, number | null, number | null, number | null][]) =>
    p.map(([t, v, lo, hi]) => ({ t, v, lo, hi }));

  it('the domain includes a max above the limit and a min below it', () => {
    const g = buildChart({
      ...base,
      points: env([0, 4, 3.5, 12], [10, 4, 3, 4.5]),
      include: [8],
    });
    expect(g.domain[1]).toBeGreaterThan(12);
    expect(g.domain[0]).toBeLessThan(3);
    expect(g.y(12)).toBeGreaterThanOrEqual(g.plot.top);
  });

  it('draws the envelope between min and max; a null breaks it into runs', () => {
    const g = buildChart({
      ...base,
      points: env(
        [0, 4, 3, 5],
        [10, 4, 3, 5],
        [20, null, null, null],
        [30, 5, 4, 6],
        [40, 5, 4, 6],
      ),
    });
    expect(g.envelope.match(/M/g)).toHaveLength(2);
    expect(g.envelope.match(/Z/g)).toHaveLength(2);
    // The gap is not bridged: nothing is drawn at x(20).
    expect(g.envelope).not.toContain(` ${g.x(20)} `);
    // Top edge runs left to right at the max, the way back at the min.
    expect(g.envelope).toMatch(
      new RegExp(
        `^M${g.x(0)} ${g.y(5)} L${g.x(10)} ${g.y(5)} L${g.x(10)} ${g.y(3)} L${g.x(0)} ${g.y(3)} Z`,
      ),
    );
  });

  it('has no envelope without min and max', () => {
    expect(buildChart({ ...base, points: pts(2, 4) }).envelope).toBe('');
  });

  it('toChartPoints plots avg by default and max for a sparkline, keeping min and max', () => {
    const series: SeriesPoint[] = [{ t: '1970-01-01T00:00:00.000Z', min: 3, avg: 4, max: 9 }];
    expect(toChartPoints(series)[0]).toEqual({ t: 0, v: 4, lo: 3, hi: 9 });
    expect(toChartPoints(series, 'max')[0]).toEqual({ t: 0, v: 9, lo: 3, hi: 9 });
  });
});

describe('buildChart', () => {
  it('scales time across the plot and values bottom-up', () => {
    const g = buildChart({ ...base, points: pts(0, 10) });
    expect(g.plot).toEqual({ left: 40, right: 130, top: 10, bottom: 110 });
    expect(g.x(0)).toBe(40);
    expect(g.x(100)).toBe(130);
    // Higher value, smaller y; the domain is padded by 10 %.
    expect(g.y(10)).toBeLessThan(g.y(0));
    expect(g.y(g.domain[1])).toBe(10);
    expect(g.y(g.domain[0])).toBe(110);
  });

  it('draws one run as one subpath and closes the area on the baseline', () => {
    const g = buildChart({ ...base, points: pts(2, 4, 3) });
    expect(g.line.match(/M/g)).toHaveLength(1);
    expect(g.line.match(/L/g)).toHaveLength(2);
    expect(g.area).toMatch(/^M40 110 L40 /);
    expect(g.area).toMatch(/ L58 110 Z$/);
    expect(g.plotted).toBe(3);
  });

  it('breaks the line at a null: two runs, two subpaths', () => {
    const g = buildChart({ ...base, points: pts(2, 4, null, 5, 6) });
    expect(g.line.match(/M/g)).toHaveLength(2);
    expect(g.area.match(/M/g)).toHaveLength(2);
    expect(g.plotted).toBe(4);
    // The gap is not bridged: no segment spans x(20).
    expect(g.line).not.toContain(`L${g.x(20)} `);
  });

  it('keeps a lone point as a dot and gives it no area', () => {
    const g = buildChart({ ...base, points: pts(null, 3, null) });
    expect(g.line).toBe(`M${g.x(10)} ${g.y(3)} h0.01`);
    expect(g.area).toBe('');
  });

  it('returns empty paths without data', () => {
    const g = buildChart({ ...base, points: pts(null, null) });
    expect(g.line).toBe('');
    expect(g.area).toBe('');
    expect(g.plotted).toBe(0);
    expect(buildChart({ ...base, points: [] }).line).toBe('');
  });

  it('includes limits in the value domain', () => {
    const without = buildChart({ ...base, points: pts(2, 4) });
    const withLimit = buildChart({ ...base, points: pts(2, 4), include: [8] });
    expect(withLimit.domain[1]).toBeGreaterThan(8);
    expect(without.domain[1]).toBeLessThan(8);
  });

  it('puts ticks on round values inside the domain', () => {
    const g = buildChart({ ...base, points: pts(2, 8) });
    for (const tick of g.yTicks) {
      expect(tick.v).toBeGreaterThanOrEqual(g.domain[0]);
      expect(tick.v).toBeLessThanOrEqual(g.domain[1]);
    }
    expect(g.xTicks).toHaveLength(4);
    expect(g.xTicks[0]!.x).toBe(40);
    expect(g.xTicks[3]!.x).toBe(130);
  });
});

describe('valueDomain and niceTicks', () => {
  it('never returns a zero-height domain', () => {
    const [lo, hi] = valueDomain([4, 4]);
    expect(hi - lo).toBeGreaterThan(0.9);
    expect(valueDomain([])).toEqual([0, 1]);
  });
  it('uses 1, 2, 5 steps', () => {
    expect(niceTicks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks(-1.2, 9.4, 3)).toEqual([0, 5]);
    expect(niceTicks(3, 3)).toEqual([]);
  });
});

describe('series helpers', () => {
  const series: SeriesPoint[] = [
    { t: '2026-12-10T10:00:00.000Z', min: 1, avg: 2, max: 4 },
    { t: '2026-12-10T10:05:00.000Z', min: null, avg: null, max: null },
    { t: '2026-12-10T10:10:00.000Z', min: 2, avg: 6, max: 9 },
  ];
  it('maps averages to timestamps, keeping nulls', () => {
    const c = toChartPoints(series);
    expect(c.map((p) => p.v)).toEqual([2, null, 6]);
    expect(c[0]!.t).toBe(Date.parse('2026-12-10T10:00:00.000Z'));
  });
  it('summarises min, max, average and last, ignoring empty buckets', () => {
    expect(seriesStats(series)).toEqual({ min: 1, max: 9, avg: 4, last: 6 });
    expect(seriesStats([{ t: series[1]!.t, min: null, avg: null, max: null }])).toBeNull();
  });
});
