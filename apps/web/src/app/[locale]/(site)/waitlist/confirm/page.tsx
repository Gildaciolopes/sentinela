import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { WaitlistConfirmPage } from '@/components/site/waitlist-confirm-page';

export const dynamic = 'force-dynamic';

/** A one-off link: never indexed, and the token never leaves the page (no-referrer is global). */
export const metadata: Metadata = { robots: { index: false, follow: false } };

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ token?: string | string[] }>;
};

/** English address of the waitlist confirmation; Portuguese lives at `/lista-de-espera/confirmar`. */
export default async function ConfirmPage({ params, searchParams }: Props) {
  const { locale } = await params;
  if (locale !== 'en') notFound();
  setRequestLocale(locale);
  const { token } = await searchParams;
  return <WaitlistConfirmPage locale="en" token={typeof token === 'string' ? token : null} />;
}
