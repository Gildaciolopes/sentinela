'use client';

import { Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';

import { Panel } from '@/components/panel';
import { buttonVariants } from '@/components/ui/button';
import {
  filenameFromDisposition,
  presetRange,
  rangeError,
  readReportFailure,
  reportUrl,
  type ReportFailure,
  type ReportFailureKind,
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

const FAILURE_KEY: Record<ReportFailureKind, string> = {
  tooLarge: 'errorTooLarge',
  forbidden: 'errorForbidden',
  notFound: 'errorNotFound',
  rateLimited: 'errorRateLimited',
  other: 'errorOther',
};
/** Failures whose API message says something the fallback text does not (the others are generic). */
const SHOW_API_MESSAGE = new Set<ReportFailureKind>(['tooLarge', 'rateLimited']);

/** Saves a blob as a file through a temporary anchor; the object URL is released right after. */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * "Relatório" panel of the site page: pick a period and download the temperature log (PDF). The
 * PDF is fetched through the same-origin proxy (the session cookie does the auth) so a refusal can
 * be shown here instead of replacing the page with a JSON error, then saved from a Blob URL.
 * `today` is the site's current date, computed on the server so the first paint matches.
 */
export function ReportPanel({ siteId, today }: { siteId: string; today: string }) {
  const t = useTranslations('Report');
  const locale = useLocale();
  const [preset, setPreset] = useState<ReportPreset>('7d');
  const [range, setRange] = useState(() => presetRange('7d', today));

  const error = rangeError(range.from, range.to);
  const href = error ? undefined : reportUrl({ siteId, ...range, locale });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ReportFailure | null>(null);

  async function download() {
    if (!href || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const res = await fetch(href, { headers: { accept: 'application/pdf' } });
      if (!res.ok) {
        setFailure(await readReportFailure(res));
        return;
      }
      const name =
        filenameFromDisposition(res.headers.get('content-disposition')) ??
        `sentinela-report-${range.from}-${range.to}.pdf`;
      saveBlob(await res.blob(), name);
    } catch {
      setFailure({ kind: 'other', message: null });
    } finally {
      setBusy(false);
    }
  }

  function choose(next: ReportPreset) {
    setPreset(next);
    setFailure(null);
    if (next !== 'custom') setRange(presetRange(next, today));
  }

  function edit(field: 'from' | 'to', value: string) {
    setPreset('custom');
    setFailure(null);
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
          <button
            type="button"
            data-testid="report-download"
            onClick={() => void download()}
            disabled={!href}
            aria-disabled={href ? undefined : true}
            aria-busy={busy || undefined}
            className={cn(buttonVariants({ variant: 'default' }), busy && 'cursor-progress')}
          >
            {busy ? (
              <>
                <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />
                {t('downloading')}
              </>
            ) : (
              t('download')
            )}
          </button>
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
        {!error && failure ? (
          <p
            role="alert"
            data-testid="report-error"
            data-kind={failure.kind}
            className="rounded-md border border-state-alarm bg-state-alarm-surface px-3 py-2 text-sm text-state-alarm"
          >
            {failure.message && SHOW_API_MESSAGE.has(failure.kind)
              ? failure.message
              : t(FAILURE_KEY[failure.kind])}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
