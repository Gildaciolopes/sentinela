'use client';

import { Menu, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { LocaleSwitcher } from '@/components/locale-switcher';
import { ThemeToggle } from '@/components/theme-toggle';
import { buttonVariants } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { cn } from '@/lib/utils';

const SECTIONS = ['problem', 'how', 'who', 'calculator', 'pricing', 'faq', 'waitlist'] as const;

/**
 * Sticky site header: anchors, language, theme and the sign-in link. Below `lg` the anchors fold
 * into a menu. The header grows by the top safe-area inset so it clears a notch.
 */
export function SiteHeader({ switchPaths }: { switchPaths?: Partial<Record<Locale, string>> }) {
  const t = useTranslations('Landing.nav');
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <header
      data-testid="site-header"
      className="sticky top-0 z-40 border-b border-border bg-background"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div className="gutter mx-auto flex h-14 w-full max-w-6xl items-center gap-3">
        <Link
          href="/"
          aria-label={t('home')}
          className="font-mono text-xs tracking-[0.24em] uppercase"
        >
          Sentinela
        </Link>

        <nav
          id="site-nav"
          aria-label={t('label')}
          data-testid="site-nav"
          className={cn(
            'text-sm lg:ml-6 lg:flex lg:flex-1 lg:items-center lg:gap-1',
            open
              ? 'absolute inset-x-0 top-full flex flex-col border-b border-border bg-background px-5 py-3 sm:px-8'
              : 'hidden',
          )}
          style={open ? { paddingTop: '0.75rem' } : undefined}
        >
          {SECTIONS.map((id) => (
            <Link
              key={id}
              href={`/#${id}`}
              onClick={() => setOpen(false)}
              className="flex h-10 items-center rounded-md px-3 text-muted-foreground hover:bg-accent hover:text-accent-foreground lg:h-9"
            >
              {t(id)}
            </Link>
          ))}
          <Link
            href="/login"
            onClick={() => setOpen(false)}
            className="flex h-10 items-center rounded-md px-3 text-muted-foreground hover:bg-accent hover:text-accent-foreground sm:hidden"
          >
            {t('login')}
          </Link>
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <LocaleSwitcher paths={switchPaths} />
          <ThemeToggle />
          <Link
            href="/login"
            data-testid="site-login"
            className={cn(buttonVariants({ variant: 'outline' }), 'hidden sm:inline-flex')}
          >
            {t('login')}
          </Link>
          <button
            type="button"
            aria-expanded={open}
            aria-controls="site-nav"
            aria-label={open ? t('menuClose') : t('menu')}
            onClick={() => setOpen((v) => !v)}
            className={cn(buttonVariants({ variant: 'outline', size: 'icon' }), 'lg:hidden')}
          >
            {open ? <X aria-hidden /> : <Menu aria-hidden />}
          </button>
        </div>
      </div>
    </header>
  );
}
