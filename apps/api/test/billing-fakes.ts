import type { PriceTier } from '@sentinela/schemas';
import type { Actor } from '../src/auth/actor.js';
import type { EventPort } from '../src/billing/event-processor.js';
import type { StoredEvent, TenantRef } from '../src/billing/billing-platform.store.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { FakeProvider, MemoryCallRecorder } from '../src/billing/fake.provider.js';
import type { CreateCustomerInput, CreateSubscriptionInput } from '../src/billing/provider.js';

type Row = Record<string, unknown>;

/** Models that carry a unique key besides `id`; a violation throws like Prisma's P2002. */
const UNIQUE: Record<string, string[]> = {
  Subscription: ['tenantId', 'providerSubscriptionId'],
  Invoice: ['providerPaymentId'],
};

const timeOf = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);

/** Prisma's `{ increment: n }` on a number column, applied like the database would. */
function applyData(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !(value instanceof Date) &&
      'increment' in value
    ) {
      row[key] =
        ((row[key] as number | undefined) ?? 0) + (value as { increment: number }).increment;
    } else {
      row[key] = value;
    }
  }
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    const value = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      return Object.entries(c).every(([op, arg]) => {
        const a = timeOf(arg);
        const v = timeOf(value);
        switch (op) {
          case 'in':
            return (arg as unknown[]).map(timeOf).includes(v);
          case 'not':
            return v !== a;
          case 'gt':
            return (v as number) > (a as number);
          case 'gte':
            return (v as number) >= (a as number);
          case 'lt':
            return (v as number) < (a as number);
          case 'lte':
            return (v as number) <= (a as number);
          case 'equals':
            return v === a;
          default:
            throw new Error(`fake db: unsupported operator ${op}`);
        }
      });
    }
    return timeOf(value) === timeOf(cond);
  });
}

class Table {
  rows: Row[] = [];
  private seq = 0;
  constructor(
    private readonly db: MemDb,
    readonly model: string,
    private readonly defaults: () => Row = () => ({}),
  ) {}

  freshDefaults(): Row {
    return this.defaults();
  }

  private scope(op: string, args: unknown): void {
    checkTenantScope(this.model, op, args);
  }
  private withInclude(row: Row, args: { include?: Row } | undefined): Row {
    if (args?.include && 'site' in args.include) {
      const site = this.db.table('Site').rows.find((s) => s['id'] === row['siteId']);
      return { ...row, site };
    }
    return row;
  }

