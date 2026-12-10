'use client';

import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { confirmWaitlist, type ConfirmOutcome } from '@/lib/lead-forms';

type Phase = 'idle' | 'sending' | ConfirmOutcome;

/**
 * The confirmation step of the waitlist's double opt-in. Opening the e-mailed link only shows this
 * button; the POST happens on the click, so a mail scanner that opens the link confirms nothing.
 */
export function WaitlistConfirm({ token }: { token: string | null }) {
  const t = useTranslations('WaitlistConfirm');
  const [phase, setPhase] = useState<Phase>('idle');
  const busy = useRef(false);

  async function onConfirm() {
    if (!token || busy.current) return;
    busy.current = true;
    setPhase('sending');
    const outcome = await confirmWaitlist(token);
    busy.current = false;
    setPhase(outcome);
  }

  if (!token || phase === 'invalid') {
    return (
      <div role="alert" data-testid="waitlist-confirm-invalid" className="border border-border p-6">
        <p className="text-xl font-semibold">{t('invalidTitle')}</p>
        <p className="mt-2 text-sm text-muted-foreground">
          {token ? t('invalidText') : t('missingToken')}
        </p>
      </div>
    );
  }

  if (phase === 'success') {
    return (
      <div
        role="status"
        data-testid="waitlist-confirm-success"
        className="border border-border bg-state-ok-surface p-6 text-foreground"
      >
        <p className="text-xl font-semibold">{t('successTitle')}</p>
        <p className="mt-2 text-sm">{t('successText')}</p>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <div>
        <Button
          type="button"
          size="lg"
          onClick={onConfirm}
          disabled={phase === 'sending'}
          data-testid="waitlist-confirm-button"
        >
          {phase === 'sending' ? t('sending') : t('button')}
        </Button>
      </div>
      {phase === 'error' || phase === 'rateLimited' ? (
        <p role="alert" data-testid="waitlist-confirm-error" className="text-sm text-state-alarm">
          {t('errorText')}
        </p>
      ) : null}
    </div>
  );
}
