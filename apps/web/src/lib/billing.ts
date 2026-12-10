/**
 * Pure helpers for billing: allocation checks, CPF/CNPJ digits, the configurator request, the
 * debounce used for the live quote, status tokens and error keys. Unit-tested without a browser.
 */
import {
  DEVICES_PER_EQUIPMENT,
  EQUIPMENT_KINDS,
  PricingSchema,
  QuestionOutputSchema,
  QuoteSchema,
  SubscriptionViewSchema,
  type ConfiguratorRequest,
  type EquipmentKind,
  type Pricing,
  type Quote,
  type QuestionOutput,
  type SubscriptionStatus,
  type SubscriptionView,
} from '@sentinela/schemas';

// --- status ------------------------------------------------------------------------------------

export type StatusToken = 'ok' | 'warning' | 'alarm' | 'muted';

/** Semantic token of a subscription status. State is never carried by colour alone (label too). */
export function statusToken(status: SubscriptionStatus): StatusToken {
  switch (status) {
    case 'ACTIVE':
      return 'ok';
    case 'PENDING':
      return 'warning';
    case 'OVERDUE':
      return 'alarm';
    default:
      return 'muted';
  }
}

const CHIP: Record<StatusToken, string> = {
  ok: 'border-state-ok bg-state-ok-surface text-state-ok',
  warning: 'border-state-warning bg-state-warning-surface text-state-warning',
  alarm: 'border-state-alarm bg-state-alarm-surface text-state-alarm',
  muted: 'border-border bg-muted text-muted-foreground',
};

export function statusChipClass(status: SubscriptionStatus): string {
  return CHIP[statusToken(status)];
}

/** Checkout is offered when there is no live subscription. */
export function canCheckout(status: SubscriptionStatus): boolean {
  return status === 'NONE' || status === 'CANCELED';
}

// --- allocations -------------------------------------------------------------------------------

export interface AllocationRow {
  siteId: string;
  devices: number;
  claimed: number;
}

export interface AllocationCheck {
  ok: boolean;
  sum: number;
  /** The sum exceeds the pool. */
  overPool: boolean;
  /** Sites whose value is not a whole number >= 0. */
  invalid: string[];
  /** Sites allocated below what they already claim. */
  belowClaimed: string[];
}

/** The pool is `quantity`; allocations sum to at most that, and never below a site's claimed devices. */
export function validateAllocations(
  rows: readonly AllocationRow[],
  quantity: number,
): AllocationCheck {
  const invalid: string[] = [];
  const belowClaimed: string[] = [];
  let sum = 0;
  for (const row of rows) {
    if (!Number.isInteger(row.devices) || row.devices < 0) {
      invalid.push(row.siteId);
      continue;
    }
    sum += row.devices;
    if (row.devices < row.claimed) belowClaimed.push(row.siteId);
  }
  const overPool = sum > quantity;
  return {
    ok: !overPool && invalid.length === 0 && belowClaimed.length === 0,
    sum,
    overPool,
    invalid,
    belowClaimed,
  };
}

/** Text of a number input to a whole number; empty or garbage is NaN (reported as invalid). */
export function parseCount(text: string): number {
  return /^\d{1,4}$/.test(text.trim()) ? Number(text) : Number.NaN;
}

export type QuantityCheck = 'ok' | 'invalid' | 'belowClaimed' | 'tooMany';

/** A new pool size: 1..1000 and not below the devices already claimed. */
export function validateQuantity(quantity: number, claimed: number): QuantityCheck {
  if (!Number.isInteger(quantity) || quantity < 1) return 'invalid';
  if (quantity > 1000) return 'tooMany';
  if (quantity < claimed) return 'belowClaimed';
  return 'ok';
}

// --- CPF / CNPJ --------------------------------------------------------------------------------

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

