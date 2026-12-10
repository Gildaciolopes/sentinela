import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CheckoutRequestSchema, type CheckoutRequest } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import { REQUIRED_PERMISSION, ANY_AUTHENTICATED } from '../src/auth/actor.js';
import { PermissionGuard } from '../src/auth/guards.js';
import { BillingController } from '../src/billing/billing.controller.js';
import { BillingEventProcessor } from '../src/billing/event-processor.js';
import { RepriceService } from '../src/billing/reprice.service.js';
import { PoolGate } from '../src/devices/pool-gate.js';
import { BillingService, CHECKOUTS_PER_HOUR } from '../src/billing/billing.service.js';
import { addDays, isoDay, todayUtc } from '../src/billing/cycle.js';
import { MemoryCallRecorder, type FakeProvider } from '../src/billing/fake.provider.js';
import { monthlyCentsFor } from '../src/billing/pricing.js';
import type { PricingService } from '../src/billing/pricing.service.js';
import { ProviderError } from '../src/billing/provider.js';
import { Throttle } from '../src/common/throttle.js';
import {
  adminActor,
  GuardedFakeProvider,
  MemDb,
  MemEventStore,
  ownerActor,
  platformActor,
  PRICING,
  seedTenant,
  TIERS,
} from './billing-fakes.js';

/**
 * A gateway that can be told to fail, or to do something while a call is in flight. Like every
 * provider built on GuardedFakeProvider it throws when called inside a database transaction.
 */
class ScriptedProvider extends GuardedFakeProvider {
  fail = new Set<string>();
  failStatus = 503;
  /** Fails only the Nth call of a method (1-based), e.g. the first of three cancels. */
  failCalls = new Map<string, number>();
  onCreateSubscription?: () => void | Promise<void>;
  onUpdate?: () => void | Promise<void>;
  onCancel?: () => void | Promise<void>;
  private check(method: string): void {
    const left = this.failCalls.get(method);
    if (left !== undefined && left > 0) {
      this.failCalls.set(method, left - 1);
      throw new ProviderError(`Asaas ${method} failed with 503`, 503, [], true);
    }
    if (this.fail.has(method)) {
      throw new ProviderError(
        `Asaas ${method} failed with ${this.failStatus}`,
        this.failStatus,
        ['recusado'],
        this.failStatus >= 500,
      );
    }
  }
  override async createCustomer(i: Parameters<FakeProvider['createCustomer']>[0]) {
    this.check('createCustomer');
    return super.createCustomer(i);
  }
  override async createSubscription(i: Parameters<FakeProvider['createSubscription']>[0]) {
    this.check('createSubscription');
    await this.onCreateSubscription?.();
    return super.createSubscription(i);
  }
  override async updateSubscriptionValue(id: string, c: number, p: boolean) {
    await this.onUpdate?.();
    this.check('updateSubscriptionValue');
    return super.updateSubscriptionValue(id, c, p);
  }
  override async cancelSubscription(id: string) {
    await this.onCancel?.();
    this.check('cancelSubscription');
    return super.cancelSubscription(id);
  }
}

const pricing = {
  current: () => Promise.resolve(PRICING),
  monthlyCents: (n: number) => Promise.resolve(monthlyCentsFor(TIERS, n)),
} as unknown as PricingService;

function setup(over: Parameters<typeof seedTenant>[1] = {}) {
  const db = new MemDb();
  seedTenant(db, over);
  const recorder = new MemoryCallRecorder();
  const provider = new ScriptedProvider(db, recorder);
  const service = new BillingService(db.prisma, pricing, provider, new Throttle());
  return { db, recorder, provider, service, owner: ownerActor() };
}

const customer = { name: 'Padaria Fresh', cpfCnpj: '12345678000199', email: 'dono@fresh.test' };
const checkout = (over: Partial<CheckoutRequest> = {}): CheckoutRequest =>
  CheckoutRequestSchema.parse({
    quantity: 8,
    allocations: [
      { siteId: 't1-s1', devices: 3 },
      { siteId: 't1-s2', devices: 5 },
    ],
    billingType: 'UNDEFINED',
    customer,
    ...over,
  });

const statusOf = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};
const sub = (db: MemDb) => db.rows('Subscription')[0];
const allocations = (db: MemDb) =>
  Object.fromEntries(db.rows('SiteAllocation').map((a) => [a['siteId'], a['devices']]));

