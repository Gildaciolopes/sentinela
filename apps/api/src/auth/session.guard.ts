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
    const actor = await resolveActor(this.auth, this.system, fromNodeHeaders(req.headers));
    if (!actor) throw unauthenticated();
    req.actor = actor;
    return true;
  }
}

/**
 * The actor of a session cookie, loaded fresh (user, tenant status, site assignments), or null
 * when there is no session or the user is inactive. Shared by the guard and by long-lived
 * connections (the alarm stream) that must re-check who they serve.
 */
export async function resolveActor(
  auth: Auth,
  system: SystemPrismaService,
  headers: Headers,
): Promise<Actor | null> {
  const session = await auth.api.getSession({ headers });
  if (!session) return null;

  // SYSTEM CLIENT: the actor's tenant is unknown until this user row is read (and PLATFORM has none).
  const user = await system.client.user.findUnique({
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
  if (!user?.active) return null;
  return buildActor(user);
}

/** Re-resolves an actor from the headers of an earlier request (long-lived connections). */
@Injectable()
export class ActorResolver {
  constructor(
    @Inject(AUTH) private readonly auth: Auth,
    @Inject(SystemPrismaService) private readonly system: SystemPrismaService,
  ) {}

  resolve(headers: Headers): Promise<Actor | null> {
    return resolveActor(this.auth, this.system, headers);
  }
}
