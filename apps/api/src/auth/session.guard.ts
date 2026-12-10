import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { fromNodeHeaders } from 'better-auth/node';
import { unauthenticated } from '../common/api-error.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { type Actor, type ActorRequest, IS_PUBLIC } from './actor.js';
import { AUTH, type Auth } from './auth.js';

export interface ActorRow {
  id: string;
  name: string;
  email: string;
  role: Actor['role'];
  tenantId: string | null;
  active: boolean;
  tenant: {
    id: string;
    name: string;
    slug: string;
    status: NonNullable<Actor['tenant']>['status'];
  } | null;
  assignments: { siteId: string }[];
}

export function buildActor(row: ActorRow): Actor {
  return {
    userId: row.id,
    role: row.role,
    tenantId: row.tenantId,
    siteIds: row.assignments.map((a) => a.siteId),
    name: row.name,
    email: row.email,
    tenant: row.tenant,
  };
}

/**
 * Global guard: resolves the Better Auth session cookie, loads the user (+ tenant status + site
 * assignments) fresh from the database on every request, and sets `req.actor`. Inactive users are
 * rejected here even if a session row survived. Routes marked `@Public()` skip it.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AUTH) private readonly auth: Auth,
    @Inject(SystemPrismaService) private readonly system: SystemPrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (
      this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }
    const req = context.switchToHttp().getRequest<ActorRequest>();
    const session = await this.auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) throw unauthenticated();

    // SYSTEM CLIENT: the actor's tenant is unknown until this user row is read (and PLATFORM has none).
    const user = await this.system.client.user.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        tenantId: true,
        active: true,
        tenant: { select: { id: true, name: true, slug: true, status: true } },
        assignments: { select: { siteId: true } },
      },
    });
    if (!user?.active) throw unauthenticated();
    req.actor = buildActor(user);
    return true;
  }
}