describe('checkout', () => {
  it('creates the customer and the subscription at the gateway, then PENDING and the allocations', async () => {
    const w = setup({ subscription: false });
    const view = await w.service.checkout(w.owner, checkout({ billingType: 'PIX' }));

    const calls = await w.recorder.list();
    expect(calls.map((c) => c.method)).toEqual(['createCustomer', 'createSubscription']);
    expect(calls[0]?.args).toMatchObject({ externalReference: 't1' });
    expect(calls[1]?.args).toMatchObject({
      customer: 'cus_fake_t1',
      billingType: 'PIX',
      value: 362, // 5 x 49 + 3 x 39
      cycle: 'MONTHLY',
      externalReference: 't1',
      nextDueDate: isoDay(addDays(todayUtc(new Date()), 3)),
    });
    expect(sub(w.db)).toMatchObject({
      tenantId: 't1',
      status: 'PENDING',
      quantity: 8,
      scheduledQuantity: null,
      providerCustomerId: 'cus_fake_t1',
      providerSubscriptionId: 'sub_fake_t1',
      billingType: 'PIX',
    });
    expect(allocations(w.db)).toEqual({ 't1-s1': 3, 't1-s2': 5 });
    expect(w.db.rows('AuditLog')).toMatchObject([
      { action: 'billing.checkout', tenantId: 't1', data: { quantity: 8, monthlyCents: 36200 } },
    ]);
    expect(view).toMatchObject({
      status: 'PENDING',
      quantity: 8,
      monthlyCents: 36200,
      claimedDevices: 0,
    });
    expect(view.allocations).toEqual([
      { siteId: 't1-s1', siteName: 'Centro', devices: 3, claimed: 0 },
      { siteId: 't1-s2', siteName: 'Jardins', devices: 5, claimed: 0 },
    ]);
  });

  it('the audit row holds no personal data of the customer', async () => {
    const w = setup({ subscription: false });
    await w.service.checkout(w.owner, checkout());
    const text = JSON.stringify(w.db.rows('AuditLog'));
    expect(text).not.toContain('12345678000199');
    expect(text).not.toContain('dono@fresh.test');
  });

  it.each(['PENDING', 'ACTIVE', 'OVERDUE'])(
    'refuses a tenant whose subscription is %s',
    async (status) => {
      const w = setup({ status });
      expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(409);
      expect(await w.recorder.list()).toHaveLength(0);
    },
  );

  it('allows a new checkout after CANCELED, reusing the row with new gateway ids', async () => {
    const w = setup({ status: 'CANCELED', quantity: 4, scheduledQuantity: 2 });
    const before = sub(w.db)!['id'];
    await w.service.checkout(w.owner, checkout());
    expect(w.db.rows('Subscription')).toHaveLength(1);
    expect(sub(w.db)).toMatchObject({
      id: before,
      status: 'PENDING',
      quantity: 8,
      scheduledQuantity: null,
    });
  });

  it('allocations above the quantity are a 409 and nothing reaches the gateway', async () => {
    const w = setup({ subscription: false });
    const bad = checkout({
      quantity: 4,
      allocations: [
        { siteId: 't1-s1', devices: 3 },
        { siteId: 't1-s2', devices: 2 },
      ],
    });
    expect(await statusOf(w.service.checkout(w.owner, bad))).toBe(409);
    expect(await w.recorder.list()).toHaveLength(0);
    expect(w.db.rows('Subscription')).toHaveLength(0);
  });

  it("a site that is not the tenant's is a 404 (other tenant's site included)", async () => {
    const w = setup({ subscription: false });
    seedTenant(w.db, { tenantId: 't2', subscription: false });
    const other = checkout({ allocations: [{ siteId: 't2-s1', devices: 1 }] });
    expect(await statusOf(w.service.checkout(w.owner, other))).toBe(404);
    const missing = checkout({ allocations: [{ siteId: 'nope', devices: 1 }] });
    expect(await statusOf(w.service.checkout(w.owner, missing))).toBe(404);
    expect(await w.recorder.list()).toHaveLength(0);
  });

  it('a site listed twice is a 422', async () => {
    const w = setup({ subscription: false });
    const dup = checkout({
      allocations: [
        { siteId: 't1-s1', devices: 1 },
        { siteId: 't1-s1', devices: 1 },
      ],
    });
    expect(await statusOf(w.service.checkout(w.owner, dup))).toBe(422);
  });

  it('allocations below the devices already claimed are a 409', async () => {
    const w = setup({ subscription: false, claimed: { s1: 2 } });
    const low = checkout({ allocations: [{ siteId: 't1-s1', devices: 1 }] });
    expect(await statusOf(w.service.checkout(w.owner, low))).toBe(409);
    // a site omitted from the request has no allocation, so claimed devices there are a 409 too
    const omitted = checkout({ allocations: [{ siteId: 't1-s2', devices: 5 }] });
    expect(await statusOf(w.service.checkout(w.owner, omitted))).toBe(409);
    const ok = checkout({ allocations: [{ siteId: 't1-s1', devices: 2 }] });
    expect(await statusOf(w.service.checkout(w.owner, ok))).toBe(200);
  });

  it('a gateway refusal of the data is a 422 and stores nothing', async () => {
    const w = setup({ subscription: false });
    w.provider.fail.add('createCustomer');
    w.provider.failStatus = 400;
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(422);
    expect(w.db.rows('Subscription')).toHaveLength(0);
    expect(w.db.rows('SiteAllocation')).toHaveLength(0);
  });

  it('a gateway outage is a 502 and stores nothing', async () => {
    const w = setup({ subscription: false });
    w.provider.fail.add('createSubscription');
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(502);
    expect(w.db.rows('Subscription')).toHaveLength(0);
  });

  it('if the final write fails after the gateway accepted, the gateway subscription is cancelled and the reservation released', async () => {
    const w = setup({ subscription: false });
    w.provider.onCreateSubscription = () => w.db.failNextTransaction(); // the finishing transaction
    await expect(w.service.checkout(w.owner, checkout())).rejects.toThrow('connection lost');
    const methods = (await w.recorder.list()).map((c) => c.method);
    expect(methods).toEqual(['createCustomer', 'createSubscription', 'cancelSubscription']);
    expect(w.db.rows('Subscription')).toHaveLength(0);
    expect(w.db.rows('SiteAllocation')).toHaveLength(0);
  });

  it('takes the tenant lock before changing anything', async () => {
    const w = setup({ subscription: false });
    await w.service.checkout(w.owner, checkout());
    expect(w.db.locks).toContain('t1');
  });

  it('is throttled per tenant', async () => {
    const w = setup({ status: 'ACTIVE' });
    let last = 0;
    for (let i = 0; i <= CHECKOUTS_PER_HOUR; i += 1) {
      last = await statusOf(w.service.checkout(w.owner, checkout()));
    }
    expect(last).toBe(429);
  });

  it('PLATFORM and users without a tenant get 404', async () => {
    const w = setup({ subscription: false });
    expect(await statusOf(w.service.checkout(platformActor(), checkout()))).toBe(404);
  });
});

