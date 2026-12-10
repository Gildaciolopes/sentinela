'use client';

import type { CheckoutRequest, Invoice, SubscriptionView } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { HelpPanel } from '@/components/help-panel';
import { Panel } from '@/components/panel';
import { SelectField } from '@/components/site/lead-parts';
import { Button } from '@/components/ui/button';
import {
  billingErrorKey,
  canCheckout,
  digitsOnly,
  formatBRL,
  formatDueDate,
  isValidCpfCnpj,
  parseCount,
  parseSubscription,
  statusChipClass,
  validateAllocations,
  validateQuantity,
} from '@/lib/billing';
import { clientFetch } from '@/lib/client-api';
import { cn } from '@/lib/utils';

export interface SiteOption {
  id: string;
  name: string;
}

const BILLING_TYPES = ['UNDEFINED', 'PIX', 'BOLETO', 'CREDIT_CARD'] as const;

/** Owner billing page body: status, quantity, allocations, invoices, cancel or checkout, and help. */
export function BillingView({
  initial,
  sites,
  initialQuantity,
  defaultEmail,
  defaultName,
}: {
  initial: SubscriptionView;
  sites: SiteOption[];
  initialQuantity: number | null;
  defaultEmail: string;
  defaultName: string;
}) {
  const t = useTranslations('Billing');
  const locale = useLocale();
  const [sub, setSub] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  /** Adopts a SubscriptionView answer; falls back to re-reading `GET /billing`. */
  async function adopt(data: unknown): Promise<void> {
    const parsed = parseSubscription(data);
    if (parsed) {
      setSub(parsed);
      return;
    }
    const again = await clientFetch('/billing');
    const fresh = again.ok ? parseSubscription(again.data) : null;
    if (fresh) setSub(fresh);
  }

  const fail = (status: number, code: string) =>
    setError(t(`errors.${billingErrorKey(status, code)}`));

  const firstPayable = sub.invoices.find((i) => safePayUrl(i.paymentUrl) && isOpen(i));

  return (
    <div data-testid="billing-page" className="grid gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">{t('title')}</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{t('intro')}</p>
        </div>
        <span
          data-testid="billing-status"
          data-status={sub.status}
          className={cn(
            'inline-flex items-center border px-2.5 py-1 font-mono text-xs tracking-[0.14em] uppercase',
            statusChipClass(sub.status),
          )}
          style={{ borderRadius: 'var(--radius)' }}
        >
          {t(`status.${sub.status}`)}
        </span>
      </div>

      <FormError message={error} testId="billing-error" />

      {sub.status === 'PENDING' || firstPayable ? (
        <PayNotice invoice={firstPayable} pending={sub.status === 'PENDING'} />
      ) : null}

      {sub.status !== 'NONE' ? (
        <Panel title={t('summary')} titleId="billing-summary-title" testId="billing-summary">
          <dl className="grid gap-4 px-5 py-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">{t('devicesInPool')}</dt>
              <dd className="font-mono text-2xl tabular-nums">{sub.quantity}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('monthly')}</dt>
              <dd data-testid="billing-monthly" className="font-mono text-2xl tabular-nums">
                {formatBRL(sub.chargedCents ?? sub.monthlyCents, locale)}
              </dd>
              {sub.chargedCents !== null && sub.chargedCents !== sub.monthlyCents ? (
                <dd data-testid="billing-new-price" className="mt-1 text-xs text-muted-foreground">
                  {t('newPrice', { amount: formatBRL(sub.monthlyCents, locale) })}
                </dd>
              ) : null}
            </div>
            <div>
              <dt className="text-muted-foreground">{t('nextDue')}</dt>
              <dd data-testid="billing-next-due" className="font-mono text-2xl">
                {sub.nextDueDate ? formatDueDate(sub.nextDueDate, locale) : '—'}
              </dd>
            </div>
          </dl>
        </Panel>
      ) : null}

      {canCheckout(sub.status) ? (
        <CheckoutForm
          sites={sites}
          initialQuantity={initialQuantity}
          defaultEmail={defaultEmail}
          defaultName={defaultName}
          onDone={adopt}
          onError={fail}
          clearError={() => setError(null)}
        />
      ) : (
        <>
          <QuantityPanel
            sub={sub}
            onDone={adopt}
            onError={fail}
            clearError={() => setError(null)}
          />
          <AllocationEditor
            key={sub.allocations.map((a) => `${a.siteId}:${a.devices}`).join('|') + sub.quantity}
            sub={sub}
            onDone={adopt}
            onError={fail}
            clearError={() => setError(null)}
          />
        </>
      )}

      {sub.invoices.length > 0 ? <InvoicesTable invoices={sub.invoices} /> : null}

      {!canCheckout(sub.status) ? (
        <CancelPanel onDone={adopt} onError={fail} clearError={() => setError(null)} />
      ) : null}

      <HelpPanel />
    </div>
  );
}

