import type { DeviceSummary } from '@sentinela/schemas';
import { getTranslations } from 'next-intl/server';
import type { ReactNode } from 'react';

import { Panel } from '@/components/panel';
import { Link } from '@/i18n/navigation';
import { formatTemp, relativeAgo } from '@/lib/devices';
import { cn } from '@/lib/utils';

export async function DevicesPanel({
  devices,
  locale,
  children,
}: {
  devices: DeviceSummary[];
  locale: string;
  children?: ReactNode;
}) {
  const t = await getTranslations('Devices');
  const now = Date.now();
  return (
    <Panel title={t('title')} titleId="devices-title">
      {devices.length === 0 ? (
        <p data-testid="device-list" className="px-5 py-5 text-sm text-muted-foreground">
          {t('none')}
        </p>
      ) : (
        <ul data-testid="device-list" className="divide-y divide-border">
          {devices.map((d) => {
            const temp = d.lastReading?.tempsC[0] ?? null;
            const door = d.lastReading?.door ?? null;
            return (
              <li
                key={d.id}
                data-testid={`device-row-${d.id}`}
                data-device-id={d.deviceId}
                data-online={d.online ? 'true' : 'false'}
                className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 px-5 py-4"
              >
                <div className="min-w-0">
                  <p className="truncate text-base font-medium">
                    <Link
                      href={`/dashboard/devices/${d.id}`}
                      data-testid={`device-link-${d.id}`}
                      className="underline-offset-4 hover:underline"
                    >
                      {d.name}
                    </Link>
                  </p>
                  <p className="font-mono text-xs text-muted-foreground">{d.deviceId}</p>
                  <p className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'inline-block size-2 rounded-full',
                        d.online ? 'bg-state-ok' : 'bg-muted-foreground/50',
                      )}
                    />
                    <span>{d.online ? t('online') : t('offline')}</span>
                    <span>
                      ·{' '}
                      {d.lastSeenAt
                        ? t('seen', { ago: relativeAgo(d.lastSeenAt, now, locale) })
                        : t('neverSeen')}
                    </span>
                  </p>
                </div>
                <div className="text-right">
                  <p
                    data-testid={`device-temp-${d.id}`}
                    className="min-w-[6ch] font-mono text-2xl tabular-nums"
                  >
                    {temp === null ? '—' : formatTemp(temp, locale)}
                  </p>
                  {d.lastReading ? (
                    <p className="font-mono text-xs text-muted-foreground">
                      {door
                        ? `${t('door')}: ${t(door === 'open' ? 'doorOpen' : 'doorClosed')} · `
                        : ''}
                      {t('power')}:{' '}
                      {t(d.lastReading.power === 'mains' ? 'powerMains' : 'powerBattery')}
                    </p>
                  ) : null}
                  <p
                    data-testid={`device-open-alarms-${d.id}`}
                    data-count={d.openAlarms}
                    className={cn(
                      'mt-1 inline-block rounded-md px-2 py-0.5 font-mono text-xs',
                      d.openAlarms > 0
                        ? 'border border-state-alarm bg-state-alarm-surface text-state-alarm'
                        : 'text-muted-foreground',
                    )}
                  >
                    {t('openAlarms', { count: d.openAlarms })}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {children}
    </Panel>
  );
}
