import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  InvoiceSchema,
  type CheckoutRequest,
  type Invoice,
  type SubscriptionStatus,
  type SubscriptionView,
} from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, notFound } from '../common/api-error.js';
import { Throttle } from '../common/throttle.js';
import type { AppTx } from '../db/clients.js';
import { PrismaService } from '../db/prisma.service.js';
import { lockTenant } from '../devices/pool-gate.js';
import { checkAllocations, checkDecrease } from './allocation-rules.js';
import { addDays, isoDay, todayUtc } from './cycle.js';
import { PricingService } from './pricing.service.js';
import { monthlyCentsFor } from './pricing.js';
import { GatewaySync, intentOf, isLive, newIntent, NO_INTENT } from './gateway-sync.js';
import { toHttpError } from './provider-errors.js';
import {
  httpsUrlOrNull,
  PAYMENT_PROVIDER,
  ProviderError,
  type PaymentProvider,
} from './provider.js';

const HOUR_MS = 3_600_000;
export const CHECKOUTS_PER_HOUR = 5;
export const CHANGES_PER_HOUR = 30;
/** The first charge is due this many days after the checkout. */
export const FIRST_DUE_DAYS = 3;
const PAID_SUBSCRIPTION: ReadonlySet<string> = new Set(['PENDING', 'ACTIVE', 'OVERDUE']);
const INVOICES_SHOWN = 24;
const CANCEL_ATTEMPTS = 3;
const CHANGE_IN_PROGRESS =
  'Another change to this subscription is in progress, try again in a minute';

/** The tenant of an OWNER; anyone else (PLATFORM, no tenant) gets the same 404 as a missing row. */
function tenantOf(actor: Actor): string {
  if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
  return actor.tenantId;
}

type Db = Pick<AppTx, 'device' | 'siteAllocation' | 'site'>;

async function claimedBySite(
  db: Pick<AppTx, 'device'>,
  tenantId: string,
): Promise<Map<string, number>> {
  const rows = await db.device.groupBy({
    by: ['siteId'],
    where: { tenantId },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.siteId, r._count._all]));
}

async function replaceAllocations(
  db: Pick<AppTx, 'siteAllocation'>,
  tenantId: string,
  allocation: ReadonlyMap<string, number>,
): Promise<void> {
  await db.siteAllocation.deleteMany({ where: { tenantId } });
  const rows = [...allocation].filter(([, devices]) => devices > 0);
  if (rows.length > 0) {
    await db.siteAllocation.createMany({
      data: rows.map(([siteId, devices]) => ({ tenantId, siteId, devices })),
    });
  }
}

