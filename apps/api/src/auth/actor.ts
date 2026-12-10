import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Permission, Role, TenantStatus } from '@sentinela/schemas';
import type { Request } from 'express';

/** The authenticated caller, resolved from the Better Auth session on every request. */
export interface Actor {
  readonly userId: string;
  readonly role: Role;
  /** null only for PLATFORM. */
  readonly tenantId: string | null;
  /** Sites assigned to the user (relevant for ADMIN; OWNER reaches every site of the tenant). */
  readonly siteIds: readonly string[];
  readonly name: string;
  readonly email: string;
  readonly tenant: {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly status: TenantStatus;
  } | null;
}

export type ActorRequest = Request & { actor?: Actor };

export const IS_PUBLIC = 'sentinela:public';
export const REQUIRED_PERMISSION = 'sentinela:permission';
export const ANY_AUTHENTICATED = 'sentinela:any-authenticated';
export const ALLOW_INACTIVE_TENANT = 'sentinela:allow-inactive-tenant';
export const SKIP_ORIGIN_CHECK = 'sentinela:skip-origin-check';

/** No session needed (invitation lookup/accept, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** The caller must hold this permission (shared matrix in @sentinela/schemas). */
export const RequirePermission = (permission: Permission) =>
  SetMetadata(REQUIRED_PERMISSION, permission);
/**
 * A server-to-server POST that carries no browser `Origin` (a payment webhook). Only for a route
 * that is also `@Public()` and authenticates the caller itself (a shared secret).
 */
export const SkipOriginCheck = () => SetMetadata(SKIP_ORIGIN_CHECK, true);
/** Any signed-in user, no permission needed (`/api/me`). A route with none of the three is denied. */
export const AnyAuthenticated = () => SetMetadata(ANY_AUTHENTICATED, true);
/** Route stays reachable when the tenant is SUSPENDED or CANCELED (only `/api/me`). */
export const AllowInactiveTenant = () => SetMetadata(ALLOW_INACTIVE_TENANT, true);

export const CurrentActor = createParamDecorator((_data: unknown, ctx: ExecutionContext): Actor => {
  const actor = ctx.switchToHttp().getRequest<ActorRequest>().actor;
  if (!actor) throw new Error('CurrentActor used on a route without a session');
  return actor;
});