describe('quantity', () => {
  it('increase is immediate, clears a pending decrease and updates the gateway including open charges', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, scheduledQuantity: 5 });
    const view = await w.service.setQuantity(w.owner, 10);
    expect(sub(w.db)).toMatchObject({ quantity: 10, scheduledQuantity: null });
    expect(await w.recorder.list()).toMatchObject([
      {
        method: 'updateSubscriptionValue',
        args: { id: 'sub_fake_t1', value: 440, updatePendingPayments: true }, // 5 x 49 + 5 x 39
      },
    ]);
    expect(view.quantity).toBe(10);
    expect(view.monthlyCents).toBe(44000);
    expect(w.db.rows('AuditLog').at(-1)).toMatchObject({
      action: 'billing.quantity.increase',
      data: { from: 8, to: 10 },
    });
  });

  it('a gateway failure on an increase leaves the quantity as it was', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    w.provider.fail.add('updateSubscriptionValue');
    expect(await statusOf(w.service.setQuantity(w.owner, 12))).toBe(502);
    expect(sub(w.db)?.['quantity']).toBe(8);
    expect(w.db.rows('AuditLog')).toHaveLength(0);
  });

  it('a decrease is only scheduled: the pool and the gateway stay as they are', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, claimed: { s1: 2 } });
    const view = await w.service.setQuantity(w.owner, 5);
    expect(sub(w.db)).toMatchObject({ quantity: 8, scheduledQuantity: 5 });
    expect(await w.recorder.list()).toHaveLength(0);
    expect(view).toMatchObject({
      quantity: 8,
      scheduledQuantity: 5,
      monthlyCents: 8 * 0 + 5 * 4900 + 3 * 3900,
    });
    expect(w.db.rows('AuditLog').at(-1)).toMatchObject({ action: 'billing.quantity.decrease' });
  });

  it('a decrease below the claimed devices is a 409, down to exactly the claimed number is fine', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, claimed: { s1: 3, s2: 2 } });
    expect(await statusOf(w.service.setQuantity(w.owner, 4))).toBe(409);
    expect(sub(w.db)?.['scheduledQuantity']).toBeNull();
    expect(await statusOf(w.service.setQuantity(w.owner, 5))).toBe(200);
    expect(sub(w.db)?.['scheduledQuantity']).toBe(5);
  });

  it('asking for the current quantity cancels a pending decrease and calls nobody', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, scheduledQuantity: 5 });
    await w.service.setQuantity(w.owner, 8);
    expect(sub(w.db)).toMatchObject({ quantity: 8, scheduledQuantity: null });
    expect(await w.recorder.list()).toHaveLength(0);
  });

  it.each(['NONE', 'CANCELED'])('needs a live subscription (%s is a 409)', async (state) => {
    const w = setup(state === 'NONE' ? { subscription: false } : { status: 'CANCELED' });
    expect(await statusOf(w.service.setQuantity(w.owner, 3))).toBe(409);
  });

  it('an OVERDUE subscription can still change its quantity', async () => {
    const w = setup({ status: 'OVERDUE', quantity: 8 });
    expect(await statusOf(w.service.setQuantity(w.owner, 9))).toBe(200);
  });

  it('takes the tenant lock so it cannot race a claim', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.service.setQuantity(w.owner, 3);
    expect(w.db.locks).toEqual(['t1']);
  });
});

describe('allocations', () => {
  const set = (w: ReturnType<typeof setup>, rows: { siteId: string; devices: number }[]) =>
    w.service.setAllocations(w.owner, rows);

  it('moves devices between sites without touching the price or the gateway', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, allocations: { s1: 3, s2: 5 } });
    const view = await set(w, [
      { siteId: 't1-s1', devices: 6 },
      { siteId: 't1-s2', devices: 2 },
    ]);
    expect(allocations(w.db)).toEqual({ 't1-s1': 6, 't1-s2': 2 });
    expect(await w.recorder.list()).toHaveLength(0);
    expect(view.monthlyCents).toBe(36200);
    expect(w.db.rows('AuditLog').at(-1)).toMatchObject({
      action: 'billing.allocations',
      data: { sites: 2, devices: 8 },
    });
  });

  it('may leave devices unallocated (sum below the quantity)', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    await set(w, [{ siteId: 't1-s1', devices: 2 }]);
    expect(allocations(w.db)).toEqual({ 't1-s1': 2 });
  });

  it('the request is the whole truth: a site left out loses its allocation', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, allocations: { s1: 3, s2: 5 } });
    await set(w, [{ siteId: 't1-s1', devices: 3 }]);
    expect(allocations(w.db)).toEqual({ 't1-s1': 3 });
  });

  it('a sum above the quantity is a 409 and changes nothing', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8, allocations: { s1: 3, s2: 5 } });
    expect(
      await statusOf(
        set(w, [
          { siteId: 't1-s1', devices: 5 },
          { siteId: 't1-s2', devices: 4 },
        ]),
      ),
    ).toBe(409);
    expect(allocations(w.db)).toEqual({ 't1-s1': 3, 't1-s2': 5 });
  });

  it("another tenant's site and an unknown site are a 404", async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    seedTenant(w.db, { tenantId: 't2' });
    expect(await statusOf(set(w, [{ siteId: 't2-s1', devices: 1 }]))).toBe(404);
    expect(await statusOf(set(w, [{ siteId: 'nope', devices: 1 }]))).toBe(404);
  });

  it('an allocation below the devices a site already claimed is a 409 (also by omission)', async () => {
    const w = setup({
      status: 'ACTIVE',
      quantity: 8,
      allocations: { s1: 3, s2: 5 },
      claimed: { s1: 3 },
    });
    expect(await statusOf(set(w, [{ siteId: 't1-s1', devices: 2 }]))).toBe(409);
    expect(await statusOf(set(w, [{ siteId: 't1-s2', devices: 5 }]))).toBe(409);
    expect(allocations(w.db)).toEqual({ 't1-s1': 3, 't1-s2': 5 });
    expect(await statusOf(set(w, [{ siteId: 't1-s1', devices: 3 }]))).toBe(200);
  });

  it('needs a live subscription', async () => {
    const none = setup({ subscription: false });
    expect(await statusOf(set(none, [{ siteId: 't1-s1', devices: 1 }]))).toBe(409);
    const canceled = setup({ status: 'CANCELED' });
    expect(await statusOf(set(canceled, [{ siteId: 't1-s1', devices: 1 }]))).toBe(409);
  });

  it('takes the tenant lock', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    await set(w, [{ siteId: 't1-s1', devices: 1 }]);
    expect(w.db.locks).toEqual(['t1']);
  });
});

