import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext } from '@playwright/test';
import {
  EmployeeListSchema,
  EmployeeSchema,
  MeSchema,
  SiteListSchema,
  UserListSchema,
} from '@sentinela/schemas';
import { anonymous, signedIn, siteIds, users } from '../support/accounts';
import { env } from '../support/env';

/**
 * Tenant isolation through the real HTTP stack (web proxy → API guards → policy → database).
 * Tenant A = Panificadora Fresh, tenant B = Sorveteria Polar.
 */
let freshOwner: APIRequestContext;
let adminCentro: APIRequestContext;
let polarOwner: APIRequestContext;
let platform: APIRequestContext;
let fresh: Record<string, string>;
let polar: Record<string, string>;

test.beforeAll(async () => {
  freshOwner = await signedIn(users.freshOwner);
  adminCentro = await signedIn(users.adminCentro);
  polarOwner = await signedIn(users.polarOwner);
  platform = await signedIn(users.platform);
  fresh = await siteIds(freshOwner);
  polar = await siteIds(polarOwner);
});

test.afterAll(async () => {
  for (const ctx of [freshOwner, adminCentro, polarOwner, platform]) await ctx.dispose();
});

const id = (sites: Record<string, string>, name: string) => {
  const v = sites[name];
  if (!v) throw new Error(`seed site missing: ${name}`);
  return v;
};

test('unauthenticated requests get 401', async () => {
  const anon = await anonymous();
  for (const path of ['/api/me', '/api/sites', '/api/employees', '/api/users']) {
    expect((await anon.get(path)).status(), path).toBe(401);
  }
  await anon.dispose();
});

test('public sign-up is disabled', async () => {
  const anon = await anonymous();
  const res = await anon.post('/api/auth/sign-up/email', {
    data: { email: 'intruder@example.test', password: 'a-long-password-123', name: 'X' },
  });
  expect(res.ok()).toBe(false);
  await anon.dispose();
});

test('me reports role, tenant, permissions and site scope', async () => {
  const owner = MeSchema.parse(await (await freshOwner.get('/api/me')).json());
  expect(owner.user.role).toBe('OWNER');
  expect(owner.tenant?.slug).toBe('panificadora-fresh');
  expect(owner.siteIds).toBe('all');
  expect(owner.permissions).toContain('user:invite');

  const admin = MeSchema.parse(await (await adminCentro.get('/api/me')).json());
  expect(admin.user.role).toBe('ADMIN');
  expect([...(admin.siteIds as string[])].sort()).toEqual(
    [id(fresh, 'Padaria Centro'), id(fresh, 'Padaria Jardins')].sort(),
  );
  expect(admin.permissions).not.toContain('user:invite');

  const plat = MeSchema.parse(await (await platform.get('/api/me')).json());
  expect(plat.tenant).toBeNull();
  expect(plat.siteIds).toEqual([]);
});

test('each owner lists only their own sites', async () => {
  expect(Object.keys(fresh).sort()).toEqual([
    'Padaria Centro',
    'Padaria Fábrica',
    'Padaria Jardins',
  ]);
  expect(Object.keys(polar)).toEqual(['Loja Praia']);
});

test('an admin lists only assigned sites', async () => {
  const { sites } = SiteListSchema.parse(await (await adminCentro.get('/api/sites')).json());
  expect(sites.map((s) => s.name).sort()).toEqual(['Padaria Centro', 'Padaria Jardins']);
});

test("another tenant's site is 404 for every verb", async () => {
  const other = id(polar, 'Loja Praia');
  expect((await freshOwner.get(`/api/sites/${other}`)).status()).toBe(404);
  expect(
    (await freshOwner.patch(`/api/sites/${other}`, { data: { name: 'Hacked' } })).status(),
  ).toBe(404);
  expect((await freshOwner.delete(`/api/sites/${other}`)).status()).toBe(404);
  expect((await adminCentro.get(`/api/sites/${other}`)).status()).toBe(404);
  // Unknown ids look exactly the same.
  expect((await freshOwner.get('/api/sites/does-not-exist')).status()).toBe(404);
  // And the site is untouched.
  const { sites } = SiteListSchema.parse(await (await polarOwner.get('/api/sites')).json());
  expect(sites.map((s) => s.name)).toEqual(['Loja Praia']);
});

