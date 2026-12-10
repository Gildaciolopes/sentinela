import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { PrivacyContent } from '@/components/site/privacy-content';
import { siteMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

/** Portuguese address of the privacy page; English lives at `/en/privacy`. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  return locale === 'pt-BR' ? siteMetadata('pt-BR', 'privacy') : {};
}

export default async function PrivacidadePage({ params }: Props) {
  const { locale } = await params;
  if (locale !== 'pt-BR') notFound();
  setRequestLocale(locale);
  return <PrivacyContent locale="pt-BR" />;
}
