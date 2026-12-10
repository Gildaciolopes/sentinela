import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DeviceSeriesSchema, OverviewSchema, type AlarmCode } from '@sentinela/schemas';
import type { Actor } from '../src/auth/actor.js';
import {
  RANGES,
  alarmRank,
  byRiskThenDistance,
  byRiskThenName,
  deviceRisk,
  fillSeries,
  limitDistance,
  siteRisk,
  windowFor,
  worstAlarm,
} from '../src/devices/dashboard-logic.js';
import { DashboardService } from '../src/devices/dashboard.service.js';
import { DevicesController, OverviewController } from '../src/devices/devices.controller.js';
import { limitsSql, seriesSql, type BucketRow } from '../src/devices/series.sql.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { PolicyService } from '../src/policy/policy.service.js';

const base = { openCodes: [] as AlarmCode[], online: true, latestC: 4, highLimitC: 8 };

describe('risk ranking', () => {
  it.each([
    ['TEMP_HIGH', 0],
    ['TEMP_LOW', 0],
    ['POWER_LOSS', 0],
    ['DOOR_OPEN', 1],
    ['PROBE_FAULT', 2],
    ['DEVICE_SILENT', 2],
    ['ANOMALY', 2],
  ] as const)('open %s ranks %i', (code, rank) => {
    expect(alarmRank(code)).toBe(rank);
    expect(deviceRisk({ ...base, openCodes: [code] })).toBe(rank);
  });

  it('the most urgent open alarm wins, even when offline', () => {
    expect(deviceRisk({ ...base, online: false, openCodes: ['DEVICE_SILENT', 'DOOR_OPEN'] })).toBe(
      1,
    );
    expect(worstAlarm(['DOOR_OPEN', 'TEMP_HIGH', 'PROBE_FAULT'])).toBe('TEMP_HIGH');
    expect(worstAlarm(['POWER_LOSS', 'TEMP_LOW'])).toBe('TEMP_LOW');
    expect(worstAlarm([])).toBeNull();
  });

  it('offline without an open alarm is 3', () => {
    expect(deviceRisk({ ...base, online: false })).toBe(3);
  });

  it('within 1.0 C of the high limit is 4; further is 5; unknown limit or reading is 5', () => {
    expect(deviceRisk({ ...base, latestC: 7 })).toBe(4);
    expect(deviceRisk({ ...base, latestC: 7.1 })).toBe(4);
    expect(deviceRisk({ ...base, latestC: 9 })).toBe(4);
    expect(deviceRisk({ ...base, latestC: 6.9 })).toBe(5);
    expect(deviceRisk({ ...base, highLimitC: null, latestC: 99 })).toBe(5);
    expect(deviceRisk({ ...base, latestC: null })).toBe(5);
  });

  it('within 1.0 C of the low limit is 4 too', () => {
    const low = { ...base, highLimitC: null, lowLimitC: -18 };
    expect(deviceRisk({ ...low, latestC: -17.2 })).toBe(4);
    expect(deviceRisk({ ...low, latestC: -17 })).toBe(4);
    expect(deviceRisk({ ...low, latestC: -16.5 })).toBe(5);
    expect(deviceRisk({ ...low, latestC: -20 })).toBe(4);
  });

  it('limit distance is the smaller gap to a known limit; null without reading or limits', () => {
    expect(limitDistance(5, 8, 2)).toBe(3);
    expect(limitDistance(3, 8, 2)).toBe(1);
    expect(limitDistance(5, 8, null)).toBe(3);
    expect(limitDistance(5, null, 4)).toBe(1);
    expect(limitDistance(5, null, null)).toBeNull();
    expect(limitDistance(null, 8, 2)).toBeNull();
  });

  it('ranks 3 and up order by distance to the nearest limit, then name; alarms by name', () => {
    const d = (id: string, name: string, risk: number, distanceC: number | null) => ({
      id,
      name,
      risk,
      distanceC,
    });
    const rows = [
      d('a', 'Alpha', 5, null),
      d('b', 'Beta', 5, 3),
      d('c', 'Gamma', 4, 0.9),
      d('d', 'Delta', 4, 0.2),
      d('e', 'Eps', 3, 6),
      d('f', 'Zeta', 0, 9),
      d('g', 'Eta', 0, 1),
      d('h', 'Aaa', 5, 3),
    ];
    expect(rows.sort(byRiskThenDistance).map((r) => r.id)).toEqual([
      'g',
      'f',
      'e',
      'd',
      'c',
      'h',
      'b',
      'a',
    ]);
  });

  it('site risk is the minimum of its devices; no devices is 5', () => {
    expect(siteRisk([5, 3, 4])).toBe(3);
    expect(siteRisk([])).toBe(5);
  });

  it('orders by risk, then name, then id', () => {
    const rows = [
      { id: '3', name: 'Beta', risk: 5 },
      { id: '2', name: 'alpha', risk: 5 },
      { id: '1', name: 'Zed', risk: 0 },
      { id: '0', name: 'alpha', risk: 5 },
    ];
    expect(rows.sort(byRiskThenName).map((r) => r.id)).toEqual(['1', '0', '2', '3']);
  });
});

