import { describe, expect, it } from 'vitest';
import {
  CreateInvitationSchema,
  CreateTenantSchema,
  MeSchema,
  PERMISSIONS,
  ROLES,
  ROLE_PERMISSIONS,
  UpdateSiteSchema,
  can,
} from '../src/index.js';

describe('permission matrix', () => {
  it('only lists known permissions, without duplicates', () => {
    for (const role of ROLES) {
      const perms = ROLE_PERMISSIONS[role];
      expect(new Set(perms).size).toBe(perms.length);
      for (const p of perms) expect(PERMISSIONS).toContain(p);
    }
  });

  it('gives the owner everything in the tenant and nothing of the platform', () => {
    expect(can('OWNER', 'user:invite')).toBe(true);
    expect(can('OWNER', 'billing:manage')).toBe(true);
    expect(can('OWNER', 'site:delete')).toBe(true);
    expect(can('OWNER', 'tenant:manage')).toBe(false);
  });

  it('limits admins to site operations', () => {
    expect(can('ADMIN', 'site:read')).toBe(true);
    expect(can('ADMIN', 'alarm:ack')).toBe(true);
    expect(can('ADMIN', 'employee:manage')).toBe(true);
    for (const p of [
      'site:create',
      'site:delete',
      'user:invite',
      'user:read',
      'billing:manage',
    ] as const) {
      expect(can('ADMIN', p)).toBe(false);
    }
  });

  it('keeps the platform role away from tenant data', () => {
    expect(can('PLATFORM', 'tenant:manage')).toBe(true);
    expect(can('PLATFORM', 'site:read')).toBe(false);
    expect(can('PLATFORM', 'alarm:read')).toBe(false);
  });

  it('every permission belongs to at least one role', () => {
    const granted = new Set(ROLES.flatMap((r) => ROLE_PERMISSIONS[r]));
    for (const p of PERMISSIONS) expect(granted.has(p)).toBe(true);
  });
});

describe('accounts schemas', () => {
  it('requires sites for an ADMIN invitation and lowercases e-mails', () => {
    expect(CreateInvitationSchema.safeParse({ email: 'a@x.test', role: 'ADMIN' }).success).toBe(
      false,
    );
    const ok = CreateInvitationSchema.parse({ email: 'A@X.test', role: 'OWNER' });
    expect(ok).toEqual({ email: 'a@x.test', role: 'OWNER', siteIds: [] });
  });

  it('rejects empty updates, unknown time zones and bad slugs', () => {
    expect(UpdateSiteSchema.safeParse({}).success).toBe(false);
    expect(UpdateSiteSchema.safeParse({ timezone: 'Mars/Olympus' }).success).toBe(false);
    expect(UpdateSiteSchema.safeParse({ timezone: 'America/Sao_Paulo' }).success).toBe(true);
    expect(
      CreateTenantSchema.safeParse({ name: 'X', slug: 'Bad Slug', ownerEmail: 'o@x.test' }).success,
    ).toBe(false);
  });

  it('accepts a PLATFORM me without tenant and an OWNER with all sites', () => {
    const base = {
      user: { id: 'u1', name: 'N', email: 'e@x.test', role: 'PLATFORM' },
      permissions: ['tenant:read'],
    };
    expect(MeSchema.safeParse({ ...base, tenant: null, siteIds: [] }).success).toBe(true);
    expect(
      MeSchema.safeParse({
        ...base,
        user: { ...base.user, role: 'OWNER' },
        tenant: { id: 't', name: 'T', slug: 't', status: 'ACTIVE' },
        siteIds: 'all',
      }).success,
    ).toBe(true);
  });
});

describe('devices schemas', () => {
  it('normalises alarm state filters and caps reading queries', async () => {
    const { AlarmQuerySchema, ReadingQuerySchema, ClaimDeviceSchema } =
      await import('../src/index.js');
    expect(AlarmQuerySchema.parse({ state: 'open' }).state).toBe('OPEN');
    expect(AlarmQuerySchema.parse({}).limit).toBe(100);
    expect(ReadingQuerySchema.safeParse({ limit: '5000' }).success).toBe(false);
    expect(ReadingQuerySchema.parse({ limit: '10' }).limit).toBe(10);
    expect(
      ClaimDeviceSchema.safeParse({
        deviceId: 'Bad Id',
        claimCode: 'CLAIM-X1',
        siteId: 's',
        name: 'n',
      }).success,
    ).toBe(false);
  });
});

describe('alerts schemas', () => {
  it('parses a stream event with and without acknowledgement', async () => {
    const { AlarmStreamEventSchema } = await import('../src/index.js');
    const alarm = {
      id: 'a1',
      siteId: 's1',
      deviceId: 'd1',
      deviceName: 'Câmara',
      code: 'DOOR_OPEN',
      channel: 0,
      state: 'OPEN',
      openedAt: '2026-12-10T10:00:00.000Z',
      closedAt: null,
      peakValue: 5,
      threshold: 5,
      ack: null,
    };
    expect(AlarmStreamEventSchema.safeParse({ type: 'opened', alarm }).success).toBe(true);
    const acked = {
      ...alarm,
      ack: {
        ackedAt: '2026-12-10T10:05:00.000Z',
        channel: 'EMAIL_LINK',
        byName: 'Ana',
        byKind: 'employee',
        note: null,
      },
    };
    expect(AlarmStreamEventSchema.safeParse({ type: 'acknowledged', alarm: acked }).success).toBe(
      true,
    );
    expect(AlarmStreamEventSchema.safeParse({ type: 'deleted', alarm }).success).toBe(false);
  });
});

describe('billing pricing', () => {
  it('prices devices by marginal volume tiers', async () => {
    const { priceForDevices } = await import('../src/index.js');
    const tiers = [
      { from: 1, to: 5, unitCents: 4900 },
      { from: 6, to: 20, unitCents: 3900 },
      { from: 21, to: null, unitCents: 2900 },
    ];
    expect(priceForDevices(tiers, 0)).toBe(0);
    expect(priceForDevices(tiers, 5)).toBe(5 * 4900);
    expect(priceForDevices(tiers, 16)).toBe(5 * 4900 + 11 * 3900);
    expect(priceForDevices(tiers, 25)).toBe(5 * 4900 + 15 * 3900 + 5 * 2900);
    expect(() => priceForDevices([{ from: 2, to: null, unitCents: 1 }], 1)).toThrow();
  });
});
