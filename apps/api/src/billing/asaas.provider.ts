import {
  centsToReais,
  httpsUrlOrNull,
  ProviderError,
  type CreateCustomerInput,
  type CreateSubscriptionInput,
  type PaymentProvider,
} from './provider.js';

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface AsaasOptions {
  /** Without trailing slash, e.g. `https://api-sandbox.asaas.com/v3`. */
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: FetchLike;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Asaas REST adapter (docs.asaas.com). Auth is the `access_token` header; the key is held in a
 * private field and is never logged, never put in an error message and never returned. Amounts
 * go out in reais with two decimals (`value: 49.9`), converted from our integer cents.
 */
export class AsaasProvider implements PaymentProvider {
  readonly name = 'asaas' as const;
  readonly #apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(options: AsaasOptions) {
    this.#apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  }

  async createCustomer(input: CreateCustomerInput): Promise<{ id: string }> {
    const body = await this.request('POST', '/customers', {
      name: input.name,
      cpfCnpj: input.cpfCnpj,
      email: input.email,
      externalReference: input.externalReference,
    });
    return { id: idOf(body, 'customer') };
  }

  async createSubscription(input: CreateSubscriptionInput): Promise<{ id: string }> {
    const body = await this.request('POST', '/subscriptions', {
      customer: input.customerId,
      billingType: input.billingType,
      value: centsToReais(input.valueCents),
      nextDueDate: input.nextDueDate,
      cycle: 'MONTHLY',
      description: `${input.description} (ref ${input.reference})`,
      externalReference: input.externalReference,
    });
    return { id: idOf(body, 'subscription') };
  }

  async updateSubscriptionValue(
    id: string,
    valueCents: number,
    updatePending: boolean,
  ): Promise<void> {
    await this.request('PUT', `/subscriptions/${encodeURIComponent(id)}`, {
      value: centsToReais(valueCents),
      updatePendingPayments: updatePending,
    });
  }

  async cancelSubscription(id: string): Promise<void> {
    await this.request('DELETE', `/subscriptions/${encodeURIComponent(id)}`);
  }

  async getPaymentUrl(paymentId: string): Promise<string | null> {
    const body = await this.request('GET', `/payments/${encodeURIComponent(paymentId)}`);
    const url = (body as { invoiceUrl?: unknown }).invoiceUrl;
    return httpsUrlOrNull(url);
  }

  private async request(method: string, path: string, payload?: unknown): Promise<unknown> {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          access_token: this.#apiKey,
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // Network failure or timeout: say which call, never the cause text (it may echo the URL).
      const timeout = error instanceof Error && error.name === 'TimeoutError';
      throw new ProviderError(
        `Asaas ${method} ${stripIds(path)} ${timeout ? 'timed out' : 'could not be reached'}`,
        undefined,
        [],
        true,
      );
    }
    const text = await response.text().catch(() => '');
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = {};
      }
    }
    if (!response.ok) {
      const errors = (data as { errors?: { description?: unknown }[] }).errors;
      const descriptions = Array.isArray(errors)
        ? errors.flatMap((e) => (typeof e?.description === 'string' ? [e.description] : []))
        : [];
      throw new ProviderError(
        `Asaas ${method} ${stripIds(path)} failed with ${response.status}`,
        response.status,
        descriptions,
        response.status >= 500 || response.status === 429,
      );
    }
    return data;
  }
}

/** `/subscriptions/sub_123` becomes `/subscriptions/:id` so error messages carry no identifiers. */
const stripIds = (path: string): string =>
  path.replace(/\/[^/]+$/, (m) => (m === path ? m : '/:id'));

function idOf(body: unknown, what: string): string {
  const id = (body as { id?: unknown } | null)?.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw new ProviderError(`Asaas returned a ${what} without an id`);
  }
  return id;
}
