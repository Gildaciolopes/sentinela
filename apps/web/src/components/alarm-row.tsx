'use client';

import { AlarmWithAckSchema, type AlarmWithAck } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';

import { DiagnosisPanel } from '@/components/diagnosis-panel';
import { Button } from '@/components/ui/button';
import { clientFetch } from '@/lib/client-api';
import {
  anomalyChannelKey,
  formatAlarmValue,
  formatDateTime,
  isTemperatureCode,
} from '@/lib/devices';
import { cn } from '@/lib/utils';

/** One alarm of a list: what, where, when, value, acknowledgement (or the control to give it). */
export function AlarmRow({
  alarm: a,
  timeZone,
  canAck,
  onAcked,
  siteName,
}: {
  alarm: AlarmWithAck;
  timeZone: string;
  canAck: boolean;
  onAcked(alarm: AlarmWithAck): void;
  /** Shown beside the device name on pages that list several sites. */
  siteName?: string;
}) {
  const t = useTranslations('Alarms');
  const locale = useLocale();
  const value = formatAlarmValue(a.code, a.peakValue, locale);
  const threshold = formatAlarmValue(a.code, a.threshold, locale);
  const open = a.state === 'OPEN';
  return (
    <li
      data-testid={`alarm-row-${a.id}`}
      data-code={a.code}
      data-state={a.state}
      data-device-id={a.deviceId}
      data-acked={a.ack ? 'true' : 'false'}
      className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 px-5 py-3"
    >
      <div className="min-w-0">
        <p className={cn('text-sm font-medium', open && 'text-state-alarm')}>
          {t(`code.${a.code}`)}
          {isTemperatureCode(a.code) ? (
            <span className="font-normal"> · {t('probe', { n: a.channel + 1 })}</span>
          ) : null}
          {a.code === 'ANOMALY' ? (
            <span className="font-normal">
              {' '}
              · {t(`anomalyChannel.${anomalyChannelKey(a.channel)}`)}
            </span>
          ) : null}
        </p>
        <p className="truncate text-sm">
          {a.deviceName}
          {siteName ? <span className="text-muted-foreground"> · {siteName}</span> : null}
        </p>
        <p className="font-mono text-xs text-muted-foreground">
          {t('openedAt')}: {formatDateTime(a.openedAt, timeZone, locale)}
          {a.closedAt ? (
            <>
              {' · '}
              {t('closedAt')}: {formatDateTime(a.closedAt, timeZone, locale)}
            </>
          ) : null}
        </p>
      </div>
      {value ? (
        <p className="text-right font-mono text-sm tabular-nums">
          <span className={open ? 'text-state-alarm' : undefined}>{value}</span>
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
          {a.ack.note ? <span className="text-muted-foreground"> · {a.ack.note}</span> : null}
        </p>
      ) : canAck && open ? (
        <AckControl alarm={a} onAcked={onAcked} />
      ) : null}
      <div className="col-span-2">
        <DiagnosisPanel alarmId={a.id} openedAt={a.openedAt} />
      </div>
    </li>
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
