import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { writeAudit } from '../audit/audit.js';
import type { PrismaService } from '../db/prisma.service.js';
import { lockTenant } from '../devices/pool-gate.js';
import { monthlyCentsFor } from './pricing.js';
import type { PricingService } from './pricing.service.js';
import { ProviderError, type PaymentProvider } from './provider.js';

/**
 * Gateway calls never run inside a database transaction (a slow gateway would hold the tenant row
 * lock and a pooled connection). Every change that has to reach the gateway is split in three:
 *
 * 1. a short locked transaction validates and writes an INTENT on the subscription (kind, target
 *    quantity, request id) and bumps `version`;
 * 2. the gateway is called, outside any transaction;
 * 3. a second short locked transaction applies the change if the intent is still ours and clears
 *    it; if the gateway failed the intent is cleared and the error returned.
 *
 * When step 3 cannot be written (database failure after the gateway accepted) the intent stays,
 * and the sweep RECONCILES it ({@link GatewaySync.settle}): it writes the amount for the quantity
 * that is actually stored to the gateway, so the gateway never keeps a value the database does
 * not know about.
 */

export type IntentKind = 'quantity' | 'cancel' | 'cycle' | 'reprice';

/** An intent older than this is abandoned (the gateway call times out after 10 s). */
export const INTENT_STALE_MS = 60_000;

export interface Intent {
  kind: IntentKind;
  targetQuantity: number;
  requestId: string;
  requestedAt: Date;
}

export interface IntentColumns {
  pendingKind: string | null;
  pendingTargetQuantity: number | null;
  pendingRequestId: string | null;
  pendingAt: Date | null;
}

export const NO_INTENT = {
  pendingKind: null,
  pendingTargetQuantity: null,
  pendingRequestId: null,
  pendingAt: null,
} as const;

export function intentOf(sub: IntentColumns): Intent | null {
  if (!sub.pendingKind || !sub.pendingRequestId || !sub.pendingAt) return null;
  return {
    kind: sub.pendingKind as IntentKind,
    targetQuantity: sub.pendingTargetQuantity ?? 0,
    requestId: sub.pendingRequestId,
    requestedAt: sub.pendingAt,
  };
}

/** True while the intent may still be in flight (a new change must wait for it). */
export function isLive(intent: Intent | null, now: Date): boolean {
  return intent !== null && now.getTime() - intent.requestedAt.getTime() < INTENT_STALE_MS;
}

/** The columns that record a new intent; the caller writes them inside its locked transaction. */
export function newIntent(kind: IntentKind, targetQuantity: number, now: Date) {
  const requestId = randomUUID();
  return {
    requestId,
    data: {
      pendingKind: kind,
      pendingTargetQuantity: targetQuantity,
      pendingRequestId: requestId,
      pendingAt: now,
      version: { increment: 1 },
    },
  };
}

type PricingPort = Pick<PricingService, 'current'>;

export class GatewaySync {
  private readonly logger = new Logger('GatewaySync');

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: PaymentProvider,
    private readonly pricing: PricingPort,
  ) {}

  /** Drops our intent after a gateway failure. Best effort: the sweep clears what is left. */
  async clear(tenantId: string, requestId: string): Promise<void> {
    try {
      await this.prisma.client.subscription.updateMany({
        where: { tenantId, pendingRequestId: requestId },
        data: { ...NO_INTENT, version: { increment: 1 } },
      });
    } catch (error) {
      this.logger.error(
        `could not clear a billing intent, the sweep will: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  /**
   * Finishes an intent that was never settled: the gateway gets the amount of the quantity that
   * is stored (or the cancellation is repeated), then the intent is cleared. Idempotent. With
   * `requestId` only that intent is settled; with `onlyStale` an intent that may still be in
   * flight is left alone. Gateway errors propagate to the caller.
   */
  async settle(
    tenantId: string,
    opts: { requestId?: string; onlyStale?: boolean; now?: Date } = {},
  ): Promise<'settled' | 'canceled' | 'skipped'> {
    const now = opts.now ?? new Date();
    const sub = await this.prisma.client.subscription.findFirst({ where: { tenantId } });
    const intent = sub ? intentOf(sub) : null;
    if (!sub || !intent) return 'skipped';
    if (opts.requestId && intent.requestId !== opts.requestId) return 'skipped';
    if (opts.onlyStale && isLive(intent, now)) return 'skipped';
    if (!sub.providerSubscriptionId) {
      await this.clear(tenantId, intent.requestId);
      return 'skipped';
    }

    if (intent.kind === 'cancel') {
      try {
        await this.provider.cancelSubscription(sub.providerSubscriptionId);
      } catch (error) {
        if (!(error instanceof ProviderError && error.status === 404)) throw error;
      }
      return this.prisma.client.$transaction(async (tx) => {
        await lockTenant(tx, tenantId);
        const cur = await tx.subscription.findFirst({ where: { tenantId } });
        if (!cur || cur.pendingRequestId !== intent.requestId) return 'skipped' as const;
        await tx.subscription.update({
          where: { id: cur.id, tenantId },
          data: {
            status: 'CANCELED',
            scheduledQuantity: null,
            ...NO_INTENT,
            version: { increment: 1 },
          },
        });
        await writeAudit(tx, {
          tenantId,
          actorUserId: null,
          actorRole: null,
          action: 'billing.cancel',
          entityType: 'Subscription',
          entityId: cur.id,
          data: { from: cur.status, by: 'reconcile' },
        });
        return 'canceled' as const;
      });
    }

    const tiers = (await this.pricing.current()).tiers;
    const valueCents = monthlyCentsFor(tiers, sub.quantity);
    await this.provider.updateSubscriptionValue(sub.providerSubscriptionId, valueCents, true);
    return this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const cur = await tx.subscription.findFirst({ where: { tenantId } });
      if (!cur || cur.pendingRequestId !== intent.requestId) return 'skipped' as const;
      if (cur.quantity !== sub.quantity) return 'skipped' as const; // changed: next sweep redoes it
      await tx.subscription.update({
        where: { id: cur.id, tenantId },
        data: { chargedCents: valueCents, ...NO_INTENT, version: { increment: 1 } },
      });
      if (intent.kind === 'reprice') {
        await writeAudit(tx, {
          tenantId,
          actorUserId: null,
          actorRole: null,
          action: 'billing.reprice',
          entityType: 'Subscription',
          entityId: cur.id,
          data: { quantity: cur.quantity, from: cur.chargedCents, to: valueCents },
        });
      }
      return 'settled' as const;
    });
  }
}
