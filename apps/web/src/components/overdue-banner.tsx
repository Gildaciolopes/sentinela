import { getTranslations } from 'next-intl/server';

import { Link } from '@/i18n/navigation';

/** Calm notice for every tenant user while the subscription is overdue. Never blocks anything. */
export async function OverdueBanner({ canManage }: { canManage: boolean }) {
  const t = await getTranslations('Billing.overdue');
  return (
    <div
      role="status"
      data-testid="overdue-banner"
      className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border border-state-warning bg-state-warning-surface px-4 py-3 text-sm text-card-foreground"
      style={{ borderRadius: 'var(--radius)' }}
    >
      <p>
        <strong className="font-medium">{t('title')}</strong> {t('body')}
      </p>
      {canManage ? (
        <Link
          href="/dashboard/billing"
          data-testid="overdue-banner-link"
          className="font-medium underline underline-offset-4"
        >
          {t('link')}
        </Link>
      ) : null}
    </div>
  );
}
