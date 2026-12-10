import type { PriceTier } from '@sentinela/schemas';
import type { Actor } from '../src/auth/actor.js';
import type { EventPort } from '../src/billing/event-processor.js';
import type { StoredEvent, TenantRef } from '../src/billing/billing-platform.store.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';

type Row = Record<string, unknown>;

/** Models that carry a unique key besides `id`; a violation throws like Prisma's P2002. */
const UNIQUE: Record<string, string[]> = {
  Subscription: ['tenantId', 'providerSubscriptionId'],
  Invoice: ['providerPaymentId'],
};

const timeOf = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);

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
    for (const key of UNIQUE[this.model] ?? []) {
      if (this.rows.some((r) => r[key] === row[key])) {
        return Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' }));
      }
    }
    this.rows.push(row);
    return Promise.resolve({ ...row });
  };
  createMany = (args: { data: Row[] }): Promise<{ count: number }> => {
    this.scope('createMany', args);
    for (const data of args.data) {
      this.rows.push({ id: `${this.model}_${(this.seq += 1)}`, ...this.defaults(), ...data });
    }
    return Promise.resolve({ count: args.data.length });
  };
  update = (args: { where: Row; data: Row }): Promise<Row> => {
    this.scope('update', args);
    const row = this.rows.find((r) => matches(r, args.where));
    if (!row) return Promise.reject(new Error(`fake db: no ${this.model} to update`));
    Object.assign(row, args.data, { updatedAt: new Date() });
    return Promise.resolve({ ...row });
  };
  updateMany = (args: { where: Row; data: Row }): Promise<{ count: number }> => {
    this.scope('updateMany', args);
    const hit = this.rows.filter((r) => matches(r, args.where));
    for (const r of hit) Object.assign(r, args.data, { updatedAt: new Date() });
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

  constructor() {
    for (const [model, defaults] of [
      ['Tenant', () => ({ pilotDevicePool: 0 })],
      ['Site', () => ({})],
      ['Device', () => ({})],
      ['Subscription', () => ({ scheduledQuantity: null, nextDueDate: null })],
      ['SiteAllocation', () => ({})],
      ['Invoice', () => ({ lastEventAt: null, paymentUrl: null, status: 'PENDING' })],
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
        const snapshot = new Map(
          [...this.tables].map(([name, t]) => [name, structuredClone(t.rows)] as const),
        );
        try {
          return await fn(this.client);
        } catch (error) {
          for (const [name, rows] of snapshot) this.table(name).rows = rows;
          throw error;
        }
      },
    };
  }

  get prisma(): PrismaService {
    return { client: this.client } as unknown as PrismaService;
  }

  seed(model: string, rows: Row[]): void {
    this.table(model).rows.push(...rows.map((r, i) => ({ id: `${model}_seed_${i}`, ...r })));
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
