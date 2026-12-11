import { describe, expect, it } from 'vitest';
import {
  checkTenantScope,
  TenantScopeError,
  TENANT_MODELS,
  whereHasTenant,
} from '../src/db/tenant-scope.js';

const T = 'tenant-a';
const ok = (model: string, op: string, args: unknown) =>
  expect(() => checkTenantScope(model, op, args)).not.toThrow();
const bad = (model: string, op: string, args: unknown) =>
  expect(() => checkTenantScope(model, op, args)).toThrow(TenantScopeError);

describe('checkTenantScope: reads', () => {
  const reads = ['findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy'];

  it.each(reads)('%s needs a tenantId in where', (op) => {
    ok('Site', op, { where: { tenantId: T } });
    bad('Site', op, { where: { name: 'x' } });
    bad('Site', op, {});
    bad('Site', op, undefined);
    bad('Site', op, { where: undefined });
  });

  it('accepts equals and in forms', () => {
    ok('Site', 'findMany', { where: { tenantId: { equals: T } } });
    ok('Site', 'findMany', { where: { tenantId: { in: [T, 'b'] } } });
  });

  it('rejects conditions that do not restrict the tenant', () => {
    bad('Site', 'findMany', { where: { tenantId: undefined } });
    bad('Site', 'findMany', { where: { tenantId: null } });
    bad('Site', 'findMany', { where: { tenantId: '' } });
    bad('Site', 'findMany', { where: { tenantId: { not: T } } });
    bad('Site', 'findMany', { where: { tenantId: { contains: 'a' } } });
    bad('Site', 'findMany', { where: { tenantId: { in: undefined } } });
  });

  it('accepts tenantId inside a top-level AND (array, object, nested)', () => {
    ok('Site', 'findMany', { where: { AND: [{ name: 'x' }, { tenantId: T }] } });
    ok('Site', 'findMany', { where: { AND: { tenantId: T } } });
    ok('Site', 'findMany', { where: { AND: [{ AND: [{ tenantId: T }] }] } });
    bad('Site', 'findMany', { where: { AND: [{ name: 'x' }] } });
    bad('Site', 'findMany', { where: { AND: [] } });
  });

  it('does not count OR or NOT as a tenant condition', () => {
    bad('Site', 'findMany', { where: { OR: [{ tenantId: T }] } });
    bad('Site', 'findMany', { where: { NOT: { tenantId: T } } });
    // a real top-level condition still wins next to an OR
    ok('Site', 'findMany', { where: { tenantId: T, OR: [{ name: 'a' }, { name: 'b' }] } });
  });

  it('a nested tenantId in a relation filter does not count', () => {
    bad('Employee', 'findMany', { where: { sites: { some: { tenantId: T } } } });
  });
});

describe('checkTenantScope: unique reads and writes by where', () => {
  it.each(['findUnique', 'findUniqueOrThrow', 'update', 'delete'])(
    '%s needs tenantId next to the unique key',
    (op) => {
      ok('Site', op, { where: { id: 's1', tenantId: T }, data: {} });
      bad('Site', op, { where: { id: 's1' }, data: {} });
    },
  );

  it('accepts compound unique keys that include tenantId', () => {
    ok('Employee', 'findUnique', { where: { tenantId_email: { tenantId: T, email: 'a@b.c' } } });
    ok('Site', 'findUnique', { where: { tenantId_id: { tenantId: T, id: 's1' } } });
    bad('Employee', 'findUnique', {
      where: { tenantId_email: { tenantId: undefined, email: 'a' } },
    });
  });

  it('User lookups by id or email alone are rejected', () => {
    bad('User', 'findUnique', { where: { id: 'u1' } });
    bad('User', 'findUnique', { where: { email: 'a@b.c' } });
    ok('User', 'findFirst', { where: { id: 'u1', tenantId: T } });
  });

  it.each(['updateMany', 'deleteMany'])('%s needs a tenantId', (op) => {
    ok('Employee', op, { where: { tenantId: T, id: 'e1' }, data: { name: 'x' } });
    bad('Employee', op, { where: { id: 'e1' }, data: { name: 'x' } });
    bad('Employee', op, { data: { name: 'x' } });
  });

  it('upsert needs tenantId in where and in create', () => {
    ok('Employee', 'upsert', {
      where: { tenantId_email: { tenantId: T, email: 'a' } },
      create: { tenantId: T, email: 'a', name: 'A' },
      update: {},
    });
    bad('Employee', 'upsert', {
      where: { tenantId_email: { tenantId: T, email: 'a' } },
      create: { email: 'a', name: 'A' },
      update: {},
    });
    bad('Employee', 'upsert', {
      where: { id: 'e1' },
      create: { tenantId: T, email: 'a', name: 'A' },
      update: {},
    });
  });

  it('refuses to move a row to another tenant', () => {
    bad('Site', 'update', { where: { id: 's1', tenantId: T }, data: { tenantId: 'other' } });
    bad('Site', 'updateMany', { where: { tenantId: T }, data: { tenantId: 'other' } });
    ok('Site', 'update', {
      where: { id: 's1', tenantId: T },
      data: { name: 'x', tenantId: undefined },
    });
  });
});

