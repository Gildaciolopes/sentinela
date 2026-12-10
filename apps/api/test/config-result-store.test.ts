import { describe, expect, it } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import type { DeviceDirectory } from '../src/ingest/device-directory.js';
import { PrismaIngestStore } from '../src/ingest/prisma-ingest-store.js';
import { DEVICE } from './ingest-fakes.js';

const NOW = new Date('2026-12-10T12:00:00Z');

interface ConfigRow {
  id: string;
  tenantId: string;
  deviceId: string;
  version: bigint;
  values: unknown;
  appliedVersion: bigint | null;
  appliedValues: unknown;
  lastResultVersion: bigint | null;
  lastResult: string | null;
  lastSentAt: Date | null;
  sendAttempts: number;
}

/** In-memory stand-in for the tenant-scoped client, just enough for recordConfigResult. */
function setup(over: { desired: bigint; deviceVersion: bigint }) {
  const config: ConfigRow = {
    id: 'c1',
    tenantId: DEVICE.tenantId,
    deviceId: DEVICE.id,
    version: over.desired,
    values: { marker: 'same' },
    appliedVersion: null,
    appliedValues: null,
    lastResultVersion: null,
    lastResult: null,
    lastSentAt: new Date('2026-12-10T11:59:00Z'),
    sendAttempts: 4,
  };
  const device = { id: DEVICE.id, tenantId: DEVICE.tenantId, configVersion: over.deviceVersion };
  const audits: { data: Record<string, unknown> }[] = [];
  const history: {
    tenantId: string;
    deviceId: string;
    version: bigint;
    values: unknown;
    appliedAt: Date;
  }[] = [];
  const client = {
    deviceConfig: {
      findFirst: () => Promise.resolve(config),
      updateMany: (args: { where: { version?: bigint }; data: Partial<ConfigRow> }) => {
        if (args.where.version !== undefined && args.where.version !== config.version) {
          return Promise.resolve({ count: 0 });
        }
        Object.assign(config, args.data);
        return Promise.resolve({ count: 1 });
      },
    },
    device: {
      findFirst: () => Promise.resolve(device),
      updateMany: (args: {
        where: { configVersion: { lt: bigint } };
        data: { configVersion: bigint };
      }) => {
        if (device.configVersion < args.where.configVersion.lt) {
          device.configVersion = args.data.configVersion;
          return Promise.resolve({ count: 1 });
        }
        return Promise.resolve({ count: 0 });
      },
    },
    deviceConfigHistory: {
      createMany: (args: {
        data: {
          tenantId: string;
          deviceId: string;
          version: bigint;
          values: unknown;
          appliedAt: Date;
        }[];
        skipDuplicates: boolean;
      }) => {
        for (const row of args.data) {
          if (!history.some((h) => h.deviceId === row.deviceId && h.version === row.version)) {
            history.push(row);
          }
        }
        return Promise.resolve({ count: args.data.length });
      },
    },
    auditLog: {
      create: (args: { data: Record<string, unknown> }) => {
        audits.push(args);
        return Promise.resolve();
      },
    },
    $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
  };
  const store = new PrismaIngestStore(
    { client } as unknown as PrismaService,
    {} as DeviceDirectory,
    { changed: () => Promise.resolve() } as never,
  );
  return { store, config, device, audits, history };
}

describe('PrismaIngestStore.recordConfigResult', () => {
  it('applied for the desired version stores the applied values and the device version', async () => {
    const { store, config, device } = setup({ desired: 4n, deviceVersion: 0n });
    expect(await store.recordConfigResult(DEVICE, 4, 'applied', NOW)).toBe(false);
    expect(config).toMatchObject({
      appliedVersion: 4n,
      appliedValues: { marker: 'same' },
      lastResult: 'APPLIED',
      sendAttempts: 0,
    });
    expect(device.configVersion).toBe(4n);
  });

  it('applied writes one limits-history row per version, in the same transaction, keeping the first time', async () => {
    const { store, history } = setup({ desired: 4n, deviceVersion: 0n });
    await store.recordConfigResult(DEVICE, 4, 'applied', NOW);
    await store.recordConfigResult(DEVICE, 4, 'applied', new Date(NOW.getTime() + 60_000));
    expect(history).toEqual([
      {
        tenantId: DEVICE.tenantId,
        deviceId: DEVICE.id,
        version: 4n,
        values: { marker: 'same' },
        appliedAt: NOW,
      },
    ]);
  });

  it('rejected, stale and applied for another version write no history', async () => {
    const { store, history } = setup({ desired: 4n, deviceVersion: 9n });
    await store.recordConfigResult(DEVICE, 4, 'rejected', NOW);
    await store.recordConfigResult(DEVICE, 4, 'stale', NOW);
    await store.recordConfigResult(DEVICE, 3, 'applied', NOW);
    expect(history).toEqual([]);
  });

  it('any answer resets the resend backoff', async () => {
    const { store, config } = setup({ desired: 4n, deviceVersion: 0n });
    await store.recordConfigResult(DEVICE, 4, 'rejected', NOW);
    expect(config).toMatchObject({ lastResult: 'REJECTED', sendAttempts: 0 });
  });

  it('stale for the desired version raises it above the device version, same values, audited', async () => {
    const { store, config, audits } = setup({ desired: 4n, deviceVersion: 9n });
    expect(await store.recordConfigResult(DEVICE, 4, 'stale', NOW)).toBe(true);
    expect(config).toMatchObject({
      version: 10n,
      values: { marker: 'same' },
      lastSentAt: null,
      sendAttempts: 0,
      lastResult: 'STALE',
      lastResultVersion: 4n,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.data).toMatchObject({
      tenantId: DEVICE.tenantId,
      actorUserId: null,
      actorRole: null,
      action: 'device.config.rebase',
      entityId: DEVICE.id,
      data: { from: 4, to: 10, deviceVersion: 9 },
    });
  });

  it('stale for an older version than the desired one changes nothing', async () => {
    const { store, config, audits } = setup({ desired: 6n, deviceVersion: 9n });
    expect(await store.recordConfigResult(DEVICE, 4, 'stale', NOW)).toBe(false);
    expect(config.version).toBe(6n);
    expect(audits).toHaveLength(0);
  });

  it('stale at the top of the u32 space is not rebased', async () => {
    const { store, config } = setup({ desired: 0xffff_fffen, deviceVersion: 0xffff_ffffn });
    expect(await store.recordConfigResult(DEVICE, 0xffff_fffe, 'stale', NOW)).toBe(false);
    expect(config.version).toBe(0xffff_fffen);
  });
});

describe('HELLO with a u32 config_version above the signed 32-bit range', () => {
  it('is stored as a BigInt, so the HELLO transaction succeeds', async () => {
    const updates: { data: { configVersion?: bigint } }[] = [];
    const client = {
      device: {
        update: (args: { data: { configVersion?: bigint } }) => {
          updates.push(args);
          return Promise.resolve();
        },
      },
      alarm: { findFirst: () => Promise.resolve(null) },
      $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
    };
    const store = new PrismaIngestStore(
      { client } as unknown as PrismaService,
      {} as DeviceDirectory,
      { changed: () => Promise.resolve() } as never,
    );
    await store.recordHello(
      DEVICE,
      { fwVersion: '1.2.3', bootId: 1n, configVersion: 0xffff_ffff },
      NOW,
    );
    expect(updates[0]!.data.configVersion).toBe(0xffff_ffffn);
  });
});
