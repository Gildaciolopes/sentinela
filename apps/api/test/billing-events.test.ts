import { describe, expect, it } from 'vitest';
import { BillingEventProcessor } from '../src/billing/event-processor.js';
import {
  FakeProvider,
  fakeWebhookPayload,
  MemoryCallRecorder,
} from '../src/billing/fake.provider.js';
import { ProviderError } from '../src/billing/provider.js';
import type { PricingService } from '../src/billing/pricing.service.js';
import { MemDb, MemEventStore, fixedPricing, seedTenant } from './billing-fakes.js';

const TENANT = 't1';
const SUB = 'sub_fake_t1';

class FailingProvider extends FakeProvider {
  fail = false;
  override async updateSubscriptionValue(id: string, cents: number, pending: boolean) {
    if (this.fail)
      throw new ProviderError('Asaas PUT /subscriptions/:id failed with 503', 503, [], true);
    await super.updateSubscriptionValue(id, cents, pending);
  }
}

function setup(over: Parameters<typeof seedTenant>[1] = {}) {
  const db = new MemDb();
  seedTenant(db, { status: 'PENDING', quantity: 8, allocations: { s1: 3, s2: 5 }, ...over });
  const store = new MemEventStore(db);
  const recorder = new MemoryCallRecorder();
  const provider = new FailingProvider(recorder);
  const processor = new BillingEventProcessor(
    db.prisma,
    store,
    fixedPricing as unknown as PricingService,
    provider,
  );
  let n = 0;
  const send = (
    type: string,
    o: {
      payment?: string;
      value?: number;
      due?: string;
      at?: string;
      eventId?: string;
      subscription?: string;
      tenant?: string;
      now?: Date;
    } = {},
  ) => {
    n += 1;
    const payload = fakeWebhookPayload({
      eventId: o.eventId ?? `evt-${n}`,
      type,
      subscriptionId: o.subscription ?? SUB,
      tenantId: o.tenant ?? TENANT,
      paymentId: o.payment ?? 'pay_1',
      valueCents: o.value ?? 36200,
      dueDate: o.due ?? '2026-12-13',
      ...(o.at ? { dateCreated: o.at } : {}),
    });
    const id = store.add({ type, payload });
    return processor
      .process(id, o.now ?? new Date('2026-12-11T10:00:00Z'))
      .then((label) => ({ id, label }));
  };
  const invoice = (paymentId = 'pay_1') =>
    db.rows('Invoice').find((i) => i['providerPaymentId'] === paymentId);
  const sub = () => db.rows('Subscription')[0]!;
  return { db, store, provider, recorder, processor, send, invoice, sub };
}

