'use client';

import { OverviewSchema, type Overview, type OverviewDevice } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { AreaMorph, type ChartTone } from '@/components/motion/area-morph';
import { StatCounter } from '@/components/motion/stat-counter';
import { OwlNotice } from '@/components/owl-notice';
import { Link } from '@/i18n/navigation';
import { clientFetch } from '@/lib/client-api';
import { formatTemp, relativeAgo } from '@/lib/devices';
import {
  applyAlarmEvent,
  orderOverview,
  riskPresentation,
  totalDevices,
  totalOpenAlarms,
  type RiskTone,
} from '@/lib/overview';
import { seriesStats } from '@/lib/chart';
import { cn } from '@/lib/utils';

const REFRESH_MS = 15_000;
const DEBOUNCE_MS = 500;
const NOW_REFRESH_MS = 30_000;

const CHIP: Record<RiskTone, string> = {
  alarm: 'border-state-alarm bg-state-alarm-surface text-state-alarm',
  warning: 'border-state-warning bg-state-warning-surface text-state-warning',
  ok: 'border-state-ok bg-state-ok-surface text-state-ok',
  muted: 'border-border bg-muted text-muted-foreground',
};

export function StateChip({
  risk,
  className,
}: {
  risk: OverviewDevice['risk'];
  className?: string;
}) {
  const t = useTranslations('Risk');
  const { kind, tone } = riskPresentation(risk);
  return (
    <span
      data-testid="state-chip"
      data-tone={tone}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 font-mono text-xs',
        CHIP[tone],
        className,
      )}
    >
      <span aria-hidden="true" className="inline-block size-1.5 rounded-full bg-current" />
      {t(kind)}
    </span>
  );
}

/** Live overview: sites and equipment by risk, reordered on alarm events and refreshed every 15 s. */
export function OverviewBoard({
  initial,
  locale,
  now: serverNow,
}: {
  initial: Overview;
  locale: string;
  /** Server clock (epoch ms): the first render uses it, so server and client markup agree. */
  now: number;
}) {
  const t = useTranslations('Overview');
  const [overview, setOverview] = useState(() => orderOverview(initial));
  // The server data is the truth after a router refresh: adopt a new prop during render.
  const [seen, setSeen] = useState(initial);
  if (initial !== seen) {
    setSeen(initial);
    setOverview(orderOverview(initial));
  }

  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), NOW_REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const seenEvents = useRef(new Set<string>());
  const timer = useRef<number | undefined>(undefined);
  const refetch = useCallback(async () => {
    const result = await clientFetch('/overview');
    const parsed = result.ok ? OverviewSchema.safeParse(result.data) : null;
    if (parsed?.success) setOverview(orderOverview(parsed.data));
  }, []);

  useAlarmEvents((event) => {
    setOverview((o) => applyAlarmEvent(o, event, seenEvents.current));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void refetch(), DEBOUNCE_MS);
  });
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refetch();
    }, REFRESH_MS);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(timer.current);
    };
  }, [refetch]);

  const devices = totalDevices(overview);
  const open = totalOpenAlarms(overview);

  return (
    <div data-testid="overview" data-open-alarms={open} className="grid gap-6">
      {devices === 0 ? (
        <OwlNotice
          mood="curious"
          testId="overview-empty"
          title={t('noDevicesTitle')}
          body={t('noDevicesBody')}
        />
      ) : open === 0 ? (
        <OwlNotice
          mood="calm"
          testId="overview-all-clear"
          title={t('allClearTitle')}
          body={t('allClearBody')}
        />
      ) : null}
      {overview.sites.map((site) => (
        <section
          key={site.id}
          aria-labelledby={`overview-site-title-${site.id}`}
          data-testid={`overview-site-${site.id}`}
          data-risk={site.risk}
          data-site-id={site.id}
          className="border border-border bg-card text-card-foreground"
          style={{ borderRadius: 'var(--radius)' }}
        >
          <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
            <h2
              id={`overview-site-title-${site.id}`}
              className="font-mono text-xs tracking-[0.18em] uppercase"
            >
              {site.name}
            </h2>
            <span className="flex items-center gap-3 font-mono text-xs">
              <span className={cn('tabular-nums', site.openAlarms > 0 && 'text-state-alarm')}>
                {t('siteAlarms', { count: site.openAlarms })}
              </span>
              <Link
                href={`/dashboard/sites/${site.id}`}
                aria-label={`${t('openSite')}: ${site.name}`}
                className="underline"
              >
                {t('openSite')}
              </Link>
            </span>
          </header>
          {site.devices.length === 0 ? (
            <p className="px-5 py-5 text-sm text-muted-foreground">{t('noDevicesInSite')}</p>
          ) : (
            <ul className="divide-y divide-border">
              {site.devices.map((d) => (
                <DeviceRow key={d.id} device={d} locale={locale} now={now} />
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

function DeviceRow({
  device: d,
  locale,
  now,
}: {
  device: OverviewDevice;
  locale: string;
  now: number;
}) {
  const t = useTranslations('Overview');
  const td = useTranslations('Devices');
  const ta = useTranslations('Alarms');
  const { tone } = riskPresentation(d.risk);
  const temp = d.lastReading?.tempsC[0] ?? null;
  const door = d.lastReading?.door ?? null;
  const stats = seriesStats(d.spark);
  const chartTone: ChartTone = tone;

  return (
    <li
      data-testid={`overview-device-${d.id}`}
      data-risk={d.risk}
      data-device-id={d.deviceId}
      data-open-alarms={d.openAlarms}
      className="grid gap-x-6 gap-y-3 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto_9rem] sm:items-center"
    >
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2">
          <Link
            href={`/dashboard/devices/${d.id}`}
            data-testid={`overview-device-link-${d.id}`}
            className="truncate text-base font-medium underline-offset-4 hover:underline"
          >
            {d.name}
          </Link>
          <StateChip risk={d.risk} />
        </p>
        <p className="mt-1 font-mono text-xs text-muted-foreground">
          {d.deviceId} ·{' '}
          {d.lastSeenAt
            ? td('seen', { ago: relativeAgo(d.lastSeenAt, now, locale) })
            : td('neverSeen')}
        </p>
        <p className="mt-1 font-mono text-xs text-muted-foreground">
          {door ? `${td('door')}: ${td(door === 'open' ? 'doorOpen' : 'doorClosed')} · ` : ''}
          {d.lastReading
            ? `${td('power')}: ${td(d.lastReading.power === 'mains' ? 'powerMains' : 'powerBattery')}`
            : t('noReading')}
        </p>
        {d.openAlarms > 0 ? (
          <p
            data-testid={`overview-device-alarms-${d.id}`}
            className="mt-1 font-mono text-xs text-state-alarm"
          >
            {d.worstAlarm ? `${ta(`code.${d.worstAlarm}`)} · ` : ''}
            {td('openAlarms', { count: d.openAlarms })}
          </p>
        ) : null}
      </div>
      <p
        className={cn(
          'font-dot text-4xl leading-none sm:text-right',
          tone === 'alarm' ? 'text-state-alarm' : 'text-foreground',
        )}
      >
        <StatCounter
          testId={`overview-reading-${d.id}`}
          value={temp}
          locale={locale}
          suffix=" °C"
        />
      </p>
      <AreaMorph
        series={d.spark}
        height={36}
        tone={chartTone}
        metric="max"
        locale={locale}
        summary={
          stats
            ? t('sparkLabel', {
                min: formatTemp(stats.min, locale),
                max: formatTemp(stats.max, locale),
              })
            : t('sparkNone')
        }
        className="min-w-0"
      />
    </li>
  );
}
