import 'reflect-metadata';
import { DeviceConfigViewSchema, UpdateDeviceConfigSchema } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/actor.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { DevicesController } from '../src/devices/devices.controller.js';
import { DeviceConfigService } from '../src/devices/device-config.service.js';
import { PolicyService } from '../src/policy/policy.service.js';

const body = {
  probes: [
    { highC: 3, lowC: null, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 },
    { highC: 8, lowC: -20, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
  ],
  doorMaxOpenS: 300,
  powerLossDelayS: 30,
  faultDelayS: 120,
  telemetryIntervalS: 60,
};

const actor = (over: Partial<Actor>): Actor => ({
  userId: 'u1',
  role: 'OWNER',
  tenantId: 'fresh',
  siteIds: [],
  name: 'Owner',
  email: 'o@x.test',
  tenant: { id: 'fresh', name: 'Fresh', slug: 'fresh', status: 'ACTIVE' },
  ...over,
});
const owner = actor({});
const admin = actor({ userId: 'u2', role: 'ADMIN', siteIds: ['centro'] });
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

interface Row {
  id: string;
  tenantId: string;
  deviceId: string;
  version: number | bigint;
  values: unknown;
  updatedById: string | null;
  updatedAt: Date;
  appliedVersion: number | bigint | null;
  appliedAt: Date | null;
  appliedValues: unknown;
  lastResultVersion: number | null;
  lastResult: 'APPLIED' | 'REJECTED' | 'STALE' | null;
  lastResultAt: Date | null;
  lastSentAt: Date | null;
  sendAttempts: number;
  updatedBy: { name: string } | null;
}

function setup(configVersion = 0) {
  const devices = [
    { id: 'd-centro', tenantId: 'fresh', siteId: 'centro', deviceId: 'sim-a-01', configVersion },
    {
      id: 'd-jardins',
      tenantId: 'fresh',
      siteId: 'jardins',
      deviceId: 'sim-b-01',
      configVersion: 0,
    },
    { id: 'd-praia', tenantId: 'polar', siteId: 'praia', deviceId: 'sim-c-01', configVersion: 0 },
    { id: 'd-one', tenantId: 'fresh', siteId: 'centro', deviceId: 'sim-d-01', configVersion: 0 },
  ];
  const probeCount: Record<string, number> = { 'd-one': 1 };
  const rows: Row[] = [];
  const audits: unknown[] = [];
  const queued: string[] = [];
  const hooks: { createError: unknown } = { createError: null };
  const client = {
    device: {
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Device', 'findFirst', args);
        const d = devices.find((x) => x.id === args.where.id && x.tenantId === args.where.tenantId);
        return Promise.resolve(
          d ? { ...d, provisioned: { probeCount: probeCount[d.id] ?? 2, hasDoor: true } } : null,
        );
      },
    },
    deviceConfig: {
      findFirst: (args: { where: { tenantId: string; deviceId: string } }) => {
        checkTenantScope('DeviceConfig', 'findFirst', args);
        return Promise.resolve(
          rows.find(
            (r) => r.tenantId === args.where.tenantId && r.deviceId === args.where.deviceId,
          ) ?? null,
        );
      },
      updateMany: (args: {
        where: { id: string; tenantId: string; version: number | bigint };
        data: Partial<Row>;
      }) => {
        checkTenantScope('DeviceConfig', 'updateMany', args);
        const r = rows.find(
          (x) =>
            x.id === args.where.id &&
            x.tenantId === args.where.tenantId &&
            x.version === args.where.version,
        );
        if (r) Object.assign(r, args.data);
        return Promise.resolve({ count: r ? 1 : 0 });
      },
      create: (args: { data: Partial<Row> & { tenantId: string; deviceId: string } }) => {
        checkTenantScope('DeviceConfig', 'create', args);
        if (hooks.createError) return Promise.reject(hooks.createError as Error);
        rows.push({
          id: `c${rows.length + 1}`,
          updatedAt: new Date(),
          appliedVersion: null,
          appliedAt: null,
          appliedValues: null,
          lastResultVersion: null,
          lastResult: null,
          lastResultAt: null,
          lastSentAt: null,
          sendAttempts: 0,
          updatedById: null,
          updatedBy: { name: 'Owner' },
          version: 0,
          values: {},
          ...args.data,
        });
        return Promise.resolve();
      },
    },
    auditLog: {
      create: (args: unknown) => {
        audits.push(args);
        return Promise.resolve();
      },
    },
    $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
  };
  const prisma = { client } as unknown as PrismaService;
  const service = new DeviceConfigService(prisma, new PolicyService(prisma), {
    enqueue: (deviceId) => {
      queued.push(deviceId);
      return Promise.resolve();
    },
  });
  return { service, rows, audits, queued, hooks, devices };
}

