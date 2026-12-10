import type { MetadataRoute } from 'next';

import { siteOrigin, sitemapEntries } from '@/lib/site-seo';

// The origin comes from WEB_URL at request time, not from the build machine.
export const dynamic = 'force-dynamic';

export default function sitemap(): MetadataRoute.Sitemap {
  return sitemapEntries(siteOrigin());
}
