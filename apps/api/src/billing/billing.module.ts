import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import {
  BillingController,
  PlatformBillingController,
  PublicPricingController,
} from './billing.controller.js';
import { BillingPlatformStore } from './billing-platform.store.js';
import { BillingService } from './billing.service.js';
import { HelpService } from './help.service.js';
import { PricingService } from './pricing.service.js';
import { RepriceService } from './reprice.service.js';
import { paymentProviderProviders } from './provider.factory.js';
import { BillingQueueProducer } from './queue.js';
import { SupportService } from './support.service.js';
import { TestBillingController } from './test-billing.controller.js';
import { WebhookController } from './webhook.controller.js';
import { WebhookService } from './webhook.service.js';

/**
 * API side of billing: pricing, the subscription, the payment webhook (store and queue only) and
 * the checkout help. Payments are applied by the worker (see BillingRuntime).
 */
@Module({
  imports: [AiModule],
  controllers: [
    PublicPricingController,
    PlatformBillingController,
    BillingController,
    WebhookController,
    TestBillingController,
  ],
  providers: [
    BillingPlatformStore,
    PricingService,
    BillingService,
    RepriceService,
    HelpService,
    SupportService,
    WebhookService,
    BillingQueueProducer,
    ...paymentProviderProviders,
  ],
})
export class BillingModule {}
