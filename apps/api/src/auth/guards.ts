import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { can, type Permission } from '@sentinela/schemas';
import { ApiError, forbidden } from '../common/api-error.js';
import {
  ALLOW_INACTIVE_TENANT,
  ANY_AUTHENTICATED,
  IS_PUBLIC,
  REQUIRED_PERMISSION,
  type ActorRequest,
} from './actor.js';

/** Non-ACTIVE tenant: every route answers 403 TENANT_INACTIVE except those marked otherwise. */
@Injectable()
export class TenantStatusGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets)) return true;
    if (this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_INACTIVE_TENANT, targets)) {
      return true;
    }
    const actor = context.switchToHttp().getRequest<ActorRequest>().actor;
    if (actor?.tenant && actor.tenant.status !== 'ACTIVE') {
      throw new ApiError('TENANT_INACTIVE', 'This account is suspended or canceled');
    }
    return true;
  }
}

/**
 * Checks `@RequirePermission` against the shared matrix. Fail closed: a route that is neither
 * public, `@AnyAuthenticated()` nor annotated with a permission is denied.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets)) return true;
    const actor = context.switchToHttp().getRequest<ActorRequest>().actor;
    if (!actor) throw forbidden();
    const permission = this.reflector.getAllAndOverride<Permission | undefined>(
      REQUIRED_PERMISSION,
      targets,
    );
    if (permission) {
      if (!can(actor.role, permission)) throw forbidden();
      return true;
    }
    if (this.reflector.getAllAndOverride<boolean | undefined>(ANY_AUTHENTICATED, targets)) {
      return true;
    }
    throw forbidden();
  }
}
