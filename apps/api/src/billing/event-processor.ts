import { Inject, Injectable, Logger } from '@nestjs/common';
import type { SubscriptionStatus } from '@sentinela/schemas';
import { writeAudit } from '../audit/audit.js';
import { PrismaService } from '../db/prisma.service.js';
import type { AppTx } from '../db/clients.js';
import { lockTenant } from '../devices/pool-gate.js';
import { BillingPlatformStore, type StoredEvent } from './billing-platform.store.js';
import { dayStart, nextCycleDueDate, todayUtc, trimAllocations } from './cycle.js';
import { monthlyCentsFor } from './pricing.js';
import { PricingService } from './pricing.service.js';
import { PAYMENT_PROVIDER, reaisToCents, type PaymentProvider } from './provider.js';
import {
  classifyEvent,
  eventTime,
  WebhookBodySchema,
  type EventKind,
  type WebhookBody,
} from './webhook-payload.js';

type InvoiceStatus = 'PENDING' | 'CONFIRMED' | 'RECEIVED' | 'OVERDUE' | 'REFUNDED' | 'CANCELED';

/**
 * How far an invoice status has progressed. A payment event only moves an invoice forward, so a
 * late OVERDUE after RECEIVED, or CONFIRMED after RECEIVED, changes nothing whatever the order
 * the at-least-once delivery brought them in.
 */
export const INVOICE_RANK: Readonly<Record<InvoiceStatus, number>> = {
  PENDING: 0,
  OVERDUE: 1,
  CONFIRMED: 2,
  RECEIVED: 3,
  REFUNDED: 4,
  CANCELED: 4,
};
const PAID: ReadonlySet<string> = new Set(['CONFIRMED', 'RECEIVED']);

const TARGET_STATUS: Partial<Record<EventKind, InvoiceStatus>> = {
  payment_created: 'PENDING',
  payment_confirmed: 'CONFIRMED',
  payment_received: 'RECEIVED',
  payment_overdue: 'OVERDUE',
  payment_deleted: 'CANCELED',
  payment_refunded: 'REFUNDED',
};

/** What applying an event did, for logs and tests. `error` is stored on the event row. */
interface Applied {
  label: string;
  error?: string;
  /** True when a charge of a later cycle appeared: check whether the cycle has turned. */
  cycle?: boolean;
}

/** The event store the processor needs; BillingPlatformStore implements it. */
export type EventPort = Pick<
  BillingPlatformStore,
  'loadEvent' | 'finishEvent' | 'resolveTenant' | 'tenantsWithPassedDueDate' | 'staleEventIds'
>;

/**
 * Applies stored billing events to the tenant's subscription and invoices, in the worker.
 *
 * Idempotent and order-tolerant: an event already processed is skipped; an invoice only moves
 * forward (see {@link INVOICE_RANK}); a charge is keyed by the provider's payment id, so a
 * redelivery or a replay rewrites the same row. The subscription status follows the invoices, not
 * the order of arrival. The tenant is found by the provider subscription id (then by
 * externalReference); an event that names another subscription than the tenant's current one
 * (an old subscription after a re-checkout) is recorded and ignored.
 */
