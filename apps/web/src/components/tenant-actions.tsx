'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch, errorKey } from '@/lib/client-api';

/** Suspend / reactivate a tenant (PLATFORM, `tenant:manage`). */
export function TenantActions({ id, status }: { id: string; status: string }) {
  const t = useTranslations('Platform');
  const te = useTranslations('Errors');
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';

  async function change() {
    setBusy(true);
    setError(null);
    const result = await clientFetch(`/platform/tenants/${id}`, {
      method: 'PATCH',
      body: { status: next },
    });
    setBusy(false);
    if (result.ok) router.refresh();
    else setError(te(errorKey(result.code)));
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        type="button"
        size="sm"
        variant={next === 'SUSPENDED' ? 'destructive' : 'outline'}
        data-testid={`tenant-toggle-${id}`}
        disabled={busy}
        onClick={change}
      >
        {next === 'SUSPENDED' ? t('suspend') : t('reactivate')}
      </Button>
      {error ? (
        <p role="alert" className="text-xs text-state-alarm">
          {error}
        </p>
      ) : null}
    </div>
  );
}
