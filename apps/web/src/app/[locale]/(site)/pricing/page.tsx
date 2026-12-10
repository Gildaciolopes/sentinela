import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { PricingPage } from '@/components/site/pricing-page';
import { siteMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

/** English address of the configurator; Portuguese lives at `/precos`. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  return locale === 'en' ? siteMetadata('en', 'pricing') : {};
}

export default async function PricingRoutePage({ params }: Props) {
  const { locale } = await params;
  if (locale !== 'en') notFound();
  setRequestLocale(locale);
  return <PricingPage locale="en" />;
}