describe('cancel', () => {
  it('cancels at the gateway and marks CANCELED, without touching the tenant', async () => {
    const w = setup({ status: 'ACTIVE', scheduledQuantity: 5 });
    const tenantBefore = JSON.stringify(w.db.rows('Tenant'));
    const view = await w.service.cancel(w.owner);
    expect(await w.recorder.list()).toMatchObject([
      { method: 'cancelSubscription', args: { id: 'sub_fake_t1' } },
    ]);
    expect(sub(w.db)).toMatchObject({ status: 'CANCELED', scheduledQuantity: null });
    expect(JSON.stringify(w.db.rows('Tenant'))).toBe(tenantBefore); // alarms keep working
    expect(view.status).toBe('CANCELED');
    expect(w.db.rows('AuditLog').at(-1)).toMatchObject({ action: 'billing.cancel' });
  });

  it('a gateway failure keeps the subscription as it was', async () => {
    const w = setup({ status: 'ACTIVE' });
    w.provider.fail.add('cancelSubscription');
    expect(await statusOf(w.service.cancel(w.owner))).toBe(502);
    expect(sub(w.db)?.['status']).toBe('ACTIVE');
    expect(w.db.rows('AuditLog')).toHaveLength(0);
  });

  it('a subscription already gone at the gateway (404) is cancelled all the same', async () => {
    const w = setup({ status: 'ACTIVE' });
    w.provider.fail.add('cancelSubscription');
    w.provider.failStatus = 404;
    expect(await statusOf(w.service.cancel(w.owner))).toBe(200);
    expect(sub(w.db)?.['status']).toBe('CANCELED');
  });

  it('twice, or with no subscription, is a 409', async () => {
    const w = setup({ status: 'ACTIVE' });
    await w.service.cancel(w.owner);
    expect(await statusOf(w.service.cancel(w.owner))).toBe(409);
    expect(await statusOf(setup({ subscription: false }).service.cancel(ownerActor()))).toBe(409);
  });
});

