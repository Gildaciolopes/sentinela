import type { Pricing } from '@sentinela/schemas';
import { getLocale, getTranslations } from 'next-intl/server';
import NextLink from 'next/link';

import { SiteSection } from '@/components/site/sections';
import { buttonVariants } from '@/components/ui/button';
import type { Locale } from '@/i18n/routing';
import { serverFetchRaw } from '@/lib/api';
import { formatBRL, parsePricing } from '@/lib/billing';
import { sitePath } from '@/lib/site-seo';
import { cn } from '@/lib/utils';

/** Tier table of a pricing answer. Reused by the landing section and the configurator page. */
export async function PricingTable({ pricing }: { pricing: Pricing }) {
  const t = await getTranslations('Pricing');
  const locale = await getLocale();
  return (
    <div className="grid gap-3">
      <div
        className="overflow-x-auto border border-border"
        style={{ borderRadius: 'var(--radius)' }}
      >
        <table data-testid="pricing-table" className="w-full text-left text-sm">
          <caption className="sr-only">{t('tableCaption')}</caption>
          <thead className="bg-muted font-mono text-xs tracking-[0.14em] uppercase">
            <tr>
              <th scope="col" className="px-4 py-3 font-normal">
                {t('colRange')}
              </th>
              <th scope="col" className="px-4 py-3 text-right font-normal">
                {t('colUnit')}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {pricing.tiers.map((tier) => (
              <tr key={tier.from} data-testid={`pricing-tier-${tier.from}`}>
                <th scope="row" className="px-4 py-3 font-normal">
                  {tier.to === null
                    ? t('rangeOpen', { from: tier.from })
                    : t('range', { from: tier.from, to: tier.to })}
                </th>
                <td className="px-4 py-3 text-right font-mono tabular-nums">
                  {formatBRL(tier.unitCents, locale)}
                  <span className="text-muted-foreground"> {t('perDevice')}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pricing.illustrative ? (
        <p data-testid="pricing-illustrative" className="font-mono text-xs text-state-warning">
          {t('illustrative')}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">{t('marginalNote')}</p>
    </div>
  );
}

/** Landing section `#pricing`: public tiers (from `GET /api/public/pricing`) and the configurator link. */
export async function PricingSection() {
  const t = await getTranslations('Pricing');
  const locale = (await getLocale()) as Locale;
  const raw = await serverFetchRaw('/public/pricing');
  const pricing = raw.status === 200 ? parsePricing(raw.body) : null;
  return (
    <SiteSection id="pricing" label={t('label')} title={t('title')} intro={t('intro')} split>
      <div className="grid gap-6">
        {pricing ? (
          <PricingTable pricing={pricing} />
        ) : (
          <p className="text-sm text-muted-foreground">{t('unavailable')}</p>
        )}
        <div>
          <NextLink
            href={sitePath('pricing', locale)}
            data-testid="pricing-configurator-link"
            className={cn(buttonVariants({ size: 'lg' }))}
          >
            {t('configure')}
          </NextLink>
        </div>
      </div>
    </SiteSection>
  );
}
