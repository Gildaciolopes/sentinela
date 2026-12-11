import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (relative(SRC, path).startsWith('generated')) return [];
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const files = sources(SRC).map((path) => ({
  rel: relative(SRC, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}));

/** Files allowed to hold the unscoped client, with the reason. Adding one needs a review. */
const SYSTEM_SERVICE_ALLOWED = new Map([
  ['db/db.module.ts', 'registers the provider'],
  ['auth/auth.module.ts', 'Better Auth adapter'],
  ['auth/session.guard.ts', 'loads the actor before the tenant is known'],
  ['platform/platform.service.ts', 'PLATFORM routes cross tenants by design'],
  ['invitations/invitation-accept.service.ts', 'public token-based lookup and accept'],
  ['invitations/email-registry.ts', 'e-mail uniqueness spans tenants'],
  ['devices/provisioned-inventory.ts', 'the platform device inventory is not tenant data'],
  ['leads/leads.store.ts', 'Lead is platform data; listing is audited with a null tenantId'],
  [
    'billing/billing-platform.store.ts',
    'webhook event log, tenant lookup by provider id, cycle sweep, PLATFORM pricing',
  ],
  ['alarms/ack-links.service.ts', 'public token-based acknowledgement lookup'],
  ['alerts/sweep-directory.ts', 'worker sweeps look for work across tenants'],
  ['ai/ai-batch-directory.ts', 'AiBatch is platform-level: one batch holds several tenants'],
  ['ingest/device-directory.ts', 'a device id in an MQTT topic is not tenant-scoped until mapped'],
]);

describe('system (unscoped) Prisma client usage', () => {
  it('SystemPrismaService is imported only by the allow-list', () => {
    const importers = files
      .filter((f) => f.rel !== 'db/system-prisma.service.ts')
      .filter((f) => /system-prisma\.service/.test(f.text))
      .map((f) => f.rel)
      .sort();
    expect(importers).toEqual([...SYSTEM_SERVICE_ALLOWED.keys()].sort());
  });

  it('createSystemClient / new PrismaClient appear only in db/ and the seed', () => {
    const allowed = new Set(['db/clients.ts', 'db/system-prisma.service.ts', 'seed.ts']);
    const offenders = files
      .filter((f) => !allowed.has(f.rel))
      .filter((f) => /createSystemClient|new PrismaClient\(/.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('every allow-listed file explains its use with a SYSTEM CLIENT comment', () => {
    for (const rel of [...SYSTEM_SERVICE_ALLOWED.keys(), 'seed.ts', 'auth/auth.ts']) {
      if (rel === 'db/db.module.ts') continue;
      const file = files.find((f) => f.rel === rel);
      expect(file, rel).toBeDefined();
      expect(file?.text, rel).toMatch(/SYSTEM CLIENT|UNSCOPED|system client/);
    }
  });

  it('the allow-list has no stale entries', () => {
    for (const rel of SYSTEM_SERVICE_ALLOWED.keys()) {
      expect(
        files.some((f) => f.rel === rel),
        rel,
      ).toBe(true);
    }
  });
});
