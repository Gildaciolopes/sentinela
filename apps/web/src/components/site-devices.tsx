import type { Alarm, DeviceSummary } from '@sentinela/schemas';
import { getTranslations } from 'next-intl/server';
import type { ReactNode } from 'react';

import { Panel } from '@/components/panel';
import {
  formatAlarmValue,
  formatDateTime,
  formatTemp,
  isTemperatureCode,
  relativeAgo,
} from '@/lib/devices';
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
                  <p className="truncate text-base font-medium">{d.name}</p>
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

/** `alarms === null` means the list could not be loaded. */
export async function AlarmsPanel({
  alarms,
  timeZone,
  locale,
}: {
  alarms: Alarm[] | null;
  timeZone: string;
  locale: string;
}) {
  const t = await getTranslations('Alarms');
  return (
    <Panel title={t('title')} titleId="alarms-title">
      {alarms === null ? (
        <p role="alert" data-testid="alarm-list" className="px-5 py-5 text-sm text-state-alarm">
          {t('loadError')}
        </p>
      ) : alarms.length === 0 ? (
        <p data-testid="alarm-list" className="px-5 py-5 text-sm text-muted-foreground">
          {t('none')}
        </p>
      ) : (
        <ul data-testid="alarm-list" className="divide-y divide-border">
          {alarms.map((a) => {
            const value = formatAlarmValue(a.code, a.peakValue, locale);
            const threshold = formatAlarmValue(a.code, a.threshold, locale);
            return (
              <li
                key={a.id}
                data-testid={`alarm-row-${a.id}`}
                data-code={a.code}
                className="grid grid-cols-[1fr_auto] items-center gap-x-4 px-5 py-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-state-alarm">
                    {t(`code.${a.code}`)}
                    {isTemperatureCode(a.code) ? (
                      <span className="font-normal"> · {t('probe', { n: a.channel + 1 })}</span>
                    ) : null}
                  </p>
                  <p className="truncate text-sm">{a.deviceName}</p>
                  <p className="font-mono text-xs text-muted-foreground">
                    {t('openedAt')}: {formatDateTime(a.openedAt, timeZone, locale)}
                  </p>
                </div>
                {value ? (
                  <p className="text-right font-mono text-sm tabular-nums">
                    <span className="text-state-alarm">{value}</span>
                    {threshold ? (
                      <span className="block text-xs text-muted-foreground">
                        {t('threshold')}: {threshold}
                      </span>
                    ) : null}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
