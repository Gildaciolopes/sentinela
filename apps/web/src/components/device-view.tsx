'use client';

import {
  DeviceSeriesSchema,
  DeviceSummarySchema,
  type DeviceSeries,
  type DeviceSummary,
  type SeriesRange,
} from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { AreaMorph, type ChartTone } from '@/components/motion/area-morph';
import { StatCounter } from '@/components/motion/stat-counter';
import { Panel } from '@/components/panel';
import { Link } from '@/i18n/navigation';
import { seriesStats } from '@/lib/chart';
import { clientFetch } from '@/lib/client-api';
import { formatTemp, relativeAgo } from '@/lib/devices';
import { cn } from '@/lib/utils';

export const RANGES: SeriesRange[] = ['6h', '24h', '7d'];
const DEVICE_REFRESH_MS = 10_000;
const SERIES_REFRESH_MS = 60_000;
const DEBOUNCE_MS = 500;
const NOW_REFRESH_MS = 30_000;
const CHART_HEIGHT = 240;

type Site = { id: string; name: string; timezone: string } | null;

/** Header, live reading, probes and the temperature chart of one device. */
export function DeviceView({
  initialDevice,
  initialSeries,
  site,
  locale,
  now: serverNow,
}: {
  initialDevice: DeviceSummary;
  initialSeries: DeviceSeries | null;
  site: Site;
  locale: string;
  /** Server clock (epoch ms): the first render uses it, so server and client markup agree. */
  now: number;
}) {
  const t = useTranslations('Device');
  const td = useTranslations('Devices');
  const tr = useTranslations('Risk');
  const [device, setDevice] = useState(initialDevice);
  const [series, setSeries] = useState(initialSeries);
  const [range, setRange] = useState<SeriesRange>(initialSeries?.range ?? '24h');
  const [probe, setProbe] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(initialSeries === null);
  const [now, setNow] = useState(serverNow);
  const rangeRef = useRef(range);
  const request = useRef(0);

  const loadSeries = useCallback(
    async (next: SeriesRange) => {
      const id = ++request.current;
      setLoading(true);
      const result = await clientFetch(`/devices/${initialDevice.id}/series?range=${next}`);
      if (id !== request.current) return; // a newer request owns the chart
      const parsed = result.ok ? DeviceSeriesSchema.safeParse(result.data) : null;
      setLoading(false);
      if (parsed?.success) {
        setSeries(parsed.data);
        setFailed(false);
      } else {
        setFailed(true);
      }
    },
    [initialDevice.id],
  );

  const loadDevice = useCallback(async () => {
    const result = await clientFetch(`/devices/${initialDevice.id}`);
    const parsed = result.ok ? DeviceSummarySchema.safeParse(result.data) : null;
    if (parsed?.success) {
      setDevice(parsed.data);
      setNow(Date.now());
    }
  }, [initialDevice.id]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), NOW_REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const timer = useRef<number | undefined>(undefined);
  useAlarmEvents((event) => {
    if (event.alarm.deviceId !== initialDevice.id) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      void loadDevice();
      void loadSeries(rangeRef.current);
    }, DEBOUNCE_MS);
  });
  useEffect(() => {
    const a = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadDevice();
    }, DEVICE_REFRESH_MS);
    const b = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadSeries(rangeRef.current);
    }, SERIES_REFRESH_MS);
    return () => {
      window.clearInterval(a);
      window.clearInterval(b);
      window.clearTimeout(timer.current);
    };
  }, [loadDevice, loadSeries]);

  function pick(next: SeriesRange) {
    if (next === range) return;
    rangeRef.current = next;
    setRange(next);
    void loadSeries(next);
  }

  const temps = device.lastReading?.tempsC ?? [];
  const temp = temps[0] ?? null;
  const door = device.lastReading?.door ?? null;
  const probeSeries = series?.probes[probe] ?? series?.probes[0] ?? [];
  const stats = seriesStats(probeSeries);
  const alarming = device.openAlarms > 0;
  const tone: ChartTone = alarming ? 'alarm' : device.online ? 'ok' : 'muted';
  const probesWithData = series
    ? series.probes.map((p, i) => ({ p, i })).filter((e) => e.p.length > 0)
    : [];

  const bands = (series?.alarms ?? []).filter(
    (a) => !(a.code === 'TEMP_HIGH' || a.code === 'TEMP_LOW') || a.channel === probe,
  );

  return (
    <div
      data-testid="device-page"
      data-device-id={device.deviceId}
      data-online={device.online ? 'true' : 'false'}
      className="grid gap-6"
    >
      <div>
        <Link
          href={site ? `/dashboard/sites/${site.id}` : '/dashboard'}
          className="font-mono text-xs tracking-[0.14em] uppercase underline"
        >
          {site ? site.name : t('back')}
        </Link>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight" data-testid="device-name">
          {device.name}
        </h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground">
          <span data-testid="device-id">{device.deviceId}</span>
          <span className="flex items-center gap-2" data-testid="device-online">
            <span
              aria-hidden="true"
              className={cn(
                'inline-block size-2 rounded-full',
                device.online ? 'bg-state-ok' : 'bg-muted-foreground/50',
              )}
            />
            {device.online ? td('online') : td('offline')} ·{' '}
            {device.lastSeenAt
              ? td('seen', { ago: relativeAgo(device.lastSeenAt, now, locale) })
              : td('neverSeen')}
          </span>
        </p>
      </div>

      <Panel
        title={t('reading')}
        titleId="reading-title"
        aside={
          <span
            data-testid="device-state"
            className={cn(
              'font-mono text-xs',
              alarming ? 'text-state-alarm' : 'text-muted-foreground',
            )}
          >
            {alarming ? tr('alarm') : device.online ? tr('ok') : tr('offline')}
          </span>
        }
      >
        <div className="grid gap-5 px-5 py-5 sm:grid-cols-[auto_1fr] sm:items-end sm:gap-10">
          <p
            className={cn(
              'font-dot text-6xl leading-none',
              alarming ? 'text-state-alarm' : 'text-foreground',
            )}
          >
            <StatCounter testId="device-reading" value={temp} locale={locale} suffix=" °C" />
          </p>
          <div className="grid gap-2">
            <ul data-testid="probe-list" className="flex flex-wrap gap-x-5 gap-y-1">
              {temps.map((v, i) =>
                v === null && i > 0 ? null : (
                  <li key={i} className="font-mono text-sm">
                    <span className="text-muted-foreground">{t('probe', { n: i + 1 })}: </span>
                    <span data-testid={`probe-${i + 1}`} className="tabular-nums">
                      {v === null ? t('noProbeReading') : formatTemp(v, locale)}
                    </span>
                  </li>
                ),
              )}
            </ul>
            <p className="font-mono text-xs text-muted-foreground">
              {door ? `${td('door')}: ${td(door === 'open' ? 'doorOpen' : 'doorClosed')} · ` : ''}
              {device.lastReading
                ? `${td('power')}: ${td(device.lastReading.power === 'mains' ? 'powerMains' : 'powerBattery')}`
                : t('noReading')}
            </p>
          </div>
        </div>
      </Panel>

      <Panel
        title={t('chart')}
        titleId="chart-title"
        aside={
          <div role="tablist" aria-label={t('rangeLabel')} className="flex gap-1">
            {RANGES.map((r) => (
              <button
                key={r}
                type="button"
                role="tab"
                id={`range-tab-${r}`}
                data-testid={`range-tab-${r}`}
                aria-selected={range === r}
                aria-controls="series-panel"
                tabIndex={range === r ? 0 : -1}
                onClick={() => pick(r)}
                onKeyDown={(e) => {
                  const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                  if (!dir) return;
                  e.preventDefault();
                  const next = RANGES[(RANGES.indexOf(r) + dir + RANGES.length) % RANGES.length]!;
                  pick(next);
                  document.getElementById(`range-tab-${next}`)?.focus();
                }}
                className={cn(
                  'rounded-full border px-3 py-0.5 font-mono text-xs whitespace-nowrap',
                  range === r
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border text-muted-foreground hover:text-foreground',
                )}
              >
                {t(`range.${r}`)}
              </button>
            ))}
          </div>
        }
      >
        <div
          id="series-panel"
          role="tabpanel"
          aria-labelledby={`range-tab-${range}`}
          aria-busy={loading}
          className="px-3 py-4 sm:px-5"
        >
          {probesWithData.length > 1 ? (
            <div className="mb-3 flex flex-wrap gap-1" role="group" aria-label={t('probes')}>
              {probesWithData.map(({ i }) => (
                <button
                  key={i}
                  type="button"
                  data-testid={`probe-tab-${i + 1}`}
                  aria-pressed={probe === i}
                  onClick={() => setProbe(i)}
                  className={cn(
                    'rounded-sm border px-2 py-0.5 font-mono text-xs',
                    probe === i
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t('probe', { n: i + 1 })}
                </button>
              ))}
            </div>
          ) : null}
          {series && stats ? (
            <>
              <AreaMorph
                testId="series-chart"
                range={series.range}
                series={probeSeries}
                from={series.from}
                to={series.to}
                height={CHART_HEIGHT}
                axes
                tone={tone}
                locale={locale}
                timeZone={site?.timezone}
                high={probe === 0 ? series.highLimitC : null}
                low={probe === 0 ? series.lowLimitC : null}
                bands={bands}
                limitLabels={{
                  high: t('limitHigh', { value: formatTemp(series.highLimitC ?? 0, locale) }),
                  low: t('limitLow', { value: formatTemp(series.lowLimitC ?? 0, locale) }),
                }}
                summary={t('chartSummary', {
                  n: probe + 1,
                  range: t(`range.${series.range}`),
                  min: formatTemp(stats.min, locale),
                  avg: formatTemp(stats.avg, locale),
                  max: formatTemp(stats.max, locale),
                  last: formatTemp(stats.last, locale),
                })}
              />
              <dl
                data-testid="series-stats"
                className="mt-3 flex flex-wrap gap-x-6 gap-y-1 font-mono text-xs text-muted-foreground"
              >
                {(
                  [
                    ['min', stats.min],
                    ['avg', stats.avg],
                    ['max', stats.max],
                  ] as const
                ).map(([k, v]) => (
                  <div key={k} className="flex gap-1.5">
                    <dt>{t(`stat.${k}`)}</dt>
                    <dd className="tabular-nums text-foreground">{formatTemp(v, locale)}</dd>
                  </div>
                ))}
              </dl>
            </>
          ) : (
            <div
              data-testid="series-chart"
              data-range={range}
              data-points={0}
              style={{ minHeight: CHART_HEIGHT }}
              className="flex items-center text-sm text-muted-foreground"
            >
              {failed ? (
                <p role="alert" className="text-state-alarm">
                  {t('chartError')}
                </p>
              ) : loading ? (
                <p>{t('chartLoading')}</p>
              ) : (
                <p>{t('chartNone')}</p>
              )}
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
}
