import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { AckLinksController } from '../src/alarms/ack-links.controller.js';
import { AckLinksService, isUsable } from '../src/alarms/ack-links.service.js';
import { AlarmsController } from '../src/alarms/alarms.controller.js';
import { AlarmsService } from '../src/alarms/alarms.service.js';
import { toAck } from '../src/alarms/alarm-mapping.js';
import { alarmChannel, parseSignal } from '../src/alerts/alarm-bus.js';
import type { Actor } from '../src/auth/actor.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { hashToken } from '../src/invitations/invitation-token.js';
import { Throttle } from '../src/common/throttle.js';
import { PolicyService } from '../src/policy/policy.service.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

// --- ack links -----------------------------------------------------------------------------

const TOKEN = 'a'.repeat(43);

interface TokenRow {
  id: string;
  tenantId: string;
  alarmId: string;
  recipientKind: 'USER' | 'EMPLOYEE';
  recipientId: string;
  usedAt: Date | null;
  expiresAt: Date;
}

function makeLinks(
  over: {
    token?: Partial<TokenRow> | null;
    alarmAcked?: boolean;
    employeeGone?: boolean;
    /** The site the employee is linked to (the alarm is at `site-1`). */
    employeeSite?: string;
    userAssignedTo?: string[];
  } = {},
) {
  const token: TokenRow | null =
    over.token === null
      ? null
      : {
          id: 'tok1',
          tenantId: 't1',
          alarmId: 'alarm-1',
          recipientKind: 'EMPLOYEE',
          recipientId: 'emp-1',
          usedAt: null,
          expiresAt: new Date(NOW.getTime() + 3_600_000),
          ...over.token,
        };
  const looked: string[] = [];
  const calls = {
    tokenUpdates: [] as unknown[],
    alarmUpdates: [] as unknown[],
    audits: [] as unknown[],
  };
  const alarmRow = () => ({
    id: 'alarm-1',
    tenantId: 't1',
    siteId: 'site-1',
    deviceId: 'dev-1',
    code: 'DOOR_OPEN',
    channel: 0,
    state: 'OPEN',
    openedAt: new Date('2026-12-10T11:00:00Z'),
    closedAt: null,
    peakValue: 5,
    threshold: 3,
    ackedAt: over.alarmAcked ? new Date('2026-12-10T11:30:00Z') : null,
    ackedByUserId: over.alarmAcked ? 'someone' : null,
    ackedByEmployeeId: null,
    ackedByName: over.alarmAcked ? 'Primeiro' : null,
    ackChannel: over.alarmAcked ? 'DASHBOARD' : null,
    ackNote: null,
    device: { name: 'Câmara' },
    site: { name: 'Centro', timezone: 'America/Sao_Paulo' },
  });
  const system = {
    client: {
      ackToken: {
        findUnique: (args: { where: { tokenHash: string } }) => {
          looked.push(args.where.tokenHash);
          return Promise.resolve(token && args.where.tokenHash === hashToken(TOKEN) ? token : null);
        },
      },
    },
  };
  const tx = {
    ackToken: {
      updateMany: (args: { where: { usedAt: null } }) => {
        checkTenantScope('AckToken', 'updateMany', args);
        calls.tokenUpdates.push(args);
        return Promise.resolve({ count: token && token.usedAt === null ? 1 : 0 });
      },
    },
    alarm: {
      updateMany: (args: unknown) => {
        checkTenantScope('Alarm', 'updateMany', args);
        calls.alarmUpdates.push(args);
        return Promise.resolve({ count: over.alarmAcked ? 0 : 1 });
      },
    },
    auditLog: { create: (a: unknown) => (calls.audits.push(a), Promise.resolve({})) },
  };
  const prisma = {
    client: {
      employee: {
        findFirst: (args: { where: { sites?: { some: { siteId: string } } } }) => {
          checkTenantScope('Employee', 'findFirst', args);
          const site = args.where.sites?.some.siteId;
          const linked = (over.employeeSite ?? 'site-1') === site;
          return Promise.resolve(
            over.employeeGone || !linked ? null : { id: 'emp-1', name: 'Ana Souza' },
          );
        },
      },
      user: {
        findFirst: (args: {
          where: { OR: { role: string; assignments?: { some: { siteId: string } } }[] };
        }) => {
          // An owner reaches every site; an admin only the assigned ones.
          const admin = args.where.OR.find((c) => c.role === 'ADMIN');
          const assigned = (over.userAssignedTo ?? []).includes(
            admin?.assignments?.some.siteId ?? '',
          );
          return Promise.resolve(
            over.userAssignedTo === undefined
              ? { id: 'u1', name: 'Marina', role: 'OWNER' }
              : assigned
                ? { id: 'u1', name: 'Marina', role: 'ADMIN' }
                : null,
          );
        },
      },
      alarm: {
        findFirst: (args: unknown) => {
          checkTenantScope('Alarm', 'findFirst', args);
          return Promise.resolve(alarmRow());
        },
      },
      $transaction: (fn: (t: typeof tx) => unknown) => Promise.resolve(fn(tx)),
    },
  };
  const bus = { publish: vi.fn(() => Promise.resolve()) };
  const service = new AckLinksService(system as never, prisma as never, bus as never);
  return { service, calls, bus, looked };
}

