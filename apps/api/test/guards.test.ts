import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import {
  AllowInactiveTenant,
  AnyAuthenticated,
  Public,
  RequirePermission,
  type Actor,
} from '../src/auth/actor.js';
import { PermissionGuard, TenantStatusGuard } from '../src/auth/guards.js';
import { buildActor, SessionGuard } from '../src/auth/session.guard.js';
import { MeController } from '../src/me/me.controller.js';
import { SitesController } from '../src/sites/sites.controller.js';

class Routes {
  @RequirePermission('site:create')
  create(): void {}
  @RequirePermission('site:read')
  read(): void {}
  @AnyAuthenticated()
  @AllowInactiveTenant()
  me(): void {}
  @Public()
  open(): void {}
  forgotten(): void {}
  @RequirePermission('tenant:manage')
  platformOnly(): void {}
}

const reflector = new Reflector();
const routes = new Routes();

function ctx(handler: () => void, actor?: Partial<Actor>): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => Routes,
    switchToHttp: () => ({
      getRequest: () => ({ actor: actor && { siteIds: [], tenant: null, ...actor } }),
    }),
  } as unknown as ExecutionContext;
}

const statusOf = (fn: () => unknown): { status: number; code?: string } => {
  try {
    fn();
    return { status: 200 };
  } catch (e) {
    const err = e as { getStatus(): number; code?: string };
    return { status: err.getStatus(), code: err.code };
  }
};

