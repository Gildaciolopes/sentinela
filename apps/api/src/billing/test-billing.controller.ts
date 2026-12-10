import { randomBytes } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../auth/actor.js';
import { notFound } from '../common/api-error.js';
import { parse } from '../common/parse.js';
import { CONFIG, type Config } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import { BillingPlatformStore } from './billing-platform.store.js';
import { addDays, isoDay, todayUtc } from './cycle.js';
import { fakeWebhookPayload, FakeProvider, type FakeCall } from './fake.provider.js';
import { PAYMENT_PROVIDER, type PaymentProvider } from './provider.js';
import { WebhookService } from './webhook.service.js';

/** Test hooks exist only with the fake provider outside production. */
export function testHooksEnabled(config: Pick<Config, 'billing' | 'production'>): boolean {
  return config.billing.provider === 'fake' && !config.production;
}

const EmitSchema = z.object({
  tenantId: z.string().min(1),
  type: z.string().min(1).max(80),
  /** Default: a new payment id. Reuse one to act on the same charge. */
  paymentId: z.string().min(1).max(100).optional(),
  valueCents: z.number().int().min(0).optional(),
  /** `YYYY-MM-DD`; default: three days from now. */
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** Default: new. Reuse one to send a duplicate. */
  eventId: z.string().min(1).max(100).optional(),
  /** Provider event time, to test ordering. */
  dateCreated: z.string().max(40).optional(),
});

/**
 * Test-only: lets the e2e suite play the payment provider. It builds a webhook body shaped like
 * Asaas's for a tenant's subscription and sends it through the same intake as the real endpoint
 * (store, queue, worker), minus the token. 404 unless BILLING_PROVIDER=fake and NODE_ENV is not
 * production; PLATFORM only.
 */
@Controller('test/billing')
export class TestBillingController {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(WebhookService) private readonly webhooks: WebhookService,
    @Inject(BillingPlatformStore) private readonly store: BillingPlatformStore,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  private assertEnabled(): FakeProvider {
    if (!testHooksEnabled(this.config) || !(this.provider instanceof FakeProvider)) {
      throw notFound();
    }
    return this.provider;
  }

  @Post('events')
  @HttpCode(200)
  @RequirePermission('tenant:manage')
  async emit(@Body() body: unknown): Promise<{ eventId: string; duplicate: boolean }> {
    this.assertEnabled();
    const input = parse(EmitSchema, body);
    const sub = await this.prisma.client.subscription.findFirst({
      where: { tenantId: input.tenantId },
    });
    if (!sub?.providerSubscriptionId) throw notFound('The tenant has no subscription');
    const providerEventId = input.eventId ?? `evt_fake_${randomBytes(8).toString('hex')}`;
    const payload = fakeWebhookPayload({
      eventId: providerEventId,
      type: input.type,
      subscriptionId: sub.providerSubscriptionId,
      tenantId: input.tenantId,
      paymentId: input.paymentId ?? `pay_fake_${randomBytes(6).toString('hex')}`,
      valueCents: input.valueCents ?? 0,
      dueDate: input.dueDate ?? isoDay(addDays(todayUtc(new Date()), 3)),
      ...(input.dateCreated ? { dateCreated: input.dateCreated } : {}),
    });
    const result = await this.webhooks.ingest(payload);
    return { eventId: providerEventId, duplicate: result.duplicate };
  }

  /** Whether the worker has processed an event, and what it noted (e.g. `unknown_tenant`). */
  @Get('events/:providerEventId')
  @RequirePermission('tenant:manage')
  async event(
    @Param('providerEventId') providerEventId: string,
  ): Promise<{ processed: boolean; error: string | null }> {
    this.assertEnabled();
    const row = await this.store.findByProviderEventId(providerEventId);
    if (!row) throw notFound();
    return { processed: row.processedAt !== null, error: row.error };
  }

  @Get('calls')
  @RequirePermission('tenant:manage')
  async calls(): Promise<{ calls: FakeCall[] }> {
    return { calls: await this.assertEnabled().calls() };
  }

  @Delete('calls')
  @HttpCode(204)
  @RequirePermission('tenant:manage')
  async clear(): Promise<void> {
    await this.assertEnabled().clearCalls();
  }
}