describe('ack token rules', () => {
  it('usable only while unused and unexpired', () => {
    const ok = { usedAt: null, expiresAt: new Date(NOW.getTime() + 1) };
    expect(isUsable(ok, NOW)).toBe(true);
    expect(isUsable({ ...ok, expiresAt: NOW }, NOW)).toBe(false); // expired at the instant
    expect(isUsable({ ...ok, usedAt: NOW }, NOW)).toBe(false);
  });
});

describe('AckLinksService', () => {
  it('GET shows the alarm and never changes anything', async () => {
    const t = makeLinks();
    const view = await t.service.lookup(TOKEN, NOW);
    expect(view).toMatchObject({
      siteName: 'Centro',
      deviceName: 'Câmara',
      code: 'DOOR_OPEN',
      state: 'OPEN',
      recipientName: 'Ana Souza',
      ack: null,
    });
    expect(t.calls.tokenUpdates).toHaveLength(0);
    expect(t.calls.alarmUpdates).toHaveLength(0);
    expect(t.bus.publish).not.toHaveBeenCalled();
  });

  it('POST acknowledges as that employee through EMAIL_LINK, burns the token, publishes', async () => {
    const t = makeLinks();
    await t.service.acknowledge(TOKEN, NOW);
    expect(t.calls.alarmUpdates[0]).toMatchObject({
      where: { id: 'alarm-1', tenantId: 't1', ackedAt: null }, // bound to the token's alarm
      data: {
        ackedByEmployeeId: 'emp-1',
        ackedByUserId: null,
        ackedByName: 'Ana Souza',
        ackChannel: 'EMAIL_LINK',
      },
    });
    expect(t.calls.tokenUpdates[0]).toMatchObject({
      where: { id: 'tok1', tenantId: 't1', usedAt: null },
      data: { usedAt: NOW },
    });
    expect(t.bus.publish).toHaveBeenCalledWith('t1', { type: 'acknowledged', alarmId: 'alarm-1' });
    // The sibling tokens of the same (alarm, recipient) are burned in the same transaction.
    expect(t.calls.tokenUpdates[1]).toMatchObject({
      where: {
        tenantId: 't1',
        alarmId: 'alarm-1',
        recipientKind: 'EMPLOYEE',
        recipientId: 'emp-1',
        usedAt: null,
      },
      data: { usedAt: NOW },
    });
  });

  it('an employee acknowledgement is audited without an actor user or role', async () => {
    const t = makeLinks();
    await t.service.acknowledge(TOKEN, NOW);
    expect(t.calls.audits).toEqual([
      {
        data: {
          tenantId: 't1',
          actorUserId: null,
          actorRole: null,
          action: 'alarm.ack',
          entityType: 'Alarm',
          entityId: 'alarm-1',
          data: { employeeId: 'emp-1', channel: 'EMAIL_LINK' },
        },
      },
    ]);
  });

  it('a recipient moved off the alarm site gets 404 on GET and POST (employee, admin)', async () => {
    const employee = makeLinks({ employeeSite: 'site-2' });
    expect(await status(employee.service.lookup(TOKEN, NOW))).toBe(404);
    expect(await status(employee.service.acknowledge(TOKEN, NOW))).toBe(404);
    expect(employee.calls.alarmUpdates).toHaveLength(0);

    const admin = makeLinks({
      token: { recipientKind: 'USER', recipientId: 'u1' },
      userAssignedTo: ['site-2'],
    });
    expect(await status(admin.service.lookup(TOKEN, NOW))).toBe(404);
    expect(await status(admin.service.acknowledge(TOKEN, NOW))).toBe(404);

    const assigned = makeLinks({
      token: { recipientKind: 'USER', recipientId: 'u1' },
      userAssignedTo: ['site-1'],
    });
    expect(await status(assigned.service.lookup(TOKEN, NOW))).toBe(200);
  });

  it('unknown, expired and used tokens are the same 404, for GET and POST', async () => {
    const cases = [
      makeLinks({ token: null }),
      makeLinks({ token: { expiresAt: new Date(NOW.getTime() - 1) } }),
      makeLinks({ token: { usedAt: new Date(NOW.getTime() - 1000) } }),
    ];
    for (const t of cases) {
      expect(await status(t.service.lookup(TOKEN, NOW))).toBe(404);
      expect(await status(t.service.acknowledge(TOKEN, NOW))).toBe(404);
      expect(t.calls.alarmUpdates).toHaveLength(0);
    }
  });

  it('a different token string finds nothing (the hash is what is stored)', async () => {
    const t = makeLinks();
    expect(await status(t.service.lookup('b'.repeat(43), NOW))).toBe(404);
    expect(t.looked).toEqual([hashToken('b'.repeat(43))]);
  });

  it('a recipient who no longer exists cannot acknowledge', async () => {
    const t = makeLinks({ employeeGone: true });
    expect(await status(t.service.acknowledge(TOKEN, NOW))).toBe(404);
    expect(t.calls.alarmUpdates).toHaveLength(0);
  });

  it('when the alarm is already acknowledged the first acknowledgement is kept (no publish)', async () => {
    const t = makeLinks({ alarmAcked: true });
    const view = await t.service.acknowledge(TOKEN, NOW);
    expect(view.ack?.byName).toBe('Primeiro');
    expect(t.bus.publish).not.toHaveBeenCalled();
  });

  it('public routes are @Public', () => {
    const meta = (h: string) =>
      Reflect.getMetadata(
        'sentinela:public',
        Object.getOwnPropertyDescriptor(AckLinksController.prototype, h)?.value as object,
      );
    expect(meta('view')).toBe(true);
    expect(meta('acknowledge')).toBe(true);
  });

  it('two different forwarded addresses get separate throttle buckets (real Throttle)', async () => {
    const controller = new AckLinksController(
      { lookup: () => Promise.reject(new Error('x')) } as never,
      new Throttle(),
      { invitePublicRateLimit: 2 } as never,
    );
    const call = (ip: string) =>
      controller.view({ headers: { 'x-forwarded-for': ip } } as never, TOKEN).then(
        () => 0,
        (e: { getStatus?: () => number }) => e.getStatus?.() ?? 0,
      );
    expect([await call('1.2.3.4'), await call('1.2.3.4'), await call('1.2.3.4')]).toEqual([
      0, 0, 429,
    ]);
    // another visitor is not affected by the first one's bucket
    expect(await call('5.6.7.8')).toBe(0);
    expect(await call('5.6.7.8')).toBe(0);
    expect(await call('5.6.7.8')).toBe(429);
  });

  it('public routes are throttled per client address', async () => {
    const hits: string[] = [];
    const controller = new AckLinksController(
      { lookup: () => Promise.reject(new Error('x')) } as never,
      { hit: (k: string) => hits.push(k) } as never,
      { invitePublicRateLimit: 10 } as never,
    );
    await controller
      .view({ headers: { 'x-forwarded-for': '1.2.3.4' } } as never, TOKEN)
      .catch(() => undefined);
    expect(hits).toEqual(['ack-public:1.2.3.4']);
  });
});

