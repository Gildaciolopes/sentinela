import { Inject, Injectable } from '@nestjs/common';
import type { Pricing } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';

export const DEFAULT_PLAN_CODE = 'default';

export interface StoredEvent {
  id: string;
  provider: string;
  providerEventId: string;
  type: string;
  payload: unknown;
  receivedAt: Date;
  processedAt: Date | null;
  error: string | null;
}

/** Where the tenant of an event might be named; any of them may be absent. */
export interface TenantRef {
  providerSubscriptionId?: string | undefined;
  externalReference?: string | undefined;
}

/**
 * The few billing reads and writes that cannot know their tenant yet, or are not tenant data at
 * all: the webhook event log (platform data, stored before the tenant is resolved), the
 * tenant lookup by provider ids, the cross-tenant list of subscriptions whose cycle has passed,
 * and the PLATFORM-edited price list and pilot pool (audited with the actor, no single tenant).
 */
@Injectable()
export class BillingPlatformStore {
  constructor(
    // SYSTEM CLIENT: BillingEvent is platform data; resolving a tenant from a provider id and the
    // cycle sweep cross tenants by design; PLATFORM edits pricing.
    @Inject(SystemPrismaService) private readonly system: SystemPrismaService,
  ) {}

  /** Inserts the event once. `created` is false for a redelivery (the unique event id decides). */
  async saveEvent(e: {
    provider: string;
    providerEventId: string;
    type: string;
    payload: unknown;
  }): Promise<{ event: StoredEvent; created: boolean }> {
    const db = this.system.client;
    const { count } = await db.billingEvent.createMany({
      data: [
        {
          provider: e.provider,
          providerEventId: e.providerEventId,
          type: e.type,
          payload: e.payload as Prisma.InputJsonValue,
        },
      ],
      skipDuplicates: true,
    });
    const row = await db.billingEvent.findUniqueOrThrow({
      where: { providerEventId: e.providerEventId },
    });
    return { event: row, created: count === 1 };
  }

  loadEvent(id: string): Promise<StoredEvent | null> {
    return this.system.client.billingEvent.findUnique({ where: { id } });
  }

  findByProviderEventId(providerEventId: string): Promise<StoredEvent | null> {
    return this.system.client.billingEvent.findUnique({ where: { providerEventId } });
  }

  /** Marks the event done (once). `error` records why it changed nothing (e.g. unknown tenant). */
  async finishEvent(
    id: string,
    result: { tenantId?: string | null; error?: string | null },
    now: Date = new Date(),
  ): Promise<void> {
    await this.system.client.billingEvent.updateMany({
      where: { id, processedAt: null },
      data: {
        processedAt: now,
        error: result.error ?? null,
        ...(result.tenantId ? { tenantId: result.tenantId } : {}),
      },
    });
  }

