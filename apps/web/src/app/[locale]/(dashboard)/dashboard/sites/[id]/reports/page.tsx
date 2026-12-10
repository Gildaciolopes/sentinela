import { WeeklyReportListSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { OwlNotice } from '@/components/owl-notice';
import { Panel } from '@/components/panel';
import { Link } from '@/i18n/navigation';
import { getMe, serverGet } from '@/lib/api';
import { formatWeek } from '@/lib/diagnosis';

export const dynamic = 'force-dynamic';

export default async function WeeklyReportsPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('Ai.weekly');
  const me = await getMe(locale);
  if (!me) return <LoadError />;
  if (!me.permissions.includes('report:read')) return <ForbiddenPanel kind="site" />;

  const result = await serverGet(
    `/sites/${encodeURIComponent(id)}/weekly-reports`,
    WeeklyReportListSchema,
    locale,
  );
  if (!result.ok) {
    if (result.kind === 'inactive') return <TenantInactiveNotice />;
    if (result.kind === 'forbidden') return <ForbiddenPanel kind="site" />;
    return <LoadError />;
  }
  const reports = result.data.reports;

  return (
    <div className="grid gap-6">
      <div>
        <Link
          href={`/dashboard/sites/${encodeURIComponent(id)}`}
          className="font-mono text-xs tracking-[0.14em] uppercase underline"
        >
          {t('backToSite')}
        </Link>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">{t('title')}</h1>
      </div>
      {reports.length === 0 ? (
        <div data-testid="weekly-list" data-count="0">
          <OwlNotice mood="calm" title={t('empty')} body={t('emptyBody')} />
        </div>
      ) : (
        <Panel title={t('title')} titleId="weekly-title">
          <ul
            data-testid="weekly-list"
            data-count={reports.length}
            className="divide-y divide-border"
          >
            {reports.map((r) => (
              <li key={r.id} className="px-5 py-3">
                <Link
                  href={`/dashboard/reports/${encodeURIComponent(r.id)}`}
                  className="text-sm font-medium underline"
                >
                  {t('weekOf', { date: formatWeek(r.weekStart, locale) })}
                </Link>
                <p
                  className="mt-1 line-clamp-2 text-sm text-muted-foreground"
                  {...(r.status === 'ok' ? {} : { 'data-testid': 'weekly-unavailable' })}
                >
                  {r.status === 'ok' ? r.summary : t('unavailable')}
                </p>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}
