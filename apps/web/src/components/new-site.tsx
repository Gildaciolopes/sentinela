'use client';

import { useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch, errorKey } from '@/lib/client-api';

/** The "New site" button and its small inline form. Only rendered with `site:create`. */
export function NewSite() {
  const t = useTranslations('Dashboard');
  const te = useTranslations('Errors');
  const router = useRouter();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const timezone = String(data.get('timezone') ?? '').trim();
    setBusy(true);
    setError(null);
    const result = await clientFetch('/sites', {
      method: 'POST',
      body: { name: String(data.get('name') ?? '').trim(), ...(timezone ? { timezone } : {}) },
    });
    setBusy(false);
    if (result.ok) {
      form.reset();
      setOpen(false);
      router.refresh();
      return;
    }
    setError(te(errorKey(result.code)));
    queueMicrotask(() => errorRef.current?.focus());
  }

  if (!open) {
    return (
      <div className="border-t border-border px-5 py-3">
        <Button type="button" data-testid="new-site-button" size="sm" onClick={() => setOpen(true)}>
          {t('newSite')}
        </Button>
      </div>
    );
  }

  return (
    <form
      data-testid="new-site-form"
      onSubmit={onSubmit}
      className="grid w-full gap-3 border-t border-border px-5 py-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
    >
      <FormField
        id="site-name"
        testId="new-site-name"
        name="name"
        label={t('siteName')}
        required
        maxLength={120}
        autoFocus
      />
      <FormField
        id="site-timezone"
        testId="new-site-timezone"
        name="timezone"
        label={t('siteTimezone')}
        hint={t('siteTimezoneHint')}
        placeholder="America/Sao_Paulo"
      />
      <div className="flex gap-2">
        <Button type="submit" data-testid="new-site-submit" size="sm" disabled={busy}>
          {busy ? t('creating') : t('createSite')}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
          {t('cancel')}
        </Button>
      </div>
      <div className="sm:col-span-3">
        <FormError message={error} testId="new-site-error" ref={errorRef} />
      </div>
    </form>
  );
}