describe('PermissionGuard', () => {
  const guard = new PermissionGuard(reflector);

  it('allows a role that holds the permission', () => {
    expect(guard.canActivate(ctx(routes.create, { role: 'OWNER' }))).toBe(true);
    expect(guard.canActivate(ctx(routes.read, { role: 'ADMIN' }))).toBe(true);
    expect(guard.canActivate(ctx(routes.platformOnly, { role: 'PLATFORM' }))).toBe(true);
  });

  it('403 when the role lacks it', () => {
    expect(statusOf(() => guard.canActivate(ctx(routes.create, { role: 'ADMIN' })))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    expect(statusOf(() => guard.canActivate(ctx(routes.read, { role: 'PLATFORM' }))).status).toBe(
      403,
    );
    expect(
      statusOf(() => guard.canActivate(ctx(routes.platformOnly, { role: 'OWNER' }))).status,
    ).toBe(403);
  });

  it('public routes pass, @AnyAuthenticated passes for every role', () => {
    expect(guard.canActivate(ctx(routes.open))).toBe(true);
    for (const role of ['OWNER', 'ADMIN', 'PLATFORM'] as const) {
      expect(guard.canActivate(ctx(routes.me, { role }))).toBe(true);
    }
  });

  it('fails closed on a route with no annotation', () => {
    expect(statusOf(() => guard.canActivate(ctx(routes.forgotten, { role: 'OWNER' }))).status).toBe(
      403,
    );
  });

  it('fails closed without an actor', () => {
    expect(statusOf(() => guard.canActivate(ctx(routes.read))).status).toBe(403);
  });
});

describe('TenantStatusGuard', () => {
  const guard = new TenantStatusGuard(reflector);
  const tenant = (status: 'ACTIVE' | 'SUSPENDED' | 'CANCELED') =>
    ({ id: 't', name: 'T', slug: 't', status }) as const;

  it('ACTIVE tenant passes', () => {
    expect(guard.canActivate(ctx(routes.read, { role: 'OWNER', tenant: tenant('ACTIVE') }))).toBe(
      true,
    );
  });

  it.each(['SUSPENDED', 'CANCELED'] as const)('%s tenant: 403 TENANT_INACTIVE', (status) => {
    expect(
      statusOf(() =>
        guard.canActivate(ctx(routes.read, { role: 'OWNER', tenant: tenant(status) })),
      ),
    ).toEqual({ status: 403, code: 'TENANT_INACTIVE' });
  });

  it('the /me route stays reachable', () => {
    expect(guard.canActivate(ctx(routes.me, { role: 'OWNER', tenant: tenant('SUSPENDED') }))).toBe(
      true,
    );
  });

  it('PLATFORM (no tenant) is never gated', () => {
    expect(guard.canActivate(ctx(routes.platformOnly, { role: 'PLATFORM', tenant: null }))).toBe(
      true,
    );
  });
});

describe('route annotations', () => {
  it('only MeController is exempt from the tenant status gate', () => {
    const exempt = (target: object, handler: string) =>
      Reflect.getMetadata(
        'sentinela:allow-inactive-tenant',
        Object.getOwnPropertyDescriptor(target, handler)?.value,
      ) === true;
    expect(exempt(MeController.prototype, 'get')).toBe(true);
    expect(exempt(SitesController.prototype, 'list')).toBe(false);
  });

  it('every handler of every controller is public, any-authenticated or permission-annotated', async () => {
    const controllers = [
      (await import('../src/sites/sites.controller.js')).SitesController,
      (await import('../src/users/users.controller.js')).UsersController,
      (await import('../src/invitations/invitations.controller.js')).InvitationsController,
      (await import('../src/employees/employees.controller.js')).EmployeesController,
      (await import('../src/platform/platform.controller.js')).PlatformController,
      (await import('../src/me/me.controller.js')).MeController,
      (await import('../src/devices/devices.controller.js')).DevicesController,
      (await import('../src/devices/devices.controller.js')).PlatformDevicesController,
      (await import('../src/alarms/alarms.controller.js')).AlarmsController,
    ];
    for (const controller of controllers) {
      const handlers = Object.getOwnPropertyNames(controller.prototype).filter(
        (n) => n !== 'constructor',
      );
      for (const name of handlers) {
        const fn = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value as object;
        const annotated =
          Reflect.getMetadata('sentinela:public', fn) === true ||
          Reflect.getMetadata('sentinela:any-authenticated', fn) === true ||
          typeof Reflect.getMetadata('sentinela:permission', fn) === 'string';
        expect(annotated, `${controller.name}.${name}`).toBe(true);
      }
    }
  });
});

describe('SessionGuard', () => {
  const noSystem = {} as never;
  it('lets @Public routes through without touching the session', async () => {
    const guard = new SessionGuard(reflector, {} as never, noSystem);
    await expect(guard.canActivate(ctx(routes.open))).resolves.toBe(true);
  });

  function guardWith(session: unknown, user: unknown) {
    const auth = { api: { getSession: () => Promise.resolve(session) } };
    const system = { client: { user: { findUnique: () => Promise.resolve(user) } } };
    return new SessionGuard(reflector, auth as never, system as never);
  }
  const request = { headers: {} } as { headers: object; actor?: Actor };
  const context = (): ExecutionContext =>
    ({
      getHandler: () => routes.read,
      getClass: () => Routes,
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;
  const row = {
    id: 'u1',
    name: 'N',
    email: 'n@x.test',
    role: 'ADMIN' as const,
    tenantId: 't1',
    active: true,
    tenant: { id: 't1', name: 'T', slug: 't', status: 'ACTIVE' as const },
    assignments: [{ siteId: 's1' }, { siteId: 's2' }],
  };

  it('401 without a session', async () => {
    await expect(guardWith(null, row).canActivate(context())).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
  });

  it('401 when the user is missing or inactive', async () => {
    await expect(
      guardWith({ user: { id: 'u1' } }, null).canActivate(context()),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    await expect(
      guardWith({ user: { id: 'u1' } }, { ...row, active: false }).canActivate(context()),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('sets req.actor from the database row, not from the session payload', async () => {
    await guardWith({ user: { id: 'u1', role: 'OWNER', tenantId: 'forged' } }, row).canActivate(
      context(),
    );
    expect(request.actor).toEqual({
      userId: 'u1',
      role: 'ADMIN',
      tenantId: 't1',
      siteIds: ['s1', 's2'],
      name: 'N',
      email: 'n@x.test',
      tenant: row.tenant,
    });
  });

  it('buildActor maps assignments to site ids', () => {
    expect(buildActor(row).siteIds).toEqual(['s1', 's2']);
  });
});
