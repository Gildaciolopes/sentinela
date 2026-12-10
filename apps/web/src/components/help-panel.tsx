'use client';

import { SupportRequestSchema } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Owl } from '@/components/owl';
import { Panel } from '@/components/panel';
import { Button } from '@/components/ui/button';
import { billingErrorKey, parseHelpJob, type HelpJob } from '@/lib/billing';
import { clientFetch } from '@/lib/client-api';
import { askErrorKey, confidencePercent, POLL_INTERVAL_MS, POLL_TIMEOUT_MS } from '@/lib/diagnosis';

type Phase =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'answered'; job: HelpJob }
  | { kind: 'timeout' }
  | { kind: 'error'; key: 'rateLimit' | 'budget' | 'generic' | 'failed' };

type Support = 'closed' | 'open' | 'sending' | 'sent';

/**
 * Help for the plan and checkout: ask a question (the curious owl waits for the answer, as in the
 * device ask box) and hand off to a person with a support request. Logged-in owners only.
 */
export function HelpPanel() {
  const t = useTranslations('Billing.help');
  const e = useTranslations('Billing.errors');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [text, setText] = useState('');
  const [support, setSupport] = useState<Support>('closed');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [supportError, setSupportError] = useState<string | null>(null);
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
      const result = await clientFetch(`/billing/help/${encodeURIComponent(id)}`);
      if (!alive.current) return;
      const job = result.ok ? parseHelpJob(result.data) : null;
      if (job && job.status !== 'pending') {
        if (job.status === 'answered' && job.answer) setPhase({ kind: 'answered', job });
        else
          setPhase({ kind: 'error', key: job.status === 'budget_exceeded' ? 'budget' : 'failed' });
      } else if (Date.now() - startedAt >= POLL_TIMEOUT_MS) setPhase({ kind: 'timeout' });
      else poll(id, startedAt);
    }, POLL_INTERVAL_MS);
  }

  async function onAsk(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = text.trim();
    if (question.length < 5 || question.length > 500 || phase.kind === 'pending') return;
    setPhase({ kind: 'pending' });
    const result = await clientFetch<{ id?: string }>('/billing/help', {
      method: 'POST',
      body: { question },
    });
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

  async function onSupport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (support === 'sending') return;
    const check = SupportRequestSchema.safeParse({ subject, message });
    if (!check.success) {
      setSupportError(t('support.invalid'));
      return;
    }
    setSupportError(null);
    setSupport('sending');
    const result = await clientFetch('/billing/support', { method: 'POST', body: check.data });
    if (!alive.current) return;
    if (result.ok) {
      setSupport('sent');
      return;
    }
    setSupport('open');
    setSupportError(e(billingErrorKey(result.status, result.code)));
  }

  const pending = phase.kind === 'pending';
  const tooShort = text.trim().length < 5;
  return (
    <Panel title={t('title')} titleId="help-title" testId="help-panel">
      <form
        data-testid="help-form"
        onSubmit={onAsk}
        className="grid gap-3 px-5 py-4"
        aria-busy={pending}
      >
        <label htmlFor="help-input" className="text-sm">
          {t('label')}
        </label>
        <textarea
          id="help-input"
          data-testid="help-input"
          value={text}
          onChange={(ev) => setText(ev.target.value)}
          minLength={5}
          maxLength={500}
          rows={3}
          placeholder={t('placeholder')}
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
        />
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-xs text-muted-foreground">{text.length}/500</span>
          <Button type="submit" size="sm" data-testid="help-submit" disabled={pending || tooShort}>
            {pending ? t('asking') : t('submit')}
          </Button>
        </div>
      </form>
      <div
        data-testid="help-status"
        data-phase={phase.kind}
        aria-live="polite"
        className="px-5 pb-4"
      >
        {pending ? (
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
        {phase.kind === 'answered' && phase.job.answer ? (
          <div data-testid="help-answer" className="grid gap-3 text-sm">
            <p>{phase.job.answer.answer}</p>
            <p className="font-mono text-xs text-muted-foreground">
              {t('confidence', { percent: confidencePercent(phase.job.answer.confidence) })}
            </p>
            <p className="text-xs text-muted-foreground">{t('disclaimer')}</p>
          </div>
        ) : null}
      </div>

      <div className="border-t border-border px-5 py-4">
        {support === 'sent' ? (
          <p
            role="status"
            data-testid="support-success"
            className="border border-border bg-state-ok-surface px-3 py-2 text-sm"
          >
            {t('support.success')}
          </p>
        ) : support === 'closed' ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="help-human"
            onClick={() => setSupport('open')}
          >
            {t('human')}
          </Button>
        ) : (
          <form
            data-testid="support-form"
            noValidate
            onSubmit={onSupport}
            aria-busy={support === 'sending'}
            className="grid gap-3"
          >
            <p className="text-sm text-muted-foreground">{t('support.intro')}</p>
            <FormField
              id="support-subject"
              testId="support-subject"
              label={t('support.subject')}
              value={subject}
              maxLength={160}
              onChange={(ev) => setSubject(ev.target.value)}
            />
            <div className="grid gap-1.5">
              <label
                htmlFor="support-message"
                className="font-mono text-xs tracking-[0.14em] uppercase"
              >
                {t('support.message')}
              </label>
              <textarea
                id="support-message"
                data-testid="support-message"
                value={message}
                maxLength={4000}
                rows={4}
                onChange={(ev) => setMessage(ev.target.value)}
                className="rounded-md border border-input bg-card px-3 py-2 text-sm"
              />
            </div>
            <FormError message={supportError} testId="support-error" />
            <div className="flex gap-2">
              <Button
                type="submit"
                size="sm"
                data-testid="support-submit"
                disabled={support === 'sending'}
              >
                {support === 'sending' ? t('support.sending') : t('support.submit')}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setSupport('closed')}>
                {t('support.cancel')}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Panel>
  );
}