describe('view and notice', () => {
  it('with no subscription it shows the pilot pool, no amounts and no allocations', async () => {
    const w = setup({ subscription: false, claimed: { s1: 1 } });
    const view = await w.service.view(w.owner);
    expect(view).toMatchObject({
      status: 'NONE',
      quantity: 2,
      scheduledQuantity: null,
      claimedDevices: 1,
      monthlyCents: 0,
      nextDueDate: null,
      invoices: [],
    });
    expect(view.allocations.map((a) => [a.siteName, a.devices, a.claimed])).toEqual([
      ['Centro', 0, 1],
      ['Jardins', 0, 0],
    ]);
  });

  it('shows allocations with claimed counts and the invoices newest first', async () => {
    const w = setup({
      status: 'ACTIVE',
      quantity: 8,
      allocations: { s1: 3, s2: 5 },
      claimed: { s1: 2, s2: 1 },
      nextDueDate: new Date('2027-01-10T00:00:00Z'),
    });
    w.db.seed('Invoice', [
      {
        tenantId: 't1',
        providerPaymentId: 'p1',
        dueDate: new Date('2026-12-10T00:00:00Z'),
        valueCents: 36200,
        status: 'RECEIVED',
        paymentUrl: 'https://pay.example/i/p1',
        perSite: [{ siteName: 'Centro', devices: 3 }],
      },
      {
        tenantId: 't1',
        providerPaymentId: 'p2',
        dueDate: new Date('2027-01-10T00:00:00Z'),
        valueCents: 36200,
        status: 'PENDING',
        paymentUrl: 'not a url',
        perSite: 'corrupt',
      },
    ]);
    const view = await w.service.view(w.owner);
    expect(view.nextDueDate).toBe('2027-01-10');
    expect(view.claimedDevices).toBe(3);
    expect(view.allocations).toEqual([
      { siteId: 't1-s1', siteName: 'Centro', devices: 3, claimed: 2 },
      { siteId: 't1-s2', siteName: 'Jardins', devices: 5, claimed: 1 },
    ]);
    expect(view.invoices.map((i) => i.dueDate)).toEqual(['2027-01-10', '2026-12-10']);
    // a stored row that no longer fits the contract degrades instead of failing the page
    expect(view.invoices[0]).toMatchObject({ paymentUrl: null, perSite: [] });
    expect(view.invoices[1]).toMatchObject({ paymentUrl: 'https://pay.example/i/p1' });
  });

  it('never shows another tenant its neighbour data', async () => {
    const w = setup({ status: 'ACTIVE', allocations: { s1: 3 } });
    seedTenant(w.db, { tenantId: 't2', allocations: { s1: 9 }, claimed: { s1: 4 } });
    w.db.seed('Invoice', [
      {
        tenantId: 't2',
        providerPaymentId: 'pz',
        dueDate: new Date('2026-12-10T00:00:00Z'),
        valueCents: 1,
        perSite: [],
      },
    ]);
    const view = await w.service.view(w.owner);
    expect(view.invoices).toEqual([]);
    expect(view.claimedDevices).toBe(0);
    expect(view.allocations.map((a) => a.siteId)).toEqual(['t1-s1', 't1-s2']);
  });

  it('a canceled subscription shows the pilot pool again', async () => {
    const w = setup({ status: 'CANCELED', quantity: 8, allocations: { s1: 3 } });
    const view = await w.service.view(w.owner);
    expect(view).toMatchObject({ status: 'CANCELED', quantity: 2, monthlyCents: 0 });
    expect(view.allocations.every((a) => a.devices === 0)).toBe(true);
  });

  it('the notice is the status only, for every user of the tenant', async () => {
    const w = setup({ status: 'OVERDUE' });
    expect(await w.service.notice(adminActor())).toEqual({ subscriptionStatus: 'OVERDUE' });
    expect(await w.service.notice(w.owner)).toEqual({ subscriptionStatus: 'OVERDUE' });
    expect(await w.service.notice(platformActor())).toEqual({ subscriptionStatus: 'NONE' });
    const none = setup({ subscription: false });
    expect(await none.service.notice(adminActor())).toEqual({ subscriptionStatus: 'NONE' });
    // another tenant's overdue status is invisible
    expect(await w.service.notice(adminActor('t9'))).toEqual({ subscriptionStatus: 'NONE' });
  });

  it('OVERDUE still serves the whole billing view', async () => {
    const w = setup({ status: 'OVERDUE', allocations: { s1: 3 } });
    expect((await w.service.view(w.owner)).status).toBe('OVERDUE');
  });
});

describe('permissions on the billing routes', () => {
  const reflector = new Reflector();
  const guard = new PermissionGuard(reflector);
  const proto = BillingController.prototype;
  const ctxFor = (handler: (...a: never[]) => unknown, role: 'OWNER' | 'ADMIN' | 'PLATFORM') =>
    ({
      getHandler: () => handler,
      getClass: () => BillingController,
      switchToHttp: () => ({ getRequest: () => ({ actor: { role, siteIds: [], tenant: null } }) }),
    }) as unknown as ExecutionContext;
  const statusFor = (h: (...a: never[]) => unknown, role: 'OWNER' | 'ADMIN' | 'PLATFORM') => {
    try {
      return guard.canActivate(ctxFor(h, role)) ? 200 : 0;
    } catch (e) {
      return (e as { getStatus(): number }).getStatus();
    }
  };

  const managed = [
    proto.view,
    proto.checkout,
    proto.quantity,
    proto.allocations,
    proto.cancel,
    proto.ask,
    proto.answer,
  ] as ((...a: never[]) => unknown)[];

  it('every subscription route needs billing:manage', () => {
    for (const h of managed)
      expect(Reflect.getMetadata(REQUIRED_PERMISSION, h)).toBe('billing:manage');
  });

  it('an ADMIN gets 403 on all of them, the OWNER passes, PLATFORM is refused', () => {
    for (const h of managed) {
      expect(statusFor(h, 'ADMIN')).toBe(403);
      expect(statusFor(h, 'PLATFORM')).toBe(403);
      expect(statusFor(h, 'OWNER')).toBe(200);
    }
  });

  it('the notice is for any signed-in user and the support form for the tenant roles', () => {
    const notice = proto.notice as (...a: never[]) => unknown;
    expect(Reflect.getMetadata(ANY_AUTHENTICATED, notice)).toBe(true);
    for (const role of ['OWNER', 'ADMIN', 'PLATFORM'] as const)
      expect(statusFor(notice, role)).toBe(200);
    const support = proto.supportRequest as (...a: never[]) => unknown;
    expect(statusFor(support, 'ADMIN')).toBe(200);
    expect(statusFor(support, 'OWNER')).toBe(200);
    expect(statusFor(support, 'PLATFORM')).toBe(403);
  });
});

