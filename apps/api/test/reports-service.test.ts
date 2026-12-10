import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { TemperatureReportQuerySchema } from '@sentinela/schemas';
import type { Actor } from '../src/auth/actor.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { Throttle } from '../src/common/throttle.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { probeLimitsFromConfig } from '../src/devices/config-logic.js';
import { PolicyService } from '../src/policy/policy.service.js';
import { ReportsController } from '../src/reports/reports.controller.js';
import { ReportsService } from '../src/reports/reports.service.js';
import {
  MAX_REPORT_READINGS,
  readingsCountSql,
  readingsSql,
  thresholdsSql,
} from '../src/reports/reports.sql.js';

describe('report SQL carries the tenant condition', () => {
  const readings = readingsSql({
    tenantId: 'tenant-a',
    siteId: 'site-1',
    deviceIds: ['d1', 'd2'],
    from: new Date('2026-03-01T00:00:00Z'),
    to: new Date('2026-03-02T00:00:00Z'),
  });
  const thresholds = thresholdsSql({
    tenantId: 'tenant-a',
    deviceIds: ['d1'],
    periodEnd: new Date('2026-03-02T00:00:00Z'),
  });
  const count = readingsCountSql({
    tenantId: 'tenant-a',
    siteId: 'site-1',
    deviceIds: ['d1', 'd2'],
    from: new Date('2026-03-01T00:00:00Z'),
    to: new Date('2026-03-02T00:00:00Z'),
  });

  it('readings: explicit tenantId bound next to the device ids and the period bounds', () => {
    expect(readings.text).toMatch(/r\."tenantId" = \$\d+/);
    expect(readings.text).toContain('"Reading"');
    expect(readings.values).toContain('tenant-a');
    expect(readings.values).toContainEqual(['d1', 'd2']);
    expect(readings.values).toContain('2026-03-01T00:00:00.000Z');
    expect(readings.values).toContain('2026-03-02T00:00:00.000Z');
  });

  it('readings and their count carry the site as well as the tenant (defence in depth)', () => {
    for (const sql of [readings, count]) {
      expect(sql.text).toMatch(/r\."tenantId" = \$\d+/);
      expect(sql.text).toMatch(/r\."siteId" = \$\d+/);
      expect(sql.values).toContain('tenant-a');
      expect(sql.values).toContain('site-1');
    }
    expect(count.text).toContain('count(*)');
    expect(count.values).toContainEqual(['d1', 'd2']);
  });

  it('thresholds: only alarms from before the first applied configuration, tenant on the history too', () => {
    expect(thresholds.text).toContain('"DeviceConfigHistory"');
    expect(thresholds.text).toMatch(/h\."tenantId" = \$\d+/);
    expect(thresholds.values).toContain('2026-03-02T00:00:00.000Z');
  });

  it('thresholds: explicit tenantId, one row per device, probe channel and code', () => {
    expect(thresholds.text).toMatch(/a\."tenantId" = \$\d+/);
    expect(thresholds.text).toContain('DISTINCT ON (a."deviceId", a."channel", a."code")');
    expect(thresholds.values).toContain('tenant-a');
  });

  it('never interpolates values into the text', () => {
    for (const sql of [readings, thresholds, count]) {
      expect(sql.text).not.toContain('tenant-a');
      expect(sql.text).not.toContain('d1');
    }
  });
});