const row = (epochMs: number, minC: number, avgC: number, maxC: number): BucketRow => ({
  deviceId: 'd',
  probe: 0,
  epochMs,
  minC,
  avgC,
  maxC,
});

describe('bucket math', () => {
  it('range -> bucket size and at most 200 points', () => {
    expect(RANGES['6h']).toEqual({ bucketSeconds: 300, buckets: 72 });
    expect(RANGES['24h']).toEqual({ bucketSeconds: 900, buckets: 96 });
    expect(RANGES['7d']).toEqual({ bucketSeconds: 3600, buckets: 168 });
    for (const r of Object.values(RANGES)) expect(r.buckets).toBeLessThanOrEqual(200);
  });

  it('the grid ends at the bucket holding now and is epoch aligned', () => {
    const now = new Date('2026-03-01T12:07:31Z');
    const w = windowFor('6h', now);
    expect(w.lastMs).toBe(Date.parse('2026-03-01T12:05:00Z'));
    expect(w.fromMs).toBe(Date.parse('2026-03-01T06:10:00Z'));
  });

  it('empty buckets are null; centi-degrees become degrees; oldest first', () => {
    const w = windowFor('6h', new Date('2026-03-01T12:07:31Z'));
    const second = w.fromMs + w.bucketMs;
    const points = fillSeries(w, [row(second, 350, 412.5, 480), row(w.lastMs, -120, -100, -80)]);
    expect(points).toHaveLength(72);
    expect(points[0]).toEqual({
      t: new Date(w.fromMs).toISOString(),
      min: null,
      avg: null,
      max: null,
    });
    expect(points[1]).toEqual({ t: new Date(second).toISOString(), min: 3.5, avg: 4.13, max: 4.8 });
    expect(points[71]).toMatchObject({ min: -1.2, avg: -1, max: -0.8 });
    expect(points.map((p) => p.t)).toEqual([...points.map((p) => p.t)].sort());
  });

  it('a no-reading sentinel never reaches the points: SQL filters it out', () => {
    const sql = seriesSql({
      tenantId: 't1',
      deviceIds: ['d1'],
      probes: [0],
      from: new Date(0),
      to: new Date(1000),
      bucketSeconds: 300,
    });
    expect(sql.values).toContain(-32768);
    expect(sql.text).toContain('t.v IS NOT NULL');
  });
});

describe('limits SQL', () => {
  const sql = limitsSql({ tenantId: 'tenant-a', deviceIds: ['d1', 'd2'] });

  it('returns the latest threshold per (device, code), scoped by tenant', () => {
    expect(sql.text).toContain('DISTINCT ON (a."deviceId", a."code")');
    expect(sql.text).toMatch(/a\."tenantId" = \$\d+/);
    expect(sql.values).toContain('tenant-a');
    expect(sql.values).toContainEqual(['d1', 'd2']);
    expect(sql.text).not.toContain('tenant-a');
  });
});