describe('checkout reserves first, then calls the gateway, then finishes', () => {
  it('a reserved row (no gateway ids yet) is visible to the database while the gateway answers', async () => {
    const w = setup({ subscription: false });
    let during: Record<string, unknown> | undefined;
    let notice: unknown;
    let slot: unknown;
    w.provider.onCreateSubscription = async () => {
      during = { ...sub(w.db) };
      notice = await w.service.notice(w.owner);
      // a device claim in this window still sees the pilot pool, not an unfinished subscription
      slot = await w.db.client
        .$transaction((tx) => new PoolGate().assertSlot(tx as never, 't1', 't1-s1'))
        .then(
          () => 'ok',
          (e: Error) => e.message,
        );
    };
    await w.service.checkout(w.owner, checkout());
    expect(during).toMatchObject({
      status: 'PENDING',
      providerSubscriptionId: null,
      providerCustomerId: null,
      quantity: 8,
    });
    expect(notice).toEqual({ subscriptionStatus: 'NONE' });
    expect(slot).toBe('ok');
    expect(sub(w.db)).toMatchObject({
      providerSubscriptionId: 'sub_fake_t1',
      chargedCents: 36200,
    });
  });

  it('the subscription row id travels to the gateway as the reference', async () => {
    const w = setup({ subscription: false });
    await w.service.checkout(w.owner, checkout());
    const call = (await w.recorder.list()).find((c) => c.method === 'createSubscription');
    expect(call?.args['reference']).toBe(sub(w.db)?.['id']);
  });

  it('a second concurrent checkout is a 409 before it reaches the gateway', async () => {
    const w = setup({ subscription: false });
    let second: number | undefined;
    w.provider.onCreateSubscription = async () => {
      w.provider.onCreateSubscription = undefined;
      second = await statusOf(
        w.service.checkout(w.owner, checkout({ quantity: 6, allocations: [] })),
      );
    };
    await w.service.checkout(w.owner, checkout());
    expect(second).toBe(409);
    const methods = (await w.recorder.list()).map((c) => c.method);
    expect(methods).toEqual(['createCustomer', 'createSubscription']); // only the first one
  });

  it('a gateway refusal releases the reservation: the row is gone and the owner can retry', async () => {
    const w = setup({ subscription: false });
    w.provider.failCalls.set('createSubscription', 1);
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(502);
    expect(w.db.rows('Subscription')).toHaveLength(0);
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(200);
  });

  it('a refusal on a re-checkout leaves the old row CANCELED, not deleted', async () => {
    const w = setup({ status: 'CANCELED' });
    w.provider.failCalls.set('createSubscription', 1);
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(502);
    expect(sub(w.db)).toMatchObject({ status: 'CANCELED', providerSubscriptionId: null });
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(200);
    expect(sub(w.db)).toMatchObject({ status: 'PENDING', providerSubscriptionId: 'sub_fake_t1' });
  });

  it('allocations are validated again at the end: a device claimed meanwhile cancels the gateway subscription', async () => {
    const w = setup({ subscription: false });
    w.provider.onCreateSubscription = () => {
      // 4 devices claimed in Centro while the gateway worked; the request allocated only 3 there
      for (let i = 0; i < 4; i += 1) w.db.seed('Device', [{ tenantId: 't1', siteId: 't1-s1' }]);
    };
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(409);
    expect((await w.recorder.list()).map((c) => c.method)).toEqual([
      'createCustomer',
      'createSubscription',
      'cancelSubscription',
    ]);
    expect(w.db.rows('Subscription')).toHaveLength(0);
    expect(w.db.rows('SiteAllocation')).toHaveLength(0);
  });

  it('the cancel of a loser is retried up to 3 times, and a success on the last one leaves no flag', async () => {
    const w = setup({ subscription: false });
    w.provider.onCreateSubscription = () => w.db.failNextTransaction(); // the finishing write
    w.provider.failCalls.set('cancelSubscription', 2);
    await expect(w.service.checkout(w.owner, checkout())).rejects.toThrow('connection lost');
    expect(w.provider.failCalls.get('cancelSubscription')).toBe(0); // two failed, third went through
    expect((await w.recorder.list()).filter((c) => c.method === 'cancelSubscription')).toHaveLength(
      1,
    );
    expect(w.db.rows('Subscription')).toHaveLength(0);
  });

  it('when all 3 cancels fail the orphan is flagged for PLATFORM with its gateway ids, never silent', async () => {
    const w = setup({ subscription: false });
    w.provider.onCreateSubscription = () => w.db.failNextTransaction();
    w.provider.failCalls.set('cancelSubscription', 3);
    await expect(w.service.checkout(w.owner, checkout())).rejects.toThrow('connection lost');
    expect(w.provider.failCalls.get('cancelSubscription')).toBe(0);
    expect(sub(w.db)).toMatchObject({
      status: 'CANCELED',
      providerSubscriptionId: 'sub_fake_t1',
      needsAttention: true,
      attentionReason: 'checkout_orphan_gateway_subscription',
    });
    // the owner cannot subscribe again until a human has looked at it
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(409);
  });

  it('a reserved row blocks a new checkout', async () => {
    const w = setup({ status: 'PENDING' });
    Object.assign(sub(w.db)!, { providerSubscriptionId: null, providerCustomerId: null });
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(409);
    expect(w.recorder.calls).toHaveLength(0);
  });

  it('a reserved row is not a subscription for the view and cannot be changed or cancelled', async () => {
    const w = setup({ status: 'PENDING' });
    Object.assign(sub(w.db)!, { providerSubscriptionId: null, providerCustomerId: null });
    expect((await w.service.view(w.owner)).status).toBe('NONE');
    expect(await statusOf(w.service.setQuantity(w.owner, 9))).toBe(409);
    expect(await statusOf(w.service.cancel(w.owner))).toBe(409);
    expect(
      await statusOf(w.service.setAllocations(w.owner, [{ siteId: 't1-s1', devices: 1 }])),
    ).toBe(409);
  });
});