  /** Ids of events stored but never processed, older than `before`: their queue job was lost. */
  async staleEventIds(before: Date, limit = 50): Promise<string[]> {
    const rows = await this.system.client.billingEvent.findMany({
      where: { processedAt: null, receivedAt: { lt: before } },
      orderBy: { receivedAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** The tenant a provider id belongs to: the subscription id first, then our externalReference. */
  async resolveTenant(ref: TenantRef): Promise<string | null> {
    const db = this.system.client;
    if (ref.providerSubscriptionId) {
      const sub = await db.subscription.findUnique({
        where: { providerSubscriptionId: ref.providerSubscriptionId },
        select: { tenantId: true },
      });
      if (sub) return sub.tenantId;
    }
    if (ref.externalReference) {
      // Only a tenant that really has a subscription counts: the reference is provider-supplied.
      const sub = await db.subscription.findUnique({
        where: { tenantId: ref.externalReference },
        select: { tenantId: true },
      });
      if (sub) return sub.tenantId;
    }
    return null;
  }

  /** Tenants whose current cycle's due date is before `today` (the cycle sweep's work list). */
  async tenantsWithPassedDueDate(today: Date, limit = 200): Promise<string[]> {
    const rows = await this.system.client.subscription.findMany({
      where: {
        status: { in: ['PENDING', 'ACTIVE', 'OVERDUE'] },
        nextDueDate: { lt: today },
      },
      orderBy: { nextDueDate: 'asc' },
      take: limit,
      select: { tenantId: true },
    });
    return rows.map((r) => r.tenantId);
  }

  /** The tenant that already owns a provider payment id, if any (ids are unique across tenants). */
  async paymentOwner(providerPaymentId: string): Promise<string | null> {
    const row = await this.system.client.invoice.findUnique({
      where: { providerPaymentId },
      select: { tenantId: true },
    });
    return row?.tenantId ?? null;
  }

  /** Tenants with a gateway change in flight or left unsettled (the sweep reconciles them). */
  async tenantsWithPendingIntent(limit = 200): Promise<string[]> {
    const rows = await this.system.client.subscription.findMany({
      where: { pendingAt: { not: null } },
      orderBy: { pendingAt: 'asc' },
      take: limit,
      select: { tenantId: true },
    });
    return rows.map((r) => r.tenantId);
  }

  /** Checkouts that reserved a row before `before` and never wrote the gateway ids. */
  async staleReservations(before: Date, limit = 200): Promise<string[]> {
    const rows = await this.system.client.subscription.findMany({
      where: {
        status: 'PENDING',
        providerSubscriptionId: null,
        needsAttention: false,
        updatedAt: { lt: before },
      },
      take: limit,
      select: { tenantId: true },
    });
    return rows.map((r) => r.tenantId);
  }

  /** Marks a subscription that only a human can settle. PLATFORM reads them with {@link attention}. */
  async flagAttention(tenantId: string, reason: string): Promise<void> {
    await this.system.client.subscription.updateMany({
      where: { tenantId },
      data: { needsAttention: true, attentionReason: reason },
    });
  }

  /** PLATFORM: subscriptions flagged for a human, oldest first. No personal data. */
  async attention(): Promise<
    { tenantId: string; reason: string | null; status: string; since: string }[]
  > {
    const rows = await this.system.client.subscription.findMany({
      where: { needsAttention: true },
      orderBy: { updatedAt: 'asc' },
      take: 200,
      select: { tenantId: true, attentionReason: true, status: true, updatedAt: true },
    });
    return rows.map((r) => ({
      tenantId: r.tenantId,
      reason: r.attentionReason,
      status: r.status,
      since: r.updatedAt.toISOString(),
    }));
  }

  /** PLATFORM: clears the flag once a human settled it at the gateway. Audited. */
  async resolveAttention(actor: Actor, tenantId: string): Promise<void> {
    await this.system.client.$transaction(async (tx) => {
      const sub = await tx.subscription.findFirst({ where: { tenantId, needsAttention: true } });
      if (!sub) throw notFound();
      await tx.subscription.update({
        where: { id: sub.id },
        data: { needsAttention: false, attentionReason: null },
      });
      await writeAudit(tx, {
        ...auditAs(actor, {
          action: 'billing.attention-resolved',
          entityType: 'Subscription',
          entityId: sub.id,
          data: { reason: sub.attentionReason },
        }),
        tenantId,
      });
    });
  }

  /** PLATFORM: one audit row for a reprice run (the per-tenant rows are written when each settles). */
  async auditReprice(
    actor: Actor,
    counts: { repriced: number; skipped: number; failed: number },
  ): Promise<void> {
    await writeAudit(
      this.system.client,
      auditAs(actor, {
        action: 'pricing.reprice',
        entityType: 'Plan',
        entityId: DEFAULT_PLAN_CODE,
        data: counts,
      }),
    );
  }

  /** Subscriptions whose gateway amount a reprice has to rewrite. */
  async repriceCandidates(limit = 1000): Promise<string[]> {
    const rows = await this.system.client.subscription.findMany({
      where: {
        status: { in: ['PENDING', 'ACTIVE', 'OVERDUE'] },
        providerSubscriptionId: { not: null },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { tenantId: true },
    });
    return rows.map((r) => r.tenantId);
  }

  /** PLATFORM: replaces the tiers of the default plan, audited with the old and new tier count. */
  async replacePricing(actor: Actor, pricing: Pricing): Promise<void> {
    await this.system.client.$transaction(async (tx) => {
      const plan = await tx.plan.findUnique({ where: { code: DEFAULT_PLAN_CODE } });
      if (!plan) throw notFound('No price plan');
      const before = await tx.priceTier.count({ where: { planId: plan.id } });
      await tx.priceTier.deleteMany({ where: { planId: plan.id } });
      await tx.priceTier.createMany({
        data: pricing.tiers.map((t) => ({
          planId: plan.id,
          fromDevices: t.from,
          toDevices: t.to,
          unitCents: t.unitCents,
        })),
      });
      await tx.plan.update({
        where: { id: plan.id },
        data: { illustrative: pricing.illustrative },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'pricing.update',
          entityType: 'Plan',
          entityId: plan.id,
          data: {
            tiersBefore: before,
            tiersAfter: pricing.tiers.length,
            illustrative: pricing.illustrative,
          },
        }),
      );
    });
  }

  /** PLATFORM: how many devices a tenant without a paid subscription may claim. */
  async setPilotPool(actor: Actor, tenantId: string, devices: number): Promise<void> {
    await this.system.client.$transaction(async (tx) => {
      const before = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { pilotDevicePool: true },
      });
      if (!before) throw notFound();
      await tx.tenant.update({ where: { id: tenantId }, data: { pilotDevicePool: devices } });
      await writeAudit(tx, {
        ...auditAs(actor, {
          action: 'tenant.pilot-pool',
          entityType: 'Tenant',
          entityId: tenantId,
          data: { from: before.pilotDevicePool, to: devices },
        }),
        tenantId,
      });
    });
  }
}
