import { WeeklyReportSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { UrgencyChip } from '@/components/diagnosis-panel';
import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { Panel } from '@/components/panel';
import { Link } from '@/i18n/navigation';
import { getMe, serverGet } from '@/lib/api';
import { formatWeek } from '@/lib/diagnosis';

export const dynamic = 'force-dynamic';

export default async function WeeklyReportPage({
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
    `/weekly-reports/${encodeURIComponent(id)}`,
    WeeklyReportSchema,
    locale,
  );
  if (!result.ok) {
    if (result.kind === 'inactive') return <TenantInactiveNotice />;
    if (result.kind === 'forbidden') return <ForbiddenPanel kind="site" />;
    return <LoadError />;
  }
  const r = result.data;
  const generated = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(
    new Date(r.createdAt),
  );

  if (r.status !== 'ok') {
    return (
      <div
        data-testid="weekly-report"
        data-report-id={r.id}
        data-status={r.status}
        className="grid gap-6"
      >
        <div>
          <Link
            href={`/dashboard/sites/${encodeURIComponent(r.siteId)}/reports`}
            className="font-mono text-xs tracking-[0.14em] uppercase underline"
          >
            {t('backToList')}
          </Link>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight">
            {t('weekOf', { date: formatWeek(r.weekStart, locale) })}
          </h1>
        </div>
        <p data-testid="weekly-unavailable" className="text-sm text-muted-foreground">
          {t('unavailable')}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="weekly-report" data-report-id={r.id} className="grid gap-6">
      <div>
        <Link
          href={`/dashboard/sites/${encodeURIComponent(r.siteId)}/reports`}
          className="font-mono text-xs tracking-[0.14em] uppercase underline"
        >
          {t('backToList')}
        </Link>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">
          {t('weekOf', { date: formatWeek(r.weekStart, locale) })}
        </h1>
      </div>

      <Panel title={t('summary')} titleId="weekly-summary">
        <p className="px-5 py-4 text-sm">{r.summary}</p>
      </Panel>

      {r.highlights.length > 0 ? (
        <Panel title={t('highlights')} titleId="weekly-highlights">
          <ul className="list-disc px-5 py-4 pl-10 text-sm">
            {r.highlights.map((h, i) => (
              <li key={i}>{h}</li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {r.risks.length > 0 ? (
        <Panel title={t('risks')} titleId="weekly-risks">
          <ul className="divide-y divide-border">
            {r.risks.map((risk, i) => (
              <li key={i} className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm">
                <UrgencyChip urgency={risk.urgency} />
                <span className="font-medium">{risk.equipment}</span>
                <span>{risk.risk}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {r.actions.length > 0 ? (
        <Panel title={t('actions')} titleId="weekly-actions">
          <ul className="list-disc px-5 py-4 pl-10 text-sm">
            {r.actions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {r.equipment.length > 0 ? (
        <Panel title={t('equipment')} titleId="weekly-equipment">
          <ul className="divide-y divide-border">
            {r.equipment.map((e, i) => (
              <li key={i} className="px-5 py-3 text-sm">
                <span className="font-medium">{e.name}</span>
                <span className="text-muted-foreground"> · {e.line}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <p className="font-mono text-xs text-muted-foreground">
        {t('generatedBy', { model: r.model, date: generated })} · {t('disclaimer')}
      </p>
    </div>
  );
}
