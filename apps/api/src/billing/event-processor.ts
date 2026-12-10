import { Inject, Injectable, Logger } from '@nestjs/common';
import type { SubscriptionStatus } from '@sentinela/schemas';
import { writeAudit } from '../audit/audit.js';
import { PrismaService } from '../db/prisma.service.js';
import type { AppTx } from '../db/clients.js';
import type { Subscription } from '../generated/prisma/client.js';
import { lockTenant } from '../devices/pool-gate.js';
import { BillingPlatformStore, type StoredEvent } from './billing-platform.store.js';
import { dayStart, nextCycleDueDate, todayUtc, trimAllocations } from './cycle.js';
import { monthlyCentsFor } from './pricing.js';
import { PricingService } from './pricing.service.js';
import { GatewaySync, intentOf, isLive, newIntent, NO_INTENT } from './gateway-sync.js';
import {
  httpsUrlOrNull,
  PAYMENT_PROVIDER,
  reaisToCents,
  type PaymentProvider,
} from './provider.js';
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
  | 'loadEvent'
  | 'finishEvent'
  | 'resolveTenant'
  | 'tenantsWithPassedDueDate'
  | 'staleEventIds'
  | 'paymentOwner'
  | 'tenantsWithPendingIntent'
  | 'staleReservations'
  | 'flagAttention'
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
  private readonly sync: GatewaySync;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingPlatformStore) private readonly store: EventPort,
    @Inject(PricingService) private readonly pricing: Pick<PricingService, 'current'>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {
    this.sync = new GatewaySync(prisma, provider, pricing);
  }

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

  private async apply(
    tenantId: string,
    ev: StoredEvent,
    body: WebhookBody,
    kind: EventKind,
  ): Promise<Applied> {
    if (body.payment) {
      // A provider payment id is unique across tenants; one that belongs to another tenant must
      // never be rewritten from here, and retrying cannot change that.
      const owner = await this.store.paymentOwner(body.payment.id);
      if (owner && owner !== tenantId) {
        this.logger.warn(`event ${ev.id}: payment id already belongs to another tenant`);
        return { label: PAYMENT_OWNED, error: PAYMENT_OWNED };
      }
    }
    return this.prisma.client.$transaction(async (tx) => {
      // Parallel workers (or a worker and a quantity change) serialise per tenant here.
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (!sub) return { label: 'no_subscription', error: 'no_subscription' };
      if (sub.status === 'PENDING' && sub.providerSubscriptionId === null) {
        // The checkout has not written the gateway ids yet: an event may race ahead of it.
        // Throwing sends it back to the queue (retried with backoff, then replayed by the sweep).
        throw new Error('subscription_not_ready');
      }
      const named = body.payment?.subscription ?? body.subscription?.id;
      if (named && named !== sub.providerSubscriptionId) {
        return { label: 'stale_subscription', error: 'stale_subscription' };
      }

      if (kind === 'subscription_ended') {
        if (sub.status === 'CANCELED') return { label: 'already_canceled' };
        await tx.subscription.update({
          where: { id: sub.id, tenantId },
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
          action: 'billing.subscription-ended',
          entityType: 'Subscription',
          entityId: sub.id,
          data: { event: ev.type, from: sub.status },
        });
        return { label: 'subscription_canceled' };
      }

      const payment = body.payment;
      if (!payment) return { label: 'missing_payment', error: 'missing_payment' };
      // Two clocks, never mixed: the provider's `dateCreated` when it has one, else our receive
      // time, each compared only with a value of its own kind (see Invoice.lastEventAt/lastReceivedAt).
      const providerAt = eventTime(body.dateCreated);
      const target: InvoiceStatus | null = TARGET_STATUS[kind] ?? null; // null: details only
      const valueCents = payment.value == null ? null : reaisToCents(payment.value);
      const url = httpsUrlOrNull(payment.invoiceUrl);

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
            paymentUrl: url,
            perSite: await perSiteSnapshot(tx, tenantId),
            lastEventAt: providerAt,
            lastReceivedAt: ev.receivedAt,
          },
        });
        invoice = created;
        label = 'invoice_created';
      } else {
        const stale = providerAt
          ? existing.lastEventAt !== null && providerAt < existing.lastEventAt
          : existing.lastReceivedAt !== null && ev.receivedAt < existing.lastReceivedAt;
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
          if (url && url !== existing.paymentUrl) data['paymentUrl'] = url;
        }
        // Status only moves forward; same rank (REFUNDED/CANCELED) follows the newer event.
        // PAYMENT_RESTORED is the one way back: a deleted charge returns to PENDING.
        let nextStatus: InvoiceStatus = existing.status;
        if (kind === 'payment_restored' && existing.status === 'CANCELED') {
          if (!stale) nextStatus = 'PENDING';
        } else if (target) {
          const higher = INVOICE_RANK[target] > INVOICE_RANK[existing.status];
          const sameRank = INVOICE_RANK[target] === INVOICE_RANK[existing.status];
          // A stale deletion must not undo a later restore; other forward moves hold in any order.
          const lateDelete = stale && target === 'CANCELED';
          if ((higher && !lateDelete) || (sameRank && !stale)) nextStatus = target;
        }
        if (nextStatus !== existing.status) data['status'] = nextStatus;
        if (!stale) {
          if (providerAt) data['lastEventAt'] = providerAt;
          data['lastReceivedAt'] = ev.receivedAt;
        }
        const changed = Object.keys(data).length > 0;
        const row = changed
          ? await tx.invoice.update({ where: { id: existing.id, tenantId }, data })
          : existing;
        invoice = row;
        const detailsChanged = Object.keys(data).some(
          (k) => k !== 'lastEventAt' && k !== 'lastReceivedAt' && k !== 'status',
        );
        label =
          nextStatus !== existing.status
            ? 'invoice_status'
            : detailsChanged
              ? 'invoice_updated'
              : 'invoice_unchanged';
      }

      const next = await recomputeStatus(tx, tenantId, sub.status);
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
   * When the current cycle's due date has passed: applies the scheduled decrease and moves
   * `nextDueDate` to the next cycle. Idempotent; safe to call from the event and from the sweep.
   *
   * The tenant lock is held around read, decision and write of each short transaction, and the
   * gateway is called between two of them (see {@link GatewaySync}): the decision is an intent,
   * the gateway call follows, the result is stored if the intent is still ours. When the stored
   * quantity or the claimed devices moved meanwhile, the gateway is put back to the amount of the
   * quantity actually stored, so it never keeps a stale value.
   */
  async advanceCycle(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<'none' | 'advanced' | 'decreased'> {
    const today = todayUtc(now);
    const tiers = (await this.pricing.current()).tiers;

    type Plan =
      | { kind: 'none' | 'advanced' | 'decreased' }
      | {
          kind: 'pending';
          requestId: string;
          sub: Subscription;
          target: number;
          newDue: Date;
        };
    const plan = await this.prisma.client.$transaction(async (tx): Promise<Plan> => {
      await lockTenant(tx, tenantId);
      const sub = await tx.subscription.findFirst({ where: { tenantId } });
      if (
        !sub ||
        sub.status === 'CANCELED' ||
        !sub.providerSubscriptionId ||
        !sub.nextDueDate ||
        sub.nextDueDate >= today
      ) {
        return { kind: 'none' };
      }
      if (isLive(intentOf(sub), now)) return { kind: 'none' }; // a change is in flight
      const newDue = nextCycleDueDate(sub.cycleAnchor, sub.nextDueDate, today);
      if (sub.scheduledQuantity === null) {
        await tx.subscription.update({
          where: { id: sub.id, tenantId },
          data: { nextDueDate: newDue },
        });
        return { kind: 'advanced' };
      }
      const claimed = await claimedTotal(tx, tenantId);
      const target = Math.max(sub.scheduledQuantity, claimed);
      if (target === sub.quantity) {
        // Nothing to tell the gateway: the amount is already right.
        await applyDecrease(tx, sub, target, newDue, null);
        return { kind: 'decreased' };
      }
      const intent = newIntent('cycle', target, now);
      await tx.subscription.update({ where: { id: sub.id, tenantId }, data: intent.data });
      return { kind: 'pending', requestId: intent.requestId, sub, target, newDue };
    });
    if (plan.kind !== 'pending') return plan.kind;

    const valueCents = monthlyCentsFor(tiers, plan.target);
    try {
      await this.provider.updateSubscriptionValue(
        plan.sub.providerSubscriptionId as string,
        valueCents,
        true,
      );
    } catch (error) {
      await this.sync.clear(tenantId, plan.requestId);
      throw error;
    }

    const outcome = await this.prisma.client.$transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const cur = await tx.subscription.findFirst({ where: { tenantId } });
      if (!cur) return 'gone' as const;
      if (cur.pendingRequestId !== plan.requestId) return 'superseded' as const;
      const claimed = await claimedTotal(tx, tenantId);
      const drifted =
        cur.quantity !== plan.sub.quantity ||
        cur.scheduledQuantity !== plan.sub.scheduledQuantity ||
        Math.max(cur.scheduledQuantity ?? 0, claimed) !== plan.target;
      if (drifted) return 'drifted' as const; // a claim raced in: the intent stays, see below
      await applyDecrease(tx, cur, plan.target, plan.newDue, valueCents);
      return 'decreased' as const;
    });
    if (outcome === 'decreased') return 'decreased';
    if (outcome === 'drifted') {
      // The gateway holds `valueCents`, the database a different quantity: put the gateway back.
      await this.sync.settle(tenantId, { requestId: plan.requestId, now });
    } else if (outcome === 'superseded') {
      await this.repushStored(tenantId, tiers, now);
    }
    return 'none'; // the next sweep starts over
  }

  /** Writes the amount of the stored quantity to the gateway, unless a change is in flight. */
  private async repushStored(
    tenantId: string,
    tiers: Parameters<typeof monthlyCentsFor>[0],
    now: Date,
  ): Promise<void> {
    const cur = await this.prisma.client.subscription.findFirst({ where: { tenantId } });
    if (!cur?.providerSubscriptionId || cur.status === 'CANCELED') return;
    if (isLive(intentOf(cur), now)) return; // the owner of that change sets the final amount
    const valueCents = monthlyCentsFor(tiers, cur.quantity);
    await this.provider.updateSubscriptionValue(cur.providerSubscriptionId, valueCents, true);
    await this.prisma.client.subscription.updateMany({
      where: { id: cur.id, tenantId },
      data: { chargedCents: valueCents },
    });
  }

  /**
   * Periodic: reconciles gateway changes that never settled, flags checkouts that never finished,
   * turns cycles that passed and replays events whose queue job was lost.
   */
  async sweep(
    now: Date = new Date(),
  ): Promise<{ cycles: number; replayed: number; reconciled: number; flagged: number }> {
    let reconciled = 0;
    for (const tenantId of await this.store.tenantsWithPendingIntent()) {
      try {
        const done = await this.sync.settle(tenantId, { onlyStale: true, now });
        if (done !== 'skipped') reconciled += 1;
      } catch (error) {
        this.logger.warn(
          `reconcile failed for a tenant: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }

    let flagged = 0;
    const reservedBefore = new Date(now.getTime() - RESERVATION_TTL_MS);
    for (const tenantId of await this.store.staleReservations(reservedBefore)) {
      await this.store.flagAttention(tenantId, 'checkout_incomplete');
      this.logger.error(
        `a checkout reserved a subscription ${RESERVATION_TTL_MS / 60_000}+ minutes ago and never finished: a gateway subscription may be orphaned (tenant ${tenantId})`,
      );
      flagged += 1;
    }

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
    return { cycles, replayed, reconciled, flagged };
  }
}

const PAYMENT_OWNED = 'payment_owned_by_other_tenant';
/** A reservation older than this without gateway ids never finished. */
export const RESERVATION_TTL_MS = 10 * 60_000;

async function claimedTotal(tx: AppTx, tenantId: string): Promise<number> {
  const rows = await tx.device.groupBy({
    by: ['siteId'],
    where: { tenantId },
    _count: { _all: true },
  });
  return rows.reduce((n, r) => n + r._count._all, 0);
}

/**
 * The subscription status that follows from ALL the tenant's charges, not from the event that
 * just arrived, so redelivery and reordering cannot change the outcome. Null when it does not
 * change. A CANCELED subscription stays so (only a new checkout revives it).
 *
 * - OVERDUE: some charge is overdue and no charge due LATER has been paid;
 * - else ACTIVE: some charge is paid (the latest due one, or an older one while the next is open);
 * - else PENDING after having been overdue (nothing paid yet); otherwise unchanged.
 * Canceled and refunded charges count for nothing.
 */
export async function recomputeStatus(
  tx: AppTx,
  tenantId: string,
  current: SubscriptionStatus,
): Promise<SubscriptionStatus | null> {
  if (current === 'CANCELED' || current === 'NONE') return null;
  const live = await tx.invoice.findMany({
    where: { tenantId, status: { in: ['PENDING', 'OVERDUE', 'CONFIRMED', 'RECEIVED'] } },
  });
  const paid = live.filter((i) => PAID.has(i.status));
  const newestPaid = paid.reduce((max, i) => Math.max(max, i.dueDate.getTime()), -Infinity);
  const overdue = live.some((i) => i.status === 'OVERDUE' && !(newestPaid > i.dueDate.getTime()));
  let next: SubscriptionStatus;
  if (overdue) next = 'OVERDUE';
  else if (paid.length > 0) next = 'ACTIVE';
  else next = current === 'OVERDUE' ? 'PENDING' : current;
  return next === current ? null : next;
}

/** Applies a scheduled decrease: trims free allocation slots, stores the quantity, moves the cycle. */
async function applyDecrease(
  tx: AppTx,
  sub: {
    id: string;
    tenantId: string;
    quantity: number;
  },
  target: number,
  newDue: Date,
  valueCents: number | null,
): Promise<void> {
  const tenantId = sub.tenantId;
  const claimedBySite = new Map(
    (await tx.device.groupBy({ by: ['siteId'], where: { tenantId }, _count: { _all: true } })).map(
      (r) => [r.siteId, r._count._all] as const,
    ),
  );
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
    data: {
      quantity: target,
      scheduledQuantity: null,
      nextDueDate: newDue,
      ...(valueCents === null ? {} : { chargedCents: valueCents }),
      ...NO_INTENT,
      version: { increment: 1 },
    },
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
