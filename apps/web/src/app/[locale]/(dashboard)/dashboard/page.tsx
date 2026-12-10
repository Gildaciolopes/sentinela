import { DeviceListSchema, OverviewSchema, SiteListSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { ResetLiveCounts } from '@/components/alarm-stream';
import { NewSite } from '@/components/new-site';
import { OverviewBoard } from '@/components/overview-board';
import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { Panel } from '@/components/panel';
import { SiteCounts } from '@/components/site-counts';
import { buttonVariants } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { getMe, serverFetchRaw, serverGet } from '@/lib/api';
import { cn } from '@/lib/utils';

export const dynamic = 'force-dynamic';

export default async function DashboardPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('Dashboard');
  const to = await getTranslations('Overview');
  const me = await getMe(locale);
  if (!me) return <LoadError />;
  const can = new Set<string>(me.permissions);

  if (!can.has('site:read')) {
    // PLATFORM: no tenant data here, only the pointer to the platform tools.
    return (
      <Panel title={t('title')} titleId="sites-title">
        <div className="grid gap-4 px-5 py-6">
          <p className="text-sm text-muted-foreground">{t('platformNote')}</p>
          {can.has('tenant:read') ? (
            <Link
              href="/dashboard/platform"
              className={cn(buttonVariants({ variant: 'outline' }), 'w-fit')}
            >
              {t('platformLink')}
            </Link>
          ) : null}
        </div>
      </Panel>
    );
  }

  const result = await serverGet('/sites', SiteListSchema, locale);
  if (!result.ok) {
    if (result.kind === 'inactive') return <TenantInactiveNotice />;
    if (result.kind === 'forbidden') return <ForbiddenPanel />;
    return <LoadError />;
  }
  const { sites } = result.data;

  // One cheap call for the per-site counts; the cards render without them if it fails.
  const perSite = new Map<string, { devices: number; alarms: number }>();
  if (can.has('device:read')) {
    const raw = await serverFetchRaw('/devices');
    const parsed = raw.status === 200 ? DeviceListSchema.safeParse(raw.body) : null;
    for (const d of parsed?.success ? parsed.data.devices : []) {
      const cur = perSite.get(d.siteId) ?? { devices: 0, alarms: 0 };
      perSite.set(d.siteId, { devices: cur.devices + 1, alarms: cur.alarms + d.openAlarms });
    }
  }

  // The owner's home: equipment by risk. Degrades to the plain site list when it cannot load.
  let overview = null;
  if (can.has('device:read')) {
    const raw = await serverFetchRaw('/overview');
    const parsed = raw.status === 200 ? OverviewSchema.safeParse(raw.body) : null;
    overview = parsed?.success ? parsed.data : null;
  }

  const sitesPanel = (
    <Panel title={t('title')} titleId="sites-title" aside={<SiteCount n={sites.length} />}>
      {sites.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul data-testid="site-list" className="divide-y divide-border">
          {sites.map((site) => (
            <li
              key={site.id}
              data-testid={`site-card-${site.id}`}
              data-site-name={site.name}
              className="grid grid-cols-[1fr_auto] items-center gap-x-4 px-5 py-4"
            >
              <div className="min-w-0">
                <p className="truncate text-base font-medium">{site.name}</p>
                <p className="font-mono text-xs text-muted-foreground">
                  {t('timezone')}: {site.timezone}
                </p>
                {perSite.has(site.id) ? (
                  <SiteCounts
                    siteId={site.id}
                    devices={perSite.get(site.id)!.devices}
                    alarms={perSite.get(site.id)!.alarms}
                  />
                ) : null}
              </div>
              <Link
                href={`/dashboard/sites/${site.id}`}
                aria-label={`${t('open')}: ${site.name}`}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                {t('open')}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {can.has('site:create') ? <NewSite /> : null}
    </Panel>
  );

  return (
    <div className="grid gap-6">
      <h1 className="sr-only">{to('title')}</h1>
      <ResetLiveCounts />
      {overview ? <OverviewBoard initial={overview} locale={locale} /> : null}
      {sitesPanel}
    </div>
  );
}

function SiteCount({ n }: { n: number }) {
  return <p className="font-mono text-xs text-muted-foreground tabular-nums">{n}</p>;
}