test('a site of the same tenant outside the admin scope is 403', async () => {
  const fabrica = id(fresh, 'Padaria Fábrica');
  expect((await adminCentro.get(`/api/sites/${fabrica}`)).status()).toBe(403);
  expect((await adminCentro.patch(`/api/sites/${fabrica}`, { data: { name: 'X' } })).status()).toBe(
    403,
  );
  expect((await adminCentro.get(`/api/sites/${id(fresh, 'Padaria Centro')}`)).status()).toBe(200);
});

test('admins cannot use owner-only actions', async () => {
  expect((await adminCentro.post('/api/sites', { data: { name: 'Nova' } })).status()).toBe(403);
  expect((await adminCentro.delete(`/api/sites/${id(fresh, 'Padaria Centro')}`)).status()).toBe(
    403,
  );
  expect((await adminCentro.get('/api/users')).status()).toBe(403);
  expect(
    (
      await adminCentro.post('/api/invitations', {
        data: { email: 'x@example.test', role: 'ADMIN', siteIds: [id(fresh, 'Padaria Centro')] },
      })
    ).status(),
  ).toBe(403);
});

test('platform users cannot reach tenant data, owners cannot reach platform routes', async () => {
  expect((await platform.get('/api/sites')).status()).toBe(403);
  expect((await platform.get(`/api/sites/${id(fresh, 'Padaria Centro')}`)).status()).toBe(403);
  expect((await freshOwner.get('/api/platform/tenants')).status()).toBe(403);
  expect((await platform.get('/api/platform/tenants')).status()).toBe(200);
});

test('employees are scoped by tenant and by assigned site', async () => {
  const ownerView = EmployeeListSchema.parse(await (await freshOwner.get('/api/employees')).json());
  const polarView = EmployeeListSchema.parse(await (await polarOwner.get('/api/employees')).json());
  const freshIds = new Set(ownerView.employees.map((e) => e.id));
  expect(polarView.employees.some((e) => freshIds.has(e.id))).toBe(false);

  const adminView = EmployeeListSchema.parse(
    await (await adminCentro.get('/api/employees')).json(),
  );
  const allowed = new Set([id(fresh, 'Padaria Centro'), id(fresh, 'Padaria Jardins')]);
  expect(adminView.employees.length).toBeGreaterThan(0);
  for (const e of adminView.employees) {
    expect(e.siteIds.length).toBeGreaterThan(0);
    for (const s of e.siteIds) expect(allowed.has(s)).toBe(true);
  }

  // Creating an employee for a site outside the scope is refused; for another tenant, not found.
  const fabrica = id(fresh, 'Padaria Fábrica');
  const praia = id(polar, 'Loja Praia');
  const body = (siteIds: string[]) => ({
    data: { name: 'Teste', email: 'teste@example.test', siteIds },
  });
  expect((await adminCentro.post('/api/employees', body([fabrica]))).status()).toBe(403);
  expect((await adminCentro.post('/api/employees', body([praia]))).status()).toBe(404);

  // Another tenant's employee is not found, for every verb.
  const polarEmployee = polarView.employees.find((e) => e.email === 'marcos@polar.example');
  expect(polarEmployee, 'seed employee marcos@polar.example').toBeDefined();
  expect((await freshOwner.delete(`/api/employees/${polarEmployee!.id}`)).status()).toBe(404);
  expect(
    (
      await freshOwner.patch(`/api/employees/${polarEmployee!.id}`, { data: { name: 'Hacked' } })
    ).status(),
  ).toBe(404);
});

test('a suspended tenant keeps its login but loses data routes', async () => {
  const tenants = (await (await platform.get('/api/platform/tenants')).json()) as {
    tenants: { id: string; slug: string }[];
  };
  const polarTenant = tenants.tenants.find((t) => t.slug === 'sorveteria-polar');
  expect(polarTenant).toBeDefined();
  const path = `/api/platform/tenants/${polarTenant!.id}`;
  try {
    expect((await platform.patch(path, { data: { status: 'SUSPENDED' } })).status()).toBe(200);
    const res = await polarOwner.get('/api/sites');
    expect(res.status()).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('TENANT_INACTIVE');
    expect((await polarOwner.get('/api/me')).status()).toBe(200);
    // Other tenants are unaffected.
    expect((await freshOwner.get('/api/sites')).status()).toBe(200);
  } finally {
    await platform.patch(path, { data: { status: 'ACTIVE' } });
  }
  expect((await polarOwner.get('/api/sites')).status()).toBe(200);
});

const unique = () => randomUUID().slice(0, 8);

