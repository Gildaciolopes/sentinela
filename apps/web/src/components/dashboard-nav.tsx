'use client';

import { AlarmWithAckListSchema } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { Link, usePathname } from '@/i18n/navigation';
import { clientFetch } from '@/lib/client-api';
import { cn } from '@/lib/utils';

const REFRESH_MS = 60_000;
const DEBOUNCE_MS = 500;

/** Live number of open alarms: server value first, then re-read after stream events. */
function useOpenAlarmCount(initial: number, enabled: boolean): number {
  const [count, setCount] = useState(initial);
  const [seen, setSeen] = useState(initial);
  if (initial !== seen) {
    setSeen(initial);
    setCount(initial);
  }
  const timer = useRef<number | undefined>(undefined);
  const refetch = useCallback(async () => {
    const result = await clientFetch('/alarms?state=open&limit=500');
    const parsed = result.ok ? AlarmWithAckListSchema.safeParse(result.data) : null;
    if (parsed?.success) setCount(parsed.data.alarms.length);
  }, []);
  useAlarmEvents(() => {
    if (!enabled) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void refetch(), DEBOUNCE_MS);
  });
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refetch();
    }, REFRESH_MS);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(timer.current);
    };
  }, [enabled, refetch]);
  return count;
}

/** Main navigation: Units, Alarms (with the live open count), Platform for the platform operator. */
export function DashboardNav({
  showAlarms,
  showBilling = false,
  showPlatform,
  showSites,
  openAlarms,
}: {
  showAlarms: boolean;
  showBilling?: boolean;
  showPlatform: boolean;
  showSites: boolean;
  openAlarms: number;
}) {
  const t = useTranslations('Nav');
  const pathname = usePathname();
  const count = useOpenAlarmCount(openAlarms, showAlarms);

  const link = (active: boolean) =>
    cn(
      'inline-flex items-center gap-2 border-b-2 px-1 py-1 text-sm',
      active
        ? 'border-foreground font-medium'
        : 'border-transparent text-muted-foreground hover:text-foreground',
    );
  const onSites = pathname === '/dashboard' || pathname.startsWith('/dashboard/sites');
  const onAlarms = pathname.startsWith('/dashboard/alarms');
  const onBilling = pathname.startsWith('/dashboard/billing');
  const onPlatform = pathname.startsWith('/dashboard/platform');

  return (
    <nav aria-label={t('label')} data-testid="dashboard-nav" className="flex items-center gap-4">
      {showSites ? (
        <Link
          href="/dashboard"
          data-testid="nav-sites"
          aria-current={onSites ? 'page' : undefined}
          className={link(onSites)}
        >
          {t('sites')}
        </Link>
      ) : null}
      {showAlarms ? (
        <Link
          href="/dashboard/alarms"
          data-testid="nav-alarms"
          aria-current={onAlarms ? 'page' : undefined}
          className={link(onAlarms)}
        >
          {t('alarms')}
          <span
            data-testid="nav-alarms-count"
            data-count={count}
            className={cn(
              'min-w-[1.5rem] rounded-sm border px-1.5 text-center font-mono text-xs tabular-nums',
              count > 0
                ? 'border-state-alarm bg-state-alarm-surface text-state-alarm'
                : 'border-border text-muted-foreground',
            )}
          >
            {count}
          </span>
        </Link>
      ) : null}
      {showBilling ? (
        <Link
          href="/dashboard/billing"
          data-testid="nav-billing"
          aria-current={onBilling ? 'page' : undefined}
          className={link(onBilling)}
        >
          {t('billing')}
        </Link>
      ) : null}
      {showPlatform ? (
        <Link
          href="/dashboard/platform"
          data-testid="nav-platform"
          aria-current={onPlatform ? 'page' : undefined}
          className={link(onPlatform)}
        >
          {t('platform')}
        </Link>
      ) : null}
    </nav>
  );
}
