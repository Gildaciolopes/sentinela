'use client';

import { useTranslations } from 'next-intl';

import { useLiveOpenCount } from '@/components/alarm-stream';
import { cn } from '@/lib/utils';

/** Device and open-alarm counts of a site card; the alarm count follows the live stream. */
export function SiteCounts({
  siteId,
  devices,
  alarms,
}: {
  siteId: string;
  devices: number;
  alarms: number;
}) {
  const t = useTranslations();
  const live = useLiveOpenCount(siteId, alarms);
  return (
    <p
      data-testid={`site-counts-${siteId}`}
      data-alarms={live}
      className="mt-1 flex gap-3 font-mono text-xs text-muted-foreground"
    >
      <span>{t('Devices.count', { count: devices })}</span>
      <span className={cn(live > 0 && 'text-state-alarm')}>
        {t('Alarms.count', { count: live })}
      </span>
    </p>
  );
}