  findFirst = (args?: { where?: Row; include?: Row; orderBy?: unknown }): Promise<Row | null> => {
    this.scope('findFirst', args);
    const row = this.rows.find((r) => matches(r, args?.where));
    return Promise.resolve(row ? this.withInclude({ ...row }, args) : null);
  };
  findUnique = (args: { where: Row }): Promise<Row | null> => {
    this.scope('findUnique', args);
    return this.findFirst(args);
  };
  findMany = (args?: {
    where?: Row;
    include?: Row;
    take?: number;
    orderBy?: unknown;
  }): Promise<Row[]> => {
    this.scope('findMany', args);
    let out = this.rows.filter((r) => matches(r, args?.where)).map((r) => ({ ...r }));
    const order = args?.orderBy as Row | Row[] | undefined;
    const first = Array.isArray(order) ? order[0] : order;
    if (first) {
      const [key, dir] = Object.entries(first)[0] as [string, string];
      out = out.sort((a, b) => {
        const x = timeOf(a[key]) as number | string;
        const y = timeOf(b[key]) as number | string;
        return (x < y ? -1 : x > y ? 1 : 0) * (dir === 'desc' ? -1 : 1);
      });
    }
    if (args?.take) out = out.slice(0, args.take);
    return Promise.resolve(out.map((r) => this.withInclude(r, args)));
  };
  count = (args?: { where?: Row }): Promise<number> => {
    this.scope('count', args);
    return Promise.resolve(this.rows.filter((r) => matches(r, args?.where)).length);
  };
  groupBy = (args: { by: string[]; where?: Row }): Promise<Row[]> => {
    this.scope('groupBy', args);
    const groups = new Map<string, number>();
    for (const r of this.rows.filter((x) => matches(x, args.where))) {
      const key = String(r[args.by[0] as string]);
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    return Promise.resolve(
      [...groups].map(([k, n]) => ({ [args.by[0] as string]: k, _count: { _all: n } })),
    );
  };
  create = (args: { data: Row }): Promise<Row> => {
    this.scope('create', args);
    const row: Row = {
      id: `${this.model}_${(this.seq += 1)}`,
      createdAt: new Date(),
      ...this.defaults(),
      ...args.data,
    };
    const clash = this.uniqueClash(row, null);
    if (clash) return Promise.reject(clash);
    this.rows.push(row);
    return Promise.resolve({ ...row });
  };
  /** A unique key already taken by another row (nulls never clash, like SQL), as Prisma's P2002. */
  private uniqueClash(row: Row, self: Row | null): Error | null {
    for (const key of UNIQUE[this.model] ?? []) {
      if (row[key] === null || row[key] === undefined) continue;
      if (this.rows.some((r) => r !== self && r[key] === row[key])) {
        return Object.assign(new Error(`unique constraint on ${this.model}.${key}`), {
          code: 'P2002',
        });
      }
    }
    return null;
  }
  createMany = (args: { data: Row[] }): Promise<{ count: number }> => {
    this.scope('createMany', args);
    for (const data of args.data) {
      const row = { id: `${this.model}_${(this.seq += 1)}`, ...this.defaults(), ...data };
      const clash = this.uniqueClash(row, null);
      if (clash) return Promise.reject(clash);
      this.rows.push(row);
    }
    return Promise.resolve({ count: args.data.length });
  };
  update = (args: { where: Row; data: Row }): Promise<Row> => {
    this.scope('update', args);
    const row = this.rows.find((r) => matches(r, args.where));
    if (!row) return Promise.reject(new Error(`fake db: no ${this.model} to update`));
    const next = { ...row };
    applyData(next, args.data);
    const clash = this.uniqueClash(next, row);
    if (clash) return Promise.reject(clash);
    Object.assign(row, next, { updatedAt: new Date() });
    return Promise.resolve({ ...row });
  };
  updateMany = (args: { where: Row; data: Row }): Promise<{ count: number }> => {
    this.scope('updateMany', args);
    const hit = this.rows.filter((r) => matches(r, args.where));
    for (const r of hit) {
      applyData(r, args.data);
      r['updatedAt'] = new Date();
    }
    return Promise.resolve({ count: hit.length });
  };
  deleteMany = (args: { where: Row }): Promise<{ count: number }> => {
    this.scope('deleteMany', args);
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !matches(r, args.where));
    return Promise.resolve({ count: before - this.rows.length });
  };
}

/** A tiny in-memory stand-in for the app Prisma client: only what billing uses, scoped like the real one. */
export class MemDb {
  private readonly tables = new Map<string, Table>();
  /** Raw lock calls, in order. */
  readonly locks: string[] = [];
  /** How many transactions are open right now; a gateway call must see 0 (see GuardedProvider). */
  txOpen = 0;
  /** Makes the Nth next `$transaction` (1 = the very next) throw before running, like a lost connection. */
  private failTransactionIn = 0;
  failNextTransaction(afterN = 1): void {
    this.failTransactionIn = afterN;
  }

  constructor() {
    for (const [model, defaults] of [
      ['Tenant', () => ({ pilotDevicePool: 0 })],
      ['Site', () => ({})],
      ['Device', () => ({})],
      [
        'Subscription',
        () => ({
          scheduledQuantity: null,
          nextDueDate: null,
          providerCustomerId: null,
          providerSubscriptionId: null,
          chargedCents: null,
          version: 0,
          pendingKind: null,
          pendingTargetQuantity: null,
          pendingRequestId: null,
          pendingAt: null,
          needsAttention: false,
          attentionReason: null,
          updatedAt: new Date(),
        }),
      ],
      ['SiteAllocation', () => ({})],
      [
        'Invoice',
        () => ({ lastEventAt: null, lastReceivedAt: null, paymentUrl: null, status: 'PENDING' }),
      ],
      ['AuditLog', () => ({})],
      ['SupportRequest', () => ({})],
      ['BillingHelp', () => ({ status: 'pending', answer: null })],
    ] as [string, () => Row][]) {
      this.tables.set(model, new Table(this, model, defaults));
    }
  }

  table(model: string): Table {
    const t = this.tables.get(model);
    if (!t) throw new Error(`fake db: no table ${model}`);
    return t;
  }