/** Subscription lifecycle for the OWNER: checkout, quantity, allocations, cancel, and the view. */
@Injectable()
export class BillingService {
  private readonly logger = new Logger('BillingService');
  private readonly sync: GatewaySync;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PricingService) private readonly pricing: PricingService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(Throttle) private readonly throttle: Throttle,
  ) {
    this.sync = new GatewaySync(prisma, provider, pricing);
  }

  /** Read-only: any tenant user sees only the status (no amounts), see {@link notice}. */
  async notice(actor: Actor): Promise<{ subscriptionStatus: SubscriptionStatus }> {
    if (!actor.tenantId || actor.role === 'PLATFORM') return { subscriptionStatus: 'NONE' };
    const sub = await this.prisma.client.subscription.findFirst({
      where: { tenantId: actor.tenantId },
      select: { status: true, providerSubscriptionId: true },
    });
    // A checkout still reserving its row has nothing at the gateway yet: no subscription.
    return { subscriptionStatus: sub && sub.providerSubscriptionId ? sub.status : 'NONE' };
  }

  async view(actor: Actor): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    const db = this.prisma.client;
    const sub = await db.subscription.findFirst({ where: { tenantId } });
    const tenant = await db.tenant.findUnique({
      where: { id: tenantId },
      select: { pilotDevicePool: true },
    });
    const sites = await db.site.findMany({
      where: { tenantId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true },
    });
    const allocations = await db.siteAllocation.findMany({ where: { tenantId } });
    const claimed = await claimedBySite(db, tenantId);
    const invoices = await db.invoice.findMany({
      where: { tenantId },
      orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
      take: INVOICES_SHOWN,
    });
    const pricing = await this.pricing.current();

    // A reserved row (checkout in flight, no gateway ids yet) is not a subscription.
    const subscribed =
      sub !== null && sub.status !== 'CANCELED' && sub.providerSubscriptionId !== null;
    const quantity = subscribed ? sub.quantity : (tenant?.pilotDevicePool ?? 0);
    const allocated = new Map(allocations.map((a) => [a.siteId, a.devices]));
    return {
      status: subscribed ? sub.status : sub?.status === 'CANCELED' ? 'CANCELED' : 'NONE',
      quantity,
      scheduledQuantity: subscribed ? sub.scheduledQuantity : null,
      claimedDevices: [...claimed.values()].reduce((n, c) => n + c, 0),
      monthlyCents: subscribed ? monthlyCentsFor(pricing.tiers, sub.quantity) : 0,
      chargedCents: subscribed ? sub.chargedCents : null,
      nextDueDate: sub?.nextDueDate ? isoDay(sub.nextDueDate) : null,
      allocations: sites.map((s) => ({
        siteId: s.id,
        siteName: s.name,
        devices: subscribed ? (allocated.get(s.id) ?? 0) : 0,
        claimed: claimed.get(s.id) ?? 0,
      })),
      invoices: invoices.map(toInvoice),
    };
  }

  /**
   * Checkout in three steps, the gateway never inside a transaction:
   *
   * 1. RESERVE, under the tenant lock: the subscription row is written as PENDING with no
   *    provider ids (the per-tenant unique key makes a second concurrent checkout fail with 409
   *    before it reaches the gateway);
   * 2. the gateway customer and subscription are created, the reservation id travelling in the
   *    subscription description;
   * 3. FINISH, under the lock again: allocations are validated once more against the devices
   *    claimed meanwhile, then the provider ids and the allocations are written.
   *
   * A gateway refusal releases the reservation (deleted, or CANCELED when it reused an old row).
   * If step 3 fails, the gateway subscription is cancelled (3 attempts); if that fails too, the
   * row keeps the gateway id and is flagged `needsAttention` for PLATFORM. A reservation that
   * never finishes (crash between the steps) is flagged by the sweep after 10 minutes.
   */
  async checkout(actor: Actor, input: CheckoutRequest): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    this.throttle.hit(`billing-checkout:${tenantId}`, CHECKOUTS_PER_HOUR, HOUR_MS);
    const early = await this.prisma.client.subscription.findFirst({ where: { tenantId } });
    if (early && early.status !== 'CANCELED') {
      throw conflict('This account already has a subscription');
    }
    // Refuses bad allocations before anything is reserved; they are checked again under the lock.
    await this.checkRequestedAllocations(tenantId, input.quantity, input.allocations);
    const monthlyCents = await this.pricing.monthlyCents(input.quantity);
    const due = addDays(todayUtc(new Date()), FIRST_DUE_DAYS);

    const reservation = await this.reserve(tenantId, input, due);

    let customer: { id: string };
    let created: { id: string };
    try {
      customer = await this.provider.createCustomer({
        name: input.customer.name,
        cpfCnpj: input.customer.cpfCnpj,
        email: input.customer.email,
        externalReference: tenantId,
      });
      created = await this.provider.createSubscription({
        customerId: customer.id,
        billingType: input.billingType,
        valueCents: monthlyCents,
        nextDueDate: isoDay(due),
        description: `Sentinela, ${input.quantity} ${input.quantity === 1 ? 'dispositivo' : 'dispositivos'}`,
        externalReference: tenantId,
        reference: reservation.id,
      });
    } catch (error) {
      await this.releaseReservation(tenantId, reservation);
      throw toHttpError(error);
    }

    try {
      await this.prisma.client.$transaction(async (tx) => {
        await lockTenant(tx, tenantId);
        const row = await tx.subscription.findFirst({ where: { tenantId } });
        if (
          !row ||
          row.id !== reservation.id ||
          row.status !== 'PENDING' ||
          row.providerSubscriptionId !== null
        ) {
          throw conflict('The checkout was superseded, try again');
        }
        const allocation = await this.checkWithin(tx, tenantId, input.quantity, input.allocations);
        await tx.subscription.update({
          where: { id: row.id, tenantId },
          data: {
            providerCustomerId: customer.id,
            providerSubscriptionId: created.id,
            chargedCents: monthlyCents,
            version: { increment: 1 },
          },
        });
        await replaceAllocations(tx, tenantId, allocation);
        await writeAudit(
          tx,
          auditAs(actor, {
            action: 'billing.checkout',
            entityType: 'Subscription',
            entityId: row.id,
            data: { quantity: input.quantity, monthlyCents, billingType: input.billingType },
          }),
        );
      });
    } catch (error) {
      const cancelled = await this.cancelWithRetries(created.id);
      await this.releaseReservation(
        tenantId,
        reservation,
        cancelled ? undefined : { subscriptionId: created.id, customerId: customer.id },
      );
      throw error;
    }
    return this.view(actor);
  }

  /** Step 1 of the checkout: the PENDING row with no provider ids, under the tenant lock. */
  private async reserve(
    tenantId: string,
    input: CheckoutRequest,
    due: Date,
  ): Promise<{ id: string; reused: boolean }> {
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        await lockTenant(tx, tenantId);
        const existing = await tx.subscription.findFirst({ where: { tenantId } });
        if (existing && existing.status !== 'CANCELED') {
          throw conflict('This account already has a subscription');
        }
        if (existing?.needsAttention) {
          throw conflict(
            'This account has a pending review by the team before it can subscribe again. Contact support.',
          );
        }
        await this.checkWithin(tx, tenantId, input.quantity, input.allocations);
        const data = {
          status: 'PENDING' as const,
          quantity: input.quantity,
          scheduledQuantity: null,
          providerCustomerId: null,
          providerSubscriptionId: null,
          billingType: input.billingType,
          nextDueDate: due,
          cycleAnchor: due,
          chargedCents: null,
          needsAttention: false,
          attentionReason: null,
          ...NO_INTENT,
        };
        if (existing) {
          await tx.subscription.update({
            where: { id: existing.id, tenantId },
            data: { ...data, version: { increment: 1 } },
          });
          return { id: existing.id, reused: true };
        }
        const row = await tx.subscription.create({ data: { tenantId, ...data } });
        return { id: row.id, reused: false };
      });
    } catch (error) {
      // The unique key on tenantId: a concurrent checkout reserved first.
      if ((error as { code?: string } | null)?.code === 'P2002') {
        throw conflict('A checkout is already in progress for this account');
      }
      throw error;
    }
  }

  /**
   * Undoes a reservation. Without an `orphan` the row is deleted (or CANCELED when it reused an
   * older row). With one, a gateway subscription exists that we could not cancel: the row is kept
   * CANCELED with its ids and flagged for PLATFORM. Never throws: the sweep flags what is left.
   */
  private async releaseReservation(
    tenantId: string,
    reservation: { id: string; reused: boolean },
    orphan?: { subscriptionId: string; customerId: string },
  ): Promise<void> {
    try {
      await this.prisma.client.$transaction(async (tx) => {
        await lockTenant(tx, tenantId);
        if (orphan) {
          await tx.subscription.updateMany({
            where: { id: reservation.id, tenantId },
            data: {
              status: 'CANCELED',
              providerCustomerId: orphan.customerId,
              providerSubscriptionId: orphan.subscriptionId,
              needsAttention: true,
              attentionReason: 'checkout_orphan_gateway_subscription',
              version: { increment: 1 },
            },
          });
          this.logger.error(
            `checkout left a live gateway subscription (${orphan.subscriptionId}) for tenant ${tenantId}: needs attention`,
          );
        } else if (reservation.reused) {
          await tx.subscription.updateMany({
            where: { id: reservation.id, tenantId, providerSubscriptionId: null },
            data: { status: 'CANCELED', version: { increment: 1 } },
          });
        } else {
          await tx.subscription.deleteMany({
            where: { id: reservation.id, tenantId, providerSubscriptionId: null },
          });
        }
      });
    } catch (error) {
      this.logger.error(
        `could not release a checkout reservation (the sweep flags it): ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  /** Cancels a gateway subscription we no longer want: 3 attempts, 404 counts as done. */
  private async cancelWithRetries(subscriptionId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= CANCEL_ATTEMPTS; attempt += 1) {
      try {
        await this.provider.cancelSubscription(subscriptionId);
        return true;
      } catch (error) {
        if (error instanceof ProviderError && error.status === 404) return true;
        this.logger.error(
          `cancelling an orphaned gateway subscription failed (attempt ${attempt}): ${
            error instanceof ProviderError ? error.message : 'error'
          }`,
        );
      }
    }
    return false;
  }

  /**
   * Increase: effective once the gateway has the new amount (open charges included). Decrease:
   * stored as `scheduledQuantity` for the next cycle, and refused below the devices already
   * claimed. The gateway is called between two short transactions (see {@link GatewaySync}), so
   * a gateway failure changes nothing and a database failure afterwards is reconciled by the sweep.
   */
  async setQuantity(actor: Actor, quantity: number): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    this.throttle.hit(`billing-change:${tenantId}`, CHANGES_PER_HOUR, HOUR_MS);
    const tiers = (await this.pricing.current()).tiers;
    const now = new Date();
    const first = await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub || !PAID_SUBSCRIPTION.has(sub.status) || !sub.providerSubscriptionId) {
        throw conflict('There is no active subscription to change');
      }
      if (isLive(intentOf(sub), now)) throw conflict(CHANGE_IN_PROGRESS);
      let action: string;
      if (quantity > sub.quantity) {
        const intent = newIntent('quantity', quantity, now);
        await tx.subscription.update({ where: { id: sub.id, tenantId }, data: intent.data });
        return {
          requestId: intent.requestId,
          providerSubscriptionId: sub.providerSubscriptionId,
          from: sub.quantity,
          subscriptionId: sub.id,
        };
      } else if (quantity < sub.quantity) {
        action = 'billing.quantity.decrease';
        const claimed = [...(await claimedBySite(tx, tenantId)).values()].reduce(
          (n, c) => n + c,
          0,
        );
        checkDecrease(quantity, claimed);
        await tx.subscription.update({
          where: { id: sub.id, tenantId },
          data: { scheduledQuantity: quantity },
        });
      } else {
        // Same as today: cancels a pending decrease, nothing else.
        action = 'billing.quantity.keep';
        await tx.subscription.update({
          where: { id: sub.id, tenantId },
          data: { scheduledQuantity: null },
        });
      }
      await writeAudit(
        tx,
        auditAs(actor, {
          action,
          entityType: 'Subscription',
          entityId: sub.id,
          data: { from: sub.quantity, to: quantity },
        }),
      );
      return null;
    });
    if (!first) return this.view(actor);

    const valueCents = monthlyCentsFor(tiers, quantity);
    try {
      await this.provider.updateSubscriptionValue(first.providerSubscriptionId, valueCents, true);
    } catch (error) {
      await this.sync.clear(tenantId, first.requestId);
      throw toHttpError(error);
    }
    await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const cur = await tx.subscription.findFirst({ where: { tenantId } });
      if (!cur || cur.pendingRequestId !== first.requestId) {
        throw conflict('The change was superseded, check your plan and try again');
      }
      await tx.subscription.update({
        where: { id: cur.id, tenantId },
        data: {
          quantity,
          scheduledQuantity: null,
          chargedCents: valueCents,
          ...NO_INTENT,
          version: { increment: 1 },
        },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'billing.quantity.increase',
          entityType: 'Subscription',
          entityId: first.subscriptionId,
          data: { from: first.from, to: quantity },
        }),
      );
    });
    return this.view(actor);
  }

  /** The owner moves devices between sites; the price and the provider are not touched. */
  async setAllocations(
    actor: Actor,
    requested: readonly { siteId: string; devices: number }[],
  ): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    this.throttle.hit(`billing-change:${tenantId}`, CHANGES_PER_HOUR, HOUR_MS);
    await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub || !PAID_SUBSCRIPTION.has(sub.status) || !sub.providerSubscriptionId) {
        throw conflict('There is no active subscription to allocate');
      }
      const allocation = await this.checkWithin(tx, tenantId, sub.quantity, requested);
      await replaceAllocations(tx, tenantId, allocation);
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'billing.allocations',
          entityType: 'Subscription',
          entityId: sub.id,
          data: {
            sites: allocation.size,
            devices: [...allocation.values()].reduce((n, d) => n + d, 0),
          },
        }),
      );
    });
    return this.view(actor);
  }

  /**
   * Cancels the gateway subscription and marks it CANCELED, in the same three steps as a quantity
   * change. The tenant itself stays ACTIVE: alarms and e-mails keep working, and PLATFORM decides
   * when the account is closed. A cancellation the gateway accepted but we could not store is
   * completed by the sweep.
   */
  async cancel(actor: Actor): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    const now = new Date();
    const first = await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub || sub.status === 'CANCELED' || !sub.providerSubscriptionId) {
        throw conflict('There is no subscription to cancel');
      }
      if (isLive(intentOf(sub), now)) throw conflict(CHANGE_IN_PROGRESS);
      const intent = newIntent('cancel', sub.quantity, now);
      await tx.subscription.update({ where: { id: sub.id, tenantId }, data: intent.data });
      return {
        requestId: intent.requestId,
        providerSubscriptionId: sub.providerSubscriptionId,
        subscriptionId: sub.id,
        from: sub.status,
      };
    });
    try {
      await this.provider.cancelSubscription(first.providerSubscriptionId);
    } catch (error) {
      // Already gone at the gateway (404): the goal, no more charges, is met.
      if (!(error instanceof ProviderError && error.status === 404)) {
        await this.sync.clear(tenantId, first.requestId);
        throw toHttpError(error);
      }
    }
    await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const cur = await tx.subscription.findFirst({ where: { tenantId } });
      if (!cur || cur.pendingRequestId !== first.requestId) {
        throw conflict('The change was superseded, check your plan and try again');
      }
      await tx.subscription.update({
        where: { id: cur.id, tenantId },
        data: {
          status: 'CANCELED',
          scheduledQuantity: null,
          ...NO_INTENT,
          version: { increment: 1 },
        },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'billing.cancel',
          entityType: 'Subscription',
          entityId: first.subscriptionId,
          data: { from: first.from },
        }),
      );
    });
    return this.view(actor);
  }

  /** Sites of the tenant and their claimed devices, then the pure rules. Outside a transaction. */
  private async checkRequestedAllocations(
    tenantId: string,
    quantity: number,
    requested: readonly { siteId: string; devices: number }[],
  ): Promise<Map<string, number>> {
    return this.checkWithin(this.prisma.client, tenantId, quantity, requested);
  }

  private async checkWithin(
    db: Db,
    tenantId: string,
    quantity: number,
    requested: readonly { siteId: string; devices: number }[],
  ): Promise<Map<string, number>> {
    const sites = await db.site.findMany({ where: { tenantId }, select: { id: true } });
    return checkAllocations({
      quantity,
      requested,
      tenantSiteIds: new Set(sites.map((s) => s.id)),
      claimedBySite: await claimedBySite(db, tenantId),
    });
  }
}

interface InvoiceRow {
  id: string;
  dueDate: Date;
  valueCents: number;
  status: Invoice['status'];
  paymentUrl: string | null;
  perSite: unknown;
}

function toInvoice(row: InvoiceRow): Invoice {
  const perSite = InvoiceSchema.shape.perSite.safeParse(row.perSite);
  const url = InvoiceSchema.shape.paymentUrl.safeParse(httpsUrlOrNull(row.paymentUrl));
  return {
    id: row.id,
    dueDate: isoDay(row.dueDate),
    valueCents: row.valueCents,
    status: row.status,
    paymentUrl: url.success ? url.data : null,
    perSite: perSite.success ? perSite.data : [],
  };
}