describe('toAck', () => {
  it('maps the columns; a deleted employee is still an employee by channel', () => {
    expect(
      toAck({
        ackedAt: null,
        ackedByUserId: null,
        ackedByEmployeeId: null,
        ackedByName: null,
        ackChannel: null,
        ackNote: null,
      }),
    ).toBeNull();
    expect(
      toAck({
        ackedAt: NOW,
        ackedByUserId: null,
        ackedByEmployeeId: null,
        ackedByName: 'Ana',
        ackChannel: 'EMAIL_LINK',
        ackNote: null,
      }),
    ).toMatchObject({ byKind: 'employee', byName: 'Ana', channel: 'EMAIL_LINK' });
    expect(
      toAck({
        ackedAt: NOW,
        ackedByUserId: 'u',
        ackedByEmployeeId: null,
        ackedByName: 'M',
        ackChannel: 'DASHBOARD',
        ackNote: 'ok',
      }),
    ).toMatchObject({ byKind: 'user', note: 'ok' });
  });
});

// --- dashboard acknowledgement -------------------------------------------------------------

const ALARMS = [
  { id: 'a-centro', tenantId: 'fresh', siteId: 'centro', deviceId: 'd-centro' },
  { id: 'a-jardins', tenantId: 'fresh', siteId: 'jardins', deviceId: 'd-jardins' },
  { id: 'a-praia', tenantId: 'polar', siteId: 'praia', deviceId: 'd-praia' },
];
const DEVICES = [
  { id: 'd-centro', tenantId: 'fresh', siteId: 'centro' },
  { id: 'd-jardins', tenantId: 'fresh', siteId: 'jardins' },
  { id: 'd-praia', tenantId: 'polar', siteId: 'praia' },
];