describe('raw SQL tenant condition', () => {
  const sql = seriesSql({
    tenantId: 'tenant-a',
    deviceIds: ['d1', 'd2'],
    probes: [0, 1],
    from: new Date('2026-01-01T00:00:00Z'),
    to: new Date('2026-01-01T06:00:00Z'),
    bucketSeconds: 300,
  });

  it('carries an explicit tenantId condition bound to the tenant, and the device ids', () => {
    expect(sql.text).toMatch(/r\."tenantId" = \$\d+/);
    expect(sql.values).toContain('tenant-a');
    expect(sql.values).toContainEqual(['d1', 'd2']);
    expect(sql.text).toContain('"Reading"');
    expect(sql.text).toContain('date_bin');
  });

  it('never interpolates values into the text', () => {
    expect(sql.text).not.toContain('tenant-a');
    expect(sql.text).not.toContain('d1');
  });
});

// --- service with a fake client -------------------------------------------------------------

const T0 = new Date('2026-03-01T12:07:31Z');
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

const mkDevice = (id: string, siteId: string, over: Record<string, unknown> = {}) => ({
  id,
  tenantId: 'fresh',
  siteId,
  deviceId: `sn-${id}`,
  name: id,
  online: true,
  lastSeenAt: T0,
  fwVersion: '1.0.0',
  readings: [
    {
      receivedAt: T0,
      deviceTime: null,
      temps: [400, -32768, -32768, -32768],
      door: 'CLOSED',
      power: 'MAINS',
      batteryMv: 4000,
    },
  ],
  _count: { alarms: 0 },
  provisioned: { probeCount: 2 },
  ...over,
});

interface Fake {
  devices: ReturnType<typeof mkDevice>[];
  alarms: { deviceId: string; code: string; channel?: number; state?: string }[];
  limits: Record<string, number>;
  configs?: {
    deviceId: string;
    appliedVersion: number | null;
    appliedValues: unknown;
    device: { configVersion: number };
  }[];
  buckets: BucketRow[];
  rawCalls: { text: string; values: unknown[] }[];
  limitCalls: { text: string; values: unknown[] }[];
}

