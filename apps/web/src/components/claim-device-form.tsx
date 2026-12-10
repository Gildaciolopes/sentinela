'use client';

import { useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch } from '@/lib/client-api';
import { claimErrorKey } from '@/lib/devices';

export function ClaimDeviceForm({ siteId }: { siteId: string }) {
  const t = useTranslations('Devices');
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
    const result = await clientFetch('/devices/claim', {
      method: 'POST',
      body: {
        deviceId: String(data.get('deviceId') ?? '').trim(),
        claimCode: String(data.get('claimCode') ?? '').trim(),
        siteId,
        name: String(data.get('name') ?? '').trim(),
      },
    });
    setBusy(false);
    if (result.ok) {
      form.reset();
      router.refresh();
      return;
    }
    setError(t(claimErrorKey(result.status)));
    queueMicrotask(() => errorRef.current?.focus());
  }

  return (
    <form
      data-testid="claim-form"
      onSubmit={onSubmit}
      aria-label={t('claim')}
      className="grid gap-3 border-t border-border px-5 py-4 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end"
    >
      <FormField
        id="claim-device-id"
        testId="claim-device-id"
        name="deviceId"
        label={t('deviceId')}
        required
        maxLength={64}
        autoComplete="off"
        spellCheck={false}
        className="font-mono"
      />
      <FormField
        id="claim-code"
        testId="claim-code"
        name="claimCode"
        label={t('claimCode')}
        required
        minLength={6}
        maxLength={64}
        autoComplete="off"
        spellCheck={false}
        className="font-mono"
      />
      <FormField
        id="claim-name"
        testId="claim-name"
        name="name"
        label={t('deviceName')}
        required
        maxLength={80}
      />
      <Button type="submit" data-testid="claim-submit" size="sm" disabled={busy}>
        {busy ? t('claiming') : t('claimSubmit')}
      </Button>
      <div className="sm:col-span-4">
        <FormError message={error} testId="claim-error" ref={errorRef} />
      </div>
    </form>
  );
}