/** A payment link is only ever followed when it is https (the API filters too; defence in depth). */
function safePayUrl(url: string | null | undefined): string | null {
  return url?.startsWith('https://') ? url : null;
}

function isOpen(invoice: Invoice): boolean {
  return invoice.status === 'PENDING' || invoice.status === 'OVERDUE';
}

function PayNotice({ invoice, pending }: { invoice: Invoice | undefined; pending: boolean }) {
  const t = useTranslations('Billing');
  return (
    <div
      data-testid="billing-pay"
      role="status"
      className="grid gap-2 border border-state-warning bg-state-warning-surface px-5 py-4 text-sm"
      style={{ borderRadius: 'var(--radius)' }}
    >
      <p>{pending ? t('pay.pendingText') : t('pay.openText')}</p>
      {safePayUrl(invoice?.paymentUrl) ? (
        <p>
          <a
            href={safePayUrl(invoice?.paymentUrl) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="billing-pay-link"
            className="font-medium underline underline-offset-4"
          >
            {t('pay.link')}
          </a>
        </p>
      ) : null}
    </div>
  );
}

interface ActionProps {
  onDone: (data: unknown) => Promise<void>;
  onError: (status: number, code: string) => void;
  clearError: () => void;
}

function QuantityPanel({
  sub,
  onDone,
  onError,
  clearError,
}: ActionProps & { sub: SubscriptionView }) {
  const t = useTranslations('Billing');
  const [text, setText] = useState(String(sub.quantity));
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<string | null>(null);
  const next = parseCount(text);
  const check = validateQuantity(next, sub.claimedDevices);
  const decreasing = check === 'ok' && next < sub.quantity;

  async function save() {
    if (busy || next === sub.quantity) return;
    clearError();
    if (check !== 'ok') {
      setLocal(t(`quantity.${check}`, { claimed: sub.claimedDevices }));
      return;
    }
    setLocal(null);
    setBusy(true);
    const result = await clientFetch('/billing/quantity', {
      method: 'PUT',
      body: { quantity: next },
    });
    setBusy(false);
    if (result.ok) await onDone(result.data);
    else onError(result.status, result.code);
  }

  return (
    <Panel
      title={t('quantity.title')}
      titleId="billing-quantity-title"
      testId="billing-quantity-panel"
    >
      <div className="grid gap-3 px-5 py-4">
        <div className="flex flex-wrap items-end gap-3">
          <FormField
            id="billing-quantity"
            testId="billing-quantity"
            label={t('quantity.label')}
            type="number"
            inputMode="numeric"
            min={Math.max(1, sub.claimedDevices)}
            max={1000}
            step={1}
            value={text}
            error={local}
            onChange={(e) => {
              setText(e.target.value);
              setLocal(null);
            }}
            className="w-32"
          />
          <Button
            type="button"
            data-testid="billing-quantity-save"
            disabled={busy || next === sub.quantity}
            onClick={() => void save()}
          >
            {busy ? t('saving') : t('quantity.save')}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {t('quantity.claimed', { claimed: sub.claimedDevices })}
        </p>
        {next > sub.quantity && check === 'ok' ? (
          <p data-testid="billing-quantity-note" className="text-xs text-muted-foreground">
            {t('quantity.increaseNote')}
          </p>
        ) : null}
        {decreasing ? (
          <p data-testid="billing-quantity-note" className="text-xs text-state-warning">
            {t('quantity.decreaseNote')}
          </p>
        ) : null}
        {sub.scheduledQuantity !== null && sub.scheduledQuantity !== sub.quantity ? (
          <p data-testid="billing-scheduled" className="text-sm">
            {t('quantity.scheduled', { quantity: sub.scheduledQuantity })}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

function AllocationEditor({
  sub,
  onDone,
  onError,
  clearError,
}: ActionProps & { sub: SubscriptionView }) {
  const t = useTranslations('Billing');
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(sub.allocations.map((a) => [a.siteId, String(a.devices)])),
  );
  const [busy, setBusy] = useState(false);
  const rows = sub.allocations.map((a) => ({
    siteId: a.siteId,
    devices: parseCount(draft[a.siteId] ?? ''),
    claimed: a.claimed,
  }));
  const check = validateAllocations(rows, sub.quantity);
  const changed = sub.allocations.some((a) => parseCount(draft[a.siteId] ?? '') !== a.devices);
  const free = sub.quantity - check.sum;

  async function save() {
    if (busy || !check.ok || !changed) return;
    clearError();
    setBusy(true);
    const result = await clientFetch('/billing/allocations', {
      method: 'PUT',
      body: { allocations: rows.map((r) => ({ siteId: r.siteId, devices: r.devices })) },
    });
    setBusy(false);
    if (result.ok) await onDone(result.data);
    else onError(result.status, result.code);
  }

  return (
    <Panel title={t('alloc.title')} titleId="billing-alloc-title" testId="billing-alloc-panel">
      <div className="grid gap-4 px-5 py-4">
        <p className="text-sm text-muted-foreground">{t('alloc.intro')}</p>
        {sub.allocations.length === 0 ? (
          <p className="text-sm">{t('alloc.noSites')}</p>
        ) : (
          <ul className="grid gap-3">
            {sub.allocations.map((a) => {
              const bad = check.invalid.includes(a.siteId) || check.belowClaimed.includes(a.siteId);
              return (
                <li key={a.siteId} className="flex flex-wrap items-center gap-3">
                  <label
                    htmlFor={`alloc-${a.siteId}`}
                    className="min-w-40 flex-1 text-sm font-medium"
                  >
                    {a.siteName}
                  </label>
                  <span className="font-mono text-xs text-muted-foreground">
                    {t('alloc.claimed', { claimed: a.claimed })}
                  </span>
                  <input
                    id={`alloc-${a.siteId}`}
                    data-testid={`billing-alloc-${a.siteId}`}
                    type="number"
                    inputMode="numeric"
                    min={a.claimed}
                    step={1}
                    value={draft[a.siteId] ?? ''}
                    aria-invalid={bad ? true : undefined}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [a.siteId]: e.target.value }))}
                    className="h-9 w-24 rounded-md border border-input bg-card px-3 font-mono text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-state-alarm"
                  />
                </li>
              );
            })}
          </ul>
        )}
        <p
          data-testid="billing-alloc-sum"
          aria-live="polite"
          className={cn(
            'font-mono text-xs',
            check.ok ? 'text-muted-foreground' : 'text-state-alarm',
          )}
        >
          {check.overPool
            ? t('alloc.over', { sum: check.sum, quantity: sub.quantity })
            : check.belowClaimed.length > 0
              ? t('alloc.belowClaimed')
              : check.invalid.length > 0
                ? t('alloc.invalid')
                : t('alloc.sum', { sum: check.sum, quantity: sub.quantity, free })}
        </p>
        <div>
          <Button
            type="button"
            data-testid="billing-alloc-save"
            disabled={busy || !check.ok || !changed}
            onClick={() => void save()}
          >
            {busy ? t('saving') : t('alloc.save')}
          </Button>
        </div>
      </div>
    </Panel>
  );
}