function build(fake: Fake) {
  const prisma = {
    client: {
      site: {
        findMany: (args: { where: { tenantId: string; id?: { in: string[] } } }) => {
          checkTenantScope('Site', 'findMany', args);
          const sites = [
            { id: 'centro', name: 'Centro', timezone: 'America/Sao_Paulo' },
            { id: 'jardins', name: 'Jardins', timezone: 'America/Sao_Paulo' },
            { id: 'vazio', name: 'Aaa vazio', timezone: 'America/Sao_Paulo' },
          ];
          if (args.where.tenantId !== 'fresh') return Promise.resolve([]);
          const ids = args.where.id?.in;
          return Promise.resolve(ids ? sites.filter((s) => ids.includes(s.id)) : sites);
        },
      },
      device: {
        findMany: (args: { where: { tenantId: string; siteId?: { in: string[] } } }) => {
          checkTenantScope('Device', 'findMany', args);
          const ids = args.where.siteId?.in;
          return Promise.resolve(
            fake.devices.filter(
              (d) => d.tenantId === args.where.tenantId && (!ids || ids.includes(d.siteId)),
            ),
          );
        },
        findFirst: (args: { where: { id: string; tenantId: string } }) => {
          checkTenantScope('Device', 'findFirst', args);
          return Promise.resolve(
            fake.devices.find(
              (d) => d.id === args.where.id && d.tenantId === args.where.tenantId,
            ) ?? null,
          );
        },
      },
      deviceConfig: {
        findMany: (args: { where: { tenantId: string } }) => {
          checkTenantScope('DeviceConfig', 'findMany', args);
          return Promise.resolve(fake.configs ?? []);
        },
      },
      alarm: {
        findMany: (args: {
          where: { code?: string; deviceId?: unknown; state?: string };
          select: Record<string, boolean>;
        }) => {
          checkTenantScope('Alarm', 'findMany', args);
          if (args.where.state === 'OPEN') return Promise.resolve(fake.alarms);
          return Promise.resolve([
            {
              code: 'DOOR_OPEN',
              channel: 0,
              openedAt: new Date('2026-03-01T10:00:00Z'),
              closedAt: null,
            },
          ]);
        },
      },
      $queryRaw: (q: { text: string; values: unknown[] }) => {
        if (q.text.includes('"Alarm"')) {
          fake.limitCalls.push({ text: q.text, values: q.values });
          return Promise.resolve(
            Object.entries(fake.limits).map(([key, threshold]) => ({
              deviceId: key.split(':')[0],
              code: key.split(':')[1],
              threshold,
            })),
          );
        }
        fake.rawCalls.push({ text: q.text, values: q.values });
        return Promise.resolve(fake.buckets);
      },
    },
  } as unknown as PrismaService;
  const policy = new PolicyService({
    client: {
      device: {
        findFirst: (args: { where: { id: string; tenantId: string } }) => {
          checkTenantScope('Device', 'findFirst', args);
          return Promise.resolve(
            fake.devices.find(
              (d) => d.id === args.where.id && d.tenantId === args.where.tenantId,
            ) ?? null,
          );
        },
      },
    },
  } as unknown as PrismaService);
  return new DashboardService(prisma, policy);
}

const newFake = (): Fake => ({
  devices: [
    mkDevice('d-ok', 'centro', { name: 'Camara B' }),
    mkDevice('d-alarm', 'centro', { name: 'Camara A', _count: { alarms: 1 } }),
    mkDevice('d-off', 'jardins', { online: false, name: 'Freezer' }),
  ],
  alarms: [{ deviceId: 'd-alarm', code: 'TEMP_HIGH' }],
  limits: { 'd-ok:TEMP_HIGH': 4.5, 'd-ok:TEMP_LOW': -2 },
  buckets: [],
  rawCalls: [],
  limitCalls: [],
});