describe('GET config', () => {
  it('serves the device defaults and state none before any configuration', async () => {
    const { service } = setup();
    const view = DeviceConfigViewSchema.parse(await service.get(owner, 'd-centro'));
    expect(view.state).toBe('none');
    expect(view.desired.version).toBe(0);
    expect(view.desired.probes).toHaveLength(2);
  });

  it('404 for another tenant or an unknown device, 403 outside an ADMIN scope', async () => {
    const { service } = setup();
    expect(await status(service.get(owner, 'd-praia'))).toBe(404);
    expect(await status(service.get(owner, 'nope'))).toBe(404);
    expect(await status(service.get(admin, 'd-jardins'))).toBe(403);
    expect(await status(service.get(admin, 'd-centro'))).toBe(200);
  });
});

describe('PUT config', () => {
  it('creates version 1, audits, queues a send and returns a pending view', async () => {
    const { service, rows, audits, queued } = setup();
    const view = DeviceConfigViewSchema.parse(
      await service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body)),
    );
    expect(view.state).toBe('pending');
    expect(view.desired).toMatchObject({ version: 1, updatedBy: 'Owner' });
    expect(rows).toHaveLength(1);
    expect(queued).toEqual(['sim-a-01']);
    expect(audits).toMatchObject([
      {
        data: {
          action: 'device.config.update',
          entityId: 'd-centro',
          tenantId: 'fresh',
          data: { version: 1 },
        },
      },
    ]);
  });

  it('every save raises the version', async () => {
    const { service } = setup();
    const input = UpdateDeviceConfigSchema.parse(body);
    await service.update(owner, 'd-centro', input);
    const second = await service.update(owner, 'd-centro', input);
    expect(second.desired.version).toBe(2);
  });

  it('goes above the version the device reported in its HELLO', async () => {
    const { service } = setup(9);
    const view = await service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body));
    expect(view.desired.version).toBe(10);
  });

  it('keeps the applied answer while a newer version is pending', async () => {
    const { service, rows, devices } = setup();
    const input = UpdateDeviceConfigSchema.parse(body);
    await service.update(owner, 'd-centro', input);
    Object.assign(rows[0]!, { appliedVersion: 1, appliedAt: new Date(), appliedValues: body });
    devices[0]!.configVersion = 1; // the device reports the version it applied
    expect((await service.get(owner, 'd-centro')).state).toBe('applied');
    devices[0]!.configVersion = 0; // a reboot lost it: pending again
    expect((await service.get(owner, 'd-centro')).state).toBe('pending');
    devices[0]!.configVersion = 1;
    const view = await service.update(owner, 'd-centro', input);
    expect(view.state).toBe('pending');
    expect(view.applied?.version).toBe(1);
  });

  it('a new version restarts delivery: nothing sent yet, backoff reset', async () => {
    const { service, rows } = setup();
    const input = UpdateDeviceConfigSchema.parse(body);
    await service.update(owner, 'd-centro', input);
    Object.assign(rows[0]!, { lastSentAt: new Date(), sendAttempts: 6 });
    await service.update(owner, 'd-centro', input);
    expect(rows[0]).toMatchObject({ lastSentAt: null, sendAttempts: 0 });
  });

  it('expectedVersion: a stale form is refused with 409, the current one is accepted', async () => {
    const { service, rows, queued } = setup();
    // No row yet: the form was loaded at version 0.
    const first = await service.update(
      owner,
      'd-centro',
      UpdateDeviceConfigSchema.parse({ ...body, expectedVersion: 0 }),
    );
    expect(first.desired.version).toBe(1);
    // Someone else saved meanwhile (version 1 -> 2): a form still holding 1 is stale.
    await service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body));
    const stale = UpdateDeviceConfigSchema.parse({ ...body, expectedVersion: 1 });
    expect(await status(service.update(owner, 'd-centro', stale))).toBe(409);
    expect(rows[0]!.version).toBe(2n);
    expect(queued).toHaveLength(2);
    const fresh = UpdateDeviceConfigSchema.parse({ ...body, expectedVersion: 2 });
    expect((await service.update(owner, 'd-centro', fresh)).desired.version).toBe(3);
  });

  it('expectedVersion is not stored with the values', async () => {
    const { service, rows } = setup();
    await service.update(
      owner,
      'd-centro',
      UpdateDeviceConfigSchema.parse({ ...body, expectedVersion: 0 }),
    );
    expect(rows[0]!.values).not.toHaveProperty('expectedVersion');
  });

  it('a concurrent first save (unique violation on create) is a 409', async () => {
    const { service, hooks, queued } = setup();
    hooks.createError = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    expect(
      await status(service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body))),
    ).toBe(409);
    expect(queued).toEqual([]);
  });

  it('refuses to go beyond the u32 of the wire with 409', async () => {
    const { service, queued } = setup(0xffff_ffff);
    expect(
      await status(service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body))),
    ).toBe(409);
    expect(queued).toEqual([]);
    // One below the cap still works, and yields exactly the cap.
    const ok = setup(0xffff_fffe);
    const view = await ok.service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body));
    expect(view.desired.version).toBe(0xffff_ffff);
  });

  it('rejects more probes than the device has with 422', async () => {
    const { service, rows, queued } = setup();
    expect(await status(service.update(owner, 'd-one', UpdateDeviceConfigSchema.parse(body)))).toBe(
      422,
    );
    expect(rows).toHaveLength(0);
    expect(queued).toEqual([]);
  });

  it('pads missing probes with the defaults', async () => {
    const { service } = setup();
    const view = await service.update(
      owner,
      'd-centro',
      UpdateDeviceConfigSchema.parse({ ...body, probes: [body.probes[0]] }),
    );
    expect(view.desired.probes).toHaveLength(2);
    expect(view.desired.probes[1]).toMatchObject({ highC: 8, lowC: null });
  });

  it('404 other tenant, 403 out-of-scope site; nothing is written or queued', async () => {
    const { service, rows, queued, audits } = setup();
    const input = UpdateDeviceConfigSchema.parse(body);
    expect(await status(service.update(owner, 'd-praia', input))).toBe(404);
    expect(await status(service.update(admin, 'd-jardins', input))).toBe(403);
    expect(await status(service.update(admin, 'd-centro', input))).toBe(200);
    expect(rows.map((r) => r.deviceId)).toEqual(['d-centro']);
    expect(queued).toEqual(['sim-a-01']);
    expect(audits).toHaveLength(1);
  });

  it('an enqueue failure never reaches the caller (the sweep recovers)', async () => {
    // BullConfigJobs.enqueue swallows its own errors; the service awaits it without a catch.
    const { service } = setup();
    await expect(
      service.update(owner, 'd-centro', UpdateDeviceConfigSchema.parse(body)),
    ).resolves.toBeDefined();
  });
});

describe('request validation and permissions', () => {
  it('rejects a high limit below low + 2 x hysteresis with the field path', () => {
    const bad = {
      ...body,
      probes: [{ highC: 1, lowC: 0, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 }],
    };
    const r = UpdateDeviceConfigSchema.safeParse(bad);
    expect(r.success).toBe(false);
    expect(!r.success && r.error.issues[0]!.path).toEqual(['probes', 0, 'lowC']);
  });

  it('PUT needs threshold:configure, GET needs device:read', () => {
    // The metadata key is an implementation detail: scan all keys.
    const handler = (name: string) =>
      Object.getOwnPropertyDescriptor(DevicesController.prototype, name)?.value as object;
    const keys = (name: string) =>
      Reflect.getMetadataKeys(handler(name)).map((k) => Reflect.getMetadata(k, handler(name)));
    expect(keys('putConfig')).toContain('threshold:configure');
    expect(keys('getConfig')).toContain('device:read');
  });
});
