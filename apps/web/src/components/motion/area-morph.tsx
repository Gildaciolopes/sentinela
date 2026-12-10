'use client';

import type { SeriesPoint } from '@sentinela/schemas';
import { MorphPath } from '@usefluid/motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { buildChart, toChartPoints, type Pad } from '@/lib/chart';

export type ChartTone = 'ok' | 'warning' | 'alarm' | 'muted';

const TONE: Record<ChartTone, string> = {
  ok: 'var(--state-ok)',
  warning: 'var(--state-warning)',
  alarm: 'var(--state-alarm)',
  muted: 'var(--muted-foreground)',
};

export type AlarmBand = { from: string; to: string | null };

const AXES_PAD: Pad = { top: 10, right: 12, bottom: 24, left: 44 };
const BARE_PAD: Pad = { top: 3, right: 2, bottom: 3, left: 2 };

function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: number | undefined;
    const apply = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    apply();
    const observer = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(apply, 120);
    });
    observer.observe(el);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, []);
  return [ref, width] as const;
}

/**
 * Line chart whose paths flow between data sets (FluidUI Area Morph, MorphPath): the average line
 * over a light min-to-max envelope, so a short excursion stays visible. Nulls break the line. Optional limit lines and alarm bands. The SVG carries a text summary as its
 * accessible name; without axes it is a sparkline. Needs a fixed `height`, so the layout does not
 * shift when data arrives.
 */
export function AreaMorph({
  series,
  from,
  to,
  height,
  axes = false,
  high = null,
  low = null,
  bands = [],
  tone = 'ok',
  metric = 'avg',
  locale,
  timeZone,
  range,
  summary,
  limitLabels,
  testId,
  className,
}: {
  series: SeriesPoint[];
  /** ISO bounds of the x axis; default is the first and last point. */
  from?: string;
  to?: string;
  height: number;
  axes?: boolean;
  high?: number | null;
  low?: number | null;
  bands?: AlarmBand[];
  tone?: ChartTone;
  /** What the line plots: the average (detail chart) or the max (sparkline). */
  metric?: 'avg' | 'max';
  locale: string;
  timeZone?: string;
  range?: string;
  /** Accessible description of what the chart shows. */
  summary: string;
  limitLabels?: { high: string; low: string };
  testId?: string;
  className?: string;
}) {
  const [ref, width] = useWidth(axes ? 640 : 120);
  const points = useMemo(() => toChartPoints(series, metric), [series, metric]);
  const first = points[0]?.t ?? 0;
  const last = points[points.length - 1]?.t ?? first + 1;
  const t0 = from ? Date.parse(from) : first;
  const t1 = to ? Date.parse(to) : last;
  const geo = useMemo(
    () =>
      buildChart({
        points,
        from: t0,
        to: t1,
        width,
        height,
        pad: axes ? AXES_PAD : BARE_PAD,
        include: axes ? [high, low].filter((v): v is number => v !== null) : [],
        xTickCount: width < 420 ? 3 : 5,
      }),
    [points, t0, t1, width, height, axes, high, low],
  );

  const stroke = TONE[tone];
  const timeFormat = useMemo(() => {
    const opts: Intl.DateTimeFormatOptions =
      range === '7d'
        ? { day: '2-digit', month: '2-digit' }
        : { hour: '2-digit', minute: '2-digit', hour12: false };
    try {
      return new Intl.DateTimeFormat(locale, { ...opts, timeZone });
    } catch {
      return new Intl.DateTimeFormat(locale, opts);
    }
  }, [locale, timeZone, range]);
  const numberFormat = useMemo(
    () => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }),
    [locale],
  );

  const { plot } = geo;
  const bandRects = bands.flatMap((b) => {
    const a = Math.max(Date.parse(b.from), t0);
    const z = Math.min(b.to ? Date.parse(b.to) : t1, t1);
    if (!(z >= a)) return [];
    const x1 = geo.x(a);
    const x2 = geo.x(z);
    return [{ x: x1, w: Math.max(2, x2 - x1) }];
  });

  return (
    <div
      ref={ref}
      data-testid={testId}
      data-range={range}
      data-points={geo.plotted}
      className={['relative w-full min-w-0', className].filter(Boolean).join(' ')}
      style={{ height }}
    >
      <svg
        role="img"
        aria-label={summary}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="absolute top-0 left-0 overflow-visible"
      >
        {bandRects.map((b, i) => (
          <rect
            key={i}
            data-band=""
            x={b.x}
            y={plot.top}
            width={b.w}
            height={plot.bottom - plot.top}
            fill="var(--state-alarm)"
            fillOpacity={0.16}
          />
        ))}
        {axes
          ? geo.yTicks.map((tick) => (
              <g key={tick.v}>
                <line
                  x1={plot.left}
                  x2={plot.right}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="var(--border)"
                  strokeWidth={1}
                />
                <text
                  x={plot.left - 6}
                  y={tick.y}
                  textAnchor="end"
                  dominantBaseline="middle"
                  className="fill-muted-foreground font-mono"
                  fontSize={11}
                >
                  {numberFormat.format(tick.v)}
                </text>
              </g>
            ))
          : null}
        {axes
          ? geo.xTicks.map((tick, i) => (
              <text
                key={tick.t}
                x={tick.x}
                y={height - 6}
                textAnchor={i === 0 ? 'start' : i === geo.xTicks.length - 1 ? 'end' : 'middle'}
                className="fill-muted-foreground font-mono"
                fontSize={11}
              >
                {timeFormat.format(new Date(tick.t))}
              </text>
            ))
          : null}
        {axes
          ? (
              [
                { v: high, label: limitLabels?.high, key: 'high' },
                { v: low, label: limitLabels?.low, key: 'low' },
              ] as const
            ).flatMap((l) =>
              l.v === null ? (
                []
              ) : (
                <g key={l.key} data-limit={l.key}>
                  <line
                    x1={plot.left}
                    x2={plot.right}
                    y1={geo.y(l.v)}
                    y2={geo.y(l.v)}
                    stroke="var(--state-alarm)"
                    strokeWidth={1.5}
                    strokeDasharray="5 4"
                  />
                  {l.label ? (
                    <text
                      x={plot.right}
                      y={geo.y(l.v) - 4}
                      textAnchor="end"
                      className="fill-state-alarm font-mono"
                      fontSize={11}
                    >
                      {l.label}
                    </text>
                  ) : null}
                </g>
              ),
            )
          : null}
        {axes && geo.envelope ? (
          <path
            data-envelope=""
            d={geo.envelope}
            fill={stroke}
            fillOpacity={0.12}
            stroke={stroke}
            strokeOpacity={0.35}
            strokeWidth={1}
            strokeLinejoin="round"
          />
        ) : null}
        {geo.area && !axes ? (
          <MorphPath
            key={`area-${width}`}
            d={geo.area}
            fill={stroke}
            fillOpacity={0.14}
            stroke="none"
          />
        ) : null}
        {geo.line ? (
          <MorphPath
            key={`line-${width}`}
            d={geo.line}
            fill="none"
            stroke={stroke}
            strokeWidth={axes ? 2 : 1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
    </div>
  );
}
