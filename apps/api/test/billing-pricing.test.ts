import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfiguratorRequestSchema, priceForDevices, type PriceTier } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonthsKeepingDay,
  dayStart,
  nextCycleDueDate,
  trimAllocations,
} from '../src/billing/cycle.js';
import {
  buildQuote,
  devicesForSite,
  monthlyCentsFor,
  tierProblems,
} from '../src/billing/pricing.js';
import { PricingService } from '../src/billing/pricing.service.js';
import type { BillingPlatformStore } from '../src/billing/billing-platform.store.js';
import { poolDecision } from '../src/devices/pool-gate.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { platformActor, PRICING, TIERS } from './billing-fakes.js';

describe('tier math (the shared marginal helper)', () => {
  it.each([
    [0, 0],
    [1, 4900],
    [5, 24500],
    [6, 28400], // 5 x 49 + 1 x 39
    [8, 36200], // 5 x 49 + 3 x 39
    [20, 24500 + 15 * 3900],
    [21, 24500 + 15 * 3900 + 2900],
    [30, 24500 + 15 * 3900 + 10 * 2900],
  ])('%i devices cost %i cents', (devices, cents) => {
    expect(monthlyCentsFor(TIERS, devices)).toBe(cents);
  });

  it('is exactly priceForDevices, and never decreases as devices are added', () => {
    let previous = 0;
    for (let n = 1; n <= 60; n += 1) {
      const price = monthlyCentsFor(TIERS, n);
      expect(price).toBe(priceForDevices(TIERS, n));
      expect(price).toBeGreaterThan(previous);
      previous = price;
    }
  });

  it('the price of the next device is its tier price (marginal, not retroactive)', () => {
    expect(monthlyCentsFor(TIERS, 6) - monthlyCentsFor(TIERS, 5)).toBe(3900);
    expect(monthlyCentsFor(TIERS, 21) - monthlyCentsFor(TIERS, 20)).toBe(2900);
  });
});

describe('tier validation', () => {
  const t = (from: number, to: number | null, unitCents = 100): PriceTier => ({
    from,
    to,
    unitCents,
  });

  it('accepts the default tiers, in any order', () => {
    expect(tierProblems(TIERS)).toEqual([]);
    expect(tierProblems([...TIERS].reverse())).toEqual([]);
    expect(tierProblems([t(1, null)])).toEqual([]);
  });

  it('refuses a missing start, gaps, overlaps and a bounded last tier', () => {
    expect(tierProblems([])).toHaveLength(1);
    expect(tierProblems([t(2, null)])).toContain('the first tier must start at device 1');
    expect(tierProblems([t(1, 5), t(7, null)]).join()).toMatch(/gap or overlap/);
    expect(tierProblems([t(1, 5), t(5, null)]).join()).toMatch(/gap or overlap/);
    expect(tierProblems([t(1, 5), t(6, 9)])).toContain(
      'the last tier must be unbounded (to = null)',
    );
    expect(tierProblems([t(1, null), t(6, null)]).join()).toMatch(/only the last tier/);
    expect(tierProblems([t(1, 0)]).join()).toMatch(/below/);
  });
});

describe('quote', () => {
  const request = (sites: unknown) => ConfiguratorRequestSchema.parse({ sites });

  it('suggests one device per piece of equipment and prices the total', () => {
    const q = buildQuote(
      PRICING,
      request([
        {
          name: 'Centro',
          equipment: [
            { kind: 'cold_room', count: 1 },
            { kind: 'freezer', count: 2 },
          ],
        },
        { name: 'Jardins', equipment: [{ kind: 'display_fridge', count: 5 }] },
      ]),
    );
    expect(q).toMatchObject({
      devices: 8,
      monthlyCents: 36200,
      perSite: [
        { name: 'Centro', devices: 3 },
        { name: 'Jardins', devices: 5 },
      ],
    });
    expect(q.pricing).toEqual(PRICING);
  });

  it('a site with no equipment costs nothing, and zero devices is free', () => {
    const q = buildQuote(PRICING, request([{ name: 'Vazio', equipment: [] }]));
    expect(q).toMatchObject({ devices: 0, monthlyCents: 0 });
    expect(devicesForSite({ name: 'x', equipment: [{ kind: 'freezer', count: 0 }] })).toBe(0);
  });

  it('the largest allowed request still prices', () => {
    const sites = Array.from({ length: 50 }, (_, i) => ({
      name: `S${i}`,
      equipment: [{ kind: 'cold_room', count: 50 }],
    }));
    const q = buildQuote(PRICING, request(sites));
    expect(q.devices).toBe(2500);
    expect(q.monthlyCents).toBe(monthlyCentsFor(TIERS, 2500));
  });
});

