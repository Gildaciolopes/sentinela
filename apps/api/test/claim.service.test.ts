import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/actor.js';
import { Throttle } from '../src/common/throttle.js';
import { CLAIM_PER_MINUTE, ClaimService } from '../src/devices/claim.service.js';
import { hashClaimCode } from '../src/devices/credentials.js';
import type { DevicesService } from '../src/devices/devices.service.js';
import { PoolGate } from '../src/devices/pool-gate.js';
import type { ProvisionedInventory } from '../src/devices/provisioned-inventory.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { PolicyService } from '../src/policy/policy.service.js';

const SITES = [
  { id: 'centro', tenantId: 'fresh' },
  { id: 'jardins', tenantId: 'fresh' },
  { id: 'praia', tenantId: 'polar' },
];

interface Prov {
  id: string;
  deviceId: string;
  claimCodeHash: string;
  claimedAt: Date | null;
}

function world() {
  const provisioned: Prov[] = [
    {
      id: 'p1',
      deviceId: 'sim-door-01',
      claimCodeHash: hashClaimCode('CLAIM-SIM-DOOR-01'),
      claimedAt: null,
    },
    {
      id: 'p2',
      deviceId: 'sim-power-01',
      claimCodeHash: hashClaimCode('CLAIM-SIM-POWER-01'),
      claimedAt: null,
    },
  ];
  const devices: {
    id: string;
    tenantId: string;
    siteId: string;
    provisionedId: string;
    deviceId: string;
    name: string;
  }[] = [];
  const audits: unknown[] = [];
  /** Pool state; by default a pilot pool of 10 per tenant and no subscription. */
  const pilot: Record<string, number> = { fresh: 10, polar: 10 };
  const subs: Record<string, { status: string; quantity: number }> = {};
  const allocations: { tenantId: string; siteId: string; devices: number }[] = [];
  /** A row lock per tenant, held until the transaction that took it ends (FOR UPDATE). */
  const locks = new Map<string, Promise<void>>();

  const tx = {
    tenant: {
      findUnique: (args: { where: { id: string } }) =>
        Promise.resolve({ pilotDevicePool: pilot[args.where.id] ?? 0 }),
    },
    subscription: {
      findFirst: (args: { where: { tenantId: string } }) => {
        checkTenantScope('Subscription', 'findFirst', args);
        return Promise.resolve(subs[args.where.tenantId] ?? null);
      },
    },
    siteAllocation: {
      findFirst: (args: { where: { tenantId: string; siteId: string } }) => {
        checkTenantScope('SiteAllocation', 'findFirst', args);
        return Promise.resolve(
          allocations.find(
            (a) => a.tenantId === args.where.tenantId && a.siteId === args.where.siteId,
          ) ?? null,
        );
      },
    },
    provisionedDevice: {
      updateMany: (args: { where: { id: string; claimedAt: null }; data: { claimedAt: Date } }) => {
        const row = provisioned.find((p) => p.id === args.where.id && p.claimedAt === null);
        if (row) row.claimedAt = args.data.claimedAt;
        return Promise.resolve({ count: row ? 1 : 0 });
      },
    },
    device: {
      count: (args: { where: { tenantId: string; siteId?: string } }) => {
        checkTenantScope('Device', 'count', args);
        return Promise.resolve(
          devices.filter(
            (d) =>
              d.tenantId === args.where.tenantId &&
              (args.where.siteId === undefined || d.siteId === args.where.siteId),
          ).length,
        );
      },
      create: (args: { data: (typeof devices)[number] }) => {
        checkTenantScope('Device', 'create', args);
        const created = { ...args.data, id: `d${devices.length + 1}` };
        devices.push(created);
        return Promise.resolve({ id: created.id });
      },
      findFirst: (args: { where: { tenantId: string; provisionedId: string } }) => {
        checkTenantScope('Device', 'findFirst', args);
        return Promise.resolve(
          devices.find(
            (d) =>
              d.tenantId === args.where.tenantId && d.provisionedId === args.where.provisionedId,
          ) ?? null,
        );
      },
    },
    site: {
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Site', 'findFirst', args);
        return Promise.resolve(
          SITES.find((s) => s.id === args.where.id && s.tenantId === args.where.tenantId) ?? null,
        );
      },
    },
    auditLog: {
      create: (args: unknown) => {
        audits.push(args);
        return Promise.resolve();
      },
    },
  };
  const transaction = async <T>(fn: (t: unknown) => Promise<T>): Promise<T> => {
    const held: (() => void)[] = [];
    const t = {
      ...tx,
      $queryRaw: async (_strings: TemplateStringsArray, tenantId: string) => {
        const previous = locks.get(tenantId) ?? Promise.resolve();
        let release!: () => void;
        locks.set(
          tenantId,
          previous.then(() => new Promise<void>((r) => (release = r))),
        );
        await previous;
        held.push(release);
        return [];
      },
    };
    try {
      return await fn(t);
    } finally {
      for (const r of held) r();
    }
  };
  const prisma = { client: { ...tx, $transaction: transaction } } as unknown as PrismaService;
  const inventory = {
    findByDeviceId: (deviceId: string) => {
      const p = provisioned.find((x) => x.deviceId === deviceId);
      return Promise.resolve(p ? { ...p } : null); // a snapshot, like a real read
    },
  } as unknown as ProvisionedInventory;
  const devicesService = {
    summary: (tenantId: string, id: string) => Promise.resolve({ id, tenantId }),
  } as unknown as DevicesService;
  const service = new ClaimService(
    prisma,
    new PolicyService(prisma),
    inventory,
    devicesService,
    new Throttle(),
    new PoolGate(),
  );
  return { service, devices, provisioned, audits, pilot, subs, allocations };
}

