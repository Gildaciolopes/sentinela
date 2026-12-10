'use client';

import type { Diagnosis } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { clientFetch } from '@/lib/client-api';
import {
  confidencePercent,
  isGenerating,
  parseDiagnosisView,
  urgencyChipClass,
  type DiagnosisView,
} from '@/lib/diagnosis';
import { cn } from '@/lib/utils';

export function UrgencyChip({
  urgency,
  testId,
}: {
  urgency: Diagnosis['urgency'];
  testId?: string;
}) {
  const t = useTranslations('Ai.urgency');
  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex items-center border px-2 py-0.5 font-mono text-xs tracking-wide uppercase',
        urgencyChipClass(urgency),
      )}
      style={{ borderRadius: 'var(--radius)' }}
    >
      {t(urgency)}
    </span>
  );
}

/** Body of the panel for a loaded view. No owl: this sits beside an alarm (docs/brand.md). */
export function DiagnosisBody({
  alarmId,
  openedAt,
  view,
  now,
}: {
  alarmId: string;
  openedAt: string;
  view: DiagnosisView;
  now: number;
}) {
  const t = useTranslations('Ai.diagnosis');
  const cause = useTranslations('Ai.cause');
  if (view.kind === 'pending') {
    return isGenerating(openedAt, now) ? (
      <p data-testid={`diagnosis-status-${alarmId}`} className="text-sm text-muted-foreground">
        {t('generating')}
      </p>
    ) : null;
  }
  if (view.kind === 'unavailable') {
    return (
      <p data-testid={`diagnosis-status-${alarmId}`} className="text-sm text-muted-foreground">
        {t('unavailable')}
      </p>
    );
  }
  const d = view.diagnosis;
  const pct = confidencePercent(d.confidence);
  return (
    <div
      data-testid={`diagnosis-${alarmId}`}
      data-urgency={d.urgency}
      className="grid gap-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <UrgencyChip urgency={d.urgency} />
        <span className="font-mono text-xs text-muted-foreground">{cause(d.causeCategory)}</span>
      </div>
      <p>{d.likelyCause}</p>
      <div>
        <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">
          {t('action')}
        </p>
        <p data-testid={`diagnosis-action-${alarmId}`}>{d.recommendedAction}</p>
      </div>
      <div className="flex items-center gap-3">
        <span className="font-mono text-xs text-muted-foreground">
          {t('confidence', { percent: pct })}
        </span>
        <div
          role="meter"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-label={t('confidenceLabel')}
          className="h-1.5 w-24 bg-muted"
        >
          <div className="h-full bg-foreground" style={{ width: `${pct}%` }} />
        </div>
      </div>
      {d.evidence.length > 0 ? (
        <div>
          <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">
            {t('evidence')}
          </p>
          <ul className="list-disc pl-5">
            {d.evidence.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">{t('disclaimer')}</p>
    </div>
  );
}

/** Expandable "automatic diagnosis" of one alarm; the detail is fetched when first opened. */
export function DiagnosisPanel({ alarmId, openedAt }: { alarmId: string; openedAt: string }) {
  const t = useTranslations('Ai.diagnosis');
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<DiagnosisView | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(0);

  async function load() {
    setLoading(true);
    const result = await clientFetch(`/alarms/${encodeURIComponent(alarmId)}`);
    setNow(Date.now());
    setView(result.ok ? parseDiagnosisView(result.data) : { kind: 'unavailable' });
    setLoading(false);
  }

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next && (view === null || view.kind === 'pending') && !loading) void load();
  }

  const bodyId = `diagnosis-body-${alarmId}`;
  return (
    <div className="border-t border-border pt-2" data-testid={`diagnosis-section-${alarmId}`}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        data-testid={`diagnosis-toggle-${alarmId}`}
        onClick={toggle}
        className="font-mono text-xs tracking-[0.14em] uppercase underline"
      >
        {t('title')}
      </button>
      {open ? (
        <div id={bodyId} className="mt-3">
          {loading || view === null ? (
            <p className="text-sm text-muted-foreground">{t('loading')}</p>
          ) : (
            <DiagnosisBody alarmId={alarmId} openedAt={openedAt} view={view} now={now} />
          )}
        </div>
      ) : null}
    </div>
  );
}
