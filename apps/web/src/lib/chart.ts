import type { SeriesPoint } from '@sentinela/schemas';

/** Pure geometry for AreaMorph: scales, nice ticks and the line/area path strings. */

/** `v` is the plotted value (average or max); `lo` / `hi` are the bucket min and max. */
export type ChartPoint = { t: number; v: number | null; lo?: number | null; hi?: number | null };
export type Pad = { top: number; right: number; bottom: number; left: number };

export type ChartGeometry = {
  /** Open path per run of consecutive values; a null value breaks the line. Empty when no data. */
  line: string;
  /** Same runs closed down to the baseline, for the fill. Runs of one point have no area. */
  area: string;
  x(t: number): number;
  y(v: number): number;
  yTicks: { v: number; y: number }[];
  xTicks: { t: number; x: number }[];
  /** Min-to-max envelope per run (a closed band between the bucket min and max). Empty without min/max. */
  envelope: string;
  /** Number of points with a value. */
  plotted: number;
  domain: [number, number];
  plot: { left: number; right: number; top: number; bottom: number };
};

/**
 * Series points as chart points: the line plots `avg` (or `max`, for a sparkline where a short
 * excursion must show) and each point carries its bucket min and max for the envelope.
 */
export function toChartPoints(series: SeriesPoint[], plot: 'avg' | 'max' = 'avg'): ChartPoint[] {
  return series.map((p) => ({ t: Date.parse(p.t), v: p[plot], lo: p.min, hi: p.max }));
}

/** Value domain: data (average, min and max) plus any extra values (limits), 10 % padding, never zero-height. */
export function valueDomain(values: number[], extra: number[] = []): [number, number] {
  const all = [...values, ...extra].filter((v) => Number.isFinite(v));
  if (all.length === 0) return [0, 1];
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (max - min < 1) {
    const mid = (max + min) / 2;
    min = mid - 0.5;
    max = mid + 0.5;
  }
  const pad = (max - min) * 0.1;
  return [min - pad, max + pad];
}

/** About `count` ticks on round numbers (1, 2, 5 times a power of ten) inside [min, max]. */
export function niceTicks(min: number, max: number, count = 3): number[] {
  const span = max - min;
  if (!(span > 0) || count < 1) return [];
  const raw = span / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / pow;
  const step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * pow;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) {
    ticks.push(Number(v.toFixed(6)));
  }
  return ticks;
}

const f = (n: number) => Number(n.toFixed(2));

export function buildChart(input: {
  points: ChartPoint[];
  from: number;
  to: number;
  width: number;
  height: number;
  pad: Pad;
  /** Extra values the y domain must include (limits). */
  include?: number[];
  xTickCount?: number;
  yTickCount?: number;
}): ChartGeometry {
  const { points, width, height, pad } = input;
  const from = input.from;
  const to = input.to > input.from ? input.to : input.from + 1;
  const plot = {
    left: pad.left,
    right: Math.max(pad.left + 1, width - pad.right),
    top: pad.top,
    bottom: Math.max(pad.top + 1, height - pad.bottom),
  };
  const values = points.flatMap((p) => (p.v === null ? [] : [p.v]));
  const spread = points.flatMap((p) => [p.lo, p.hi].filter((v): v is number => v != null));
  const domain = valueDomain([...values, ...spread], input.include);
  const x = (t: number) => f(plot.left + ((t - from) / (to - from)) * (plot.right - plot.left));
  const y = (v: number) =>
    f(plot.bottom - ((v - domain[0]) / (domain[1] - domain[0])) * (plot.bottom - plot.top));

  const runs: { x: number; y: number }[][] = [];
  let run: { x: number; y: number }[] = [];
  for (const p of points) {
    if (p.v === null || !Number.isFinite(p.v)) {
      if (run.length > 0) runs.push(run);
      run = [];
    } else {
      run.push({ x: x(p.t), y: y(p.v) });
    }
  }
  if (run.length > 0) runs.push(run);

  const line = runs
    .map((r) =>
      r.length === 1
        ? `M${r[0]!.x} ${r[0]!.y} h0.01`
        : `M${r[0]!.x} ${r[0]!.y}` +
          r
            .slice(1)
            .map((p) => ` L${p.x} ${p.y}`)
            .join(''),
    )
    .join(' ');
  const area = runs
    .filter((r) => r.length > 1)
    .map(
      (r) =>
        `M${r[0]!.x} ${plot.bottom}` +
        r.map((p) => ` L${p.x} ${p.y}`).join('') +
        ` L${r[r.length - 1]!.x} ${plot.bottom} Z`,
    )
    .join(' ');

  // Envelope: runs of buckets that have both min and max; a null breaks it like the line.
  const bands: { x: number; lo: number; hi: number }[][] = [];
  let band: { x: number; lo: number; hi: number }[] = [];
  for (const p of points) {
    if (p.lo == null || p.hi == null || !Number.isFinite(p.lo) || !Number.isFinite(p.hi)) {
      if (band.length > 0) bands.push(band);
      band = [];
    } else {
      band.push({ x: x(p.t), lo: y(p.lo), hi: y(p.hi) });
    }
  }
  if (band.length > 0) bands.push(band);
  const envelope = bands
    .map((b) =>
      b.length === 1
        ? `M${b[0]!.x} ${b[0]!.hi} L${b[0]!.x} ${b[0]!.lo}`
        : `M${b[0]!.x} ${b[0]!.hi}` +
          b
            .slice(1)
            .map((p) => ` L${p.x} ${p.hi}`)
            .join('') +
          [...b]
            .reverse()
            .map((p) => ` L${p.x} ${p.lo}`)
            .join('') +
          ' Z',
    )
    .join(' ');

  const xCount = input.xTickCount ?? 4;
  const xTicks = Array.from({ length: xCount }, (_, i) => {
    const t = from + ((to - from) * i) / Math.max(1, xCount - 1);
    return { t, x: x(t) };
  });
  const yTicks = niceTicks(domain[0], domain[1], input.yTickCount ?? 3).map((v) => ({
    v,
    y: y(v),
  }));

  return { line, area, envelope, x, y, yTicks, xTicks, plotted: values.length, domain, plot };
}

/** min / avg / max / last over the non-null probe values of a series. */
export function seriesStats(
  series: SeriesPoint[],
): { min: number; avg: number; max: number; last: number } | null {
  const avgs = series.flatMap((p) => (p.avg === null ? [] : [p.avg]));
  if (avgs.length === 0) return null;
  const mins = series.flatMap((p) => (p.min === null ? [] : [p.min]));
  const maxs = series.flatMap((p) => (p.max === null ? [] : [p.max]));
  return {
    min: Math.min(...(mins.length > 0 ? mins : avgs)),
    max: Math.max(...(maxs.length > 0 ? maxs : avgs)),
    avg: avgs.reduce((a, b) => a + b, 0) / avgs.length,
    last: avgs[avgs.length - 1]!,
  };
}
