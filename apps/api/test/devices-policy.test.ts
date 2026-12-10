import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AlarmsController } from '../src/alarms/alarms.controller.js';
import type { Actor } from '../src/auth/actor.js';
import { DevicesController, PlatformDevicesController } from '../src/devices/devices.controller.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { NO_TENANT, PolicyService } from '../src/policy/policy.service.js';

const DEVICES = [
  { id: 'd-centro', tenantId: 'fresh', siteId: 'centro' },
  { id: 'd-jardins', tenantId: 'fresh', siteId: 'jardins' },
  { id: 'd-praia', tenantId: 'polar', siteId: 'praia' },
];

const prisma = {
  client: {
    device: {
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Device', 'findFirst', args);
        return Promise.resolve(
          DEVICES.find((d) => d.id === args.where.id && d.tenantId === args.where.tenantId) ?? null,
        );
      },
    },
  },
} as unknown as PrismaService;
const policy = new PolicyService(prisma);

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
const platform = actor({ role: 'PLATFORM', tenantId: null, tenant: null });

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('device and alarm scope', () => {
  it('scopes devices and alarms like sites: tenant, narrowed to an ADMIN assignments', () => {
    expect(policy.scopeSiteData(owner)).toEqual({ tenantId: 'fresh' });
    expect(policy.scopeSiteData(admin)).toEqual({ tenantId: 'fresh', siteId: { in: ['centro'] } });
    expect(policy.scopeSiteData(platform)).toEqual({ tenantId: NO_TENANT });
    expect(policy.scopeSiteData(actor({ role: 'ADMIN', siteIds: [] }))).toEqual({
      tenantId: 'fresh',
      siteId: { in: [] },
    });
  });

  it('assertDeviceAccess: own tenant 200, other tenant 404, out-of-scope site 403', async () => {
    expect(await status(policy.assertDeviceAccess(owner, 'd-jardins'))).toBe(200);
    expect(await status(policy.assertDeviceAccess(owner, 'd-praia'))).toBe(404);
    expect(await status(policy.assertDeviceAccess(owner, 'nope'))).toBe(404);
    expect(await status(policy.assertDeviceAccess(admin, 'd-centro'))).toBe(200);
    expect(await status(policy.assertDeviceAccess(admin, 'd-jardins'))).toBe(403);
    expect(await status(policy.assertDeviceAccess(admin, 'd-praia'))).toBe(404);
    expect(await status(policy.assertDeviceAccess(platform, 'd-centro'))).toBe(404);
  });
});

describe('route permissions', () => {
  const permission = (target: object, handler: string): unknown =>
    Reflect.getMetadata(
      'sentinela:permission',
      Object.getOwnPropertyDescriptor(target, handler)?.value as object,
    );

  it('devices', () => {
    const p = DevicesController.prototype;
    expect(permission(p, 'list')).toBe('device:read');
    expect(permission(p, 'get')).toBe('device:read');
    expect(permission(p, 'readings')).toBe('device:read');
    expect(permission(p, 'rename')).toBe('device:configure');
    expect(permission(p, 'claim')).toBe('device:claim');
  });

  it('alarms and platform provisioning', () => {
    expect(permission(AlarmsController.prototype, 'list')).toBe('alarm:read');
    expect(permission(AlarmsController.prototype, 'get')).toBe('alarm:read');
    expect(permission(PlatformDevicesController.prototype, 'provision')).toBe('tenant:manage');
  });
});
