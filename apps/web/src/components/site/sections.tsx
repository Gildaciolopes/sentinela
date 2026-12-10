import { getLocale, getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import type { ReactNode } from 'react';

import { Owl } from '@/components/owl';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { REPO_URL, sitePath } from '@/lib/site-seo';
import { cn } from '@/lib/utils';

/** One landing section: spec-sheet label, heading, optional intro and the content. */
export function SiteSection({
  id,
  label,
  title,
  intro,
  tone = 'plain',
  aside,
  split = false,
  children,
}: {
  id: string;
  label: string;
  title: string;
  intro?: string;
  tone?: 'plain' | 'muted';
  aside?: ReactNode;
  /** Heading on the left, content on the right (forms), from `lg` up. */
  split?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className={cn('border-t border-border py-16 sm:py-24', tone === 'muted' && 'bg-muted')}
    >
      <div
        className={cn(
          'gutter mx-auto w-full max-w-6xl',
          split && 'lg:grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16',
        )}
      >
        <div className="flex items-start justify-between gap-6">
          <div className="max-w-3xl">
            <p className="font-mono text-xs tracking-[0.18em] text-muted-foreground uppercase">
              {label}
            </p>
            <h2
              id={`${id}-title`}
              className="mt-3 text-2xl font-semibold tracking-tight text-balance sm:text-4xl"
            >
              {title}
            </h2>
            {intro ? (
              <p className="mt-4 max-w-2xl text-base text-muted-foreground sm:text-lg">{intro}</p>
            ) : null}
          </div>
          {aside}
        </div>
        <div className={cn('mt-10 sm:mt-12', split && 'lg:mt-0')}>{children}</div>
      </div>
    </section>
  );
}

export async function ProblemSection() {
  const t = await getTranslations('Landing.problem');
  const locale = await getLocale();
  const reading = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(11.8);

  return (
    <SiteSection id="problem" label={t('label')} title={t('title')} intro={t('intro')}>
      <div className="grid gap-10 lg:grid-cols-[1.1fr_1fr] lg:gap-14">
        <ul className="grid gap-px border border-border bg-border">
          {(['p1', 'p2', 'p3'] as const).map((key, i) => (
            <li key={key} className="grid gap-1 bg-background p-5 sm:grid-cols-[3rem_1fr]">
              <span className="font-mono text-xs text-muted-foreground">{`0${i + 1}`}</span>
              <div>
                <h3 className="text-lg font-medium">{t(`${key}Title`)}</h3>
                <p className="mt-1 text-muted-foreground">{t(`${key}Text`)}</p>
              </div>
            </li>
          ))}
        </ul>
        <figure
          data-testid="example-reading"
          aria-label={t('exampleLabel')}
          className="self-start border border-border bg-state-alarm-surface p-5 text-foreground"
        >
          <div className="flex items-center justify-between font-mono text-xs tracking-[0.14em] uppercase">
            <span>03:12 · {t('exampleWhere')}</span>
            <span className="border border-foreground px-1.5 py-0.5">{t('exampleTag')}</span>
          </div>
          <p className="mt-6 font-dot text-6xl font-bold tracking-tight text-state-alarm sm:text-7xl">
            {reading}
            <span className="ml-2 text-3xl sm:text-4xl">°C</span>
          </p>
          <p className="mt-3 font-mono text-xs tracking-wide">{t('exampleLimit')}</p>
        </figure>
      </div>
    </SiteSection>
  );
}

const HOW_STEPS = [
  { key: 's1', status: 'statusDev' },
  { key: 's2', status: 'statusSim' },
  { key: 's3', status: 'statusSim' },
  { key: 's4', status: 'statusSim' },
] as const;

export async function HowSection() {
  const t = await getTranslations('Landing.how');
  return (
    <SiteSection id="how" tone="muted" label={t('label')} title={t('title')} intro={t('intro')}>
      <ol className="grid border-t border-l border-border bg-background sm:grid-cols-2 lg:grid-cols-4">
        {HOW_STEPS.map(({ key, status }, i) => (
          <li
            key={key}
            data-testid={`how-${key}`}
            className="flex flex-col gap-3 border-r border-b border-border p-5"
          >
            <span className="font-mono text-xs text-muted-foreground">{`0${i + 1} / 04`}</span>
            <h3 className="text-lg font-medium">{t(`${key}Title`)}</h3>
            <p className="text-sm text-muted-foreground">{t(`${key}Text`)}</p>
            <p
              className={cn(
                'mt-auto w-fit px-2 py-1 font-mono text-xs',
                status === 'statusSim'
                  ? 'bg-state-ok-surface text-state-ok'
                  : 'bg-state-warning-surface text-state-warning',
              )}
            >
              {t(status)}
            </p>
          </li>
        ))}
      </ol>
    </SiteSection>
  );
}

const WHO_ITEMS = ['bakery', 'restaurant', 'market', 'ice_cream'] as const;

export async function WhoSection() {
  const t = await getTranslations('Landing.who');
  return (
    <SiteSection id="who" label={t('label')} title={t('title')} intro={t('intro')}>
      <ul className="grid border-t border-l border-border sm:grid-cols-2 lg:grid-cols-4">
        {WHO_ITEMS.map((key) => (
          <li key={key} className="border-r border-b border-border p-5">
            <h3 className="text-lg font-medium">{t(key)}</h3>
            <p className="mt-2 text-sm text-muted-foreground">{t(`${key}Text`)}</p>
          </li>
        ))}
      </ul>
      <p className="mt-6 max-w-2xl text-sm text-muted-foreground">{t('note')}</p>
    </SiteSection>
  );
}

const FAQ_KEYS = ['1', '2', '3', '4', '5', '6'] as const;

export async function FaqSection() {
  const t = await getTranslations('Landing.faq');
  return (
    <SiteSection
      id="faq"
      tone="muted"
      label={t('label')}
      title={t('title')}
      aside={
        // The one place the owl appears: calm, small, nowhere near an alarm.
        <span className="hidden shrink-0 text-foreground sm:block">
          <Owl mood="calm" size={56} />
        </span>
      }
    >
      <div className="max-w-3xl border-t border-border">
        {FAQ_KEYS.map((n) => (
          <details key={n} className="group border-b border-border py-4" data-testid={`faq-${n}`}>
            <summary className="flex min-h-9 cursor-pointer list-none items-center justify-between gap-4 text-base font-medium [&::-webkit-details-marker]:hidden">
              {t(`q${n}`)}
              <span
                aria-hidden="true"
                className="font-mono text-lg text-muted-foreground group-open:hidden"
              >
                +
              </span>
              <span
                aria-hidden="true"
                className="hidden font-mono text-lg text-muted-foreground group-open:inline"
              >
                −
              </span>
            </summary>
            <p className="mt-3 max-w-2xl text-muted-foreground">{t(`a${n}`)}</p>
          </details>
        ))}
      </div>
    </SiteSection>
  );
}

export async function SiteFooter() {
  const t = await getTranslations('Landing.footer');
  const locale = (await getLocale()) as Locale;
  return (
    <footer className="border-t border-border py-10" data-testid="site-footer">
      <div className="gutter mx-auto flex w-full max-w-6xl flex-col gap-6 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="font-mono text-xs tracking-[0.24em] uppercase">Sentinela</p>
          <p className="mt-2 max-w-sm text-sm text-muted-foreground">{t('tagline')}</p>
        </div>
        <ul className="flex flex-col gap-1 text-sm sm:items-end">
          <li>
            <a
              href={REPO_URL}
              rel="noopener noreferrer"
              className="flex min-h-9 items-center underline underline-offset-4"
            >
              {t('source')}
            </a>
          </li>
          <li>
            {/* The privacy slug is translated, so the href is already complete: plain link. */}
            <NextLink
              href={sitePath('privacy', locale)}
              data-testid="footer-privacy"
              className="flex min-h-9 items-center underline underline-offset-4"
            >
              {t('privacy')}
            </NextLink>
          </li>
          <li>
            <Link href="/status" className="flex min-h-9 items-center underline underline-offset-4">
              {t('status')}
            </Link>
          </li>
          <li>
            <Link href="/login" className="flex min-h-9 items-center underline underline-offset-4">
              {t('login')}
            </Link>
          </li>
        </ul>
      </div>
    </footer>
  );
}