describe('limits of every probe from the applied configuration', () => {
  const values = {
    probes: [
      { highC: 8, lowC: 0, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
      { highC: -15, lowC: null, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
    ],
    doorMaxOpenS: 300,
    powerLossDelayS: 30,
    faultDelayS: 120,
    telemetryIntervalS: 60,
  };

  it('uses it only while the device still reports the applied version', () => {
    expect(
      probeLimitsFromConfig({ appliedValues: values, appliedVersion: 3, deviceConfigVersion: 3 }),
    ).toEqual([
      { highC: 8, lowC: 0 },
      { highC: -15, lowC: null },
    ]);
    expect(
      probeLimitsFromConfig({ appliedValues: values, appliedVersion: 3, deviceConfigVersion: 0 }),
    ).toBeNull();
    expect(
      probeLimitsFromConfig({
        appliedValues: values,
        appliedVersion: null,
        deviceConfigVersion: 0,
      }),
    ).toBeNull();
    expect(probeLimitsFromConfig(null)).toBeNull();
    expect(
      probeLimitsFromConfig({
        appliedValues: { nope: 1 },
        appliedVersion: 1,
        deviceConfigVersion: 1,
      }),
    ).toBeNull();
  });
});

describe('query validation', () => {
  const ok = { siteId: 's1', from: '2026-03-01', to: '2026-03-31' };

  it('accepts up to 31 days, both ends included; locale defaults to pt-BR', () => {
    expect(TemperatureReportQuerySchema.parse(ok)).toMatchObject({ locale: 'pt-BR' });
    expect(
      TemperatureReportQuerySchema.parse({ ...ok, from: '2026-03-10', to: '2026-03-10' }).to,
    ).toBe('2026-03-10');
  });

  it.each([
    ['32 days', { ...ok, to: '2026-04-01' }],
    ['reversed', { ...ok, from: '2026-03-05', to: '2026-03-04' }],
    ['bad date', { ...ok, from: '2026-02-30' }],
    ['not a date', { ...ok, from: 'yesterday' }],
    ['missing site', { from: ok.from, to: ok.to }],
    ['bad locale', { ...ok, locale: 'fr' }],
  ])('rejects %s', (_name, query) => {
    expect(TemperatureReportQuerySchema.safeParse(query).success).toBe(false);
  });
});

// --- service with a fake client -------------------------------------------------------------

const SITES = [
  { id: 'centro', tenantId: 'fresh', name: 'Padaria Centro', timezone: 'America/Sao_Paulo' },
  { id: 'jardins', tenantId: 'fresh', name: 'Padaria Jardins', timezone: 'America/Sao_Paulo' },
  { id: 'praia', tenantId: 'polar', name: 'Polar Praia', timezone: 'America/Sao_Paulo' },
];

const audits: { data: Record<string, unknown> }[] = [];
const prisma = {
  client: {
    site: {
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Site', 'findFirst', args);
        return Promise.resolve(
          SITES.find((s) => s.id === args.where.id && s.tenantId === args.where.tenantId) ?? null,
        );
      },
    },
    device: {
      findMany: (args: { where: { tenantId: string; siteId: string } }) => {
        checkTenantScope('Device', 'findMany', args);
        return Promise.resolve([]);
      },
    },
    deviceConfigHistory: {
      findMany: (args: { where: { tenantId: string } }) => {
        checkTenantScope('DeviceConfigHistory', 'findMany', args);
        return Promise.resolve([]);
      },
    },
    alarm: {
      findMany: (args: { where: { tenantId: string } }) => {
        checkTenantScope('Alarm', 'findMany', args);
        return Promise.resolve([]);
      },
    },
    auditLog: {
      create: (args: { data: Record<string, unknown> }) => {
        audits.push(args);
        return Promise.resolve({});
      },
    },
    $queryRaw: () => Promise.resolve([]),
  },
} as unknown as PrismaService;
const service = new ReportsService(prisma, new PolicyService(prisma), new Throttle());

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
const query = { from: '2026-03-01', to: '2026-03-07', locale: 'pt-BR' as const };
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('report scope', () => {
  it('owner: own site 200, another tenant 404, unknown site 404', async () => {
    const owner = actor({});
    expect(await status(service.temperature(owner, { ...query, siteId: 'jardins' }))).toBe(200);
    expect(await status(service.temperature(owner, { ...query, siteId: 'praia' }))).toBe(404);
    expect(await status(service.temperature(owner, { ...query, siteId: 'nope' }))).toBe(404);
  });

  it('admin: assigned site 200, same-tenant site outside the assignments 403, other tenant 404', async () => {
    const admin = actor({ role: 'ADMIN', siteIds: ['centro'] });
    expect(await status(service.temperature(admin, { ...query, siteId: 'centro' }))).toBe(200);
    expect(await status(service.temperature(admin, { ...query, siteId: 'jardins' }))).toBe(403);
    expect(await status(service.temperature(admin, { ...query, siteId: 'praia' }))).toBe(404);
  });

  it('platform users reach no tenant data: 404', async () => {
    const platform = actor({ role: 'PLATFORM', tenantId: null, tenant: null });
    expect(await status(service.temperature(platform, { ...query, siteId: 'centro' }))).toBe(404);
  });

  it('returns a PDF named after the site and the period, and audits the download', async () => {
    audits.length = 0;
    const { pdf, filename } = await service.temperature(actor({}), { ...query, siteId: 'centro' });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(filename).toBe('sentinela-padaria-centro-2026-03-01-2026-03-07.pdf');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.data).toMatchObject({
      tenantId: 'fresh',
      actorUserId: 'u1',
      action: 'report.temperature',
      entityType: 'Site',
      entityId: 'centro',
      data: { from: '2026-03-01', to: '2026-03-07', locale: 'pt-BR' },
    });
  });

  it('a refused request writes no audit row', async () => {
    audits.length = 0;
    await status(service.temperature(actor({}), { ...query, siteId: 'praia' }));
    expect(audits).toHaveLength(0);
  });
});

describe('report route', () => {
  it('needs report:read', () => {
    const handler = Object.getOwnPropertyDescriptor(ReportsController.prototype, 'temperature')
      ?.value as object;
    expect(Reflect.getMetadata('sentinela:permission', handler)).toBe('report:read');
  });

  it('a range over 31 days or reversed is 422 before any data is read', async () => {
    const controller = new ReportsController({
      temperature: () => Promise.reject(new Error('must not be called')),
    } as unknown as ReportsService);
    const res = { setHeader: () => undefined } as never;
    for (const q of [
      { siteId: 'centro', from: '2026-03-01', to: '2026-04-05' },
      { siteId: 'centro', from: '2026-03-05', to: '2026-03-01' },
    ]) {
      expect(await status(controller.temperature(actor({}), q, res))).toBe(422);
    }
  });

  it('answers with the PDF headers: type, attachment name, no-store', async () => {
    const headers: Record<string, string> = {};
    const controller = new ReportsController({
      temperature: () =>
        Promise.resolve({
          pdf: Buffer.from('%PDF-1.3\n'),
          filename: 'sentinela-x-2026-03-01-2026-03-02.pdf',
        }),
    } as unknown as ReportsService);
    const file = await controller.temperature(
      actor({}),
      { siteId: 'centro', from: '2026-03-01', to: '2026-03-02' },
      { setHeader: (k: string, v: string) => (headers[k] = v) } as never,
    );
    expect(headers['Cache-Control']).toBe('no-store');
    expect(file.getHeaders()).toMatchObject({
      type: 'application/pdf',
      disposition: 'attachment; filename="sentinela-x-2026-03-01-2026-03-02.pdf"',
    });
  });
});

