import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { PricingPage } from '@/components/site/pricing-page';
import { siteMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

/** Portuguese address of the configurator; English lives at `/en/pricing`. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  return locale === 'pt-BR' ? siteMetadata('pt-BR', 'pricing') : {};
}

export default async function PrecosPage({ params }: Props) {
  const { locale } = await params;
  if (locale !== 'pt-BR') notFound();
  setRequestLocale(locale);
  return <PricingPage locale="pt-BR" />;
}
