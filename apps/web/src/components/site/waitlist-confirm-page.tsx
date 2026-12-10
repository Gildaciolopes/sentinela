import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';

import { WaitlistConfirm } from '@/components/site/waitlist-confirm';
import { SiteFooter } from '@/components/site/sections';
import { SiteHeader } from '@/components/site/site-header';
import type { Locale } from '@/i18n/routing';
import { sitePath } from '@/lib/site-seo';

/** Page behind the e-mailed link: `/lista-de-espera/confirmar` and `/en/waitlist/confirm`. */
export async function WaitlistConfirmPage({
  locale,
  token,
}: {
  locale: Locale;
  token: string | null;
}) {
  const t = await getTranslations('WaitlistConfirm');
  const site = await getTranslations('Site');
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
      >
        {site('skipToContent')}
      </a>
      <SiteHeader
        switchPaths={{
          'pt-BR': sitePath('waitlistConfirm', 'pt-BR'),
          en: sitePath('waitlistConfirm', 'en'),
        }}
      />
      <main id="main" className="gutter mx-auto w-full max-w-3xl py-12 sm:py-20">
        <NextLink
          href={sitePath('home', locale)}
          className="font-mono text-xs underline underline-offset-4"
        >
          {t('home')}
        </NextLink>
        <h1 className="mt-6 text-3xl font-semibold tracking-tight sm:text-5xl">{t('title')}</h1>
        <p className="mt-4 mb-8 text-lg text-muted-foreground">{t('intro')}</p>
        <WaitlistConfirm token={token} />
      </main>
      <SiteFooter />
    </>
  );
}
