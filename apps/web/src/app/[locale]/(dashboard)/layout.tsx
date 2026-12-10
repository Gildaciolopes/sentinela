import { getTranslations, setRequestLocale } from 'next-intl/server';
import type { ReactNode } from 'react';

import { LocaleSwitcher } from '@/components/locale-switcher';
import { LoadError, TenantInactiveNotice } from '@/components/notices';
import { ThemeToggle } from '@/components/theme-toggle';
import { UserMenu } from '@/components/user-menu';
import { Link } from '@/i18n/navigation';
import { getMe } from '@/lib/api';

export const dynamic = 'force-dynamic';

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

  return (
    <div
      data-layout="dashboard"
      className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col px-5 sm:px-8"
    >
      <header className="flex items-center justify-between gap-3 border-b border-border py-3">
        <Link href="/dashboard" className="font-mono text-xs tracking-[0.24em] uppercase">
          {t('name')}
        </Link>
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
        {!me ? <LoadError /> : suspended ? <TenantInactiveNotice /> : children}
      </main>
    </div>
  );
}