function InvoicesTable({ invoices }: { invoices: Invoice[] }) {
  const t = useTranslations('Billing.invoices');
  const locale = useLocale();
  return (
    <Panel title={t('title')} titleId="billing-invoices-title" testId="billing-invoices">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="font-mono text-xs tracking-[0.14em] uppercase text-muted-foreground">
            <tr>
              <th scope="col" className="px-5 py-3 font-normal">
                {t('due')}
              </th>
              <th scope="col" className="px-3 py-3 font-normal">
                {t('value')}
              </th>
              <th scope="col" className="px-3 py-3 font-normal">
                {t('status')}
              </th>
              <th scope="col" className="px-3 py-3 font-normal">
                {t('perSite')}
              </th>
              <th scope="col" className="px-5 py-3 font-normal">
                <span className="sr-only">{t('pay')}</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {invoices.map((inv) => (
              <tr key={inv.id} data-testid={`invoice-row-${inv.id}`} data-status={inv.status}>
                <td className="px-5 py-3 whitespace-nowrap">
                  {formatDueDate(inv.dueDate, locale)}
                </td>
                <td className="px-3 py-3 font-mono whitespace-nowrap tabular-nums">
                  {formatBRL(inv.valueCents, locale)}
                </td>
                <td className="px-3 py-3 whitespace-nowrap">
                  <span
                    className={cn(
                      'font-mono text-xs uppercase',
                      inv.status === 'OVERDUE' && 'text-state-alarm',
                      (inv.status === 'RECEIVED' || inv.status === 'CONFIRMED') && 'text-state-ok',
                    )}
                  >
                    {t(`state.${inv.status}`)}
                  </span>
                </td>
                <td className="px-3 py-3">
                  {inv.perSite.length === 0
                    ? '—'
                    : inv.perSite.map((s) => `${s.siteName}: ${s.devices}`).join(' · ')}
                </td>
                <td className="px-5 py-3 text-right whitespace-nowrap">
                  {safePayUrl(inv.paymentUrl) && isOpen(inv) ? (
                    <a
                      href={safePayUrl(inv.paymentUrl) ?? undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid={`invoice-pay-${inv.id}`}
                      className="underline underline-offset-4"
                    >
                      {t('pay')}
                    </a>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function CancelPanel({ onDone, onError, clearError }: ActionProps) {
  const t = useTranslations('Billing.cancel');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  async function cancel() {
    if (busy) return;
    clearError();
    setBusy(true);
    const result = await clientFetch('/billing/cancel', { method: 'POST' });
    setBusy(false);
    setConfirming(false);
    if (result.ok) await onDone(result.data);
    else onError(result.status, result.code);
  }

  return (
    <Panel title={t('title')} titleId="billing-cancel-title" testId="billing-cancel-panel">
      <div className="grid gap-3 px-5 py-4">
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
        {confirming ? (
          <div
            role="alertdialog"
            aria-labelledby="billing-cancel-question"
            className="grid gap-3 border border-state-alarm bg-state-alarm-surface p-4"
            style={{ borderRadius: 'var(--radius)' }}
          >
            <p id="billing-cancel-question" className="text-sm">
              {t('confirmText')}
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid="billing-cancel-confirm"
                disabled={busy}
                onClick={() => void cancel()}
              >
                {busy ? t('canceling') : t('confirm')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setConfirming(false)}
              >
                {t('keep')}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button
              type="button"
              variant="outline"
              data-testid="billing-cancel"
              onClick={() => setConfirming(true)}
            >
              {t('start')}
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}

type CheckoutField = 'quantity' | 'alloc' | 'name' | 'cpf' | 'email';

function CheckoutForm({
  sites,
  initialQuantity,
  defaultEmail,
  defaultName,
  onDone,
  onError,
  clearError,
}: ActionProps & {
  sites: SiteOption[];
  initialQuantity: number | null;
  defaultEmail: string;
  defaultName: string;
}) {
  const t = useTranslations('Billing.checkout');
  const base = useId();
  const startQuantity =
    initialQuantity && initialQuantity > 0 ? Math.min(initialQuantity, 1000) : 1;
  const [quantity, setQuantity] = useState(String(startQuantity));
  const [alloc, setAlloc] = useState<Record<string, string>>(() =>
    Object.fromEntries(sites.map((s, i) => [s.id, i === 0 ? String(startQuantity) : '0'])),
  );
  const [billingType, setBillingType] = useState<(typeof BILLING_TYPES)[number]>('UNDEFINED');
  const [name, setName] = useState(defaultName);
  const [cpf, setCpf] = useState('');
  const [email, setEmail] = useState(defaultEmail);
  const [errors, setErrors] = useState<Partial<Record<CheckoutField, string>>>({});
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    clearError();
    const qty = parseCount(quantity);
    const rows = sites.map((s) => ({
      siteId: s.id,
      devices: parseCount(alloc[s.id] ?? ''),
      claimed: 0,
    }));
    const found: Partial<Record<CheckoutField, string>> = {};
    if (validateQuantity(qty, 0) !== 'ok') found.quantity = t('errors.quantity');
    else if (!validateAllocations(rows, qty).ok) found.alloc = t('errors.alloc');
    if (name.trim().length < 2) found.name = t('errors.name');
    if (!isValidCpfCnpj(cpf)) found.cpf = t('errors.cpf');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) found.email = t('errors.email');
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    const body: CheckoutRequest = {
      quantity: qty,
      allocations: rows.map((r) => ({ siteId: r.siteId, devices: r.devices })),
      billingType,
      customer: { name: name.trim(), cpfCnpj: digitsOnly(cpf), email: email.trim() },
    };
    setBusy(true);
    const result = await clientFetch('/billing/checkout', { method: 'POST', body });
    setBusy(false);
    if (result.ok) await onDone(result.data);
    else onError(result.status, result.code);
  }

  const qty = parseCount(quantity);
  const sum = sites.reduce((acc, s) => acc + (parseCount(alloc[s.id] ?? '') || 0), 0);
  return (
    <Panel title={t('title')} titleId="checkout-title" testId="checkout-panel">
      <form
        noValidate
        onSubmit={onSubmit}
        data-testid="checkout-form"
        aria-busy={busy}
        className="grid gap-5 px-5 py-4"
      >
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
        <FormField
          id={`${base}-quantity`}
          testId="checkout-quantity"
          label={t('quantity')}
          hint={t('quantityHint')}
          type="number"
          inputMode="numeric"
          min={1}
          max={1000}
          step={1}
          value={quantity}
          error={errors.quantity}
          onChange={(e) => setQuantity(e.target.value)}
          className="w-32"
        />

        <fieldset className="grid gap-3">
          <legend className="font-mono text-xs tracking-[0.14em] uppercase">
            {t('allocations')}
          </legend>
          {sites.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('noSites')}</p>
          ) : (
            sites.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center gap-3">
                <label htmlFor={`${base}-alloc-${s.id}`} className="min-w-40 flex-1 text-sm">
                  {s.name}
                </label>
                <input
                  id={`${base}-alloc-${s.id}`}
                  data-testid={`checkout-alloc-${s.id}`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={alloc[s.id] ?? ''}
                  aria-invalid={errors.alloc ? true : undefined}
                  onChange={(e) => setAlloc((prev) => ({ ...prev, [s.id]: e.target.value }))}
                  className="h-9 w-24 rounded-md border border-input bg-card px-3 font-mono text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-state-alarm"
                />
              </div>
            ))
          )}
          <p
            className={cn(
              'font-mono text-xs',
              errors.alloc ? 'text-state-alarm' : 'text-muted-foreground',
            )}
          >
            {errors.alloc ?? t('allocSum', { sum, quantity: Number.isNaN(qty) ? 0 : qty })}
          </p>
        </fieldset>

        <SelectField
          id={`${base}-type`}
          testId="checkout-billing-type"
          label={t('billingType')}
          value={billingType}
          onChange={(e) => setBillingType(e.target.value as (typeof BILLING_TYPES)[number])}
        >
          {BILLING_TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`types.${type}`)}
            </option>
          ))}
        </SelectField>

        <div className="grid gap-5 sm:grid-cols-2">
          <FormField
            id={`${base}-name`}
            testId="checkout-name"
            label={t('name')}
            autoComplete="name"
            value={name}
            error={errors.name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
          <FormField
            id={`${base}-cpf`}
            testId="checkout-cpf"
            label={t('cpfCnpj')}
            hint={t('cpfCnpjHint')}
            inputMode="numeric"
            autoComplete="off"
            value={cpf}
            error={errors.cpf}
            maxLength={18}
            onChange={(e) => setCpf(e.target.value)}
          />
          <FormField
            id={`${base}-email`}
            testId="checkout-email"
            label={t('email')}
            type="email"
            autoComplete="email"
            value={email}
            error={errors.email}
            maxLength={254}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>

        <div>
          <Button type="submit" size="lg" data-testid="checkout-submit" disabled={busy}>
            {busy ? t('submitting') : t('submit')}
          </Button>
        </div>
      </form>
    </Panel>
  );
}
