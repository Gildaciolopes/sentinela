import { CONSENT_VERSION } from '@sentinela/schemas';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';

import { SiteFooter } from '@/components/site/sections';
import { SiteHeader } from '@/components/site/site-header';
import type { Locale } from '@/i18n/routing';
import { REPO_URL, sitePath } from '@/lib/site-seo';

/** Short LGPD text for the waitlist and the contact form. Shared by `/privacidade` and `/en/privacy`. */
export async function PrivacyContent({ locale }: { locale: Locale }) {
  const t = await getTranslations('Privacy');
  const site = await getTranslations('Site');
  const home = locale === 'en' ? '/en' : '/';

  const list = (keys: string[]) => (
    <ul className="mt-3 list-disc space-y-2 pl-5 text-muted-foreground">
      {keys.map((k) => (
        <li key={k}>{t(k)}</li>
      ))}
    </ul>
  );

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
      >
        {site('skipToContent')}
      </a>
      <SiteHeader
        switchPaths={{ 'pt-BR': sitePath('privacy', 'pt-BR'), en: sitePath('privacy', 'en') }}
      />
      <main id="main" className="gutter mx-auto w-full max-w-3xl py-12 sm:py-20">
        <NextLink href={home} className="font-mono text-xs underline underline-offset-4">
          {t('back')}
        </NextLink>
        <h1 className="mt-6 text-3xl font-semibold tracking-tight sm:text-5xl">{t('title')}</h1>
        <p className="mt-3 font-mono text-xs text-muted-foreground">
          {t('updated', { version: CONSENT_VERSION })}
        </p>
        <p className="mt-6 text-lg text-muted-foreground">{t('intro')}</p>

        <section aria-labelledby="p-what" className="mt-10">
          <h2 id="p-what" className="text-xl font-semibold">
            {t('whatTitle')}
          </h2>
          {list(['what1', 'what2', 'what3', 'what4'])}
          <p className="mt-3 text-muted-foreground">{t('whatNot')}</p>
        </section>

        <section aria-labelledby="p-why" className="mt-10">
          <h2 id="p-why" className="text-xl font-semibold">
            {t('whyTitle')}
          </h2>
          {list(['why1', 'why2', 'why3'])}
        </section>

        <section aria-labelledby="p-keep" className="mt-10">
          <h2 id="p-keep" className="text-xl font-semibold">
            {t('keepTitle')}
          </h2>
          <p className="mt-3 text-muted-foreground">{t('keep')}</p>
        </section>

        <section aria-labelledby="p-rights" className="mt-10">
          <h2 id="p-rights" className="text-xl font-semibold">
            {t('rightsTitle')}
          </h2>
          <p className="mt-3 text-muted-foreground">{t('rights')}</p>
          <p className="mt-3">
            <NextLink href={`${home}#contact`} className="underline underline-offset-4">
              {t('contactLink')}
            </NextLink>
          </p>
        </section>

        <section aria-labelledby="p-law" className="mt-10">
          <h2 id="p-law" className="text-xl font-semibold">
            {t('lawTitle')}
          </h2>
          <p className="mt-3 text-muted-foreground">{t('law')}</p>
        </section>

        <section aria-labelledby="p-source" className="mt-10">
          <h2 id="p-source" className="text-xl font-semibold">
            {t('sourceTitle')}
          </h2>
          <p className="mt-3 text-muted-foreground">
            {t('source')}{' '}
            <a
              href={REPO_URL}
              rel="noopener noreferrer"
              className="text-foreground underline underline-offset-4"
            >
              GitHub
            </a>
          </p>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