const actor = (over: Partial<Actor>): Actor => ({
  userId: 'u1',
  role: 'OWNER',
  tenantId: 'fresh',
  siteIds: [],
  name: 'n',
  email: 'e@x.test',
  tenant: { id: 'fresh', name: 'Fresh', slug: 'fresh', status: 'ACTIVE' },
  ...over,
});
const owner = actor({});
const polarOwner = actor({
  userId: 'u9',
  tenantId: 'polar',
  tenant: { id: 'polar', name: 'Polar', slug: 'polar', status: 'ACTIVE' },
});
const adminCentro = actor({ userId: 'u2', role: 'ADMIN', siteIds: ['centro'] });

const body = (
  over: Partial<{ deviceId: string; claimCode: string; siteId: string; name: string }> = {},
) => ({
  deviceId: 'sim-door-01',
  claimCode: 'CLAIM-SIM-DOOR-01',
  siteId: 'centro',
  name: 'Câmara 1',
  ...over,
});

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
    return 201;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('ClaimService', () => {
  it('claims into a site of the actor, creating the device and the audit row together', async () => {
    const w = world();
    expect(await outcome(w.service.claim(owner, body()))).toBe(201);
    expect(w.devices).toEqual([
      {
        id: 'd1',
        tenantId: 'fresh',
        siteId: 'centro',
        provisionedId: 'p1',
        deviceId: 'sim-door-01',
        name: 'Câmara 1',
      },
    ]);
    expect(w.provisioned[0]?.claimedAt).toBeInstanceOf(Date);
    expect(w.audits).toHaveLength(1);
    expect(JSON.stringify(w.audits)).not.toContain('CLAIM-SIM');
  });

  it('accepts the code in any case with surrounding spaces', async () => {
    const w = world();
    expect(await outcome(w.service.claim(owner, body({ claimCode: '  claim-sim-door-01 ' })))).toBe(
      201,
    );
  });

  it('unknown id, wrong code and a device claimed by another tenant are the same 404', async () => {
    const w = world();
    expect(await outcome(w.service.claim(owner, body({ deviceId: 'no-such-dev' })))).toBe(404);
    expect(await outcome(w.service.claim(owner, body({ claimCode: 'WRONG-CODE-123' })))).toBe(404);
    // another tenant claims it first; the correct code now looks like a miss
    expect(await outcome(w.service.claim(polarOwner, body({ siteId: 'praia' })))).toBe(201);
    expect(await outcome(w.service.claim(owner, body()))).toBe(404);
  });

  it('answers with an identical error body for every 404 case', async () => {
    const w = world();
    await w.service.claim(polarOwner, body({ siteId: 'praia' }));
    const messages = await Promise.all(
      [body({ deviceId: 'no-such-dev' }), body({ claimCode: 'WRONG-CODE-123' }), body()].map(
        async (b) => {
          try {
            await w.service.claim(owner, b);
          } catch (e) {
            return JSON.stringify((e as { getResponse(): unknown }).getResponse());
          }
          return 'no error';
        },
      ),
    );
    expect(new Set(messages).size).toBe(1);
  });

  it('claiming again in the same tenant is 409 (only with the right code)', async () => {
    const w = world();
    await w.service.claim(owner, body());
    expect(await outcome(w.service.claim(owner, body({ siteId: 'jardins' })))).toBe(409);
    expect(await outcome(w.service.claim(owner, body({ claimCode: 'WRONG-CODE-123' })))).toBe(404);
  });

  it('two simultaneous claims by one tenant: one 201, one 409, one device', async () => {
    const w = world();
    const results = await Promise.all([
      outcome(w.service.claim(owner, body())),
      outcome(w.service.claim(owner, body({ siteId: 'jardins' }))),
    ]);
    expect(results.sort()).toEqual([201, 409]);
    expect(w.devices).toHaveLength(1);
  });

  it('two simultaneous claims by different tenants: one wins, the loser sees 404', async () => {
    const w = world();
    const results = await Promise.all([
      outcome(w.service.claim(owner, body())),
      outcome(w.service.claim(polarOwner, body({ siteId: 'praia' }))),
    ]);
    expect(results.sort()).toEqual([201, 404]);
    expect(w.devices).toHaveLength(1);
  });

  it('the site must be in scope: another tenant 404, an unassigned site 403', async () => {
    const w = world();
    expect(await outcome(w.service.claim(owner, body({ siteId: 'praia' })))).toBe(404);
    expect(await outcome(w.service.claim(adminCentro, body({ siteId: 'jardins' })))).toBe(403);
    expect(await outcome(w.service.claim(adminCentro, body()))).toBe(201);
    expect(w.devices).toHaveLength(1);
  });

  it('PLATFORM users cannot claim', async () => {
    const w = world();
    const platform = actor({ role: 'PLATFORM', tenantId: null, tenant: null });
    expect(await outcome(w.service.claim(platform, body()))).toBe(404);
  });

  it('throttles guessing per user: 429 after the limit', async () => {
    const w = world();
    let last = 0;
    for (let i = 0; i <= CLAIM_PER_MINUTE; i++) {
      last = await outcome(w.service.claim(owner, body({ claimCode: `GUESS-${i}-AAAA` })));
    }
    expect(last).toBe(429);
    // another user is not affected
    expect(await outcome(w.service.claim(polarOwner, body({ siteId: 'praia' })))).toBe(201);
  });

  describe('device pool', () => {
    const second = () =>
      body({ deviceId: 'sim-power-01', claimCode: 'CLAIM-SIM-POWER-01', name: 'Câmara 2' });
    const messageOf = async (p: Promise<unknown>) => {
      try {
        await p;
        return '';
      } catch (e) {
        return (e as Error).message;
      }
    };

    it('without a subscription the PLATFORM-set pilot pool is the limit', async () => {
      const w = world();
      w.pilot['fresh'] = 1;
      expect(await outcome(w.service.claim(owner, body()))).toBe(201);
      const p = w.service.claim(owner, second());
      expect(await messageOf(p)).toMatch(/^POOL_FULL/);
      expect(await outcome(w.service.claim(owner, second()))).toBe(409);
      expect(w.devices).toHaveLength(1);
      expect(w.provisioned[1]?.claimedAt).toBeNull(); // the refused device stays claimable
    });

    it('a pilot pool of zero refuses every claim', async () => {
      const w = world();
      w.pilot['fresh'] = 0;
      expect(await outcome(w.service.claim(owner, body()))).toBe(409);
      expect(w.provisioned[0]?.claimedAt).toBeNull();
    });

    it('with a subscription the site allocation decides, per site', async () => {
      const w = world();
      w.subs['fresh'] = { status: 'ACTIVE', quantity: 5 };
      w.allocations.push({ tenantId: 'fresh', siteId: 'centro', devices: 1 });
      expect(await outcome(w.service.claim(owner, body()))).toBe(201);
      // centro is full
      expect(await outcome(w.service.claim(owner, second()))).toBe(409);
      // jardins has no allocation at all
      expect(await outcome(w.service.claim(owner, { ...second(), siteId: 'jardins' }))).toBe(409);
      // freeing room by raising the allocation lets the next claim through
      w.allocations[0]!.devices = 2;
      expect(await outcome(w.service.claim(owner, second()))).toBe(201);
      expect(w.devices).toHaveLength(2);
    });

    it('the allocation message says what to do', async () => {
      const w = world();
      w.subs['fresh'] = { status: 'ACTIVE', quantity: 5 };
      expect(await messageOf(w.service.claim(owner, body()))).toMatch(
        /POOL_FULL.*Allocate devices/,
      );
      w.allocations.push({ tenantId: 'fresh', siteId: 'centro', devices: 1 });
      await w.service.claim(owner, body());
      expect(await messageOf(w.service.claim(owner, second()))).toMatch(
        /POOL_FULL.*allocated devices are all in use/,
      );
    });

    it('never claims beyond the plan quantity even if allocations were inflated', async () => {
      const w = world();
      w.subs['fresh'] = { status: 'ACTIVE', quantity: 1 };
      w.allocations.push({ tenantId: 'fresh', siteId: 'centro', devices: 5 });
      expect(await outcome(w.service.claim(owner, body()))).toBe(201);
      expect(await outcome(w.service.claim(owner, second()))).toBe(409);
    });

    it('OVERDUE and PENDING keep claiming (alarms and claims work until cancellation)', async () => {
      for (const status of ['OVERDUE', 'PENDING']) {
        const w = world();
        w.subs['fresh'] = { status, quantity: 3 };
        w.allocations.push({ tenantId: 'fresh', siteId: 'centro', devices: 3 });
        expect(await outcome(w.service.claim(owner, body())), status).toBe(201);
      }
    });

    it('a CANCELED subscription falls back to the pilot pool', async () => {
      const w = world();
      w.subs['fresh'] = { status: 'CANCELED', quantity: 5 };
      w.allocations.push({ tenantId: 'fresh', siteId: 'centro', devices: 5 });
      w.pilot['fresh'] = 0;
      expect(await outcome(w.service.claim(owner, body()))).toBe(409);
      w.pilot['fresh'] = 1;
      expect(await outcome(w.service.claim(owner, body()))).toBe(201);
    });

    it('two simultaneous claims for the last slot: one 201, one POOL_FULL, one device', async () => {
      const w = world();
      w.subs['fresh'] = { status: 'ACTIVE', quantity: 5 };
      w.allocations.push({ tenantId: 'fresh', siteId: 'centro', devices: 1 });
      const results = await Promise.all([
        outcome(w.service.claim(owner, body())),
        outcome(w.service.claim(owner, second())),
      ]);
      expect(results.sort()).toEqual([201, 409]);
      expect(w.devices).toHaveLength(1);
    });

    it('simultaneous claims over a pilot pool never exceed it', async () => {
      const w = world();
      w.pilot['fresh'] = 1;
      const results = await Promise.all([
        outcome(w.service.claim(owner, body())),
        outcome(w.service.claim(owner, second())),
      ]);
      expect(results.sort()).toEqual([201, 409]);
      expect(w.devices).toHaveLength(1);
    });

    it('another tenant has its own pool', async () => {
      const w = world();
      w.pilot['fresh'] = 0;
      expect(await outcome(w.service.claim(polarOwner, body({ siteId: 'praia' })))).toBe(201);
    });
  });
});
