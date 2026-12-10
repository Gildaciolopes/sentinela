import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { LocaleSwitcher } from '@/components/locale-switcher';
import { StatusPanel } from '@/components/status-panel';
import { ThemeToggle } from '@/components/theme-toggle';
import { Link } from '@/i18n/navigation';

/** A utility page for operators, not for search engines. */
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function StatusPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('Site');

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col px-5 sm:px-8">
      <header className="flex items-center justify-between border-b border-border py-4">
        <Link href="/" className="font-mono text-xs tracking-[0.24em] uppercase">
          {t('name')}
        </Link>
        <div className="flex items-center gap-2">
          <LocaleSwitcher />
          <ThemeToggle />
        </div>
      </header>

      <main className="flex flex-1 flex-col justify-center gap-14 py-16 sm:py-24">
        <div className="max-w-2xl">
          <h1 className="text-5xl font-semibold tracking-tight sm:text-7xl">{t('name')}</h1>
          <p className="mt-5 text-lg text-muted-foreground sm:text-xl">{t('tagline')}</p>
        </div>
        <StatusPanel />
      </main>
    </div>
  );
}
