import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AlarmQuerySchema } from '@sentinela/schemas';
import { AlarmsController } from '../src/alarms/alarms.controller.js';
import { AlarmsService } from '../src/alarms/alarms.service.js';
import type { Actor } from '../src/auth/actor.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { PolicyService } from '../src/policy/policy.service.js';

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
const admin = actor({ role: 'ADMIN', siteIds: ['centro'] });

const DEVICES = [
  { id: 'd-centro', tenantId: 'fresh', siteId: 'centro' },
  { id: 'd-jardins', tenantId: 'fresh', siteId: 'jardins' },
  { id: 'd-other', tenantId: 'polar', siteId: 'praia' },
];

function build() {
  const finds: { where: Record<string, unknown> }[] = [];
  const counts: { where: Record<string, unknown> }[] = [];
  const prisma = {
    client: {
      alarm: {
        findMany: (args: { where: Record<string, unknown> }) => {
          checkTenantScope('Alarm', 'findMany', args);
          finds.push(args);
          return Promise.resolve([]);
        },
        count: (args: { where: Record<string, unknown> }) => {
          checkTenantScope('Alarm', 'count', args);
          counts.push(args);
          return Promise.resolve(7);
        },
      },
      device: {
        findFirst: (args: { where: { id: string; tenantId: string } }) => {
          checkTenantScope('Device', 'findFirst', args);
          return Promise.resolve(
            DEVICES.find((d) => d.id === args.where.id && d.tenantId === args.where.tenantId) ??
              null,
          );
        },
      },
    },
  };
  const service = new AlarmsService(
    prisma as never,
    new PolicyService(prisma as never),
    {} as never,
  );
  return { service, finds, counts };
}

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('GET /api/alarms filters', () => {
  it('the schema accepts deviceId and code and rejects an unknown code', () => {
    expect(
      AlarmQuerySchema.parse({ deviceId: 'd1', code: 'DOOR_OPEN', state: 'open' }),
    ).toMatchObject({ deviceId: 'd1', code: 'DOOR_OPEN', state: 'OPEN' });
    expect(AlarmQuerySchema.safeParse({ code: 'NOPE' }).success).toBe(false);
  });

  it('deviceId and code narrow the query inside the tenant scope', async () => {
    const t = build();
    await t.service.list(
      owner,
      AlarmQuerySchema.parse({ deviceId: 'd-centro', code: 'DOOR_OPEN' }),
    );
    expect(t.finds[0]!.where).toMatchObject({
      tenantId: 'fresh',
      deviceId: 'd-centro',
      code: 'DOOR_OPEN',
    });
  });

  it("another tenant's device is 404, an ADMIN's out-of-scope device 403", async () => {
    const t = build();
    const q = (deviceId: string) => AlarmQuerySchema.parse({ deviceId });
    expect(await status(t.service.list(owner, q('d-other')))).toBe(404);
    expect(await status(t.service.list(admin, q('d-jardins')))).toBe(403);
    expect(await status(t.service.list(admin, q('d-centro')))).toBe(200);
    expect(t.finds).toHaveLength(1);
  });
});

describe('GET /api/alarms/count', () => {
  it('counts open alarms in scope without loading rows', async () => {
    const t = build();
    const controller = new AlarmsController(t.service, {} as never, {} as never);
    expect(await controller.count(admin, { state: 'open' })).toEqual({ open: 7 });
    expect(t.counts[0]!.where).toEqual({
      tenantId: 'fresh',
      siteId: { in: ['centro'] },
      state: 'OPEN',
    });
    expect(t.finds).toHaveLength(0);
  });

  it('needs alarm:read and a state', async () => {
    const t = build();
    const controller = new AlarmsController(t.service, {} as never, {} as never);
    expect(
      Reflect.getMetadata(
        'sentinela:permission',
        Object.getOwnPropertyDescriptor(AlarmsController.prototype, 'count')?.value as object,
      ),
    ).toBe('alarm:read');
    expect(await status(controller.count(owner, {}))).toBe(422);
  });
});