  /** The delegate view: `db.client.subscription.findFirst(...)`. */
  get client() {
    const delegates = {
      tenant: this.table('Tenant'),
      site: this.table('Site'),
      device: this.table('Device'),
      subscription: this.table('Subscription'),
      siteAllocation: this.table('SiteAllocation'),
      invoice: this.table('Invoice'),
      auditLog: this.table('AuditLog'),
      supportRequest: this.table('SupportRequest'),
      billingHelp: this.table('BillingHelp'),
    };
    return {
      ...delegates,
      $queryRaw: (_strings: TemplateStringsArray, tenantId: string) => {
        this.locks.push(tenantId);
        return Promise.resolve([]);
      },
      /** Rolls every table back when the callback throws, like a database transaction. */
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        if (this.failTransactionIn > 0 && (this.failTransactionIn -= 1) === 0) {
          throw new Error('fake db: connection lost');
        }
        const snapshot = new Map(
          [...this.tables].map(([name, t]) => [name, structuredClone(t.rows)] as const),
        );
        this.txOpen += 1;
        try {
          return await fn(this.client);
        } catch (error) {
          for (const [name, rows] of snapshot) this.table(name).rows = rows;
          throw error;
        } finally {
          this.txOpen -= 1;
        }
      },
    };
  }

  get prisma(): PrismaService {
    return { client: this.client } as unknown as PrismaService;
  }

  seed(model: string, rows: Row[]): void {
    const table = this.table(model);
    table.rows.push(
      ...rows.map((r, i) => ({
        id: `${model}_seed_${table.rows.length + i}`,
        ...table.freshDefaults(),
        ...r,
      })),
    );
  }
  rows(model: string): Row[] {
    return this.table(model).rows;
  }
}

export const TIERS: PriceTier[] = [
  { from: 1, to: 5, unitCents: 4900 },
  { from: 6, to: 20, unitCents: 3900 },
  { from: 21, to: null, unitCents: 2900 },
];
export const PRICING = { currency: 'BRL' as const, illustrative: true, tiers: TIERS };

/** The pricing service the billing code needs, over a fixed price list. */
export const fixedPricing = {
  current: () => Promise.resolve(PRICING),
};

export const ownerActor = (tenantId = 't1', over: Partial<Actor> = {}): Actor => ({
  userId: `owner-${tenantId}`,
  role: 'OWNER',
  tenantId,
  siteIds: [],
  name: 'Owner',
  email: 'owner@example.test',
  tenant: { id: tenantId, name: 'Tenant One', slug: tenantId, status: 'ACTIVE' },
  ...over,
});
export const adminActor = (tenantId = 't1'): Actor =>
  ownerActor(tenantId, { role: 'ADMIN', userId: `admin-${tenantId}`, siteIds: ['s1'] });
export const platformActor = (): Actor =>
  ownerActor('t1', { role: 'PLATFORM', tenantId: null, tenant: null, userId: 'platform' });

/** Tenant t1 with two sites, a subscription and its allocations. */
export function seedTenant(
  db: MemDb,
  over: {
    tenantId?: string;
    quantity?: number;
    status?: string;
    scheduledQuantity?: number | null;
    nextDueDate?: Date | null;
    allocations?: Record<string, number>;
    claimed?: Record<string, number>;
    subscription?: boolean;
  } = {},
): void {
  const tenantId = over.tenantId ?? 't1';
  db.seed('Tenant', [{ id: tenantId, pilotDevicePool: 2 }]);
  db.seed('Site', [
    { id: `${tenantId}-s1`, tenantId, name: 'Centro' },
    { id: `${tenantId}-s2`, tenantId, name: 'Jardins' },
  ]);
  if (over.subscription !== false) {
    db.seed('Subscription', [
      {
        id: `sub-${tenantId}`,
        tenantId,
        status: over.status ?? 'ACTIVE',
        quantity: over.quantity ?? 10,
        scheduledQuantity: over.scheduledQuantity ?? null,
        providerCustomerId: `cus_fake_${tenantId}`,
        providerSubscriptionId: `sub_fake_${tenantId}`,
        billingType: 'UNDEFINED',
        nextDueDate: over.nextDueDate ?? null,
        cycleAnchor: new Date('2026-12-10T00:00:00Z'),
      },
    ]);
  }
  for (const [site, devices] of Object.entries(over.allocations ?? {})) {
    db.seed('SiteAllocation', [{ tenantId, siteId: `${tenantId}-${site}`, devices }]);
  }
  for (const [site, n] of Object.entries(over.claimed ?? {})) {
    for (let i = 0; i < n; i += 1) {
      db.seed('Device', [{ id: `d-${site}-${i}`, tenantId, siteId: `${tenantId}-${site}` }]);
    }
  }
}

