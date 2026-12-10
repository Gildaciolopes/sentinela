import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/actor.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { NO_TENANT, PolicyService } from '../src/policy/policy.service.js';

const SITES = [
  { id: 'centro', tenantId: 'fresh' },
  { id: 'jardins', tenantId: 'fresh' },
  { id: 'fabrica', tenantId: 'fresh' },
  { id: 'praia', tenantId: 'polar' },
];

/** Fake client that applies the real safety net before answering, like the production client. */
function fakePrisma(): PrismaService {
  type Where = { id?: string | { in: string[] }; tenantId?: string };
  const match = (w: Where | undefined) =>
    SITES.filter((s) => {
      if (w?.tenantId && s.tenantId !== w.tenantId) return false;
      if (typeof w?.id === 'string' && s.id !== w.id) return false;
      if (typeof w?.id === 'object' && !w.id.in.includes(s.id)) return false;
      return true;
    });
  return {
    client: {
      site: {
        findFirst: (args: { where: Where }) => {
          checkTenantScope('Site', 'findFirst', args);
          return Promise.resolve(match(args.where)[0] ?? null);
        },
        findMany: (args: { where: Where }) => {
          checkTenantScope('Site', 'findMany', args);
          return Promise.resolve(match(args.where));
        },
      },
    },
  } as unknown as PrismaService;
}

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
const admin = actor({ role: 'ADMIN', userId: 'u2', siteIds: ['centro', 'jardins'] });
const platform = actor({ role: 'PLATFORM', tenantId: null, tenant: null });
const policy = new PolicyService(fakePrisma());

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('PolicyService scopes', () => {
  it('OWNER: the tenant', () => {
    expect(policy.scopeSites(owner)).toEqual({ tenantId: 'fresh' });
    expect(policy.scopeEmployees(owner)).toEqual({ tenantId: 'fresh' });
    expect(policy.scopeUsers(owner)).toEqual({ tenantId: 'fresh' });
  });

  it('ADMIN: the tenant plus assigned sites', () => {
    expect(policy.scopeSites(admin)).toEqual({
      tenantId: 'fresh',
      id: { in: ['centro', 'jardins'] },
    });
    expect(policy.scopeEmployees(admin)).toEqual({
      tenantId: 'fresh',
      sites: { some: { siteId: { in: ['centro', 'jardins'] } } },
    });
    expect(policy.scopeUsers(admin)).toEqual({ tenantId: NO_TENANT });
  });

  it('PLATFORM or no tenant: match nothing, yet still accepted by the safety net', () => {
    for (const a of [platform, actor({ tenantId: null })]) {
      expect(policy.scopeSites(a)).toEqual({ tenantId: NO_TENANT });
      expect(policy.scopeEmployees(a)).toEqual({ tenantId: NO_TENANT });
      expect(policy.scopeUsers(a)).toEqual({ tenantId: NO_TENANT });
    }
    expect(() =>
      checkTenantScope('Site', 'findMany', { where: policy.scopeSites(platform) }),
    ).not.toThrow();
  });

  it('an ADMIN with no assignments sees no sites', () => {
    expect(policy.scopeSites(actor({ role: 'ADMIN', siteIds: [] })).id).toEqual({ in: [] });
  });
});

describe('PolicyService.assertSiteAccess', () => {
  it('OWNER reaches any site of the tenant', async () => {
    expect((await policy.assertSiteAccess(owner, 'fabrica')).id).toBe('fabrica');
  });

  it('ADMIN reaches assigned sites', async () => {
    expect((await policy.assertSiteAccess(admin, 'jardins')).id).toBe('jardins');
  });

  it('same tenant, not assigned: 403', async () => {
    expect(await status(policy.assertSiteAccess(admin, 'fabrica'))).toBe(403);
  });

  it('another tenant: 404 for OWNER and ADMIN, same as unknown', async () => {
    expect(await status(policy.assertSiteAccess(owner, 'praia'))).toBe(404);
    expect(await status(policy.assertSiteAccess(admin, 'praia'))).toBe(404);
    expect(await status(policy.assertSiteAccess(owner, 'nope'))).toBe(404);
  });

  it('PLATFORM never reaches tenant data', async () => {
    expect(await status(policy.assertSiteAccess(platform, 'centro'))).toBe(404);
  });
});

describe('PolicyService.assertSitesInScope', () => {
  it('returns de-duplicated ids when all are in scope', async () => {
    expect(await policy.assertSitesInScope(admin, ['centro', 'centro', 'jardins'])).toEqual([
      'centro',
      'jardins',
    ]);
    expect(await policy.assertSitesInScope(owner, ['fabrica'])).toEqual(['fabrica']);
    expect(await policy.assertSitesInScope(owner, [])).toEqual([]);
  });

  it('an id of another tenant or unknown: 404 even next to valid ids', async () => {
    expect(await status(policy.assertSitesInScope(owner, ['centro', 'praia']))).toBe(404);
    expect(await status(policy.assertSitesInScope(admin, ['centro', 'nope']))).toBe(404);
  });

  it('same tenant but outside an ADMIN scope: 403', async () => {
    expect(await status(policy.assertSitesInScope(admin, ['centro', 'fabrica']))).toBe(403);
  });

  it('PLATFORM: 404', async () => {
    expect(await status(policy.assertSitesInScope(platform, ['centro']))).toBe(404);
  });
});
