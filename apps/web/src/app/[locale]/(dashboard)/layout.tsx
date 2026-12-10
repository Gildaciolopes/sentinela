import { AlarmCountSchema } from '@sentinela/schemas';
import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import type { ReactNode } from 'react';

import { AlarmStreamProvider, LiveStatus } from '@/components/alarm-stream';
import { DashboardNav } from '@/components/dashboard-nav';
import { LocaleSwitcher } from '@/components/locale-switcher';
import { LoadError, TenantInactiveNotice } from '@/components/notices';
import { OverdueBanner } from '@/components/overdue-banner';
import { ThemeToggle } from '@/components/theme-toggle';
import { UserMenu } from '@/components/user-menu';
import { Link } from '@/i18n/navigation';
import { getMe, serverFetchRaw } from '@/lib/api';
import { parseNotice } from '@/lib/billing';

export const dynamic = 'force-dynamic';

/** The app itself is not for search engines. */
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function DashboardLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const me = await getMe(locale); // redirects to /login on 401
  const t = await getTranslations('Site');
  const suspended =
    me?.tenant !== null && me?.tenant !== undefined && me.tenant.status !== 'ACTIVE';
  const can = new Set<string>(me?.permissions ?? []);
  const live = !!me && !suspended && can.has('alarm:read');

  let openAlarms = 0;
  if (live) {
    const raw = await serverFetchRaw('/alarms/count?state=open');
    const parsed = raw.status === 200 ? AlarmCountSchema.safeParse(raw.body) : null;
    openAlarms = parsed?.success ? parsed.data.open : 0;
  }

  // The notice is tenant-wide and best effort: any failure just hides the banner.
  let overdue = false;
  if (me && !suspended && me.tenant) {
    const raw = await serverFetchRaw('/billing/notice');
    overdue = raw.status === 200 && parseNotice(raw.body) === 'OVERDUE';
  }

  const shell = (
    <div
      data-layout="dashboard"
      className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col px-5 sm:px-8"
    >
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border py-3">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <Link href="/dashboard" className="font-mono text-xs tracking-[0.24em] uppercase">
            {t('name')}
          </Link>
          {me && !suspended ? (
            <DashboardNav
              showSites={can.has('site:read')}
              showAlarms={live}
              showPlatform={can.has('tenant:read')}
              showBilling={can.has('billing:manage')}
              openAlarms={openAlarms}
            />
          ) : null}
        </div>
        <div className="flex items-center gap-2 sm:gap-4">
          {me ? (
            <UserMenu
              name={me.user.name}
              role={me.user.role}
              tenantName={me.tenant?.name ?? null}
            />
          ) : null}
          <LocaleSwitcher />
          <ThemeToggle />
        </div>
      </header>
      <main className="flex-1 py-8">
        {overdue ? <OverdueBanner canManage={can.has('billing:manage')} /> : null}
        {live ? (
          <div className="mb-4">
            <LiveStatus />
          </div>
        ) : null}
        {!me ? <LoadError /> : suspended ? <TenantInactiveNotice /> : children}
      </main>
    </div>
  );
  return live ? <AlarmStreamProvider>{shell}</AlarmStreamProvider> : shell;
}
