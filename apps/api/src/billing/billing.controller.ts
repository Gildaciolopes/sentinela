import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Req } from '@nestjs/common';
import {
  CheckoutRequestSchema,
  ConfiguratorRequestSchema,
  PricingSchema,
  QuoteSchema,
  SubscriptionStatusSchema,
  SubscriptionViewSchema,
  SupportRequestSchema,
  UpdateAllocationsSchema,
  UpdateQuantitySchema,
  type Pricing,
  type Quote,
  type SubscriptionView,
} from '@sentinela/schemas';
import type { Request } from 'express';
import { z } from 'zod';
import {
  AnyAuthenticated,
  CurrentActor,
  Public,
  RequirePermission,
  type Actor,
} from '../auth/actor.js';
import { clientIp, ipKey } from '../common/client-ip.js';
import { parse } from '../common/parse.js';
import { Throttle } from '../common/throttle.js';
import { BillingPlatformStore } from './billing-platform.store.js';
import { BillingService } from './billing.service.js';
import { HelpRequestSchema, HelpService, HelpViewSchema, type HelpView } from './help.service.js';
import { PricingService } from './pricing.service.js';
import { RepriceService } from './reprice.service.js';
import { SupportService } from './support.service.js';

export const QUOTES_PER_MINUTE = 30;

/** The price list and the configurator, for the public site and the checkout. */
@Controller('public')
export class PublicPricingController {
  constructor(
    @Inject(PricingService) private readonly pricing: PricingService,
    @Inject(Throttle) private readonly throttle: Throttle,
  ) {}

  @Get('pricing')
  @Public()
  async get(): Promise<Pricing> {
    return PricingSchema.parse(await this.pricing.current());
  }

  /** Pure arithmetic over the price list: nothing is stored. The origin check stays on. */
  @Post('quote')
  @Public()
  @HttpCode(200)
  async quote(@Req() req: Request, @Body() body: unknown): Promise<Quote> {
    this.throttle.hit(`quote:${ipKey(clientIp(req))}`, QUOTES_PER_MINUTE);
    return QuoteSchema.parse(await this.pricing.quote(parse(ConfiguratorRequestSchema, body)));
  }
}

const PilotPoolSchema = z.object({ devices: z.number().int().min(0).max(1000) });

/** PLATFORM edits: the price tiers and a tenant's pilot pool. Both audited. */
@Controller('platform')
export class PlatformBillingController {
  constructor(
    @Inject(PricingService) private readonly pricing: PricingService,
    @Inject(BillingPlatformStore) private readonly store: BillingPlatformStore,
    @Inject(RepriceService) private readonly reprice: RepriceService,
  ) {}

  /**
   * Applies the current price list to every live subscription at the gateway. A tier edit alone
   * does not: existing subscriptions keep their billed amount until their next quantity change.
   */
  @Post('pricing/reprice')
  @HttpCode(200)
  @RequirePermission('tenant:manage')
  async repriceAll(
    @CurrentActor() actor: Actor,
  ): Promise<{ repriced: number; skipped: number; failed: number }> {
    return this.reprice.repriceAll(actor);
  }

  /** Subscriptions only a human can settle (an orphaned gateway subscription, a stuck checkout). */
  @Get('billing/attention')
  @RequirePermission('tenant:manage')
  async attention() {
    return { items: await this.store.attention() };
  }

  /** The flag is cleared once someone has settled it at the gateway. */
  @Post('billing/attention/:tenantId/resolve')
  @HttpCode(200)
  @RequirePermission('tenant:manage')
  async resolveAttention(
    @CurrentActor() actor: Actor,
    @Param('tenantId') tenantId: string,
  ): Promise<{ resolved: true }> {
    await this.store.resolveAttention(actor, tenantId);
    return { resolved: true };
  }

  @Put('pricing')
  @RequirePermission('tenant:manage')
  async setPricing(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<Pricing> {
    return PricingSchema.parse(await this.pricing.replace(actor, parse(PricingSchema, body)));
  }

  @Put('tenants/:id/pilot-pool')
  @RequirePermission('tenant:manage')
  async setPilotPool(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ devices: number }> {
    const { devices } = parse(PilotPoolSchema, body);
    await this.store.setPilotPool(actor, id, devices);
    return { devices };
  }
}

/**
 * The subscription of the signed-in tenant. `billing:manage` is held by the OWNER only: an ADMIN
 * gets 403 on everything here, except the notice (status only, no amounts) and the support form.
 */
@Controller('billing')
export class BillingController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(HelpService) private readonly help: HelpService,
    @Inject(SupportService) private readonly support: SupportService,
  ) {}

  @Get()
  @RequirePermission('billing:manage')
  async view(@CurrentActor() actor: Actor): Promise<SubscriptionView> {
    return SubscriptionViewSchema.parse(await this.billing.view(actor));
  }

  /** Every user of the tenant: the dashboard shows an overdue banner to everyone. */
  @Get('notice')
  @AnyAuthenticated()
  async notice(@CurrentActor() actor: Actor) {
    const n = await this.billing.notice(actor);
    return { subscriptionStatus: SubscriptionStatusSchema.parse(n.subscriptionStatus) };
  }

  @Post('checkout')
  @HttpCode(201)
  @RequirePermission('billing:manage')
  async checkout(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<SubscriptionView> {
    return SubscriptionViewSchema.parse(
      await this.billing.checkout(actor, parse(CheckoutRequestSchema, body)),
    );
  }

  @Put('quantity')
  @RequirePermission('billing:manage')
  async quantity(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<SubscriptionView> {
    const { quantity } = parse(UpdateQuantitySchema, body);
    return SubscriptionViewSchema.parse(await this.billing.setQuantity(actor, quantity));
  }

  @Put('allocations')
  @RequirePermission('billing:manage')
  async allocations(
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ): Promise<SubscriptionView> {
    const { allocations } = parse(UpdateAllocationsSchema, body);
    return SubscriptionViewSchema.parse(await this.billing.setAllocations(actor, allocations));
  }

  @Post('cancel')
  @HttpCode(200)
  @RequirePermission('billing:manage')
  async cancel(@CurrentActor() actor: Actor): Promise<SubscriptionView> {
    return SubscriptionViewSchema.parse(await this.billing.cancel(actor));
  }

  @Post('help')
  @HttpCode(202)
  @RequirePermission('billing:manage')
  async ask(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<{ id: string }> {
    return this.help.ask(actor, parse(HelpRequestSchema, body));
  }

  @Get('help/:id')
  @RequirePermission('billing:manage')
  async answer(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<HelpView> {
    return HelpViewSchema.parse(await this.help.get(actor, id));
  }

  /** OWNER and ADMIN (`site:read`): a person asks the team for help; PLATFORM has no tenant. */
  @Post('support')
  @HttpCode(201)
  @RequirePermission('site:read')
  async supportRequest(
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ): Promise<{ id: string; emailed: boolean }> {
    return this.support.create(actor, parse(SupportRequestSchema, body));
  }
}
