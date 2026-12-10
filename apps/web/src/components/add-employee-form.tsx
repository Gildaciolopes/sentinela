'use client';

import { useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch, errorKey } from '@/lib/client-api';

export function AddEmployeeForm({ siteId }: { siteId: string }) {
  const t = useTranslations('SiteDetail');
  const te = useTranslations('Errors');
  const router = useRouter();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(null);
    const result = await clientFetch('/employees', {
      method: 'POST',
      body: {
        name: String(data.get('name') ?? '').trim(),
        email: String(data.get('email') ?? '').trim(),
        siteIds: [siteId],
      },
    });
    setBusy(false);
    if (result.ok) {
      form.reset();
      router.refresh();
      return;
    }
    setError(te(errorKey(result.code)));
    queueMicrotask(() => errorRef.current?.focus());
  }

  return (
    <form
      data-testid="add-employee-form"
      onSubmit={onSubmit}
      aria-label={t('addEmployee')}
      className="grid gap-3 border-t border-border px-5 py-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
    >
      <FormField
        id="employee-name"
        testId="employee-name"
        name="name"
        label={t('employeeName')}
        required
        maxLength={120}
      />
      <FormField
        id="employee-email"
        testId="employee-email"
        name="email"
        type="email"
        label={t('employeeEmail')}
        required
      />
      <Button type="submit" data-testid="employee-submit" size="sm" disabled={busy}>
        {busy ? t('adding') : t('add')}
      </Button>
      <div className="sm:col-span-3">
        <FormError message={error} testId="employee-error" ref={errorRef} />
      </div>
    </form>
  );
}
