import { TenantListSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { ForbiddenPanel, LoadError } from '@/components/notices';
import { Panel } from '@/components/panel';
import { TenantActions } from '@/components/tenant-actions';
import { getMe, serverGet } from '@/lib/api';
import { cn } from '@/lib/utils';

export const dynamic = 'force-dynamic';

const TONE: Record<string, string> = {
  ACTIVE: 'text-state-ok',
  SUSPENDED: 'text-state-warning',
  CANCELED: 'text-state-alarm',
};

export default async function PlatformPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('Platform');
  const me = await getMe(locale);
  if (!me) return <LoadError />;
  if (!me.permissions.includes('tenant:read')) return <ForbiddenPanel />;

  const result = await serverGet('/platform/tenants', TenantListSchema, locale);
  if (!result.ok) return result.kind === 'forbidden' ? <ForbiddenPanel /> : <LoadError />;
  const { tenants } = result.data;
  const canManage = me.permissions.includes('tenant:manage');

  return (
    <Panel title={t('tenants')} titleId="tenants-title" testId="platform-tenants">
      {tenants.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted-foreground">{t('none')}</p>
      ) : (
        <ul className="divide-y divide-border">
          {tenants.map((tenant) => (
            <li
              key={tenant.id}
              data-testid={`tenant-row-${tenant.id}`}
              data-tenant-slug={tenant.slug}
              data-tenant-status={tenant.status}
              className="grid grid-cols-[1fr_auto] items-center gap-x-4 px-5 py-4"
            >
              <div className="min-w-0">
                <p className="truncate text-base font-medium">{tenant.name}</p>
                <p className="font-mono text-xs text-muted-foreground">
                  {tenant.slug} · {t('sites')} {tenant.siteCount} · {t('users')} {tenant.userCount}
                </p>
                <p
                  className={cn(
                    'mt-1 font-mono text-xs tracking-[0.12em] uppercase',
                    TONE[tenant.status],
                  )}
                >
                  {t(`status.${tenant.status}`)}
                </p>
              </div>
              {canManage && tenant.status !== 'CANCELED' ? (
                <TenantActions id={tenant.id} status={tenant.status} />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
