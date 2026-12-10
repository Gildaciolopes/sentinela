'use client';

import { AckLinkViewSchema, type AckLinkView } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { clientFetch } from '@/lib/client-api';
import {
  anomalyChannelKey,
  formatAlarmValue,
  formatDateTime,
  isTemperatureCode,
} from '@/lib/devices';

/** Public acknowledgement card: shows the alarm, and acknowledges only on an explicit click. */
export function AckCard({ token, initial }: { token: string; initial: AckLinkView }) {
  const t = useTranslations('Ack');
  const ta = useTranslations('Alarms');
  const locale = useLocale();
  const [view, setView] = useState(initial);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(false);
    const result = await clientFetch(`/ack/${encodeURIComponent(token)}`, { method: 'POST' });
    setBusy(false);
    const parsed = result.ok ? AckLinkViewSchema.safeParse(result.data) : null;
    if (parsed?.success) {
      setView(parsed.data);
      setDone(true);
    } else {
      setError(true);
    }
  }

  const value = formatAlarmValue(view.code, view.peakValue, locale);
  const limit = formatAlarmValue(view.code, view.threshold, locale);
  return (
    <div className="grid gap-5 px-5 py-6">
      <p className="text-sm">{t('lead', { name: view.recipientName })}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 font-mono text-xs">
        <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('site')}</dt>
        <dd data-testid="ack-site">{view.siteName}</dd>
        <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('device')}</dt>
        <dd data-testid="ack-device">{view.deviceName}</dd>
        <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('alarm')}</dt>
        <dd data-testid="ack-alarm" className="text-state-alarm">
          {ta(`code.${view.code}`)}
          {isTemperatureCode(view.code) ? ` · ${t('probe', { n: view.channel + 1 })}` : ''}
          {view.code === 'ANOMALY'
            ? ` · ${ta(`anomalyChannel.${anomalyChannelKey(view.channel)}`)}`
            : ''}
        </dd>
        {value ? (
          <>
            <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('value')}</dt>
            <dd>{value}</dd>
          </>
        ) : null}
        {limit ? (
          <>
            <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('limit')}</dt>
            <dd>{limit}</dd>
          </>
        ) : null}
        <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('openedAt')}</dt>
        <dd>{formatDateTime(view.openedAt, view.timezone, locale)}</dd>
        <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('state')}</dt>
        <dd data-testid="ack-state">{t(`state${view.state}`)}</dd>
      </dl>

      {done ? (
        <p
          role="status"
          data-testid="ack-done"
          className="rounded-md border border-state-ok px-3 py-3 text-sm text-state-ok"
        >
          {t('done')}
        </p>
      ) : view.ack ? (
        <p
          data-testid="ack-already"
          className="rounded-md border border-border px-3 py-3 text-sm text-muted-foreground"
        >
          {t('already', {
            name: view.ack.byName,
            when: formatDateTime(view.ack.ackedAt, view.timezone, locale),
          })}
        </p>
      ) : (
        <>
          <Button
            type="button"
            size="lg"
            data-testid="ack-confirm"
            className="h-14 w-full text-base"
            disabled={busy}
            onClick={confirm}
          >
            {busy ? t('confirming') : t('confirm')}
          </Button>
          {error ? (
            <p
              role="alert"
              data-testid="ack-error"
              className="rounded-md border border-state-alarm bg-state-alarm-surface px-3 py-2 text-sm text-state-alarm"
            >
              {t('error')}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
