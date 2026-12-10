'use client';

import { EQUIPMENT_KINDS, type Quote } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';

import { buttonVariants } from '@/components/ui/button';
import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import {
  QUOTE_DEBOUNCE_MS,
  buildQuoteRequest,
  debounce,
  formatBRL,
  newConfiguratorSite,
  parseQuote,
  suggestedDevices,
  tierBreakdown,
  type ConfiguratorSite,
} from '@/lib/billing';
import { clientFetch } from '@/lib/client-api';
import { cn } from '@/lib/utils';

/**
 * Public configurator: sites and equipment in, suggested devices and a live monthly price out
 * (`POST /api/public/quote`, debounced; the server is the only source of the price).
 */
export function Configurator({ isOwner }: { isOwner: boolean }) {
  const t = useTranslations('Pricing.configurator');
  const eq = useTranslations('Billing.equipment');
  const locale = useLocale();
  const [sites, setSites] = useState<ConfiguratorSite[]>([newConfiguratorSite()]);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const fallback = t('siteFallback');

  const debounced = useMemo(
    () =>
      debounce((next: ConfiguratorSite[]) => {
        const mine = ++seq.current;
        void (async () => {
          const result = await clientFetch('/public/quote', {
            method: 'POST',
            body: buildQuoteRequest(next, fallback),
          });
          if (mine !== seq.current) return; // a newer request supersedes this one
          const parsed = result.ok ? parseQuote(result.data) : null;
          setLoading(false);
          setFailed(!parsed);
          if (parsed) setQuote(parsed);
        })();
      }, QUOTE_DEBOUNCE_MS),
    [fallback],
  );

  useEffect(() => {
    setLoading(true);
    debounced.call(sites);
  }, [sites, debounced]);
  useEffect(() => () => debounced.cancel(), [debounced]);

  const update = (i: number, patch: Partial<ConfiguratorSite>) =>
    setSites((prev) => prev.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const setCount = (i: number, kind: (typeof EQUIPMENT_KINDS)[number], text: string) => {
    const n = text === '' ? 0 : Math.min(50, Math.max(0, Math.trunc(Number(text)) || 0));
    setSites((prev) =>
      prev.map((s, j) => (j === i ? { ...s, equipment: { ...s.equipment, [kind]: n } } : s)),
    );
  };

  const localDevices = sites.reduce((sum, s) => sum + suggestedDevices(s), 0);
  const devices = quote && !loading ? quote.devices : localDevices;
  const lines = quote ? tierBreakdown(quote.pricing, quote.devices) : [];
  const cta = isOwner ? (
    <Link
      href={`/dashboard/billing?quantity=${Math.max(1, devices)}`}
      data-testid="cfg-checkout"
      className={cn(buttonVariants({ size: 'lg' }))}
    >
      {t('ctaCheckout')}
    </Link>
  ) : (
    <Link
      href="/#waitlist"
      data-testid="cfg-waitlist"
      className={cn(buttonVariants({ size: 'lg' }))}
    >
      {t('ctaWaitlist')}
    </Link>
  );

  return (
    <div
      data-testid="configurator"
      className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]"
    >
      <div className="grid gap-5">
        {sites.map((site, i) => (
          <fieldset
            key={i}
            data-testid={`cfg-site-card-${i}`}
            className="grid gap-4 border border-border bg-card p-5"
            style={{ borderRadius: 'var(--radius)' }}
          >
            <legend className="px-1 font-mono text-xs tracking-[0.14em] uppercase">
              {t('siteLegend', { n: i + 1 })}
            </legend>
            <div className="grid gap-1.5">
              <label
                htmlFor={`cfg-name-${i}`}
                className="font-mono text-xs tracking-[0.14em] uppercase"
              >
                {t('siteName')}
              </label>
              <input
                id={`cfg-name-${i}`}
                data-testid={`cfg-site-${i}`}
                value={site.name}
                maxLength={120}
                placeholder={t('siteNamePlaceholder')}
                onChange={(ev) => update(i, { name: ev.target.value })}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {EQUIPMENT_KINDS.map((kind) => (
                <div key={kind} className="grid gap-1.5">
                  <label htmlFor={`cfg-eq-${i}-${kind}`} className="text-sm">
                    {eq(kind)}
                  </label>
                  <input
                    id={`cfg-eq-${i}-${kind}`}
                    data-testid={`cfg-equipment-${i}-${kind}`}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={50}
                    step={1}
                    value={site.equipment[kind] === 0 ? '' : site.equipment[kind]}
                    placeholder="0"
                    onChange={(ev) => setCount(i, kind, ev.target.value)}
                    className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  />
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between gap-3">
              <p
                data-testid={`cfg-site-devices-${i}`}
                className="font-mono text-xs text-muted-foreground"
              >
                {t('siteDevices', {
                  count:
                    (!loading ? quote?.perSite[i]?.devices : undefined) ?? suggestedDevices(site),
                })}
              </p>
              {sites.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`cfg-remove-${i}`}
                  onClick={() => setSites((prev) => prev.filter((_, j) => j !== i))}
                >
                  {t('removeSite')}
                </Button>
              ) : null}
            </div>
          </fieldset>
        ))}
        <div>
          <Button
            type="button"
            variant="outline"
            data-testid="cfg-add-site"
            disabled={sites.length >= 50}
            onClick={() => setSites((prev) => [...prev, newConfiguratorSite()])}
          >
            {t('addSite')}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t('rule')}</p>
      </div>

      <aside
        aria-labelledby="cfg-summary-title"
        aria-busy={loading}
        className="grid h-fit gap-4 border border-border bg-card p-5 lg:sticky lg:top-20"
        style={{ borderRadius: 'var(--radius)' }}
      >
        <h2 id="cfg-summary-title" className="font-mono text-xs tracking-[0.18em] uppercase">
          {t('summary')}
        </h2>
        <dl className="grid gap-3">
          <div>
            <dt className="text-sm text-muted-foreground">{t('totalDevices')}</dt>
            <dd data-testid="cfg-total-devices" className="font-mono text-3xl tabular-nums">
              {devices}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-muted-foreground">{t('totalPrice')}</dt>
            <dd data-testid="cfg-total-price" className="font-mono text-3xl tabular-nums">
              {quote ? formatBRL(quote.monthlyCents, locale) : '—'}
            </dd>
          </div>
        </dl>
        <div aria-live="polite" className="min-h-5 text-xs text-muted-foreground">
          {failed ? (
            <span role="alert" className="text-state-alarm">
              {t('quoteError')}
            </span>
          ) : loading ? (
            t('updating')
          ) : null}
        </div>
        {quote && lines.length > 0 ? (
          <div data-testid="cfg-tiers" className="grid gap-2 text-sm">
            <p className="font-mono text-xs tracking-[0.14em] uppercase text-muted-foreground">
              {t('howPriced')}
            </p>
            <ul className="grid gap-1">
              {lines.map((line) => (
                <li key={line.from} className="flex justify-between gap-3">
                  <span>
                    {t('tierLine', {
                      devices: line.devices,
                      unit: formatBRL(line.unitCents, locale),
                    })}
                  </span>
                  <span className="font-mono tabular-nums">
                    {formatBRL(line.subtotalCents, locale)}
                  </span>
                </li>
              ))}
            </ul>
            {quote.pricing.illustrative ? (
              <p className="font-mono text-xs text-state-warning">{t('illustrative')}</p>
            ) : null}
          </div>
        ) : null}
        <p className="text-xs text-muted-foreground">{t('hardware')}</p>
        <div>{cta}</div>
      </aside>
    </div>
  );
}