function makeAlarms() {
  const acked = new Set<string>();
  const updates: { where: { id: string } }[] = [];
  const audits: unknown[] = [];
  const tx = {
    alarm: {
      updateMany: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Alarm', 'updateMany', args);
        updates.push(args);
        if (acked.has(args.where.id)) return Promise.resolve({ count: 0 });
        acked.add(args.where.id);
        return Promise.resolve({ count: 1 });
      },
    },
    auditLog: { create: (a: unknown) => (audits.push(a), Promise.resolve({})) },
  };
  const prisma = {
    client: {
      alarm: {
        findFirst: (args: { where: { id: string; tenantId: string }; select?: unknown }) => {
          checkTenantScope('Alarm', 'findFirst', args);
          const a = ALARMS.find(
            (x) => x.id === args.where.id && x.tenantId === args.where.tenantId,
          );
          if (!a) return Promise.resolve(null);
          if (args.select) return Promise.resolve({ deviceId: a.deviceId });
          return Promise.resolve({
            ...a,
            code: 'DOOR_OPEN',
            channel: 0,
            state: 'OPEN',
            openedAt: NOW,
            closedAt: null,
            peakValue: null,
            threshold: null,
            ackedAt: acked.has(a.id) ? NOW : null,
            ackedByUserId: acked.has(a.id) ? 'u1' : null,
            ackedByEmployeeId: null,
            ackedByName: acked.has(a.id) ? 'Marina' : null,
            ackChannel: acked.has(a.id) ? 'DASHBOARD' : null,
            ackNote: null,
            device: { name: 'Câmara' },
          });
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
      $transaction: (fn: (t: typeof tx) => unknown) => Promise.resolve(fn(tx)),
    },
  };
  const bus = { publish: vi.fn(() => Promise.resolve()) };
  const policy = new PolicyService(prisma as never);
  return {
    service: new AlarmsService(prisma as never, policy, bus as never),
    updates,
    audits,
    bus,
    policy,
  };
}

const actor = (over: Partial<Actor>): Actor => ({
  userId: 'u1',
  role: 'OWNER',
  tenantId: 'fresh',
  siteIds: [],
  name: 'Marina',
  email: 'm@x.test',
  tenant: { id: 'fresh', name: 'Fresh', slug: 'fresh', status: 'ACTIVE' },
  ...over,
});
const owner = actor({});
const admin = actor({ role: 'ADMIN', siteIds: ['centro'], userId: 'u2' });

describe('POST /api/alarms/:id/ack', () => {
  it('owner acknowledges any alarm of the tenant; the first acknowledgement is audited and published', async () => {
    const t = makeAlarms();
    const alarm = await t.service.acknowledge(owner, 'a-jardins', { note: 'vou lá' });
    expect(alarm.ack).toMatchObject({ channel: 'DASHBOARD', byName: 'Marina' });
    expect(t.audits).toHaveLength(1);
    expect(t.bus.publish).toHaveBeenCalledWith('fresh', {
      type: 'acknowledged',
      alarmId: 'a-jardins',
    });
  });

  it('admin: own site 200, other site of the tenant 403, other tenant 404', async () => {
    const t = makeAlarms();
    expect(await status(t.service.acknowledge(admin, 'a-centro', {}))).toBe(200);
    expect(await status(t.service.acknowledge(admin, 'a-jardins', {}))).toBe(403);
    expect(await status(t.service.acknowledge(admin, 'a-praia', {}))).toBe(404);
    expect(await status(t.service.acknowledge(owner, 'a-praia', {}))).toBe(404);
    expect(await status(t.service.acknowledge(owner, 'nope', {}))).toBe(404);
    expect(
      await status(
        t.service.acknowledge(
          actor({ role: 'PLATFORM', tenantId: null, tenant: null }),
          'a-centro',
          {},
        ),
      ),
    ).toBe(404);
    expect(t.updates.map((u) => u.where.id)).toEqual(['a-centro']); // nothing else was written
  });

  it('is idempotent: a second acknowledgement keeps the first and answers normally', async () => {
    const t = makeAlarms();
    await t.service.acknowledge(owner, 'a-centro', { note: 'primeira' });
    const again = await t.service.acknowledge(admin, 'a-centro', { note: 'segunda' });
    expect(again.ack?.byName).toBe('Marina');
    expect(t.audits).toHaveLength(1);
    expect(t.bus.publish).toHaveBeenCalledTimes(1);
  });

  it('route permissions', () => {
    const permission = (h: string): unknown =>
      Reflect.getMetadata(
        'sentinela:permission',
        Object.getOwnPropertyDescriptor(AlarmsController.prototype, h)?.value as object,
      );
    expect(permission('ack')).toBe('alarm:ack');
    expect(permission('stream')).toBe('alarm:read');
  });
});

describe('live stream scope', () => {
  it('forStream: an admin only receives alarms of assigned sites; other tenants never', async () => {
    const t = makeAlarms();
    expect((await t.service.forStream(admin, 'a-centro'))?.id).toBe('a-centro');
    expect(await t.service.forStream(admin, 'a-jardins')).toBeNull();
    expect(await t.service.forStream(admin, 'a-praia')).toBeNull();
    expect((await t.service.forStream(owner, 'a-jardins'))?.id).toBe('a-jardins');
    expect(await t.service.forStream(owner, 'a-praia')).toBeNull();
    expect(
      await t.service.forStream(
        actor({ role: 'PLATFORM', tenantId: null, tenant: null }),
        'a-centro',
      ),
    ).toBeNull();
  });

  it('pub/sub: channel per tenant and tolerant payload parsing', () => {
    expect(alarmChannel('t1')).toBe('alarms:t1');
    expect(parseSignal('{"type":"opened","alarmId":"a1"}')).toEqual({
      type: 'opened',
      alarmId: 'a1',
    });
    expect(parseSignal('{"type":"weird","alarmId":"a1"}')).toBeNull();
    expect(parseSignal('not json')).toBeNull();
    expect(parseSignal('{"type":"closed"}')).toBeNull();
  });
});
