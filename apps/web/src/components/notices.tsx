import { getTranslations } from 'next-intl/server';

import { buttonVariants } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { cn } from '@/lib/utils';

/** Rendered (status 200) instead of data when the API answers 403 FORBIDDEN. */
export async function ForbiddenPanel({
  kind = 'generic',
}: {
  kind?: 'site' | 'device' | 'generic';
}) {
  const t = await getTranslations('Forbidden');
  return (
    <section
      data-testid="forbidden-page"
      role="alert"
      className="border border-state-alarm bg-state-alarm-surface px-5 py-6 text-card-foreground"
      style={{ borderRadius: 'var(--radius)' }}
    >
      <p className="font-mono text-xs tracking-[0.18em] text-state-alarm uppercase">403</p>
      <h1 className="mt-2 text-2xl font-semibold">{t('title')}</h1>
      <p className="mt-2 text-sm">{t(kind)}</p>
      <Link href="/dashboard" className={cn(buttonVariants({ variant: 'outline' }), 'mt-5')}>
        {t('back')}
      </Link>
    </section>
  );
}

/** Rendered instead of data when the tenant is suspended or canceled. */
export async function TenantInactiveNotice() {
  const t = await getTranslations('Inactive');
  return (
    <section
      data-testid="tenant-inactive"
      role="alert"
      className="border border-state-warning bg-state-warning-surface px-5 py-6 text-card-foreground"
      style={{ borderRadius: 'var(--radius)' }}
    >
      <p className="font-mono text-xs tracking-[0.18em] text-state-warning uppercase">
        {t('title')}
      </p>
      <p className="mt-2 text-sm">{t('body')}</p>
    </section>
  );
}

export async function LoadError() {
  const t = await getTranslations('Dashboard');
  return (
    <p role="alert" className="text-sm text-state-alarm">
      {t('loadError')}
    </p>
  );
}
