import { DeviceIdSchema } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/actor.js';
import type { BrokerAdminService } from '../src/devices/broker-admin.service.js';
import { BrokerAdminError } from '../src/devices/broker-admin.service.js';
import { hashClaimCode } from '../src/devices/credentials.js';
import type { NewProvisioned, ProvisionedInventory } from '../src/devices/provisioned-inventory.js';
import { ProvisioningService } from '../src/devices/provisioning.service.js';

const platform: Actor = {
  userId: 'p1',
  role: 'PLATFORM',
  tenantId: null,
  siteIds: [],
  name: 'P',
  email: 'p@x.test',
  tenant: null,
};

function setup(
  over: {
    brokerError?: Error;
    inventoryResult?: boolean | Error;
    existing?: boolean;
    deleteFails?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const created: { row: NewProvisioned; audit: unknown }[] = [];
  const broker = {
    createDeviceClient: (id: string, password: string) => {
      calls.push(`broker.create:${id}:${password.length}`);
      return over.brokerError ? Promise.reject(over.brokerError) : Promise.resolve();
    },
    deleteClient: (id: string) => {
      calls.push(`broker.delete:${id}`);
      return over.deleteFails ? Promise.reject(new Error('nope')) : Promise.resolve();
    },
    disableClient: (id: string) => {
      calls.push(`broker.disable:${id}`);
      return Promise.resolve();
    },
  } as unknown as BrokerAdminService;
  const inventory = {
    findByDeviceId: () => Promise.resolve(over.existing ? { id: 'x' } : null),
    create: (row: NewProvisioned, audit: unknown) => {
      calls.push('inventory.create');
      created.push({ row, audit });
      const r = over.inventoryResult ?? true;
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
  } as unknown as ProvisionedInventory;
  return { service: new ProvisioningService(broker, inventory), calls, created };
}

describe('ProvisioningService', () => {
  it('creates the broker client before the inventory row and returns the secrets once', async () => {
    const { service, calls, created } = setup();
    const result = await service.provision(platform, { probeCount: 2, hasDoor: true });
    expect(calls[0]).toMatch(/^broker\.create:dev-/);
    expect(calls[1]).toBe('inventory.create');
    expect(DeviceIdSchema.safeParse(result.deviceId).success).toBe(true);
    expect(result.deviceId).toMatch(/^dev-[a-z2-7]{10}$/);
    expect(result.mqttPassword).toMatch(/^[A-Za-z0-9_-]{32}$/); // 24 bytes, base64url
    expect(result.claimCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    // only the hash of the claim code is stored; neither secret is in the audit entry
    expect(created[0]?.row.claimCodeHash).toBe(hashClaimCode(result.claimCode));
    const stored = JSON.stringify(created);
    expect(stored).not.toContain(result.claimCode);
    expect(stored).not.toContain(result.mqttPassword);
  });

  it('keeps an explicit device id and rejects one already provisioned (409)', async () => {
    const ok = setup();
    expect(
      (
        await ok.service.provision(platform, {
          deviceId: 'sim-door-01',
          probeCount: 1,
          hasDoor: false,
        })
      ).deviceId,
    ).toBe('sim-door-01');
    const dup = setup({ existing: true });
    await expect(
      dup.service.provision(platform, { deviceId: 'sim-door-01', probeCount: 1, hasDoor: false }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(dup.calls).toEqual([]); // nothing touched the broker
  });

  it('writes nothing when the broker refuses (client exists: 409; unreachable: 502)', async () => {
    const exists = setup({ brokerError: new BrokerAdminError('x', 'Client already exists') });
    await expect(
      exists.service.provision(platform, {
        deviceId: 'sim-door-01',
        probeCount: 1,
        hasDoor: false,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(exists.calls).not.toContain('inventory.create');

    const down = setup({ brokerError: new BrokerAdminError('broker admin connection failed') });
    await expect(
      down.service.provision(platform, { probeCount: 1, hasDoor: false }),
    ).rejects.toMatchObject({ status: 502 });
    expect(down.calls).not.toContain('inventory.create');
  });

  it('removes the broker client when the row cannot be written', async () => {
    const { service, calls } = setup({ inventoryResult: new Error('db down') });
    await expect(service.provision(platform, { probeCount: 1, hasDoor: false })).rejects.toThrow(
      'db down',
    );
    expect(calls.map((c) => c.split(':')[0])).toEqual([
      'broker.create',
      'inventory.create',
      'broker.delete',
    ]);
  });

  it('removes the broker client when the id turns out to be taken (race)', async () => {
    const { service, calls } = setup({ inventoryResult: false });
    await expect(
      service.provision(platform, { probeCount: 1, hasDoor: false }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls.some((c) => c.startsWith('broker.delete'))).toBe(true);
  });

  it('falls back to disabling the client when deleting it fails', async () => {
    const { service, calls } = setup({ inventoryResult: new Error('db down'), deleteFails: true });
    await expect(service.provision(platform, { probeCount: 1, hasDoor: false })).rejects.toThrow(
      'db down',
    );
    expect(calls.some((c) => c.startsWith('broker.disable'))).toBe(true);
  });
});
