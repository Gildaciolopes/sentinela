'use client';

import { LogOut } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch } from '@/lib/client-api';

export function UserMenu({
  name,
  role,
  tenantName,
}: {
  name: string;
  role: string;
  tenantName: string | null;
}) {
  const t = useTranslations('Auth');
  const tr = useTranslations('Roles');
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function logout() {
    setBusy(true);
    await clientFetch('/auth/sign-out', { method: 'POST', body: {} });
    router.replace('/login');
    router.refresh();
  }

  return (
    <div data-testid="user-menu" className="flex items-center gap-3">
      <div className="hidden text-right sm:block">
        {tenantName ? (
          <p data-testid="tenant-name" className="font-mono text-xs tracking-[0.12em] uppercase">
            {tenantName}
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          <span data-testid="user-name">{name}</span> · {tr(role)}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="logout"
        onClick={logout}
        disabled={busy}
      >
        <LogOut aria-hidden />
        {busy ? t('loggingOut') : t('logout')}
      </Button>
    </div>
  );
}