describe('payment events', () => {
  it('PAYMENT_CREATED stores a PENDING invoice with the per-site snapshot and keeps the status', async () => {
    const w = setup();
    const { label } = await w.send('PAYMENT_CREATED');
    expect(label).toBe('invoice_created');
    expect(w.invoice()).toMatchObject({
      tenantId: TENANT,
      status: 'PENDING',
      valueCents: 36200,
      paymentUrl: 'https://pay.fake.sentinela.test/i/pay_1',
      perSite: [
        { siteName: 'Centro', devices: 3 },
        { siteName: 'Jardins', devices: 5 },
      ],
    });
    expect((w.invoice()?.['dueDate'] as Date).toISOString().slice(0, 10)).toBe('2026-12-13');
    expect(w.sub()['status']).toBe('PENDING');
  });

  it('the snapshot is taken when the charge is created, not when it is read', async () => {
    const w = setup();
    await w.send('PAYMENT_CREATED');
    w.db.rows('SiteAllocation')[0]!['devices'] = 1; // the owner moves devices afterwards
    expect((w.invoice()?.['perSite'] as { devices: number }[])[0]?.devices).toBe(3);
  });

  it('PAYMENT_CONFIRMED pays the invoice and activates the subscription', async () => {
    const w = setup();
    await w.send('PAYMENT_CREATED');
    const { label } = await w.send('PAYMENT_CONFIRMED');
    expect(label).toBe('invoice_status+subscription_active');
    expect(w.invoice()?.['status']).toBe('CONFIRMED');
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('PAYMENT_RECEIVED after CONFIRMED moves to RECEIVED; a late CONFIRMED does not go back', async () => {
    const w = setup();
    await w.send('PAYMENT_CREATED');
    await w.send('PAYMENT_CONFIRMED');
    await w.send('PAYMENT_RECEIVED');
    expect(w.invoice()?.['status']).toBe('RECEIVED');
    await w.send('PAYMENT_CONFIRMED', { at: '2026-12-10T00:00:00Z' });
    expect(w.invoice()?.['status']).toBe('RECEIVED');
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('a payment that arrives with no PAYMENT_CREATED before it still creates the invoice', async () => {
    const w = setup();
    const { label } = await w.send('PAYMENT_RECEIVED');
    expect(label).toContain('invoice_created');
    expect(w.invoice()).toMatchObject({ status: 'RECEIVED', valueCents: 36200 });
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('PAYMENT_OVERDUE marks the invoice and the subscription OVERDUE', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED');
    await w.send('PAYMENT_OVERDUE');
    expect(w.invoice()?.['status']).toBe('OVERDUE');
    expect(w.sub()['status']).toBe('OVERDUE');
  });

  it('OVERDUE then paid: the account is ACTIVE again', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED');
    await w.send('PAYMENT_OVERDUE');
    await w.send('PAYMENT_RECEIVED');
    expect(w.invoice()?.['status']).toBe('RECEIVED');
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('out of order: OVERDUE of an older charge after RECEIVED of a newer one does not flip the account', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED', { payment: 'pay_old', due: '2026-11-13' });
    await w.send('PAYMENT_CREATED', { payment: 'pay_new', due: '2026-12-13' });
    await w.send('PAYMENT_RECEIVED', { payment: 'pay_new', due: '2026-12-13' });
    expect(w.sub()['status']).toBe('ACTIVE');
    // the OVERDUE of the November charge was delayed and arrives last
    const { label } = await w.send('PAYMENT_OVERDUE', { payment: 'pay_old', due: '2026-11-13' });
    expect(label).toBe('invoice_status');
    expect(w.invoice('pay_old')?.['status']).toBe('OVERDUE');
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('a late OVERDUE of the SAME charge after it was received changes nothing', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED');
    await w.send('PAYMENT_RECEIVED');
    const { label } = await w.send('PAYMENT_OVERDUE');
    expect(label).toBe('invoice_unchanged');
    expect(w.invoice()?.['status']).toBe('RECEIVED');
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('paying one charge while another is still overdue leaves the account OVERDUE', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED', { payment: 'pay_a', due: '2026-11-13' });
    await w.send('PAYMENT_OVERDUE', { payment: 'pay_a', due: '2026-11-13' });
    await w.send('PAYMENT_CREATED', { payment: 'pay_b', due: '2026-12-13' });
    await w.send('PAYMENT_OVERDUE', { payment: 'pay_b', due: '2026-12-13' });
    await w.send('PAYMENT_RECEIVED', { payment: 'pay_b', due: '2026-12-13' });
    expect(w.sub()['status']).toBe('OVERDUE');
    await w.send('PAYMENT_RECEIVED', { payment: 'pay_a', due: '2026-11-13' });
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('PAYMENT_DELETED cancels the invoice and PAYMENT_REFUNDED refunds it; the subscription is untouched', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED', { payment: 'pay_a' });
    await w.send('PAYMENT_DELETED', { payment: 'pay_a' });
    expect(w.invoice('pay_a')?.['status']).toBe('CANCELED');
    await w.send('PAYMENT_CREATED', { payment: 'pay_b' });
    await w.send('PAYMENT_RECEIVED', { payment: 'pay_b' });
    await w.send('PAYMENT_REFUNDED', { payment: 'pay_b' });
    expect(w.invoice('pay_b')?.['status']).toBe('REFUNDED');
    expect(w.sub()['status']).toBe('ACTIVE');
    // a late CONFIRMED cannot undo the refund
    await w.send('PAYMENT_CONFIRMED', { payment: 'pay_b' });
    expect(w.invoice('pay_b')?.['status']).toBe('REFUNDED');
  });

  it('PAYMENT_UPDATED changes an unpaid charge but never a settled one', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED', { at: '2026-12-10T10:00:00Z' });
    await w.send('PAYMENT_UPDATED', { value: 45700, at: '2026-12-10T11:00:00Z' });
    expect(w.invoice()?.['valueCents']).toBe(45700);
    await w.send('PAYMENT_RECEIVED', { value: 45700, at: '2026-12-10T12:00:00Z' });
    await w.send('PAYMENT_UPDATED', { value: 100, at: '2026-12-10T13:00:00Z' });
    expect(w.invoice()?.['valueCents']).toBe(45700);
  });

  it('details follow the newest event: an older update arriving late is ignored', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED', { at: '2026-12-10T10:00:00Z' });
    await w.send('PAYMENT_UPDATED', { value: 50000, at: '2026-12-10T12:00:00Z' });
    await w.send('PAYMENT_UPDATED', { value: 49000, at: '2026-12-10T11:00:00Z' });
    expect(w.invoice()?.['valueCents']).toBe(50000);
  });

  it('values in reais become exact cents', async () => {
    const w = setup();
    await w.send('PAYMENT_CREATED', { value: 4990 });
    expect(w.invoice()?.['valueCents']).toBe(4990);
  });
});

describe('idempotency and bad input', () => {
  it('the same event twice has no second effect', async () => {
    const w = setup({ status: 'ACTIVE' });
    const first = await w.send('PAYMENT_CREATED');
    expect(await w.processor.process(first.id)).toBe('duplicate');
    expect(w.db.rows('Invoice')).toHaveLength(1);
    const audits = w.db.rows('AuditLog').length;
    await w.processor.process(first.id);
    expect(w.db.rows('AuditLog')).toHaveLength(audits);
  });

  it('a redelivery under a new event id rewrites the same invoice (keyed by payment id)', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('PAYMENT_CREATED');
    await w.send('PAYMENT_CREATED');
    await w.send('PAYMENT_RECEIVED');
    await w.send('PAYMENT_RECEIVED');
    expect(w.db.rows('Invoice')).toHaveLength(1);
    expect(w.invoice()?.['status']).toBe('RECEIVED');
  });

  it('marks every processed event, so it is never applied again', async () => {
    const w = setup();
    const { id } = await w.send('PAYMENT_CREATED');
    expect(w.store.events.get(id)?.processedAt).toBeInstanceOf(Date);
    expect(w.store.events.get(id)?.error).toBeNull();
  });

  it('an unknown event type is stored, marked processed and ignored', async () => {
    const w = setup({ status: 'ACTIVE' });
    const id = w.store.add({
      type: 'PAYMENT_SOMETHING_NEW',
      payload: {
        id: 'e9',
        event: 'PAYMENT_SOMETHING_NEW',
        payment: { id: 'pay_1' },
        extra: { a: 1 },
      },
    });
    expect(await w.processor.process(id)).toBe('ignored');
    expect(w.store.events.get(id)?.processedAt).not.toBeNull();
    expect(w.db.rows('Invoice')).toHaveLength(0);
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('subscription events we do not act on (created, updated) are ignored', async () => {
    const w = setup({ status: 'ACTIVE' });
    expect((await w.send('SUBSCRIPTION_CREATED')).label).toBe('ignored');
    expect((await w.send('SUBSCRIPTION_UPDATED')).label).toBe('ignored');
    expect(w.sub()['status']).toBe('ACTIVE');
  });

  it('an unknown tenant: stored with an error, nothing applied, no throw', async () => {
    const w = setup({ status: 'ACTIVE' });
    const { id, label } = await w.send('PAYMENT_RECEIVED', {
      subscription: 'sub_nobody',
      tenant: 'no-such-tenant',
    });
    expect(label).toBe('unknown_tenant');
    expect(w.store.events.get(id)).toMatchObject({ error: 'unknown_tenant' });
    expect(w.store.events.get(id)?.processedAt).not.toBeNull();
    expect(w.db.rows('Invoice')).toHaveLength(0);
  });

  it('resolves the tenant from externalReference when the subscription id is unknown', async () => {
    const w = setup({ status: 'PENDING' });
    const id = w.store.add({
      type: 'PAYMENT_CREATED',
      payload: {
        id: 'e1',
        event: 'PAYMENT_CREATED',
        payment: { id: 'pay_x', externalReference: TENANT, value: 49, dueDate: '2026-12-13' },
      },
    });
    expect(await w.processor.process(id)).toBe('invoice_created');
    expect(w.invoice('pay_x')?.['tenantId']).toBe(TENANT);
  });

  it('an event of an older provider subscription (after a re-checkout) is recorded and ignored', async () => {
    const w = setup({ status: 'ACTIVE' });
    const id = w.store.add({
      type: 'PAYMENT_OVERDUE',
      payload: {
        id: 'e1',
        event: 'PAYMENT_OVERDUE',
        payment: {
          id: 'pay_old',
          subscription: 'sub_OLD',
          externalReference: TENANT,
          value: 49,
          dueDate: '2026-11-13',
        },
      },
    });
    expect(await w.processor.process(id)).toBe('stale_subscription');
    expect(w.db.rows('Invoice')).toHaveLength(0);
    expect(w.sub()['status']).toBe('ACTIVE');
    expect(w.store.events.get(id)?.error).toBe('stale_subscription');
  });

  it('a malformed payload is recorded, not thrown', async () => {
    const w = setup();
    const id = w.store.add({
      type: 'PAYMENT_CREATED',
      payload: { id: 'e1', event: 'PAYMENT_CREATED', payment: { value: 'x' } },
    });
    expect(await w.processor.process(id)).toBe('malformed');
    expect(w.store.events.get(id)?.error).toBe('malformed_payload');
  });

  it('a charge without a due date cannot be created and says so', async () => {
    const w = setup();
    const id = w.store.add({
      type: 'PAYMENT_CREATED',
      payload: { id: 'e1', event: 'PAYMENT_CREATED', payment: { id: 'p', subscription: SUB } },
    });
    expect(await w.processor.process(id)).toBe('incomplete_payment');
    expect(w.db.rows('Invoice')).toHaveLength(0);
  });

  it('an event for an unknown id returns gone', async () => {
    const w = setup();
    expect(await w.processor.process('missing')).toBe('gone');
  });
});

describe('subscription events', () => {
  it.each(['SUBSCRIPTION_INACTIVATED', 'SUBSCRIPTION_DELETED'])(
    '%s cancels the subscription',
    async (type) => {
      const w = setup({ status: 'ACTIVE', scheduledQuantity: 5 });
      expect((await w.send(type)).label).toBe('subscription_canceled');
      expect(w.sub()).toMatchObject({ status: 'CANCELED', scheduledQuantity: null });
      expect(w.db.rows('AuditLog').at(-1)).toMatchObject({
        action: 'billing.subscription-ended',
        tenantId: TENANT,
      });
    },
  );

  it('is idempotent and a later payment does not revive a canceled subscription', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.send('SUBSCRIPTION_INACTIVATED');
    expect((await w.send('SUBSCRIPTION_DELETED')).label).toBe('already_canceled');
    await w.send('PAYMENT_RECEIVED');
    expect(w.sub()['status']).toBe('CANCELED');
    expect(w.invoice()?.['status']).toBe('RECEIVED'); // the money is recorded all the same
  });

  it('never touches the tenant: no tenant row is written', async () => {
    const w = setup({ status: 'ACTIVE' });
    const before = JSON.stringify(w.db.rows('Tenant'));
    await w.send('SUBSCRIPTION_INACTIVATED');
    await w.send('PAYMENT_OVERDUE');
    expect(JSON.stringify(w.db.rows('Tenant'))).toBe(before);
  });
});

describe('billing cycle and scheduled decrease', () => {
  const DUE = new Date('2026-12-10T00:00:00Z');
  const AFTER = new Date('2026-12-12T09:00:00Z');

  it('nothing happens before the cycle due date has passed', async () => {
    const w = setup({
      status: 'ACTIVE',
      nextDueDate: new Date('2026-12-20T00:00:00Z'),
      scheduledQuantity: 5,
    });
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('none');
    expect(w.sub()).toMatchObject({ quantity: 8, scheduledQuantity: 5 });
    expect(await w.recorder.list()).toHaveLength(0);
  });

  it('without a scheduled decrease it only moves the due date to the next cycle', async () => {
    const w = setup({ status: 'ACTIVE', nextDueDate: DUE });
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('advanced');
    expect((w.sub()['nextDueDate'] as Date).toISOString().slice(0, 10)).toBe('2027-01-10');
    expect(await w.recorder.list()).toHaveLength(0);
    // idempotent: the same moment again changes nothing
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('none');
  });

  it('applies the decrease: provider first with updatePendingPayments, then the database', async () => {
    const w = setup({
      status: 'ACTIVE',
      nextDueDate: DUE,
      scheduledQuantity: 5,
      claimed: { s1: 2, s2: 1 },
    });
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('decreased');
    const calls = await w.recorder.list();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'updateSubscriptionValue',
      args: { id: SUB, value: 245, updatePendingPayments: true }, // 5 devices x R$ 49
    });
    expect(w.sub()).toMatchObject({ quantity: 5, scheduledQuantity: null });
    expect((w.sub()['nextDueDate'] as Date).toISOString().slice(0, 10)).toBe('2027-01-10');
    // allocations 3 + 5 = 8 trimmed to 5, never below what each site already holds (2 and 1)
    const alloc = Object.fromEntries(
      w.db.rows('SiteAllocation').map((a) => [a['siteId'], a['devices']]),
    );
    const total = (Object.values(alloc) as number[]).reduce((n, d) => n + d, 0);
    expect(total).toBe(5);
    expect(alloc['t1-s1'] as number).toBeGreaterThanOrEqual(2);
    expect(alloc['t1-s2'] as number).toBeGreaterThanOrEqual(1);
    expect(w.db.rows('AuditLog').at(-1)).toMatchObject({
      action: 'billing.scheduled-decrease',
      actorUserId: null,
      data: { from: 8, to: 5 },
    });
  });

  it('never goes below the devices claimed in the meantime', async () => {
    const w = setup({
      status: 'ACTIVE',
      nextDueDate: DUE,
      scheduledQuantity: 3,
      claimed: { s1: 3, s2: 2 },
    });
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('decreased');
    expect(w.sub()['quantity']).toBe(5); // 5 claimed
    expect((await w.recorder.list())[0]?.args).toMatchObject({ value: 245 });
  });

  it('a gateway failure changes nothing and the next attempt succeeds', async () => {
    const w = setup({ status: 'ACTIVE', nextDueDate: DUE, scheduledQuantity: 5 });
    w.provider.fail = true;
    await expect(w.processor.advanceCycle(TENANT, AFTER)).rejects.toBeInstanceOf(ProviderError);
    expect(w.sub()).toMatchObject({ quantity: 8, scheduledQuantity: 5 });
    expect((w.sub()['nextDueDate'] as Date).toISOString().slice(0, 10)).toBe('2026-12-10');
    w.provider.fail = false;
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('decreased');
    expect(w.sub()['quantity']).toBe(5);
  });

  it('a canceled subscription has no cycle', async () => {
    const w = setup({ status: 'CANCELED', nextDueDate: DUE, scheduledQuantity: 5 });
    expect(await w.processor.advanceCycle(TENANT, AFTER)).toBe('none');
  });

  it('the charge of the next cycle appearing triggers the check', async () => {
    const w = setup({
      status: 'ACTIVE',
      nextDueDate: DUE,
      scheduledQuantity: 5,
      claimed: { s1: 1 },
    });
    // the November charge was due on the 10th; the January one is created on the 12th
    const { label } = await w.send('PAYMENT_CREATED', {
      payment: 'pay_jan',
      due: '2027-01-10',
      now: AFTER,
    });
    expect(label).toBe('invoice_created');
    expect(w.sub()).toMatchObject({ quantity: 5, scheduledQuantity: null });
    expect((await w.recorder.list()).map((c) => c.method)).toEqual(['updateSubscriptionValue']);
  });

  it('a failing cycle step does not fail the payment event', async () => {
    const w = setup({ status: 'ACTIVE', nextDueDate: DUE, scheduledQuantity: 5 });
    w.provider.fail = true;
    const { id, label } = await w.send('PAYMENT_CREATED', {
      payment: 'pay_jan',
      due: '2027-01-10',
      now: AFTER,
    });
    expect(label).toBe('invoice_created');
    expect(w.store.events.get(id)?.processedAt).not.toBeNull();
    expect(w.sub()['scheduledQuantity']).toBe(5);
  });

  it('the sweep turns cycles that passed and replays events whose job was lost', async () => {
    const w = setup({ status: 'ACTIVE', nextDueDate: DUE });
    const lost = w.store.add({
      type: 'PAYMENT_CREATED',
      payload: fakeWebhookPayload({
        eventId: 'lost',
        type: 'PAYMENT_CREATED',
        subscriptionId: SUB,
        tenantId: TENANT,
        paymentId: 'pay_lost',
        valueCents: 36200,
        dueDate: '2027-01-10',
      }),
      receivedAt: new Date('2026-12-12T08:00:00Z'),
    });
    w.store.add({
      type: 'PAYMENT_CREATED',
      payload: {},
      receivedAt: new Date('2026-12-12T08:59:30Z'), // too fresh: its job may still be running
    });
    expect(await w.processor.sweep(AFTER)).toEqual({ cycles: 1, replayed: 1 });
    expect(w.store.events.get(lost)?.processedAt).not.toBeNull();
    expect(w.invoice('pay_lost')).toBeDefined();
    expect((w.sub()['nextDueDate'] as Date).toISOString().slice(0, 10)).toBe('2027-01-10');
  });
});