describe('gateway changes: intent, call outside the transaction, settle', () => {
  const later = (ms = 10 * 60_000) => new Date(Date.now() + ms);
  function withProcessor(w: ReturnType<typeof setup>) {
    return new BillingEventProcessor(w.db.prisma, new MemEventStore(w.db), pricing, w.provider);
  }

  it('an increase stores an intent first and settles it after the gateway answered', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    let during: Record<string, unknown> | undefined;
    w.provider.onUpdate = () => {
      during = { ...sub(w.db) };
    };
    await w.service.setQuantity(w.owner, 10);
    expect(during).toMatchObject({
      quantity: 8,
      pendingKind: 'quantity',
      pendingTargetQuantity: 10,
    });
    expect(sub(w.db)).toMatchObject({
      quantity: 10,
      chargedCents: 44000,
      pendingKind: null,
      pendingRequestId: null,
      pendingAt: null,
    });
    expect(sub(w.db)?.['version']).toBe(2); // intent, then settle
  });

  it('a second change while one is in flight is a 409; a stale intent does not block', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    let other: number | undefined;
    let cancel: number | undefined;
    w.provider.onUpdate = async () => {
      w.provider.onUpdate = undefined;
      other = await statusOf(w.service.setQuantity(w.owner, 12));
      cancel = await statusOf(w.service.cancel(w.owner));
    };
    await w.service.setQuantity(w.owner, 10);
    expect([other, cancel]).toEqual([409, 409]);
    expect(sub(w.db)).toMatchObject({ quantity: 10, status: 'ACTIVE' });

    Object.assign(sub(w.db)!, {
      pendingKind: 'quantity',
      pendingRequestId: 'old',
      pendingTargetQuantity: 99,
      pendingAt: new Date(Date.now() - 5 * 60_000),
    });
    expect(await statusOf(w.service.setQuantity(w.owner, 12))).toBe(200);
    expect(sub(w.db)).toMatchObject({ quantity: 12, pendingRequestId: null });
  });

  it('a gateway failure clears the intent: nothing changed, the next try works', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    w.provider.failCalls.set('updateSubscriptionValue', 1);
    expect(await statusOf(w.service.setQuantity(w.owner, 12))).toBe(502);
    expect(sub(w.db)).toMatchObject({ quantity: 8, pendingKind: null, chargedCents: null });
    expect(await statusOf(w.service.setQuantity(w.owner, 12))).toBe(200);
  });

  it('a database failure after the gateway accepted is reconciled by the sweep to the STORED quantity', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    w.provider.onUpdate = () => {
      w.provider.onUpdate = undefined;
      w.db.failNextTransaction(); // the settle transaction
    };
    await expect(w.service.setQuantity(w.owner, 12)).rejects.toThrow('connection lost');
    expect(sub(w.db)).toMatchObject({ quantity: 8, pendingKind: 'quantity' });
    const values = async () =>
      (await w.recorder.list()).map((c) => (c.args as { value: number }).value);
    expect(await values()).toEqual([5 * 49 + 7 * 39]); // the gateway has 12 devices, we have 8

    const r = await withProcessor(w).sweep(later());
    expect(r.reconciled).toBe(1);
    expect(await values()).toEqual([518, 362]); // back to the value of 8 devices
    expect(sub(w.db)).toMatchObject({ quantity: 8, chargedCents: 36200, pendingKind: null });
    // the owner's retry now works from a clean state
    expect(await statusOf(w.service.setQuantity(w.owner, 12))).toBe(200);
    expect((await values()).at(-1)).toBe(518);
  });

  it('a cancellation the gateway accepted but we could not store is finished by the sweep', async () => {
    const w = setup({ status: 'ACTIVE' });
    w.provider.onCancel = () => {
      w.provider.onCancel = undefined;
      w.db.failNextTransaction();
    };
    await expect(w.service.cancel(w.owner)).rejects.toThrow('connection lost');
    expect(sub(w.db)).toMatchObject({ status: 'ACTIVE', pendingKind: 'cancel' });
    await withProcessor(w).sweep(later());
    expect(sub(w.db)).toMatchObject({ status: 'CANCELED', pendingKind: null });
  });

  it('a gateway failure on cancel clears the intent', async () => {
    const w = setup({ status: 'ACTIVE' });
    w.provider.failCalls.set('cancelSubscription', 1);
    expect(await statusOf(w.service.cancel(w.owner))).toBe(502);
    expect(sub(w.db)).toMatchObject({ status: 'ACTIVE', pendingKind: null });
  });

  it('every gateway method refuses to run inside a transaction (the guard itself)', async () => {
    const w = setup({ status: 'ACTIVE' });
    await expect(
      w.db.client.$transaction(() => w.provider.updateSubscriptionValue('x', 100, true)),
    ).rejects.toThrow(/inside a database transaction/);
  });
});

