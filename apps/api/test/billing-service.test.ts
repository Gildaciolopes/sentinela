import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CheckoutRequestSchema, type CheckoutRequest } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import { REQUIRED_PERMISSION, ANY_AUTHENTICATED } from '../src/auth/actor.js';
import { PermissionGuard } from '../src/auth/guards.js';
import { BillingController } from '../src/billing/billing.controller.js';
import { BillingService, CHECKOUTS_PER_HOUR } from '../src/billing/billing.service.js';
import { addDays, isoDay, todayUtc } from '../src/billing/cycle.js';
import { FakeProvider, MemoryCallRecorder } from '../src/billing/fake.provider.js';
import { monthlyCentsFor } from '../src/billing/pricing.js';
import type { PricingService } from '../src/billing/pricing.service.js';
import { ProviderError } from '../src/billing/provider.js';
import { Throttle } from '../src/common/throttle.js';
import {
  adminActor,
  MemDb,
  ownerActor,
  platformActor,
  PRICING,
  seedTenant,
  TIERS,
} from './billing-fakes.js';

/** A gateway that can be told to fail, or to do something while a call is in flight. */
class ScriptedProvider extends FakeProvider {
  fail = new Set<string>();
  failStatus = 503;
  onCreateSubscription?: () => void;
  private check(method: string): void {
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
    this.onCreateSubscription?.();
    return super.createSubscription(i);
  }
  override async updateSubscriptionValue(id: string, c: number, p: boolean) {
    this.check('updateSubscriptionValue');
    return super.updateSubscriptionValue(id, c, p);
  }
  override async cancelSubscription(id: string) {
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
  const provider = new ScriptedProvider(recorder);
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

  it('if the database refuses after the gateway accepted, the gateway subscription is cancelled', async () => {
    const w = setup({ subscription: false });
    // a concurrent checkout of the same tenant lands while ours is at the gateway
    w.provider.onCreateSubscription = () =>
      w.db.seed('Subscription', [
        {
          tenantId: 't1',
          status: 'PENDING',
          quantity: 1,
          providerCustomerId: 'x',
          providerSubscriptionId: 'sub_other',
          billingType: 'UNDEFINED',
          cycleAnchor: new Date(),
        },
      ]);
    expect(await statusOf(w.service.checkout(w.owner, checkout()))).toBe(409);
    const methods = (await w.recorder.list()).map((c) => c.method);
    expect(methods).toEqual(['createCustomer', 'createSubscription', 'cancelSubscription']);
    expect(sub(w.db)?.['providerSubscriptionId']).toBe('sub_other');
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
