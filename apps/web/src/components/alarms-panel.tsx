'use client';

import { AlarmWithAckSchema, type AlarmWithAck } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { Panel } from '@/components/panel';
import { Button } from '@/components/ui/button';
import { mergeAlarmEvent } from '@/lib/alarm-stream';
import { clientFetch } from '@/lib/client-api';
import { formatAlarmValue, formatDateTime, isTemperatureCode } from '@/lib/devices';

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
  const locale = useLocale();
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
          {alarms.map((a) => {
            const value = formatAlarmValue(a.code, a.peakValue, locale);
            const threshold = formatAlarmValue(a.code, a.threshold, locale);
            return (
              <li
                key={a.id}
                data-testid={`alarm-row-${a.id}`}
                data-code={a.code}
                data-acked={a.ack ? 'true' : 'false'}
                className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 px-5 py-3"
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
                {a.ack ? (
                  <p
                    data-testid={`alarm-ack-info-${a.id}`}
                    className="col-span-2 font-mono text-xs text-state-ok"
                  >
                    {t('ackInfo', {
                      name: a.ack.byName,
                      time: formatTime(a.ack.ackedAt, timeZone, locale),
                      channel: t(`ackChannel.${a.ack.channel}`),
                    })}
                    {a.ack.note ? (
                      <span className="text-muted-foreground"> · {a.ack.note}</span>
                    ) : null}
                  </p>
                ) : canAck ? (
                  <AckControl alarm={a} onAcked={replace} />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function formatTime(iso: string, timeZone: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function AckControl({
  alarm,
  onAcked,
}: {
  alarm: AlarmWithAck;
  onAcked(alarm: AlarmWithAck): void;
}) {
  const t = useTranslations('Alarms');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const note = String(new FormData(event.currentTarget).get('note') ?? '').trim();
    setBusy(true);
    setError(false);
    const result = await clientFetch(`/alarms/${encodeURIComponent(alarm.id)}/ack`, {
      method: 'POST',
      body: note ? { note } : {},
    });
    setBusy(false);
    const parsed = result.ok ? AlarmWithAckSchema.safeParse(result.data) : null;
    if (parsed?.success) onAcked(parsed.data);
    else setError(true);
  }

  if (!open) {
    return (
      <div className="col-span-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid={`alarm-ack-button-${alarm.id}`}
          onClick={() => setOpen(true)}
        >
          {t('ack')}
        </Button>
      </div>
    );
  }
  return (
    <form onSubmit={onSubmit} className="col-span-2 grid gap-2 sm:grid-cols-[1fr_auto_auto]">
      <label className="sr-only" htmlFor={`ack-note-${alarm.id}`}>
        {t('ackNote')}
      </label>
      <input
        id={`ack-note-${alarm.id}`}
        name="note"
        data-testid={`alarm-ack-note-${alarm.id}`}
        maxLength={500}
        placeholder={t('ackNote')}
        autoComplete="off"
        className="h-8 rounded-md border border-border bg-background px-2 text-sm"
      />
      <Button type="submit" size="sm" data-testid={`alarm-ack-confirm-${alarm.id}`} disabled={busy}>
        {busy ? t('acking') : t('ackConfirm')}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
        {t('ackCancel')}
      </Button>
      {error ? (
        <p role="alert" className="text-xs text-state-alarm sm:col-span-3">
          {t('ackError')}
        </p>
      ) : null}
    </form>
  );
}
