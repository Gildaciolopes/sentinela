'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';

import { Panel } from '@/components/panel';
import { buttonVariants } from '@/components/ui/button';
import {
  presetRange,
  rangeError,
  reportUrl,
  type ReportPreset,
  type ReportRangeError,
} from '@/lib/report';
import { cn } from '@/lib/utils';

const PRESETS: ReportPreset[] = ['7d', '30d', 'last-month', 'custom'];
const ERROR_KEY: Record<ReportRangeError, string> = {
  required: 'errorRequired',
  order: 'errorOrder',
  tooLong: 'errorTooLong',
};

/**
 * "Relatório" panel of the site page: pick a period and download the temperature log (PDF). The
 * download is a plain same-origin link, so the session cookie and the proxy do the rest. `today`
 * is the site's current date, computed on the server so the first paint matches.
 */
export function ReportPanel({ siteId, today }: { siteId: string; today: string }) {
  const t = useTranslations('Report');
  const locale = useLocale();
  const [preset, setPreset] = useState<ReportPreset>('7d');
  const [range, setRange] = useState(() => presetRange('7d', today));

  const error = rangeError(range.from, range.to);
  const href = error ? undefined : reportUrl({ siteId, ...range, locale });

  function choose(next: ReportPreset) {
    setPreset(next);
    if (next !== 'custom') setRange(presetRange(next, today));
  }

  function edit(field: 'from' | 'to', value: string) {
    setPreset('custom');
    setRange((r) => ({ ...r, [field]: value }));
  }

  return (
    <Panel title={t('title')} titleId="report-title" testId="report-panel">
      <div className="grid gap-4 px-5 py-4">
        <p className="text-sm text-muted-foreground">{t('hint')}</p>
        <div role="group" aria-label={t('period')} className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              data-testid={`report-preset-${p}`}
              aria-pressed={preset === p}
              onClick={() => choose(p)}
              className={cn(
                buttonVariants({ variant: preset === p ? 'default' : 'outline', size: 'sm' }),
              )}
            >
              {t(`preset.${p}`)}
            </button>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <label className="grid gap-1.5">
            <span className="font-mono text-xs tracking-[0.14em] uppercase">{t('from')}</span>
            <input
              type="date"
              data-testid="report-from"
              value={range.from}
              onChange={(e) => edit('from', e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'report-error-text' : undefined}
              className="h-9 w-full rounded-md border border-input bg-card px-3 font-mono text-sm text-card-foreground outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-state-alarm"
            />
          </label>
          <label className="grid gap-1.5">
            <span className="font-mono text-xs tracking-[0.14em] uppercase">{t('to')}</span>
            <input
              type="date"
              data-testid="report-to"
              value={range.to}
              onChange={(e) => edit('to', e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'report-error-text' : undefined}
              className="h-9 w-full rounded-md border border-input bg-card px-3 font-mono text-sm text-card-foreground outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-state-alarm"
            />
          </label>
          {href ? (
            <a
              href={href}
              download
              data-testid="report-download"
              className={buttonVariants({ variant: 'default' })}
            >
              {t('download')}
            </a>
          ) : (
            <span
              role="link"
              aria-disabled="true"
              data-testid="report-download"
              className={cn(
                buttonVariants({ variant: 'default' }),
                'pointer-events-none opacity-50',
              )}
            >
              {t('download')}
            </span>
          )}
        </div>
        {error ? (
          <p
            id="report-error-text"
            role="alert"
            data-testid="report-error"
            className="rounded-md border border-state-alarm bg-state-alarm-surface px-3 py-2 text-sm text-state-alarm"
          >
            {t(ERROR_KEY[error], { max: 31 })}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
