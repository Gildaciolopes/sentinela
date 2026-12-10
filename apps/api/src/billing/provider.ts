/**
 * The payment gateway, behind an interface so it can be replaced. Amounts are integer BRL cents
 * everywhere in this code base; an adapter converts to the gateway's unit at the edge.
 */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

export type ProviderBillingType = 'UNDEFINED' | 'PIX' | 'BOLETO' | 'CREDIT_CARD';

export interface CreateCustomerInput {
  name: string;
  cpfCnpj: string;
  email: string;
  /** Our tenant id. */
  externalReference: string;
}

export interface CreateSubscriptionInput {
  customerId: string;
  billingType: ProviderBillingType;
  valueCents: number;
  /** `YYYY-MM-DD`. */
  nextDueDate: string;
  description: string;
  /** Our tenant id: charges and webhooks carry it back. */
  externalReference: string;
  /**
   * Our subscription row id, written into the gateway's description so an orphaned gateway
   * subscription (created, but our write failed) can be traced back to its reservation.
   */
  reference: string;
}

export interface PaymentProvider {
  readonly name: 'fake' | 'asaas';
  createCustomer(input: CreateCustomerInput): Promise<{ id: string }>;
  createSubscription(input: CreateSubscriptionInput): Promise<{ id: string }>;
  /**
   * Changes the recurring amount. `updatePending` also rewrites the charges already generated and
   * not yet paid (Asaas `updatePendingPayments`); otherwise only future charges change.
   */
  updateSubscriptionValue(id: string, valueCents: number, updatePending: boolean): Promise<void>;
  cancelSubscription(id: string): Promise<void>;
  /** The hosted payment page (Pix QR, boleto or card) of one charge. */
  getPaymentUrl(paymentId: string): Promise<string | null>;
}

/** A gateway failure. `message` never contains credentials or personal data. */
export class ProviderError extends Error {
  constructor(
    message: string,
    /** HTTP status of the gateway, when it answered. */
    readonly status?: number,
    /** The gateway's own error descriptions (no personal data in them). */
    readonly descriptions: readonly string[] = [],
    /** True when retrying later can help (network, timeout, 5xx, 429). */
    readonly transient = false,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Cents to the decimal string the gateway wants: `4900` becomes `49.00`. Pure integer math. */
export function centsToReais(cents: number): number {
  if (!Number.isInteger(cents) || cents < 0) throw new RangeError('cents must be a whole number');
  return Number((cents / 100).toFixed(2));
}

/** A gateway amount in reais to integer cents (rounded: `49.9` is 4990 cents). */
export function reaisToCents(reais: number): number {
  return Math.round(reais * 100);
}

/** A provider URL we store or show: only `https:`; anything else (or unparsable) is null. */
export function httpsUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}