describe('PricingService.replace', () => {
  function setup() {
    const replaced: unknown[] = [];
    let tiers = TIERS;
    const prisma = {
      client: {
        plan: {
          findUnique: () =>
            Promise.resolve({
              illustrative: true,
              tiers: tiers.map((x) => ({
                fromDevices: x.from,
                toDevices: x.to,
                unitCents: x.unitCents,
              })),
            }),
        },
      },
    } as unknown as PrismaService;
    const platform = {
      replacePricing: (_actor: unknown, p: { tiers: PriceTier[] }) => {
        replaced.push(p);
        tiers = p.tiers;
        return Promise.resolve();
      },
    } as unknown as BillingPlatformStore;
    return { service: new PricingService(prisma, platform), replaced };
  }

  it('reads the list from the plan, tiers in order', async () => {
    expect(await setup().service.current()).toEqual(PRICING);
  });

  it('replaces valid tiers (sorted) and answers with the stored list', async () => {
    const w = setup();
    const next = {
      currency: 'BRL' as const,
      illustrative: false,
      tiers: [
        { from: 4, to: null, unitCents: 3000 },
        { from: 1, to: 3, unitCents: 5000 },
      ],
    };
    const out = await w.service.replace(platformActor(), next);
    expect(w.replaced).toHaveLength(1);
    expect((w.replaced[0] as { tiers: PriceTier[] }).tiers.map((x) => x.from)).toEqual([1, 4]);
    expect(out.tiers.map((x) => x.unitCents)).toEqual([5000, 3000]);
  });

  it('invalid tiers are a 422 and nothing is written', async () => {
    const w = setup();
    const bad = {
      currency: 'BRL' as const,
      illustrative: true,
      tiers: [{ from: 1, to: 5, unitCents: 1 }],
    };
    await expect(w.service.replace(platformActor(), bad)).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect(w.replaced).toHaveLength(0);
  });
});

describe('billing cycle helpers', () => {
  const d = (s: string) => dayStart(s);
  const iso = (x: Date) => x.toISOString().slice(0, 10);

  it('adds months keeping the anchor day, clamping short months', () => {
    expect(iso(addMonthsKeepingDay(d('2026-01-31'), 1))).toBe('2026-02-28');
    expect(iso(addMonthsKeepingDay(d('2026-01-31'), 2))).toBe('2026-03-31');
    expect(iso(addMonthsKeepingDay(d('2028-01-31'), 1))).toBe('2028-02-29');
    expect(iso(addMonthsKeepingDay(d('2026-12-10'), 1))).toBe('2027-01-10');
    expect(iso(addMonthsKeepingDay(d('2026-12-10'), 13))).toBe('2028-01-10');
  });

  it('the next cycle due date is the first anchor date strictly after today', () => {
    const anchor = d('2026-12-10');
    expect(iso(nextCycleDueDate(anchor, d('2026-12-10'), d('2026-12-12')))).toBe('2027-01-10');
    // several cycles missed (sweep was down): jumps to the right one
    expect(iso(nextCycleDueDate(anchor, d('2026-12-10'), d('2027-03-20')))).toBe('2027-04-10');
    // exactly on a due date: that cycle is not over yet
    expect(iso(nextCycleDueDate(anchor, d('2026-12-10'), d('2027-01-10')))).toBe('2027-02-10');
  });

  it('adds days across month ends', () => {
    expect(iso(addDays(d('2026-12-30'), 3))).toBe('2027-01-02');
  });

  describe('trimAllocations', () => {
    it('removes free slots only, largest first, and stops at the target', () => {
      const out = trimAllocations(
        [
          { siteId: 'a', devices: 3, claimed: 2 },
          { siteId: 'b', devices: 5, claimed: 1 },
        ],
        5,
      );
      expect(out.get('a')).toBeGreaterThanOrEqual(2);
      expect(out.get('b')).toBeGreaterThanOrEqual(1);
      expect([...out.values()].reduce((n, x) => n + x, 0)).toBe(5);
      expect(out.get('a')).toBe(3); // a had a single free slot, b had four: b gives them up
      expect(out.get('b')).toBe(2);
    });

    it('never trims below the claimed devices, even if the target cannot be met', () => {
      const out = trimAllocations(
        [
          { siteId: 'a', devices: 3, claimed: 3 },
          { siteId: 'b', devices: 2, claimed: 2 },
        ],
        1,
      );
      expect(out.get('a')).toBe(3);
      expect(out.get('b')).toBe(2);
    });

    it('leaves allocations alone when they already fit', () => {
      const out = trimAllocations([{ siteId: 'a', devices: 2, claimed: 0 }], 5);
      expect(out.get('a')).toBe(2);
    });
  });
});