@Injectable()
export class BillingEventProcessor {
  private readonly logger = new Logger('BillingEvents');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingPlatformStore) private readonly store: EventPort,
    @Inject(PricingService) private readonly pricing: Pick<PricingService, 'current'>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  /** Processes one stored event; throws on a transient failure so the queue retries. */
  async process(eventId: string, now: Date = new Date()): Promise<string> {
    const ev = await this.store.loadEvent(eventId);
    if (!ev) return 'gone';
    if (ev.processedAt) return 'duplicate';

    const parsed = WebhookBodySchema.safeParse(ev.payload);
    if (!parsed.success) {
      await this.store.finishEvent(ev.id, { error: 'malformed_payload' }, now);
      return 'malformed';
    }
    const body = parsed.data;
    const kind = classifyEvent(ev.type);
    if (kind === 'ignored') {
      await this.store.finishEvent(ev.id, {}, now);
      return 'ignored';
    }

    const tenantId = await this.store.resolveTenant({
      providerSubscriptionId: body.payment?.subscription ?? body.subscription?.id ?? undefined,
      externalReference:
        body.payment?.externalReference ?? body.subscription?.externalReference ?? undefined,
    });
    if (!tenantId) {
      this.logger.warn(`event ${ev.id} (${ev.type}) names no known tenant`);
      await this.store.finishEvent(ev.id, { error: 'unknown_tenant' }, now);
      return 'unknown_tenant';
    }

    const applied = await this.apply(tenantId, ev, body, kind);
    await this.store.finishEvent(
      ev.id,
      { tenantId, ...(applied.error ? { error: applied.error } : {}) },
      now,
    );
    if (applied.cycle) {
      // The event is done either way; a failing cycle step is retried by the sweep.
      await this.advanceCycle(tenantId, now).catch((e: unknown) =>
        this.logger.warn(`cycle check failed: ${e instanceof Error ? e.message : 'error'}`),
      );
    }
    return applied.label;
  }

  private apply(
    tenantId: string,
    ev: StoredEvent,
    body: WebhookBody,
    kind: EventKind,
  ): Promise<Applied> {
    return this.prisma.client.$transaction(async (tx) => {
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub) return { label: 'no_subscription', error: 'no_subscription' };
      const named = body.payment?.subscription ?? body.subscription?.id;
      if (named && named !== sub.providerSubscriptionId) {
        return { label: 'stale_subscription', error: 'stale_subscription' };
      }

      if (kind === 'subscription_ended') {
        if (sub.status === 'CANCELED') return { label: 'already_canceled' };
        await tx.subscription.update({
          where: { id: sub.id, tenantId },
          data: { status: 'CANCELED', scheduledQuantity: null },
        });
        await writeAudit(tx, {
          tenantId,
          actorUserId: null,
          actorRole: null,
          action: 'billing.subscription-ended',
          entityType: 'Subscription',
          entityId: sub.id,
          data: { event: ev.type, from: sub.status },
        });
        return { label: 'subscription_canceled' };
      }

      const payment = body.payment;
      if (!payment) return { label: 'missing_payment', error: 'missing_payment' };
      const at = eventTime(body.dateCreated) ?? ev.receivedAt;
      const target: InvoiceStatus | null = TARGET_STATUS[kind] ?? null; // null: details only
      const valueCents = payment.value == null ? null : reaisToCents(payment.value);

      const existing = await tx.invoice.findFirst({
        where: { tenantId, providerPaymentId: payment.id },
      });
      let invoice: { id: string; dueDate: Date; status: InvoiceStatus };
      let label: string;

      if (!existing) {
        if (!payment.dueDate) return { label: 'incomplete_payment', error: 'incomplete_payment' };
        const created = await tx.invoice.create({
          data: {
            tenantId,
            providerPaymentId: payment.id,
            dueDate: dayStart(payment.dueDate),
            valueCents: valueCents ?? 0,
            status: target ?? 'PENDING',
            paymentUrl: payment.invoiceUrl ?? null,
            perSite: await perSiteSnapshot(tx, tenantId),
            lastEventAt: at,
          },
        });
        invoice = created;
        label = 'invoice_created';
      } else {
        const stale = existing.lastEventAt !== null && at < existing.lastEventAt;
        const paid = PAID.has(existing.status);
        const data: Record<string, unknown> = {};
        // Details follow the newest event, and never rewrite a charge that is already settled.
        if (!stale && !paid) {
          if (valueCents !== null && valueCents !== existing.valueCents)
            data['valueCents'] = valueCents;
          if (
            payment.dueDate &&
            dayStart(payment.dueDate).getTime() !== existing.dueDate.getTime()
          ) {
            data['dueDate'] = dayStart(payment.dueDate);
          }
          if (payment.invoiceUrl && payment.invoiceUrl !== existing.paymentUrl) {
            data['paymentUrl'] = payment.invoiceUrl;
          }
        }
        // Status only moves forward; same rank (REFUNDED/CANCELED) follows the newer event.
        let nextStatus: InvoiceStatus = existing.status;
        if (target) {
          const higher = INVOICE_RANK[target] > INVOICE_RANK[existing.status];
          const sameRank = INVOICE_RANK[target] === INVOICE_RANK[existing.status];
          if (higher || (sameRank && !stale)) nextStatus = target;
        }
        if (nextStatus !== existing.status) data['status'] = nextStatus;
        if (!stale) data['lastEventAt'] = at;
        const changed = Object.keys(data).length > 0;
        const row = changed
          ? await tx.invoice.update({ where: { id: existing.id, tenantId }, data })
          : existing;
        invoice = row;
        const detailsChanged = Object.keys(data).some((k) => k !== 'lastEventAt' && k !== 'status');
        label =
          nextStatus !== existing.status
            ? 'invoice_status'
            : detailsChanged
              ? 'invoice_updated'
              : 'invoice_unchanged';
      }

      const next = await this.subscriptionStatusAfter(tx, tenantId, sub.status, kind, invoice);
      if (next && next !== sub.status) {
        await tx.subscription.update({ where: { id: sub.id, tenantId }, data: { status: next } });
        label = `${label}+subscription_${next.toLowerCase()}`;
      }
      return {
        label,
        cycle:
          kind === 'payment_created' &&
          sub.nextDueDate !== null &&
          invoice.dueDate.getTime() > sub.nextDueDate.getTime(),
      };
    });
  }

  /**
   * The subscription status that follows from the invoice an event just settled, or null when it
   * does not change. A CANCELED subscription stays so (only a new checkout revives it).
   */
  private async subscriptionStatusAfter(
    tx: AppTx,
    tenantId: string,
    current: SubscriptionStatus,
    kind: EventKind,
    invoice: { id: string; dueDate: Date; status: InvoiceStatus },
  ): Promise<SubscriptionStatus | null> {
    if (current === 'CANCELED') return null;
    if ((kind === 'payment_confirmed' || kind === 'payment_received') && PAID.has(invoice.status)) {
      // Paid, unless another charge is still overdue: then the account is still overdue.
      const stillOverdue = await tx.invoice.count({
        where: { tenantId, status: 'OVERDUE', id: { not: invoice.id } },
      });
      return stillOverdue > 0 ? 'OVERDUE' : 'ACTIVE';
    }
    if (kind === 'payment_overdue' && invoice.status === 'OVERDUE') {
      // A late OVERDUE for an older charge does not flip an account that has paid a newer one.
      const newerPaid = await tx.invoice.count({
        where: {
          tenantId,
          status: { in: ['CONFIRMED', 'RECEIVED'] },
          dueDate: { gt: invoice.dueDate },
        },
      });
      return newerPaid === 0 ? 'OVERDUE' : null;
    }
    return null;
  }

  /**
   * When the current cycle's due date has passed: applies the scheduled decrease (provider first,
   * then the database, so a gateway failure changes nothing and the sweep tries again) and moves
   * `nextDueDate` to the next cycle. Idempotent; safe to call from the event and from the sweep.
   */
  async advanceCycle(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<'none' | 'advanced' | 'decreased'> {
    const today = todayUtc(now);
    const sub = await this.prisma.client.subscription.findFirst({ where: { tenantId } });
    if (!sub || sub.status === 'CANCELED' || !sub.nextDueDate || sub.nextDueDate >= today) {
      return 'none';
    }
    const newDue = nextCycleDueDate(sub.cycleAnchor, sub.nextDueDate, today);
    if (sub.scheduledQuantity === null) {
      await this.prisma.client.subscription.updateMany({
        where: { id: sub.id, tenantId, nextDueDate: sub.nextDueDate },
        data: { nextDueDate: newDue },
      });
      return 'advanced';
    }

    const claimedNow = await this.prisma.client.device.count({ where: { tenantId } });
    const target = Math.max(sub.scheduledQuantity, claimedNow);
    if (target !== sub.quantity) {
      const tiers = (await this.pricing.current()).tiers;
      await this.provider.updateSubscriptionValue(
        sub.providerSubscriptionId,
        monthlyCentsFor(tiers, target),
        true,
      );
    }
    return this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const cur = await tx.subscription.findFirst({ where: { tenantId } });
      if (
        !cur ||
        cur.scheduledQuantity !== sub.scheduledQuantity ||
        cur.quantity !== sub.quantity
      ) {
        return 'none'; // changed meanwhile: the next sweep starts over
      }
      const claimedBySite = new Map(
        (
          await tx.device.groupBy({ by: ['siteId'], where: { tenantId }, _count: { _all: true } })
        ).map((r) => [r.siteId, r._count._all] as const),
      );
      const claimedTotal = [...claimedBySite.values()].reduce((n, c) => n + c, 0);
      if (Math.max(sub.scheduledQuantity as number, claimedTotal) !== target) return 'none'; // a claim raced in
      const allocations = await tx.siteAllocation.findMany({ where: { tenantId } });
      const trimmed = trimAllocations(
        allocations.map((a) => ({
          siteId: a.siteId,
          devices: a.devices,
          claimed: claimedBySite.get(a.siteId) ?? 0,
        })),
        target,
      );
      for (const a of allocations) {
        const devices = trimmed.get(a.siteId) ?? a.devices;
        if (devices === a.devices) continue;
        if (devices === 0) {
          await tx.siteAllocation.deleteMany({ where: { tenantId, siteId: a.siteId } });
        } else {
          await tx.siteAllocation.updateMany({
            where: { tenantId, siteId: a.siteId },
            data: { devices },
          });
        }
      }
      await tx.subscription.update({
        where: { id: sub.id, tenantId },
        data: { quantity: target, scheduledQuantity: null, nextDueDate: newDue },
      });
      await writeAudit(tx, {
        tenantId,
        actorUserId: null,
        actorRole: null,
        action: 'billing.scheduled-decrease',
        entityType: 'Subscription',
        entityId: sub.id,
        data: { from: sub.quantity, to: target },
      });
      return 'decreased';
    });
  }

  /** Periodic: cycles that turned, and events whose queue job was lost. Returns what it did. */
  async sweep(now: Date = new Date()): Promise<{ cycles: number; replayed: number }> {
    let cycles = 0;
    for (const tenantId of await this.store.tenantsWithPassedDueDate(todayUtc(now))) {
      try {
        if ((await this.advanceCycle(tenantId, now)) !== 'none') cycles += 1;
      } catch (error) {
        this.logger.warn(
          `cycle sweep failed for a tenant: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    let replayed = 0;
    for (const id of await this.store.staleEventIds(new Date(now.getTime() - 2 * 60_000))) {
      try {
        await this.process(id, now);
        replayed += 1;
      } catch (error) {
        this.logger.warn(
          `event replay failed: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    return { cycles, replayed };
  }
}

/** The per-site breakdown a charge carries: the allocations in force when it was created. */
async function perSiteSnapshot(
  tx: AppTx,
  tenantId: string,
): Promise<{ siteName: string; devices: number }[]> {
  const rows = await tx.siteAllocation.findMany({
    where: { tenantId },
    include: { site: { select: { name: true } } },
  });
  return rows
    .filter((r) => r.devices > 0)
    .map((r) => ({ siteName: r.site.name, devices: r.devices }))
    .sort((a, b) => a.siteName.localeCompare(b.siteName));
}
