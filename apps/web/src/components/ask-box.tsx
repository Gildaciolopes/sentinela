'use client';

import type { Question } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import { Owl } from '@/components/owl';
import { Panel } from '@/components/panel';
import { Button } from '@/components/ui/button';
import { clientFetch } from '@/lib/client-api';
import {
  askErrorKey,
  confidencePercent,
  parseQuestion,
  pollDecision,
  POLL_INTERVAL_MS,
} from '@/lib/diagnosis';

type Phase =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'answered'; question: Question }
  | { kind: 'timeout' }
  | { kind: 'error'; key: 'rateLimit' | 'budget' | 'generic' | 'failed' };

/** Ask a free question about one machine. The curious owl is the assistant's face while waiting. */
export function AskBox({ deviceId }: { deviceId: string }) {
  const t = useTranslations('Ai.ask');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [text, setText] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  function poll(id: string, startedAt: number) {
    timer.current = setTimeout(async () => {
      const result = await clientFetch(`/questions/${encodeURIComponent(id)}`);
      if (!alive.current) return;
      const question = result.ok ? parseQuestion(result.data) : null;
      const decision = pollDecision(question, Date.now() - startedAt);
      if (decision === 'done' && question) {
        if (question.status === 'answered' && question.answer) {
          setPhase({ kind: 'answered', question });
        } else {
          setPhase({
            kind: 'error',
            key: question.status === 'budget_exceeded' ? 'budget' : 'failed',
          });
        }
      } else if (decision === 'timeout') setPhase({ kind: 'timeout' });
      else poll(id, startedAt);
    }, POLL_INTERVAL_MS);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = text.trim();
    if (question.length < 5 || question.length > 500 || phase.kind === 'pending') return;
    setPhase({ kind: 'pending' });
    const result = await clientFetch<{ id?: string }>(
      `/devices/${encodeURIComponent(deviceId)}/questions`,
      { method: 'POST', body: { question } },
    );
    if (!alive.current) return;
    const id = result.ok ? result.data?.id : undefined;
    if (!result.ok || !id) {
      setPhase({
        kind: 'error',
        key: result.ok ? 'generic' : askErrorKey(result.status, result.code),
      });
      return;
    }
    poll(id, Date.now());
  }

  const pending = phase.kind === 'pending';
  const tooShort = text.trim().length < 5;
  return (
    <Panel title={t('title')} titleId="ask-title" testId="ask-box">
      <form
        data-testid="ask-form"
        onSubmit={onSubmit}
        className="grid gap-3 px-5 py-4"
        aria-busy={pending}
      >
        <label htmlFor="ask-input" className="text-sm">
          {t('label')}
        </label>
        <textarea
          id="ask-input"
          data-testid="ask-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          minLength={5}
          maxLength={500}
          rows={3}
          placeholder={t('placeholder')}
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
        />
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-xs text-muted-foreground">{text.length}/500</span>
          <Button type="submit" size="sm" data-testid="ask-submit" disabled={pending || tooShort}>
            {pending ? t('asking') : t('submit')}
          </Button>
        </div>
      </form>
      <div
        data-testid="ask-status"
        data-phase={phase.kind}
        aria-live="polite"
        className="px-5 pb-4"
      >
        {phase.kind === 'pending' ? (
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            <span className="shrink-0 text-foreground">
              <Owl mood="curious" size={32} />
            </span>
            {t('analyzing')}
          </div>
        ) : null}
        {phase.kind === 'timeout' ? (
          <p className="text-sm text-muted-foreground">{t('timeout')}</p>
        ) : null}
        {phase.kind === 'error' ? (
          <p role="alert" className="text-sm text-state-alarm">
            {t(`error.${phase.key}`)}
          </p>
        ) : null}
        {phase.kind === 'answered' && phase.question.answer ? (
          <div data-testid="ask-answer" className="grid gap-3 text-sm">
            <p>{phase.question.answer.answer}</p>
            <p className="font-mono text-xs text-muted-foreground">
              {t('confidence', { percent: confidencePercent(phase.question.answer.confidence) })}
            </p>
            {phase.question.answer.usedData.length > 0 ? (
              <div>
                <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">
                  {t('usedData')}
                </p>
                <ul className="mt-1 flex flex-wrap gap-2">
                  {phase.question.answer.usedData.map((d, i) => (
                    <li
                      key={i}
                      className="border border-border bg-muted px-2 py-0.5 font-mono text-xs"
                      style={{ borderRadius: 'var(--radius)' }}
                    >
                      {d}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <p className="text-xs text-muted-foreground">{t('disclaimer')}</p>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
