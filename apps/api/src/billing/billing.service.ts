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
import { toHttpError, viaProvider } from './provider-errors.js';
import { PAYMENT_PROVIDER, ProviderError, type PaymentProvider } from './provider.js';

const HOUR_MS = 3_600_000;
export const CHECKOUTS_PER_HOUR = 5;
export const CHANGES_PER_HOUR = 30;
/** The first charge is due this many days after the checkout. */
export const FIRST_DUE_DAYS = 3;
const PAID_SUBSCRIPTION: ReadonlySet<string> = new Set(['PENDING', 'ACTIVE', 'OVERDUE']);
const INVOICES_SHOWN = 24;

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

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PricingService) private readonly pricing: PricingService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(Throttle) private readonly throttle: Throttle,
  ) {}

  /** Read-only: any tenant user sees only the status (no amounts), see {@link notice}. */
  async notice(actor: Actor): Promise<{ subscriptionStatus: SubscriptionStatus }> {
    if (!actor.tenantId || actor.role === 'PLATFORM') return { subscriptionStatus: 'NONE' };
    const sub = await this.prisma.client.subscription.findFirst({
      where: { tenantId: actor.tenantId },
      select: { status: true },
    });
    return { subscriptionStatus: sub?.status ?? 'NONE' };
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

    const subscribed = sub !== null && sub.status !== 'CANCELED';
    const quantity = subscribed ? sub.quantity : (tenant?.pilotDevicePool ?? 0);
    const allocated = new Map(allocations.map((a) => [a.siteId, a.devices]));
    return {
      status: sub?.status ?? 'NONE',
      quantity,
      scheduledQuantity: subscribed ? sub.scheduledQuantity : null,
      claimedDevices: [...claimed.values()].reduce((n, c) => n + c, 0),
      monthlyCents: subscribed ? monthlyCentsFor(pricing.tiers, sub.quantity) : 0,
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
   * Creates the gateway customer and subscription, then stores the subscription (PENDING) and
   * the allocations. Only for a tenant with no subscription or a CANCELED one. If the database
   * write fails after the gateway accepted, the gateway subscription is cancelled again.
   */
  async checkout(actor: Actor, input: CheckoutRequest): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    this.throttle.hit(`billing-checkout:${tenantId}`, CHECKOUTS_PER_HOUR, HOUR_MS);
    const existing = await this.prisma.client.subscription.findFirst({ where: { tenantId } });
    if (existing && existing.status !== 'CANCELED') {
      throw conflict('This account already has a subscription');
    }
    const allocation = await this.checkRequestedAllocations(
      tenantId,
      input.quantity,
      input.allocations,
    );
    const monthlyCents = await this.pricing.monthlyCents(input.quantity);
    const due = addDays(todayUtc(new Date()), FIRST_DUE_DAYS);

    const customer = await viaProvider(() =>
      this.provider.createCustomer({
        name: input.customer.name,
        cpfCnpj: input.customer.cpfCnpj,
        email: input.customer.email,
        externalReference: tenantId,
      }),
    );
    const created = await viaProvider(() =>
      this.provider.createSubscription({
        customerId: customer.id,
        billingType: input.billingType,
        valueCents: monthlyCents,
        nextDueDate: isoDay(due),
        description: `Sentinela, ${input.quantity} ${input.quantity === 1 ? 'dispositivo' : 'dispositivos'}`,
        externalReference: tenantId,
      }),
    );

    try {
      await this.prisma.client.$transaction(async (tx) => {
        await lockTenant(tx, tenantId);
        const again = await tx.subscription.findFirst({ where: { tenantId } });
        if (again && again.status !== 'CANCELED') {
          throw conflict('This account already has a subscription');
        }
        const data = {
          status: 'PENDING' as const,
          quantity: input.quantity,
          scheduledQuantity: null,
          providerCustomerId: customer.id,
          providerSubscriptionId: created.id,
          billingType: input.billingType,
          nextDueDate: due,
          cycleAnchor: due,
        };
        const row = again
          ? await tx.subscription.update({ where: { id: again.id, tenantId }, data })
          : await tx.subscription.create({ data: { tenantId, ...data } });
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
      await this.provider.cancelSubscription(created.id).catch((e: unknown) => {
        this.logger.error(
          `checkout rolled back but the provider subscription could not be cancelled: ${
            e instanceof ProviderError ? e.message : 'error'
          }`,
        );
      });
      throw error;
    }
    return this.view(actor);
  }

  /**
   * Increase: effective now (the pool grows at once) and the provider amount changes, including
   * the charge already generated. Decrease: stored as `scheduledQuantity` for the next cycle, and
   * refused below the devices already claimed. The provider is called inside the transaction, so
   * a gateway failure leaves nothing changed.
   */
  async setQuantity(actor: Actor, quantity: number): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    this.throttle.hit(`billing-change:${tenantId}`, CHANGES_PER_HOUR, HOUR_MS);
    const tiers = (await this.pricing.current()).tiers;
    await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub || !PAID_SUBSCRIPTION.has(sub.status)) {
        throw conflict('There is no active subscription to change');
      }
      let action: string;
      if (quantity > sub.quantity) {
        action = 'billing.quantity.increase';
        await tx.subscription.update({
          where: { id: sub.id, tenantId },
          data: { quantity, scheduledQuantity: null },
        });
        await viaProvider(() =>
          this.provider.updateSubscriptionValue(
            sub.providerSubscriptionId,
            monthlyCentsFor(tiers, quantity),
            true,
          ),
        );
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
      if (!sub || !PAID_SUBSCRIPTION.has(sub.status)) {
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
   * Cancels the gateway subscription and marks it CANCELED. The tenant itself stays ACTIVE:
   * alarms and e-mails keep working, and PLATFORM decides when the account is closed.
   */
  async cancel(actor: Actor): Promise<SubscriptionView> {
    const tenantId = tenantOf(actor);
    await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub || sub.status === 'CANCELED') throw conflict('There is no subscription to cancel');
      await tx.subscription.update({
        where: { id: sub.id, tenantId },
        data: { status: 'CANCELED', scheduledQuantity: null },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'billing.cancel',
          entityType: 'Subscription',
          entityId: sub.id,
          data: { from: sub.status },
        }),
      );
      try {
        await this.provider.cancelSubscription(sub.providerSubscriptionId);
      } catch (error) {
        // Already gone at the gateway (404): the goal, no more charges, is met.
        if (!(error instanceof ProviderError && error.status === 404)) throw toHttpError(error);
      }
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
  const url = InvoiceSchema.shape.paymentUrl.safeParse(row.paymentUrl);
  return {
    id: row.id,
    dueDate: isoDay(row.dueDate),
    valueCents: row.valueCents,
    status: row.status,
    paymentUrl: url.success ? url.data : null,
    perSite: perSite.success ? perSite.data : [],
  };
}