describe('checkTenantScope: relation and object forms of tenant', () => {
  const where = { id: 's1', tenantId: T };
  it('rejects tenantId given as an object on update, updateMany and upsert', () => {
    bad('Site', 'update', { where, data: { tenantId: { set: 'other' } } });
    bad('Site', 'updateMany', { where: { tenantId: T }, data: { tenantId: { set: 'other' } } });
    bad('Site', 'upsert', {
      where,
      create: { tenantId: T, name: 'x' },
      update: { tenantId: { set: 'other' } },
    });
  });

  it('rejects the tenant relation (connect, disconnect, update) in update data', () => {
    bad('Site', 'update', { where, data: { tenant: { connect: { id: 'other' } } } });
    bad('Site', 'updateMany', { where: { tenantId: T }, data: { tenant: { disconnect: true } } });
    bad('Site', 'upsert', {
      where,
      create: { tenantId: T, name: 'x' },
      update: { tenant: { connect: { id: 'other' } } },
    });
  });

  it('create needs a plain string tenantId, not a tenant relation or object', () => {
    bad('Site', 'create', { data: { name: 'x', tenant: { connect: { id: T } } } });
    bad('Site', 'create', { data: { name: 'x', tenantId: { set: T } } });
    bad('Site', 'create', { data: { name: 'x', tenantId: T, tenant: { connect: { id: 'o' } } } });
    bad('Site', 'upsert', {
      where,
      create: { name: 'x', tenant: { connect: { id: T } } },
      update: {},
    });
  });
});

describe('checkTenantScope: creates', () => {
  it('create needs tenantId in data', () => {
    ok('Site', 'create', { data: { tenantId: T, name: 'x' } });
    bad('Site', 'create', { data: { name: 'x' } });
    bad('Site', 'create', { data: { name: 'x', tenantId: null } });
    bad('Site', 'create', { data: { name: 'x', tenant: { connect: { id: T } } } });
    bad('Site', 'create', {});
  });

  it('createMany needs tenantId in every row (array or single object)', () => {
    ok('SiteAssignment', 'createMany', { data: [{ tenantId: T, userId: 'u', siteId: 's' }] });
    ok('SiteAssignment', 'createMany', { data: { tenantId: T, userId: 'u', siteId: 's' } });
    bad('SiteAssignment', 'createMany', {
      data: [
        { tenantId: T, userId: 'u', siteId: 's' },
        { userId: 'u', siteId: 's2' },
      ],
    });
    bad('SiteAssignment', 'createMany', { data: [] });
  });

  it('createManyAndReturn follows the same rule', () => {
    ok('Employee', 'createManyAndReturn', { data: [{ tenantId: T, email: 'a', name: 'A' }] });
    bad('Employee', 'createManyAndReturn', { data: [{ email: 'a', name: 'A' }] });
  });
});

