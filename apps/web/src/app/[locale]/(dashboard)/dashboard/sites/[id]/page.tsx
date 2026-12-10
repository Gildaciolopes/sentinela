import { AlarmWithAckListSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { AddEmployeeForm } from '@/components/add-employee-form';
import { AutoRefresh } from '@/components/auto-refresh';
import { ClaimDeviceForm } from '@/components/claim-device-form';
import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { Panel } from '@/components/panel';
import { AlarmsPanel } from '@/components/alarms-panel';
import { ReportPanel } from '@/components/report-panel';
import { DevicesPanel } from '@/components/site-devices';
import { Link } from '@/i18n/navigation';
import { getMe, serverFetchRaw, serverGet } from '@/lib/api';
import { SiteWithDevicesSchema } from '@/lib/devices';
import { todayIn } from '@/lib/report';

export const dynamic = 'force-dynamic';

async function loadAlarms(siteId: string) {
  const { status, body } = await serverFetchRaw(
    `/alarms?state=open&siteId=${encodeURIComponent(siteId)}`,
  );
  if (status !== 200) return null;
  const parsed = AlarmWithAckListSchema.safeParse(body);
  return parsed.success ? parsed.data.alarms : null;
}

export default async function SitePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('SiteDetail');
  const me = await getMe(locale);
  if (!me) return <LoadError />;

  const result = await serverGet(`/sites/${encodeURIComponent(id)}`, SiteWithDevicesSchema, locale);
  if (!result.ok) {
    if (result.kind === 'inactive') return <TenantInactiveNotice />;
    if (result.kind === 'forbidden') return <ForbiddenPanel kind="site" />;
    return <LoadError />;
  }
  const site = result.data;
  const canManage = me.permissions.includes('employee:manage');
  const canReadDevices = me.permissions.includes('device:read');
  const canReadAlarms = me.permissions.includes('alarm:read');
  const canClaim = me.permissions.includes('device:claim');
  const canReadReport = me.permissions.includes('report:read');

  // Alarms degrade to an inline error: the rest of the page still renders.
  let alarms: Awaited<ReturnType<typeof loadAlarms>> = [];
  if (canReadAlarms) alarms = await loadAlarms(site.id);

  return (
    <div data-testid="site-detail" data-site-id={site.id} className="grid gap-6">
      <div>
        <Link href="/dashboard" className="font-mono text-xs tracking-[0.14em] uppercase underline">
          {t('back')}
        </Link>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight" data-testid="site-name">
          {site.name}
        </h1>
        <p className="mt-1 font-mono text-xs text-muted-foreground">
          {t('timezone')}: <span data-testid="site-timezone">{site.timezone}</span>
        </p>
      </div>

      <AutoRefresh seconds={15} />

      {canReadAlarms ? (
        <AlarmsPanel
          alarms={alarms}
          siteId={site.id}
          timeZone={site.timezone}
          canAck={me.permissions.includes('alarm:ack')}
        />
      ) : null}

      {canReadDevices || canClaim ? (
        <DevicesPanel devices={site.devices} locale={locale}>
          {canClaim ? <ClaimDeviceForm siteId={site.id} /> : null}
        </DevicesPanel>
      ) : null}

      {canReadReport ? (
        <Link
          href={`/dashboard/sites/${encodeURIComponent(site.id)}/reports`}
          data-testid="weekly-reports-link"
          className="font-mono text-xs tracking-[0.14em] uppercase underline"
        >
          {t('weeklyReports')}
        </Link>
      ) : null}

      {canReadReport ? <ReportPanel siteId={site.id} today={todayIn(site.timezone)} /> : null}

      <Panel title={t('employees')} titleId="employees-title">
        {site.employees.length === 0 ? (
          <p data-testid="employee-list" className="px-5 py-5 text-sm text-muted-foreground">
            {t('employeesNone')}
          </p>
        ) : (
          <ul data-testid="employee-list" className="divide-y divide-border">
            {site.employees.map((p) => (
              <li key={p.id} className="px-5 py-3">
                <p className="text-sm">{p.name}</p>
                <p className="font-mono text-xs text-muted-foreground">{p.email}</p>
              </li>
            ))}
          </ul>
        )}
        {canManage ? <AddEmployeeForm siteId={site.id} /> : null}
      </Panel>

      {me.permissions.includes('user:read') ? (
        <Panel title={t('admins')} titleId="admins-title">
          {site.admins.length === 0 ? (
            <p data-testid="admin-list" className="px-5 py-5 text-sm text-muted-foreground">
              {t('adminsNone')}
            </p>
          ) : (
            <ul data-testid="admin-list" className="divide-y divide-border">
              {site.admins.map((p) => (
                <li key={p.id} className="px-5 py-3">
                  <p className="text-sm">{p.name}</p>
                  <p className="font-mono text-xs text-muted-foreground">{p.email}</p>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      ) : null}
    </div>
  );
}