/** In-memory event log implementing what the processor needs from BillingPlatformStore. */
export class MemEventStore implements EventPort {
  readonly events = new Map<string, StoredEvent>();
  constructor(private readonly db: MemDb) {}

  add(e: {
    id?: string;
    type: string;
    payload: unknown;
    receivedAt?: Date;
    processedAt?: Date | null;
  }): string {
    const id = e.id ?? `ev${this.events.size + 1}`;
    this.events.set(id, {
      id,
      provider: 'fake',
      providerEventId: `p-${id}`,
      type: e.type,
      payload: e.payload,
      receivedAt: e.receivedAt ?? new Date('2026-12-10T12:00:00Z'),
      processedAt: e.processedAt ?? null,
      error: null,
    });
    return id;
  }
  loadEvent(id: string) {
    const e = this.events.get(id);
    return Promise.resolve(e ? { ...e } : null);
  }
  finishEvent(
    id: string,
    result: { tenantId?: string | null; error?: string | null },
    now: Date = new Date(),
  ) {
    const e = this.events.get(id);
    if (e && !e.processedAt) {
      e.processedAt = now;
      e.error = result.error ?? null;
    }
    return Promise.resolve();
  }
  staleEventIds(before: Date) {
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => !e.processedAt && e.receivedAt < before)
        .map((e) => e.id),
    );
  }
  resolveTenant(ref: TenantRef) {
    const subs = this.db.rows('Subscription');
    const bySub = subs.find((s) => s['providerSubscriptionId'] === ref.providerSubscriptionId);
    const byRef = subs.find((s) => s['tenantId'] === ref.externalReference);
    return Promise.resolve(((bySub ?? byRef)?.['tenantId'] as string | undefined) ?? null);
  }
  paymentOwner(providerPaymentId: string) {
    const row = this.db.rows('Invoice').find((i) => i['providerPaymentId'] === providerPaymentId);
    return Promise.resolve((row?.['tenantId'] as string | undefined) ?? null);
  }
  tenantsWithPendingIntent() {
    return Promise.resolve(
      this.db
        .rows('Subscription')
        .filter((s) => s['pendingAt'] != null)
        .map((s) => s['tenantId'] as string),
    );
  }
  staleReservations(before: Date) {
    return Promise.resolve(
      this.db
        .rows('Subscription')
        .filter(
          (s) =>
            s['status'] === 'PENDING' &&
            s['providerSubscriptionId'] == null &&
            s['needsAttention'] !== true &&
            ((s['updatedAt'] ?? s['createdAt']) as Date) < before,
        )
        .map((s) => s['tenantId'] as string),
    );
  }
  flagAttention(tenantId: string, reason: string) {
    for (const s of this.db.rows('Subscription')) {
      if (s['tenantId'] === tenantId)
        Object.assign(s, { needsAttention: true, attentionReason: reason });
    }
    return Promise.resolve();
  }
  tenantsWithPassedDueDate(today: Date) {
    return Promise.resolve(
      this.db
        .rows('Subscription')
        .filter(
          (s) =>
            ['PENDING', 'ACTIVE', 'OVERDUE'].includes(s['status'] as string) &&
            s['nextDueDate'] instanceof Date &&
            s['nextDueDate'] < today,
        )
        .map((s) => s['tenantId'] as string),
    );
  }
}

/**
 * A gateway that refuses to be called while a database transaction is open: the rule that a
 * gateway call never holds the tenant lock. Use it as the base of any provider in a billing test.
 */
export class GuardedFakeProvider extends FakeProvider {
  constructor(
    private readonly guardDb: MemDb,
    recorder: MemoryCallRecorder = new MemoryCallRecorder(),
  ) {
    super(recorder);
  }
  protected assertNoTransaction(method: string): void {
    if (this.guardDb.txOpen > 0) {
      throw new Error(`gateway ${method} called inside a database transaction`);
    }
  }
  override async createCustomer(i: CreateCustomerInput) {
    this.assertNoTransaction('createCustomer');
    return super.createCustomer(i);
  }
  override async createSubscription(i: CreateSubscriptionInput) {
    this.assertNoTransaction('createSubscription');
    return super.createSubscription(i);
  }
  override async updateSubscriptionValue(id: string, cents: number, pending: boolean) {
    this.assertNoTransaction('updateSubscriptionValue');
    return super.updateSubscriptionValue(id, cents, pending);
  }
  override async cancelSubscription(id: string) {
    this.assertNoTransaction('cancelSubscription');
    return super.cancelSubscription(id);
  }
}
