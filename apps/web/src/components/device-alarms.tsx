'use client';

import type { AlarmWithAck } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { AlarmRow } from '@/components/alarm-row';
import { OwlNotice } from '@/components/owl-notice';
import { Panel } from '@/components/panel';
import { sortAlarms, upsertAlarm } from '@/lib/alarms-view';

/** Open and past alarms of one device, newest first, live from the alarm stream. */
export function DeviceAlarms({
  alarms: initial,
  limited,
  deviceId,
  timeZone,
  canAck,
}: {
  /** `null` when the list could not be loaded. */
  alarms: AlarmWithAck[] | null;
  /** Number of alarms listed when a list hit its limit (older ones are missing), else null. */
  limited: number | null;
  deviceId: string;
  timeZone: string;
  canAck: boolean;
}) {
  const t = useTranslations('Device');
  const [alarms, setAlarms] = useState(initial);
  const [seen, setSeen] = useState(initial);
  if (initial !== seen) {
    setSeen(initial);
    setAlarms(initial);
  }

  useAlarmEvents((event) => {
    if (event.alarm.deviceId !== deviceId) return;
    setAlarms((list) => (list === null ? list : upsertAlarm(list, event.alarm)));
  });
  const replace = (alarm: AlarmWithAck) =>
    setAlarms((list) => (list ? upsertAlarm(list, alarm) : list));

  const sorted = alarms ? sortAlarms(alarms) : null;
  const anyOpen = sorted?.some((a) => a.state === 'OPEN') ?? false;

  return (
    <Panel title={t('history')} titleId="device-alarms-title" testId="device-alarms">
      {sorted === null ? (
        <p role="alert" className="px-5 py-5 text-sm text-state-alarm">
          {t('alarmsError')}
        </p>
      ) : sorted.length === 0 ? (
        <div className="p-3">
          <OwlNotice mood="calm" size={40} title={t('historyNone')} />
        </div>
      ) : (
        <ul data-testid="device-alarm-list" data-open={anyOpen} className="divide-y divide-border">
          {sorted.map((a) => (
            <AlarmRow key={a.id} alarm={a} timeZone={timeZone} canAck={canAck} onAcked={replace} />
          ))}
        </ul>
      )}
      {sorted !== null && sorted.length > 0 && limited !== null ? (
        <p
          data-testid="device-alarms-limited"
          className="border-t border-border px-5 py-3 font-mono text-xs text-muted-foreground"
        >
          {t('historyLimited', { count: limited })}
        </p>
      ) : null}
    </Panel>
  );
}
