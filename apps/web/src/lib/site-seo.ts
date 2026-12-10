/**
 * Public-site SEO helpers: canonical URLs, hreflang alternates, sitemap, robots and JSON-LD.
 * Pure functions of the site origin (`WEB_URL`), unit-tested.
 */
import type { MetadataRoute } from 'next';

import type { Locale } from '@/i18n/routing';

export const REPO_URL = 'https://github.com/Gildaciolopes/sentinela';

export function siteOrigin(env: NodeJS.ProcessEnv = process.env): string {
  try {
    return new URL(env.WEB_URL ?? 'http://localhost:3000').origin;
  } catch {
    return 'http://localhost:3000';
  }
}

export type SitePage = 'home' | 'privacy';

/** Path of a public page per locale (pt-BR has no prefix; the privacy slug is translated). */
export function sitePath(page: SitePage, locale: Locale): string {
  if (page === 'home') return locale === 'en' ? '/en' : '/';
  return locale === 'en' ? '/en/privacy' : '/privacidade';
}

export function alternatesFor(page: SitePage, locale: Locale) {
  return {
    canonical: sitePath(page, locale),
    languages: {
      'pt-BR': sitePath(page, 'pt-BR'),
      en: sitePath(page, 'en'),
      'x-default': sitePath(page, 'pt-BR'),
    },
  };
}

export function sitemapEntries(origin: string, now = new Date()): MetadataRoute.Sitemap {
  const pages: SitePage[] = ['home', 'privacy'];
  return pages.flatMap((page) =>
    (['pt-BR', 'en'] as const).map((locale) => ({
      url: `${origin}${sitePath(page, locale)}`,
      lastModified: now,
      changeFrequency: 'monthly' as const,
      priority: page === 'home' ? 1 : 0.3,
      alternates: {
        languages: {
          'pt-BR': `${origin}${sitePath(page, 'pt-BR')}`,
          en: `${origin}${sitePath(page, 'en')}`,
        },
      },
    })),
  );
}

/** Routes that are not for search engines: the app itself, the API and one-off links. */
export const DISALLOWED_PATHS = [
  '/dashboard',
  '/en/dashboard',
  '/login',
  '/en/login',
  '/invite',
  '/en/invite',
  '/ack',
  '/en/ack',
  '/status',
  '/en/status',
  '/api/',
] as const;

export function robotsRules(origin: string): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: [...DISALLOWED_PATHS] }],
    sitemap: `${origin}/sitemap.xml`,
    host: origin,
  };
}

/** Organization and Product for the landing page. The product is not for sale yet. */
export function jsonLd(
  origin: string,
  locale: Locale,
  text: { description: string; productName: string; productDescription: string; status: string },
) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${origin}/#organization`,
        name: 'Sentinela',
        url: origin,
        logo: `${origin}/icon.svg`,
        description: text.description,
        sameAs: [REPO_URL],
      },
      {
        '@type': 'Product',
        '@id': `${origin}/#product`,
        name: text.productName,
        description: text.productDescription,
        brand: { '@id': `${origin}/#organization` },
        inLanguage: locale,
        url: `${origin}${sitePath('home', locale)}`,
        // Honest status: nothing is for sale and no offer is listed.
        additionalProperty: [{ '@type': 'PropertyValue', name: 'status', value: text.status }],
      },
    ],
  };
}