describe('GET /overview', () => {
  it('orders sites and devices by risk then name, and parses with the shared schema', async () => {
    const fake = newFake();
    fake.buckets = [
      {
        deviceId: 'd-ok',
        probe: 0,
        epochMs: windowFor('6h', T0).lastMs,
        minC: 390,
        avgC: 400,
        maxC: 410,
      },
    ];
    const res = OverviewSchema.parse(await build(fake).overview(owner, T0));
    expect(res.sites.map((s) => s.id)).toEqual(['centro', 'jardins', 'vazio']);
    const centro = res.sites[0]!;
    expect(centro.risk).toBe(0);
    expect(centro.openAlarms).toBe(1);
    expect(centro.devices.map((d) => [d.id, d.risk, d.worstAlarm])).toEqual([
      ['d-alarm', 0, 'TEMP_HIGH'],
      ['d-ok', 4, null],
    ]);
    const ok = centro.devices[1]!;
    expect(ok.highLimitC).toBe(4.5);
    expect(ok.spark).toHaveLength(72);
    expect(ok.spark[71]).toMatchObject({ min: 3.9, avg: 4, max: 4.1 });
    expect(ok.spark[0]).toMatchObject({ min: null, avg: null, max: null });
    expect(res.sites[1]!.risk).toBe(3);
    expect(res.sites[2]).toMatchObject({ risk: 5, openAlarms: 0, devices: [] });
  });

  it('near-limit devices order by distance, then the others; limits come from one query', async () => {
    const fake = newFake();
    fake.devices = [
      mkDevice('n1', 'centro', { name: 'N1' }),
      mkDevice('n2', 'centro', { name: 'N2' }),
      mkDevice('n3', 'centro', { name: 'N3' }),
      mkDevice('n4', 'centro', { name: 'N0' }),
    ];
    // latest reading is 4.0 for all: gaps 0.9 (high 4.9), 0.5 (high 4.5), 3 (low 1), none.
    fake.limits = { 'n1:TEMP_HIGH': 4.9, 'n2:TEMP_HIGH': 4.5, 'n3:TEMP_LOW': 1 };
    const res = await build(fake).overview(owner, T0);
    expect(res.sites[0]!.devices.map((d) => [d.id, d.risk])).toEqual([
      ['n2', 4],
      ['n1', 4],
      ['n3', 5],
      ['n4', 5],
    ]);
    expect(fake.limitCalls).toHaveLength(1);
    expect(fake.limitCalls[0]!.values).toContain('fresh');
  });

  it('runs one raw query for every device, scoped to the tenant', async () => {
    const fake = newFake();
    await build(fake).overview(owner, T0);
    expect(fake.rawCalls).toHaveLength(1);
    expect(fake.rawCalls[0]!.text).toMatch(/r\."tenantId" = \$\d+/);
    expect(fake.rawCalls[0]!.values).toContain('fresh');
    expect(fake.rawCalls[0]!.values).toContainEqual(['d-ok', 'd-alarm', 'd-off']);
  });

  it('an ADMIN sees only the assigned sites', async () => {
    const fake = newFake();
    const res = await build(fake).overview(admin, T0);
    expect(res.sites.map((s) => s.id)).toEqual(['centro']);
    expect(fake.rawCalls[0]!.values).toContainEqual(['d-ok', 'd-alarm']);
  });

  it('PLATFORM matches nothing and runs no raw query', async () => {
    const fake = newFake();
    fake.devices = [];
    const res = await build(fake).overview(
      actor({ role: 'PLATFORM', tenantId: null, tenant: null }),
      T0,
    );
    expect(res.sites).toEqual([]);
    expect(fake.rawCalls).toHaveLength(0);
  });
});

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('GET /devices/:id/series', () => {
  it('returns one series per probe, limits and alarm intervals, and parses', async () => {
    const fake = newFake();
    fake.buckets = [
      {
        deviceId: 'd-ok',
        probe: 1,
        epochMs: windowFor('24h', T0).lastMs,
        minC: 100,
        avgC: 150,
        maxC: 200,
      },
    ];
    const res = DeviceSeriesSchema.parse(await build(fake).series(owner, 'd-ok', '24h', T0));
    expect(res.probes).toHaveLength(2);
    expect(res.probes[0]).toHaveLength(96);
    expect(res.probes[0]!.every((p) => p.avg === null)).toBe(true);
    expect(res.probes[1]![95]).toMatchObject({ min: 1, avg: 1.5, max: 2 });
    expect(res.highLimitC).toBe(4.5);
    expect(res.lowLimitC).toBe(-2);
    expect(res.alarms).toEqual([
      { code: 'DOOR_OPEN', channel: 0, from: '2026-03-01T10:00:00.000Z', to: null },
    ]);
    expect(res.to).toBe(T0.toISOString());
    expect(fake.rawCalls[0]!.text).toMatch(/r\."tenantId" = \$\d+/);
  });

  it('applied limits win over alarm thresholds while the device runs that version', async () => {
    const fake = newFake();
    const cfg = (highC: number, lowC: number | null) => ({
      probes: [{ highC, lowC, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 }],
      doorMaxOpenS: 300,
      powerLossDelayS: 30,
      faultDelayS: 120,
      telemetryIntervalS: 60,
    });
    fake.configs = [
      {
        deviceId: 'd-ok',
        appliedVersion: 2,
        appliedValues: cfg(6, -10),
        device: { configVersion: 2 },
      },
    ];
    const svc = build(fake);
    const applied = await svc.series(owner, 'd-ok', '6h', T0);
    expect([applied.highLimitC, applied.lowLimitC]).toEqual([6, -10]);
    const overview = await svc.overview(owner, T0);
    const ok = overview.sites[0]!.devices.find((d) => d.id === 'd-ok')!;
    expect(ok.highLimitC).toBe(6);
  });

  it('a configuration without a low limit clears the low limit of an old alarm', async () => {
    const fake = newFake();
    fake.configs = [
      {
        deviceId: 'd-ok',
        appliedVersion: 1,
        appliedValues: {
          probes: [{ highC: 5, lowC: null, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 }],
          doorMaxOpenS: 300,
          powerLossDelayS: 30,
          faultDelayS: 120,
          telemetryIntervalS: 60,
        },
        device: { configVersion: 1 },
      },
    ];
    const res = await build(fake).series(owner, 'd-ok', '6h', T0);
    expect([res.highLimitC, res.lowLimitC]).toEqual([5, null]);
  });

  it('pending, rejected or lost configurations never set limits: alarm thresholds stay', async () => {
    const fake = newFake();
    const applied = {
      probes: [{ highC: 6, lowC: -10, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 }],
      doorMaxOpenS: 300,
      powerLossDelayS: 30,
      faultDelayS: 120,
      telemetryIntervalS: 60,
    };
    // d-ok: the device reports another version than the applied one (rebooted, lost it);
    // d-alarm: nothing applied yet (the desired values, pending or rejected, are not even read).
    fake.configs = [
      { deviceId: 'd-ok', appliedVersion: 2, appliedValues: applied, device: { configVersion: 0 } },
      {
        deviceId: 'd-alarm',
        appliedVersion: null,
        appliedValues: null,
        device: { configVersion: 0 },
      },
    ];
    const svc = build(fake);
    const lost = await svc.series(owner, 'd-ok', '6h', T0);
    expect([lost.highLimitC, lost.lowLimitC]).toEqual([4.5, -2]); // the alarm thresholds
    const none = await svc.series(owner, 'd-alarm', '6h', T0);
    expect([none.highLimitC, none.lowLimitC]).toEqual([null, null]);
  });

  it('limits are null when unknown; 7d has 168 points', async () => {
    const fake = newFake();
    const res = await build(fake).series(owner, 'd-alarm', '7d', T0);
    expect(res.highLimitC).toBeNull();
    expect(res.lowLimitC).toBeNull();
    expect(res.probes[0]).toHaveLength(168);
  });

  it('404 for another tenant or unknown device, 403 outside an ADMIN scope', async () => {
    const fake = newFake();
    fake.devices.push(mkDevice('d-other', 'praia', { tenantId: 'polar' }));
    const svc = build(fake);
    expect(await status(svc.series(owner, 'd-other', '6h', T0))).toBe(404);
    expect(await status(svc.series(owner, 'nope', '6h', T0))).toBe(404);
    expect(await status(svc.series(admin, 'd-off', '6h', T0))).toBe(403);
    expect(await status(svc.series(admin, 'd-ok', '6h', T0))).toBe(200);
    expect(fake.rawCalls).toHaveLength(1);
  });
});

describe('routes', () => {
  const permission = (target: object, handler: string): unknown =>
    Reflect.getMetadata(
      'sentinela:permission',
      Object.getOwnPropertyDescriptor(target, handler)?.value as object,
    );

  it('overview needs site:read and series needs device:read', () => {
    expect(permission(OverviewController.prototype, 'overview')).toBe('site:read');
    expect(permission(DevicesController.prototype, 'series')).toBe('device:read');
  });

  it('series validates the range', async () => {
    const controller = new DevicesController(
      {} as never,
      {} as never,
      {
        series: () => Promise.resolve({}),
      } as never,
      {} as never,
    );
    expect(await status(controller.series(owner, 'd', { range: '1y' }))).toBe(422);
  });
});
