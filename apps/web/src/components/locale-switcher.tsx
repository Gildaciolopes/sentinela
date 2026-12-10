'use client';

import { useLocale, useTranslations } from 'next-intl';

import { Link, usePathname } from '@/i18n/navigation';
import { routing, type Locale } from '@/i18n/routing';
import { cn } from '@/lib/utils';

const SHORT: Record<Locale, string> = { 'pt-BR': 'PT', en: 'EN' };

/**
 * `paths` overrides the target of each language when a page has a translated address (the
 * privacy page is `/privacidade` in Portuguese and `/privacy` in English).
 */
export function LocaleSwitcher({ paths }: { paths?: Partial<Record<Locale, string>> }) {
  const t = useTranslations('Locale');
  const current = useLocale();
  const pathname = usePathname();

  return (
    <nav
      aria-label={t('label')}
      data-testid="locale-switcher"
      className="flex h-9 items-center rounded-md border border-border bg-card font-mono text-xs"
    >
      {routing.locales.map((locale, i) => (
        <Link
          key={locale}
          href={paths?.[locale] ?? pathname}
          locale={locale}
          hrefLang={locale}
          lang={locale}
          aria-label={`${SHORT[locale]} · ${t(locale)}`}
          aria-current={locale === current ? 'true' : undefined}
          className={cn(
            'flex h-full items-center px-3 tracking-widest transition-colors',
            i === 0
              ? 'rounded-l-[calc(var(--radius)-1px)]'
              : 'rounded-r-[calc(var(--radius)-1px)] border-l border-border',
            locale === current
              ? 'bg-primary text-primary-foreground'
              : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
          )}
        >
          {SHORT[locale]}
        </Link>
      ))}
    </nav>
  );
}
