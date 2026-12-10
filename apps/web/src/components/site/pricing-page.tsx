import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';

import { HelpPanel } from '@/components/help-panel';
import { Configurator } from '@/components/site/configurator';
import { PricingTable } from '@/components/site/pricing-section';
import { SiteFooter } from '@/components/site/sections';
import { SiteHeader } from '@/components/site/site-header';
import type { Locale } from '@/i18n/routing';
import { peekMe, serverFetchRaw } from '@/lib/api';
import { parsePricing } from '@/lib/billing';
import { sitePath } from '@/lib/site-seo';

/** The public configurator: `/precos` and `/en/pricing`. A signed-in owner gets checkout and help. */
export async function PricingPage({ locale }: { locale: Locale }) {
  const t = await getTranslations('Pricing');
  const site = await getTranslations('Site');
  const me = await peekMe();
  const isOwner = !!me && me.permissions.includes('billing:manage');
  const raw = await serverFetchRaw('/public/pricing');
  const pricing = raw.status === 200 ? parsePricing(raw.body) : null;
  const home = locale === 'en' ? '/en' : '/';

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
      >
        {site('skipToContent')}
      </a>
      <SiteHeader
        switchPaths={{ 'pt-BR': sitePath('pricing', 'pt-BR'), en: sitePath('pricing', 'en') }}
      />
      <main id="main" className="gutter mx-auto w-full max-w-6xl py-12 sm:py-16">
        <NextLink href={home} className="font-mono text-xs underline underline-offset-4">
          {t('back')}
        </NextLink>
        <h1 className="mt-6 text-3xl font-semibold tracking-tight sm:text-5xl">
          {t('configurator.title')}
        </h1>
        <p className="mt-3 max-w-2xl text-muted-foreground">{t('configurator.intro')}</p>
        <div className="mt-10">
          <Configurator isOwner={isOwner} />
        </div>
        <div className="mt-12 grid gap-8 lg:grid-cols-2">
          {pricing ? <PricingTable pricing={pricing} /> : null}
          {isOwner ? <HelpPanel /> : null}
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
