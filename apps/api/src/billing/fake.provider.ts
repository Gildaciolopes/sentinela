import { Redis } from 'ioredis';
import {
  centsToReais,
  type CreateCustomerInput,
  type CreateSubscriptionInput,
  type PaymentProvider,
} from './provider.js';

export interface FakeCall {
  at: string;
  method:
    'createCustomer' | 'createSubscription' | 'updateSubscriptionValue' | 'cancelSubscription';
  /** The request as the gateway would see it (value in reais). No personal data beyond the input. */
  args: Record<string, unknown>;
}

/** Where the fake writes the calls it received, so a test can read them back. */
export interface CallRecorder {
  record(call: FakeCall): Promise<void>;
  list(): Promise<FakeCall[]>;
  clear(): Promise<void>;
}

export class MemoryCallRecorder implements CallRecorder {
  readonly calls: FakeCall[] = [];
  record(call: FakeCall): Promise<void> {
    this.calls.push(call);
    return Promise.resolve();
  }
  list(): Promise<FakeCall[]> {
    return Promise.resolve([...this.calls]);
  }
  clear(): Promise<void> {
    this.calls.length = 0;
    return Promise.resolve();
  }
}

const REDIS_KEY = 'sentinela:billing:fake:calls';
const KEEP = 500;

/**
 * Shared by the API and the worker process (the fake is used by both), so the e2e suite can read
 * from the API what the worker sent. Capped list; development and CI only.
 */
export class RedisCallRecorder implements CallRecorder {
  private redis?: Redis;
  constructor(private readonly redisUrl: string) {}

  private conn(): Redis {
    if (!this.redis) {
      this.redis = new Redis(this.redisUrl, { maxRetriesPerRequest: 2 });
      this.redis.on('error', () => undefined);
    }
    return this.redis;
  }
  async record(call: FakeCall): Promise<void> {
    await this.conn().lpush(REDIS_KEY, JSON.stringify(call));
    await this.conn().ltrim(REDIS_KEY, 0, KEEP - 1);
  }
  async list(): Promise<FakeCall[]> {
    const rows = await this.conn().lrange(REDIS_KEY, 0, KEEP - 1);
    return rows.reverse().map((r) => JSON.parse(r) as FakeCall);
  }
  async clear(): Promise<void> {
    await this.conn().del(REDIS_KEY);
  }
  close(): void {
    this.redis?.disconnect();
  }
}

/**
 * Deterministic in-process gateway for development, CI and tests: no network, ids derived from
 * the tenant (`cus_fake_<tenant>`, `sub_fake_<tenant>`), every call recorded. It never charges
 * anyone; the config refuses it in production.
 */
export class FakeProvider implements PaymentProvider {
  readonly name = 'fake' as const;

  constructor(private readonly recorder: CallRecorder = new MemoryCallRecorder()) {}

  async createCustomer(input: CreateCustomerInput): Promise<{ id: string }> {
    const id = `cus_fake_${input.externalReference}`;
    await this.recorder.record({
      at: new Date().toISOString(),
      method: 'createCustomer',
      args: { id, externalReference: input.externalReference, email: input.email },
    });
    return { id };
  }

  async createSubscription(input: CreateSubscriptionInput): Promise<{ id: string }> {
    const id = `sub_fake_${input.externalReference}`;
    await this.recorder.record({
      at: new Date().toISOString(),
      method: 'createSubscription',
      args: {
        id,
        customer: input.customerId,
        billingType: input.billingType,
        value: centsToReais(input.valueCents),
        nextDueDate: input.nextDueDate,
        cycle: 'MONTHLY',
        externalReference: input.externalReference,
        reference: input.reference,
      },
    });
    return { id };
  }

  async updateSubscriptionValue(
    id: string,
    valueCents: number,
    updatePending: boolean,
  ): Promise<void> {
    await this.recorder.record({
      at: new Date().toISOString(),
      method: 'updateSubscriptionValue',
      args: { id, value: centsToReais(valueCents), updatePendingPayments: updatePending },
    });
  }

  async cancelSubscription(id: string): Promise<void> {
    await this.recorder.record({
      at: new Date().toISOString(),
      method: 'cancelSubscription',
      args: { id },
    });
  }

  getPaymentUrl(paymentId: string): Promise<string | null> {
    return Promise.resolve(fakePaymentUrl(paymentId));
  }

  calls(): Promise<FakeCall[]> {
    return this.recorder.list();
  }

  clearCalls(): Promise<void> {
    return this.recorder.clear();
  }
}

export const fakePaymentUrl = (paymentId: string): string =>
  `https://pay.fake.sentinela.test/i/${encodeURIComponent(paymentId)}`;

export interface FakeEventSpec {
  eventId: string;
  type: string;
  subscriptionId: string;
  /** Our tenant id, as the subscription's externalReference. */
  tenantId: string;
  paymentId: string;
  valueCents: number;
  /** `YYYY-MM-DD`. */
  dueDate: string;
  /** Provider event time; default now. */
  dateCreated?: string;
}

/** A webhook body shaped like Asaas's, so the fake exercises the real intake and processor. */
export function fakeWebhookPayload(spec: FakeEventSpec): Record<string, unknown> {
  const dateCreated = spec.dateCreated ?? new Date().toISOString();
  if (spec.type.startsWith('SUBSCRIPTION_')) {
    return {
      id: spec.eventId,
      event: spec.type,
      dateCreated,
      subscription: { id: spec.subscriptionId, externalReference: spec.tenantId },
    };
  }
  return {
    id: spec.eventId,
    event: spec.type,
    dateCreated,
    payment: {
      id: spec.paymentId,
      subscription: spec.subscriptionId,
      externalReference: spec.tenantId,
      value: centsToReais(spec.valueCents),
      dueDate: spec.dueDate,
      invoiceUrl: fakePaymentUrl(spec.paymentId),
    },
  };
}