describe('unique constraints of the fake database', () => {
  it('providerSubscriptionId and providerPaymentId are unique, nulls are not', async () => {
    const w = setup({ subscription: false });
    const row = { tenantId: 'a', status: 'PENDING', quantity: 1, cycleAnchor: new Date() };
    await w.db.client.subscription.create({ data: { ...row, providerSubscriptionId: null } });
    await w.db.client.subscription.create({
      data: { ...row, tenantId: 'b', providerSubscriptionId: null },
    });
    await w.db.client.subscription.create({
      data: { ...row, tenantId: 'c', providerSubscriptionId: 's1' },
    });
    await expect(
      w.db.client.subscription.create({
        data: { ...row, tenantId: 'd', providerSubscriptionId: 's1' },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      w.db.client.subscription.create({ data: { ...row, providerSubscriptionId: null } }),
    ).rejects.toMatchObject({ code: 'P2002' }); // tenantId 'a' again
  });
});

describe('price changes do not reach existing subscriptions by themselves', () => {
  function mutable() {
    const tiers = TIERS.map((t) => ({ ...t }));
    return {
      tiers,
      service: {
        current: () => Promise.resolve({ ...PRICING, tiers }),
      } as unknown as PricingService,
    };
  }

  it('the view shows what is billed and what the new price list says', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    const p = mutable();
    sub(w.db)!['chargedCents'] = 36200;
    const service = new BillingService(
      w.db.prisma,
      { ...p.service, monthlyCents: () => Promise.resolve(0) } as unknown as PricingService,
      w.provider,
      new Throttle(),
    );
    p.tiers[0]!.unitCents = 5900; // R$ 49 becomes R$ 59 for the first 5 devices
    const view = await service.view(w.owner);
    expect(view.chargedCents).toBe(36200);
    expect(view.monthlyCents).toBe(5 * 5900 + 3 * 3900);
    expect(await w.recorder.list()).toHaveLength(0); // the gateway was not touched
  });

  it('PLATFORM reprice rewrites every live subscription through intent and settle, and is audited', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    const p = mutable();
    sub(w.db)!['chargedCents'] = 36200;
    p.tiers[0]!.unitCents = 5900;
    const audits: unknown[] = [];
    const reprice = new RepriceService(
      w.db.prisma,
      {
        repriceCandidates: () => Promise.resolve(['t1', 'nobody']),
        auditReprice: (_a: unknown, c: unknown) => {
          audits.push(c);
          return Promise.resolve();
        },
      },
      p.service,
      w.provider,
    );
    let during: unknown;
    w.provider.onUpdate = () => {
      during = sub(w.db)?.['pendingKind'];
    };
    const out = await reprice.repriceAll(platformActor());
    expect(out).toEqual({ repriced: 1, skipped: 1, failed: 0 });
    expect(during).toBe('reprice');
    expect((await w.recorder.list()).map((c) => (c.args as { value: number }).value)).toEqual([
      5 * 59 + 3 * 39,
    ]);
    expect(sub(w.db)).toMatchObject({ quantity: 8, chargedCents: 41200, pendingKind: null });
    expect(w.db.rows('AuditLog').at(-1)).toMatchObject({
      action: 'billing.reprice',
      tenantId: 't1',
      data: { quantity: 8, from: 36200, to: 41200 },
    });
    expect(audits).toEqual([{ repriced: 1, skipped: 1, failed: 0 }]);
  });

  it('a gateway failure during a reprice leaves the intent for the sweep and counts as failed', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    const p = mutable();
    p.tiers[0]!.unitCents = 5900;
    const reprice = new RepriceService(
      w.db.prisma,
      { repriceCandidates: () => Promise.resolve(['t1']), auditReprice: () => Promise.resolve() },
      p.service,
      w.provider,
    );
    w.provider.failCalls.set('updateSubscriptionValue', 1);
    expect((await reprice.repriceAll(platformActor())).failed).toBe(1);
    expect(sub(w.db)).toMatchObject({ pendingKind: 'reprice', quantity: 8 });
    const processor = new BillingEventProcessor(
      w.db.prisma,
      new MemEventStore(w.db),
      p.service,
      w.provider,
    );
    expect((await processor.sweep(new Date(Date.now() + 10 * 60_000))).reconciled).toBe(1);
    expect(sub(w.db)).toMatchObject({ chargedCents: 41200, pendingKind: null });
  });

  it('skips cancelled subscriptions and ones with a change in flight', async () => {
    const w = setup({ status: 'ACTIVE', quantity: 8 });
    Object.assign(sub(w.db)!, {
      pendingKind: 'quantity',
      pendingRequestId: 'r',
      pendingAt: new Date(),
    });
    const reprice = new RepriceService(
      w.db.prisma,
      { repriceCandidates: () => Promise.resolve(['t1']), auditReprice: () => Promise.resolve() },
      mutable().service,
      w.provider,
    );
    expect(await reprice.repriceAll(platformActor())).toEqual({
      repriced: 0,
      skipped: 1,
      failed: 0,
    });
    expect(await w.recorder.list()).toHaveLength(0);
  });
});

describe('payment links and gateway messages in the view and the errors', () => {
  it('only https payment links reach the owner', async () => {
    const w = setup({ status: 'ACTIVE' });
    const base = { tenantId: 't1', valueCents: 100, perSite: [], status: 'PENDING' };
    w.db.seed('Invoice', [
      {
        ...base,
        providerPaymentId: 'p1',
        dueDate: new Date('2026-12-13T00:00:00Z'),
        paymentUrl: 'http://pay.test/1',
      },
      {
        ...base,
        providerPaymentId: 'p2',
        dueDate: new Date('2026-11-13T00:00:00Z'),
        paymentUrl: 'https://pay.test/2',
      },
      {
        ...base,
        providerPaymentId: 'p3',
        dueDate: new Date('2026-10-13T00:00:00Z'),
        paymentUrl: 'javascript:alert(1)',
      },
    ]);
    const view = await w.service.view(w.owner);
    expect(view.invoices.map((i) => i.paymentUrl)).toEqual([null, 'https://pay.test/2', null]);
  });

  it('a 422 shows a capped message without digits runs or URLs', async () => {
    const w = setup({ subscription: false });
    w.provider.onCreateSubscription = () => undefined;
    w.provider.fail.add('createCustomer');
    w.provider.failStatus = 400;
    const noisy = (): ProviderError =>
      new ProviderError('x', 400, [`CPF 12345678901 invalido ${'x'.repeat(400)} https://a.test/b`]);
    w.provider.createCustomer = () => Promise.reject(noisy());
    const err = await w.service.checkout(w.owner, checkout()).catch((e: unknown) => e);
    const body = JSON.stringify((err as { getResponse(): unknown }).getResponse());
    expect(body).not.toMatch(/12345678901|a\.test/);
    expect(
      (err as { getResponse(): { message: string } }).getResponse().message.length,
    ).toBeLessThanOrEqual(200);
  });
});
