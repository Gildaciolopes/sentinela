import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { LossCalculator } from '@/components/site/calculator';
import { PricingSection } from '@/components/site/pricing-section';
import { ContactForm } from '@/components/site/contact-form';
import { HeroStory } from '@/components/site/hero-story';
import {
  FaqSection,
  HowSection,
  ProblemSection,
  SiteFooter,
  SiteSection,
  WhoSection,
} from '@/components/site/sections';
import { SiteHeader } from '@/components/site/site-header';
import { WaitlistForm } from '@/components/site/waitlist-form';
import type { Locale } from '@/i18n/routing';
import { siteMetadata } from '@/lib/site-metadata';
import { jsonLd, siteOrigin } from '@/lib/site-seo';

// The canonical URLs and JSON-LD carry the site origin (WEB_URL), read at request time.
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  return siteMetadata(locale as Locale, 'home');
}

export default async function LandingPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const site = await getTranslations('Site');
  const meta = await getTranslations('SiteMeta');
  const waitlist = await getTranslations('Landing.waitlist');
  const contact = await getTranslations('Landing.contact');
  const calculator = await getTranslations('Landing.calculator');

  const structured = jsonLd(siteOrigin(), locale as Locale, {
    description: meta('productDescription'),
    productName: meta('productName'),
    productDescription: meta('productDescription'),
    status: meta('productStatus'),
  });

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
      >
        {site('skipToContent')}
      </a>
      <SiteHeader />
      <main id="main">
        <HeroStory />
        <ProblemSection />
        <HowSection />
        <WhoSection />
        <SiteSection
          id="calculator"
          label={calculator('label')}
          title={calculator('title')}
          intro={calculator('intro')}
        >
          <LossCalculator />
        </SiteSection>
        <PricingSection />
        <FaqSection />
        <SiteSection
          id="waitlist"
          split
          label={waitlist('label')}
          title={waitlist('title')}
          intro={waitlist('intro')}
        >
          <WaitlistForm />
        </SiteSection>
        <SiteSection
          id="contact"
          tone="muted"
          split
          label={contact('label')}
          title={contact('title')}
          intro={contact('intro')}
        >
          <ContactForm />
        </SiteSection>
      </main>
      <SiteFooter />
      <script
        type="application/ld+json"
        // JSON only; `<` is escaped so the text can never close the script tag.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structured).replace(/</g, '\\u003c') }}
      />
    </>
  );
}
