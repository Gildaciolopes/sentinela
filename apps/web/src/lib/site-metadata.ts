import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import type { Locale } from '@/i18n/routing';
import { alternatesFor, siteOrigin, type SitePage } from '@/lib/site-seo';

/** Static Open Graph image, generated once by `tools/build-site-assets.mjs`. */
export const OG_IMAGE = { url: '/og.png', width: 1200, height: 630 } as const;

/** Metadata of a public page: title, canonical, hreflang alternates, Open Graph and Twitter. */
export async function siteMetadata(locale: Locale, page: SitePage): Promise<Metadata> {
  const t = await getTranslations({ locale, namespace: 'SiteMeta' });
  const name = page === 'home' || page === 'pricing' ? page : 'privacy';
  const title = t(name === 'home' ? 'homeTitle' : `${name}Title`);
  const description = t(name === 'home' ? 'homeDescription' : `${name}Description`);
  const alternates = alternatesFor(page, locale);
  const image = { ...OG_IMAGE, alt: t('ogAlt') };

  return {
    metadataBase: new URL(siteOrigin()),
    title,
    description,
    alternates,
    openGraph: {
      type: 'website',
      siteName: 'Sentinela',
      title,
      description,
      url: alternates.canonical,
      locale: locale === 'en' ? 'en_US' : 'pt_BR',
      alternateLocale: locale === 'en' ? ['pt_BR'] : ['en_US'],
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}
