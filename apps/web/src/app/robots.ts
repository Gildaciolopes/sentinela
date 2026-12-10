import type { MetadataRoute } from 'next';

import { robotsRules, siteOrigin } from '@/lib/site-seo';

export const dynamic = 'force-dynamic';

export default function robots(): MetadataRoute.Robots {
  return robotsRules(siteOrigin());
}