function checkDigit(digits: number[], weights: number[]): number {
  const sum = digits.reduce((acc, d, i) => acc + d * weights[i]!, 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

export function isValidCpf(value: string): boolean {
  if (!/^\d{11}$/.test(value) || /^(\d)\1{10}$/.test(value)) return false;
  const d = [...value].map(Number);
  const first = checkDigit(d.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(d.slice(0, 10), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d[9] === first && d[10] === second;
}

export function isValidCnpj(value: string): boolean {
  if (!/^\d{14}$/.test(value) || /^(\d)\1{13}$/.test(value)) return false;
  const d = [...value].map(Number);
  const first = checkDigit(d.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigit(d.slice(0, 13), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d[12] === first && d[13] === second;
}

/** Valid CPF (11 digits) or CNPJ (14 digits), check digits included. Punctuation is ignored. */
export function isValidCpfCnpj(value: string): boolean {
  const digits = digitsOnly(value);
  if (digits.length === 11) return isValidCpf(digits);
  if (digits.length === 14) return isValidCnpj(digits);
  return false;
}

// --- configurator ------------------------------------------------------------------------------

export type EquipmentCounts = Record<EquipmentKind, number>;

export interface ConfiguratorSite {
  name: string;
  equipment: EquipmentCounts;
}

export function emptyCounts(): EquipmentCounts {
  return Object.fromEntries(EQUIPMENT_KINDS.map((k) => [k, 0])) as EquipmentCounts;
}

export function newConfiguratorSite(name = ''): ConfiguratorSite {
  return { name, equipment: emptyCounts() };
}

const clampCount = (n: number) =>
  Number.isFinite(n) ? Math.min(50, Math.max(0, Math.trunc(n))) : 0;

/** Devices suggested for one site (same rule as the API's quote; used until the quote arrives). */
export function suggestedDevices(site: ConfiguratorSite): number {
  return EQUIPMENT_KINDS.reduce(
    (sum, kind) => sum + clampCount(site.equipment[kind]) * DEVICES_PER_EQUIPMENT[kind],
    0,
  );
}

/** Body of `POST /public/quote`; an unnamed site gets `fallbackName N`. */
export function buildQuoteRequest(
  sites: readonly ConfiguratorSite[],
  fallbackName = 'Site',
): ConfiguratorRequest {
  return {
    sites: sites.slice(0, 50).map((site, i) => ({
      name: site.name.trim().slice(0, 120) || `${fallbackName} ${i + 1}`,
      equipment: EQUIPMENT_KINDS.map((kind) => ({
        kind,
        count: clampCount(site.equipment[kind]),
      })).filter((e) => e.count > 0),
    })),
  };
}

export interface TierLine {
  from: number;
  to: number | null;
  unitCents: number;
  /** Devices of the total that fall in this tier (marginal pricing). */
  devices: number;
  subtotalCents: number;
}

/** How a device total is priced tier by tier; tiers with no device are left out. */
export function tierBreakdown(pricing: Pricing, devices: number): TierLine[] {
  return pricing.tiers
    .map((tier) => {
      const top = tier.to === null ? devices : Math.min(devices, tier.to);
      const count = Math.max(0, top - tier.from + 1);
      return { ...tier, devices: count, subtotalCents: count * tier.unitCents };
    })
    .filter((line) => line.devices > 0);
}

export function parseQuote(body: unknown): Quote | null {
  const parsed = QuoteSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export function parsePricing(body: unknown): Pricing | null {
  const parsed = PricingSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export function parseSubscription(body: unknown): SubscriptionView | null {
  const parsed = SubscriptionViewSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export interface Debounced<A extends unknown[]> {
  call: (...args: A) => void;
  cancel: () => void;
}

/** Trailing debounce: only the last call within `ms` runs. */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): Debounced<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call: (...args) => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        fn(...args);
      }, ms);
    },
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

export const QUOTE_DEBOUNCE_MS = 400;

// --- formatting --------------------------------------------------------------------------------

export function formatBRL(cents: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: 'BRL' }).format(
      cents / 100,
    );
  } catch {
    return `R$ ${(cents / 100).toFixed(2)}`;
  }
}

export function formatDueDate(isoDate: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
      new Date(`${isoDate}T00:00:00Z`),
    );
  } catch {
    return isoDate;
  }
}

// --- errors and help ---------------------------------------------------------------------------

export type BillingErrorKey =
  'poolFull' | 'belowClaimed' | 'conflict' | 'forbidden' | 'rateLimit' | 'validation' | 'generic';

/** Key under `Billing.errors` for a failed call. */
export function billingErrorKey(status: number, code: string): BillingErrorKey {
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rateLimit';
  if (status === 409) {
    if (/POOL_FULL/i.test(code)) return 'poolFull';
    if (/BELOW|CLAIMED/i.test(code)) return 'belowClaimed';
    return 'conflict';
  }
  if (status === 400 || status === 422 || code === 'VALIDATION') return 'validation';
  return 'generic';
}

export type HelpStatus = 'pending' | 'answered' | 'failed' | 'budget_exceeded';
export interface HelpJob {
  status: HelpStatus;
  answer: QuestionOutput | null;
}

const HELP_STATUSES: readonly string[] = ['pending', 'answered', 'failed', 'budget_exceeded'];

/** The help job as the API returns it (QuestionSchema-like: status + answer). */
export function parseHelpJob(body: unknown): HelpJob | null {
  const raw = body as { status?: unknown; answer?: unknown } | null;
  if (!raw || typeof raw.status !== 'string' || !HELP_STATUSES.includes(raw.status)) return null;
  const answer = QuestionOutputSchema.safeParse(raw.answer);
  return { status: raw.status as HelpStatus, answer: answer.success ? answer.data : null };
}

/** `{ subscriptionStatus }` of `GET /billing/notice`. */
export function parseNotice(body: unknown): SubscriptionStatus | null {
  const status = (body as { subscriptionStatus?: unknown } | null)?.subscriptionStatus;
  return typeof status === 'string' &&
    ['NONE', 'PENDING', 'ACTIVE', 'OVERDUE', 'CANCELED'].includes(status)
    ? (status as SubscriptionStatus)
    : null;
}
