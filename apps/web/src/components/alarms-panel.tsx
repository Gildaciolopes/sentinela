'use client';

import type { AlarmWithAck } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { AlarmRow } from '@/components/alarm-row';
import { Panel } from '@/components/panel';
import { mergeAlarmEvent } from '@/lib/alarm-stream';

/** `alarms === null` means the list could not be loaded. Updates live from the alarm stream. */
export function AlarmsPanel({
  alarms: initial,
  siteId,
  timeZone,
  canAck,
}: {
  alarms: AlarmWithAck[] | null;
  siteId: string;
  timeZone: string;
  canAck: boolean;
}) {
  const t = useTranslations('Alarms');
  const [alarms, setAlarms] = useState(initial);
  // The server list is the truth after every refresh: adopt a new prop during render.
  const [seen, setSeen] = useState(initial);
  if (initial !== seen) {
    setSeen(initial);
    setAlarms(initial);
  }

  useAlarmEvents((event) => {
    setAlarms((list) => (list === null ? list : mergeAlarmEvent(list, event, siteId)));
  });

  const replace = (alarm: AlarmWithAck) =>
    setAlarms((list) => (list ? list.map((a) => (a.id === alarm.id ? alarm : a)) : list));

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
          {alarms.map((a) => (
            <AlarmRow key={a.id} alarm={a} timeZone={timeZone} canAck={canAck} onAcked={replace} />
          ))}
        </ul>
      )}
    </Panel>
  );
}
