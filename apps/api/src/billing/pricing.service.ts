import { Inject, Injectable } from '@nestjs/common';
import {
  PricingSchema,
  type ConfiguratorRequest,
  type Pricing,
  type PriceTier,
  type Quote,
} from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { validation } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { DEFAULT_PLAN_CODE, BillingPlatformStore } from './billing-platform.store.js';
import { buildQuote, monthlyCentsFor, tierProblems } from './pricing.js';

/** Reads the price list (platform data) and prices quantities. */
@Injectable()
export class PricingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingPlatformStore) private readonly platform: BillingPlatformStore,
  ) {}

  async current(): Promise<Pricing> {
    const plan = await this.prisma.client.plan.findUnique({
      where: { code: DEFAULT_PLAN_CODE },
      include: { tiers: { orderBy: { fromDevices: 'asc' } } },
    });
    if (!plan) throw new Error('The default price plan is missing (migration not applied?)');
    return PricingSchema.parse({
      currency: 'BRL',
      illustrative: plan.illustrative,
      tiers: plan.tiers.map((t) => ({
        from: t.fromDevices,
        to: t.toDevices,
        unitCents: t.unitCents,
      })),
    });
  }

  async quote(request: ConfiguratorRequest): Promise<Quote> {
    return buildQuote(await this.current(), request);
  }

  async monthlyCents(devices: number): Promise<number> {
    return monthlyCentsFor((await this.current()).tiers, devices);
  }

  /** PLATFORM: validated, then replaced in one transaction and audited. */
  async replace(actor: Actor, pricing: Pricing): Promise<Pricing> {
    const problems = tierProblems(pricing.tiers);
    if (problems.length > 0) {
      throw validation(
        'Invalid price tiers',
        problems.map((message) => ({ path: 'tiers', message })),
      );
    }
    const sorted: PriceTier[] = [...pricing.tiers].sort((a, b) => a.from - b.from);
    await this.platform.replacePricing(actor, { ...pricing, tiers: sorted });
    return this.current();
  }
}