describe('checkTenantScope: other cases', () => {
  it('ignores models that are not tenant-owned', () => {
    ok('Tenant', 'findMany', {});
    ok('Session', 'deleteMany', { where: { userId: 'u1' } });
    ok('Account', 'create', { data: {} });
  });

  it('covers every tenant-owned model', () => {
    expect([...TENANT_MODELS].sort()).toEqual(
      [
        'AckToken',
        'AiBatchItem',
        'AiDiagnosis',
        'AiQuestion',
        'AiUsage',
        'Alarm',
        'AlarmEvent',
        'AuditLog',
        'BillingHelp',
        'Device',
        'DeviceConfig',
        'DeviceConfigHistory',
        'Employee',
        'EmployeeSite',
        'Invitation',
        'Invoice',
        'Notification',
        'Reading',
        'Site',
        'SiteAllocation',
        'SiteAssignment',
        'Subscription',
        'SupportRequest',
        'User',
        'WeeklyReport',
      ].sort(),
    );
    for (const model of TENANT_MODELS) bad(model, 'findMany', {});
  });

  it('guards the billing models: subscription, allocations, invoices, support, help', () => {
    for (const model of [
      'Subscription',
      'SiteAllocation',
      'Invoice',
      'SupportRequest',
      'BillingHelp',
    ]) {
      bad(model, 'findFirst', { where: { id: 'x' } });
      ok(model, 'findFirst', { where: { id: 'x', tenantId: T } });
      bad(model, 'update', { where: { id: 'x' }, data: {} });
      bad(model, 'deleteMany', { where: {} });
      bad(model, 'create', { data: { quantity: 1 } });
      ok(model, 'create', { data: { tenantId: T } });
      bad(model, 'updateMany', { where: { tenantId: T }, data: { tenantId: 'other' } });
    }
    // the compound key of an allocation carries the tenant
    ok('SiteAllocation', 'upsert', {
      where: { tenantId_siteId: { tenantId: T, siteId: 's1' } },
      create: { tenantId: T, siteId: 's1', devices: 1 },
      update: { devices: 1 },
    });
    // platform data is not tenant-owned: no tenantId needed
    for (const model of ['Plan', 'PriceTier', 'BillingEvent']) ok(model, 'findMany', {});
  });

  it('guards the device, reading and alarm models like any tenant-owned model', () => {
    for (const model of [
      'Device',
      'DeviceConfig',
      'DeviceConfigHistory',
      'Reading',
      'AlarmEvent',
      'Alarm',
      'AckToken',
      'Notification',
    ]) {
      bad(model, 'findMany', { where: { siteId: 's1' } });
      ok(model, 'findMany', { where: { tenantId: T, siteId: 's1' } });
      bad(model, 'findUnique', { where: { id: 'x' } });
      bad(model, 'create', { data: { deviceId: 'd1' } });
      ok(model, 'create', { data: { tenantId: T, deviceId: 'd1' } });
      bad(model, 'createMany', {
        data: [{ tenantId: T }, { deviceId: 'd' }],
        skipDuplicates: true,
      });
      ok(model, 'createMany', { data: [{ tenantId: T }], skipDuplicates: true });
      bad(model, 'updateMany', { where: { id: 'x' }, data: { online: true } });
      bad(model, 'update', { where: { id: 'x', tenantId: T }, data: { tenantId: 'other' } });
      bad(model, 'deleteMany', {});
      bad(model, 'findMany', { where: { OR: [{ tenantId: T }] } });
    }
    // the platform inventory is not tenant-owned
    ok('ProvisionedDevice', 'findMany', {});
  });

  it('fails closed on operations it does not know', () => {
    bad('Site', 'somethingNew', { where: { tenantId: T } });
    bad('Site', 'findRaw', {});
  });

  it('the error names the model and operation but carries no data', () => {
    try {
      checkTenantScope('Employee', 'findMany', { where: { email: 'secret@example.test' } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TenantScopeError);
      const e = error as TenantScopeError;
      expect(e.model).toBe('Employee');
      expect(e.operation).toBe('findMany');
      expect(e.message).not.toContain('secret@example.test');
    }
  });

  it('whereHasTenant handles junk', () => {
    expect(whereHasTenant(null)).toBe(false);
    expect(whereHasTenant('x')).toBe(false);
    expect(whereHasTenant([{ tenantId: T }])).toBe(false);
  });
});