test('users of another tenant are 404; so are sites of another tenant in siteIds', async () => {
  const polarId = MeSchema.parse(await (await polarOwner.get('/api/me')).json()).user.id;
  expect(
    (await freshOwner.patch(`/api/users/${polarId}`, { data: { active: false } })).status(),
  ).toBe(404);
  expect((await polarOwner.get('/api/me')).status()).toBe(200);

  const { users: list } = UserListSchema.parse(await (await freshOwner.get('/api/users')).json());
  const admin = list.find((u) => u.email === users.adminFabrica);
  expect(admin).toBeDefined();
  const res = await freshOwner.patch(`/api/users/${admin!.id}`, {
    data: { siteIds: [id(polar, 'Loja Praia')] },
  });
  expect(res.status()).toBe(404);
  const after = UserListSchema.parse(await (await freshOwner.get('/api/users')).json());
  expect(after.users.find((u) => u.id === admin!.id)?.siteIds).toEqual(admin!.siteIds);
});

test('an admin with a partial scope cannot rename or delete a multi-site employee', async () => {
  const centro = id(fresh, 'Padaria Centro');
  const fabrica = id(fresh, 'Padaria Fábrica');
  const created = await freshOwner.post('/api/employees', {
    data: {
      name: 'Parcial',
      email: `parcial-${unique()}@example.test`,
      siteIds: [centro, fabrica],
    },
  });
  expect(created.status()).toBe(201);
  const employee = EmployeeSchema.parse(await created.json());
  const path = `/api/employees/${employee.id}`;
  try {
    // The admin sees only the Centro link.
    const view = EmployeeListSchema.parse(await (await adminCentro.get('/api/employees')).json());
    expect(view.employees.find((e) => e.id === employee.id)?.siteIds).toEqual([centro]);

    expect((await adminCentro.patch(path, { data: { name: 'Renomeado' } })).status()).toBe(403);
    expect(
      (await adminCentro.patch(path, { data: { email: `x-${unique()}@example.test` } })).status(),
    ).toBe(403);
    expect((await adminCentro.delete(path)).status()).toBe(403);

    // Removing only their own link is allowed and keeps the Fábrica link.
    expect((await adminCentro.patch(path, { data: { siteIds: [] } })).status()).toBe(200);
    const owned = EmployeeListSchema.parse(await (await freshOwner.get('/api/employees')).json());
    const now = owned.employees.find((e) => e.id === employee.id);
    expect(now?.siteIds).toEqual([fabrica]);
    expect(now?.name).toBe('Parcial');
    // Out of scope now: the admin can neither rename nor delete it.
    expect((await adminCentro.delete(path)).status()).toBe(403);
  } finally {
    await freshOwner.delete(path);
  }
});

test('deleting a site that is the only site of an employee is 409', async () => {
  const site = await freshOwner.post('/api/sites', { data: { name: `Temp ${unique()}` } });
  expect(site.status()).toBe(201);
  const siteId = ((await site.json()) as { id: string }).id;
  const emp = await freshOwner.post('/api/employees', {
    data: { name: 'Só aqui', email: `so-${unique()}@example.test`, siteIds: [siteId] },
  });
  expect(emp.status()).toBe(201);
  const empId = EmployeeSchema.parse(await emp.json()).id;
  try {
    const res = await freshOwner.delete(`/api/sites/${siteId}`);
    expect(res.status()).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('CONFLICT');
  } finally {
    expect((await freshOwner.delete(`/api/employees/${empId}`)).status()).toBe(204);
    expect((await freshOwner.delete(`/api/sites/${siteId}`)).status()).toBe(204);
  }
});

test('cross-site writes through the web proxy are refused before reaching the API', async () => {
  const evil = await freshOwner.post('/api/sites', {
    data: { name: 'Csrf' },
    headers: { origin: 'https://evil.example' },
  });
  expect(evil.status()).toBe(403);
  expect(await evil.json()).toEqual({ statusCode: 403, code: 'FORBIDDEN', message: 'Bad origin' });

  const bare = await request.newContext({ baseURL: env.webUrl });
  const noOrigin = await bare.post('/api/auth/sign-in/email', {
    data: { email: users.freshOwner, password: 'x' },
  });
  expect(noOrigin.status()).toBe(403);
  await bare.dispose();
  const { sites } = SiteListSchema.parse(await (await freshOwner.get('/api/sites')).json());
  expect(sites.some((s) => s.name === 'Csrf')).toBe(false);
});