// --- caps and rate limits -------------------------------------------------------------------

/** A service over one site with one device; `raw` answers every `$queryRaw`. */
function serviceWith(raw: (sql: { text: string; values: unknown[] }) => unknown) {
  const sqls: { text: string; values: unknown[] }[] = [];
  const client = {
    ...(prisma as unknown as { client: Record<string, unknown> }).client,
    device: {
      findMany: (args: { where: { tenantId: string; siteId: string } }) => {
        checkTenantScope('Device', 'findMany', args);
        return Promise.resolve([
          {
            id: 'd1',
            deviceId: 'sntl-1',
            name: 'Câmara',
            createdAt: new Date('2026-01-01T00:00:00Z'),
            provisioned: { probeCount: 1, claimedAt: null },
          },
        ]);
      },
    },
    $queryRaw: (sql: { text: string; values: unknown[] }) => {
      sqls.push(sql);
      return Promise.resolve(raw(sql));
    },
  };
  const p = { client } as unknown as PrismaService;
  return { sqls, service: new ReportsService(p, new PolicyService(p), new Throttle()) };
}
const isCount = (sql: { text: string }) => sql.text.includes('count(*)');

describe('report size cap', () => {
  it('refuses a period with too many readings (422 VALIDATION) before loading any', async () => {
    const { service: svc, sqls } = serviceWith((sql) =>
      isCount(sql) ? [{ count: MAX_REPORT_READINGS + 1 }] : [],
    );
    let error: { getStatus(): number; getResponse(): { code: string } } | undefined;
    try {
      await svc.temperature(actor({}), { ...query, siteId: 'centro' });
    } catch (e) {
      error = e as typeof error;
    }
    expect(error?.getStatus()).toBe(422);
    expect(error?.getResponse().code).toBe('VALIDATION');
    expect(sqls.filter((q) => !isCount(q))).toHaveLength(0);
  });

  it('accepts exactly the cap, and reads the readings per device with the site filter', async () => {
    const { service: svc, sqls } = serviceWith((sql) =>
      isCount(sql) ? [{ count: MAX_REPORT_READINGS }] : [],
    );
    expect(await status(svc.temperature(actor({}), { ...query, siteId: 'centro' }))).toBe(200);
    const readingQueries = sqls.filter((q) => q.text.includes('FROM "Reading"'));
    expect(readingQueries).toHaveLength(2); // the count and the one device
    for (const q of readingQueries) {
      expect(q.text).toMatch(/r\."siteId" = \$\d+/);
      expect(q.values).toContain('centro');
      expect(q.values).toContain('fresh');
    }
  });
});

describe('report limits per actor', () => {
  it('one report at a time: a second one while the first runs is 429 RATE_LIMITED, then it frees up', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service: svc } = serviceWith((sql) =>
      isCount(sql) ? gate.then(() => [{ count: 1 }]) : [],
    );
    const first = svc.temperature(actor({}), { ...query, siteId: 'centro' });
    // Another user is not affected; the same user is.
    expect(await status(svc.temperature(actor({}), { ...query, siteId: 'centro' }))).toBe(429);
    release();
    expect((await first).pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(await status(svc.temperature(actor({}), { ...query, siteId: 'centro' }))).toBe(200);
  });

  it('a failed report frees the slot too', async () => {
    let fail = true;
    const { service: svc } = serviceWith((sql) => {
      if (isCount(sql) && fail) throw new Error('db down');
      return isCount(sql) ? [{ count: 1 }] : [];
    });
    await svc.temperature(actor({}), { ...query, siteId: 'centro' }).catch(() => undefined);
    fail = false;
    expect(await status(svc.temperature(actor({}), { ...query, siteId: 'centro' }))).toBe(200);
  });

  it('at most 10 reports a minute per actor: the 11th is 429, another actor is not', async () => {
    const { service: svc } = serviceWith((sql) => (isCount(sql) ? [{ count: 1 }] : []));
    for (let i = 0; i < 10; i++) {
      expect(await status(svc.temperature(actor({}), { ...query, siteId: 'centro' }))).toBe(200);
    }
    expect(await status(svc.temperature(actor({}), { ...query, siteId: 'centro' }))).toBe(429);
    expect(
      await status(svc.temperature(actor({ userId: 'u2' }), { ...query, siteId: 'centro' })),
    ).toBe(200);
  });
});