describe('poolDecision', () => {
  const base = {
    status: 'ACTIVE' as const,
    quantity: 5,
    pilotDevicePool: 0,
    siteAllocation: 2,
    claimedInSite: 0,
    claimedTotal: 0,
  };

  it('a subscribed site needs a free slot in its own allocation', () => {
    expect(poolDecision(base)).toEqual({ ok: true });
    expect(poolDecision({ ...base, claimedInSite: 1 })).toEqual({ ok: true });
    const full = poolDecision({ ...base, claimedInSite: 2, claimedTotal: 2 });
    expect(full).toMatchObject({ ok: false });
    expect(full.ok === false && full.message).toMatch(/^POOL_FULL/);
  });

  it('free pool devices in other sites do not help a full site', () => {
    expect(poolDecision({ ...base, claimedInSite: 2, claimedTotal: 2, quantity: 10 }).ok).toBe(
      false,
    );
  });

  it('a site without allocation says to allocate first', () => {
    const d = poolDecision({ ...base, siteAllocation: 0 });
    expect(d.ok === false && d.message).toMatch(/Allocate devices/);
  });

  it('the total can never pass the plan quantity', () => {
    const d = poolDecision({ ...base, siteAllocation: 9, claimedTotal: 5 });
    expect(d.ok === false && d.message).toMatch(/all 5 devices of your plan/);
  });

  it.each(['PENDING', 'ACTIVE', 'OVERDUE'] as const)('%s uses the allocations', (status) => {
    expect(poolDecision({ ...base, status }).ok).toBe(true);
  });

  describe('PENDING, before the first invoice is paid', () => {
    const pending = { ...base, status: 'PENDING' as const, quantity: 20, siteAllocation: 20 };

    it('is capped at 3 devices when the pilot pool is smaller', () => {
      expect(poolDecision({ ...pending, claimedTotal: 2 }).ok).toBe(true);
      const full = poolDecision({ ...pending, claimedTotal: 3 });
      expect(full.ok).toBe(false);
      expect(full.ok === false && full.message).toMatch(
        /3 devices can be used until your first payment/,
      );
    });

    it('is capped at the pilot pool when that is larger than 3', () => {
      expect(poolDecision({ ...pending, pilotDevicePool: 6, claimedTotal: 5 }).ok).toBe(true);
      expect(poolDecision({ ...pending, pilotDevicePool: 6, claimedTotal: 6 }).ok).toBe(false);
    });

    it('never exceeds the quantity itself', () => {
      const small = { ...pending, quantity: 2, siteAllocation: 2 };
      expect(poolDecision({ ...small, claimedTotal: 1 }).ok).toBe(true);
      const full = poolDecision({ ...small, claimedTotal: 2 });
      expect(full.ok === false && full.message).toMatch(/all 2 devices of your plan/);
    });

    it('ACTIVE and OVERDUE keep the full quantity (alarms never stop for a paying customer)', () => {
      for (const status of ['ACTIVE', 'OVERDUE'] as const) {
        expect(poolDecision({ ...pending, status, claimedTotal: 10 }).ok).toBe(true);
      }
    });
  });

  it.each(['NONE', 'CANCELED'] as const)(
    '%s uses the pilot pool, no allocation needed',
    (status) => {
      const pilot = { ...base, status, siteAllocation: 0, quantity: 0, pilotDevicePool: 2 };
      expect(poolDecision(pilot).ok).toBe(true);
      expect(poolDecision({ ...pilot, claimedTotal: 1 }).ok).toBe(true);
      expect(poolDecision({ ...pilot, claimedTotal: 2 }).ok).toBe(false);
      expect(poolDecision({ ...pilot, pilotDevicePool: 0 }).ok).toBe(false);
    },
  );
});

describe('billing never decides the tenant status', () => {
  it('no billing source updates the tenant row except the PLATFORM pilot pool', () => {
    const dir = join(fileURLToPath(new URL('../src/billing', import.meta.url)));
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(dir, file), 'utf8');
      for (const m of text.matchAll(/\.tenant\.(update|updateMany|upsert)\(([\s\S]{0,200})/g)) {
        // only `pilotDevicePool` may be written, and only from the audited platform store
        if (file !== 'billing-platform.store.ts' || !/pilotDevicePool/.test(m[2] ?? '')) {
          offenders.push(`${file}: ${m[0].slice(0, 60)}`);
        }
      }
      expect(text, file).not.toMatch(/TenantStatus|tenant:\s*\{\s*status/);
    }
    expect(offenders).toEqual([]);
  });
});
