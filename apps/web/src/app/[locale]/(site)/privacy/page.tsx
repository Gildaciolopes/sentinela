import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { PrivacyContent } from '@/components/site/privacy-content';
import { siteMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

/** English address of the privacy page; Portuguese lives at `/privacidade`. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  return locale === 'en' ? siteMetadata('en', 'privacy') : {};
}

export default async function PrivacyPage({ params }: Props) {
  const { locale } = await params;
  if (locale !== 'en') notFound();
  setRequestLocale(locale);
  return <PrivacyContent locale="en" />;
}
