import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { PrismaService } from '../db/prisma.service.js';
import { lockTenant } from '../devices/pool-gate.js';
import { BillingPlatformStore } from './billing-platform.store.js';
import { GatewaySync, intentOf, isLive, newIntent } from './gateway-sync.js';
import { PricingService } from './pricing.service.js';
import { PAYMENT_PROVIDER, type PaymentProvider } from './provider.js';

const PAID: ReadonlySet<string> = new Set(['PENDING', 'ACTIVE', 'OVERDUE']);

/** The subset of the store a reprice run needs (the real one is BillingPlatformStore). */
export type RepriceStore = Pick<BillingPlatformStore, 'repriceCandidates' | 'auditReprice'>;

/**
 * PLATFORM: applies the CURRENT price list to every live subscription. Editing the tiers alone
 * changes nothing at the gateway: an existing subscription keeps the amount it is billed (shown
 * as `chargedCents`) until its next quantity change or until this runs. Each tenant goes through
 * the same intent, gateway call, settle steps as a quantity change; one that fails is left to the
 * sweep, which finishes the same write.
 */
@Injectable()
export class RepriceService {
  private readonly logger = new Logger('Reprice');
  private readonly sync: GatewaySync;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingPlatformStore) private readonly store: RepriceStore,
    @Inject(PricingService) pricing: Pick<PricingService, 'current'>,
    @Inject(PAYMENT_PROVIDER) provider: PaymentProvider,
  ) {
    this.sync = new GatewaySync(prisma, provider, pricing);
  }

  async repriceAll(actor: Actor): Promise<{ repriced: number; skipped: number; failed: number }> {
    const counts = { repriced: 0, skipped: 0, failed: 0 };
    for (const tenantId of await this.store.repriceCandidates()) {
      try {
        const now = new Date();
        const requestId = await this.prisma.client.$transaction(async (tx) => {
          await lockTenant(tx, tenantId);
          const sub = await tx.subscription.findFirst({ where: { tenantId } });
          if (!sub || !PAID.has(sub.status) || !sub.providerSubscriptionId) return null;
          if (isLive(intentOf(sub), now)) return null;
          const intent = newIntent('reprice', sub.quantity, now);
          await tx.subscription.update({ where: { id: sub.id, tenantId }, data: intent.data });
          return intent.requestId;
        });
        if (!requestId) {
          counts.skipped += 1;
          continue;
        }
        const done = await this.sync.settle(tenantId, { requestId, now });
        counts[done === 'settled' ? 'repriced' : 'skipped'] += 1;
      } catch (error) {
        counts.failed += 1;
        this.logger.warn(
          `reprice failed for a tenant, the sweep retries: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    await this.store.auditReprice(actor, counts);
    return counts;
  }
}
