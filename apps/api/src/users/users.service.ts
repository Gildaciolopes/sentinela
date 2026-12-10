import { Inject, Injectable } from '@nestjs/common';
import type { UpdateUser, UserSummary } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound, validation } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: UserSummary['role'];
  active: boolean;
  assignments: { siteId: string }[];
}

const toSummary = (u: UserRow): UserSummary => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  active: u.active,
  siteIds: u.assignments.map((a) => a.siteId),
});

@Injectable()
export class UsersService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
  ) {}

  async list(actor: Actor): Promise<UserSummary[]> {
    const users = await this.prisma.client.user.findMany({
      where: this.policy.scopeUsers(actor),
      orderBy: { name: 'asc' },
      include: { assignments: { select: { siteId: true } } },
    });
    return users.map(toSummary);
  }

  async update(actor: Actor, id: string, input: UpdateUser): Promise<UserSummary> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    const target = await this.prisma.client.user.findFirst({ where: { id, tenantId } });
    if (!target) throw notFound();
    if (input.active === false && target.id === actor.userId) {
      throw validation('You cannot deactivate your own account');
    }
    if (input.siteIds && target.role !== 'ADMIN') {
      throw validation('Only ADMIN users have assigned sites');
    }
    const siteIds = input.siteIds
      ? await this.policy.assertSitesInScope(actor, input.siteIds)
      : null;
    if (siteIds && siteIds.length === 0) throw validation('An ADMIN needs at least one site');

    return this.prisma.client.$transaction(async (tx) => {
      if (input.active !== undefined) {
        await tx.user.update({ where: { id, tenantId }, data: { active: input.active } });
        // Deactivation revokes every session at once (Session is not a tenant-owned model).
        if (!input.active) await tx.session.deleteMany({ where: { userId: id } });
      }
      if (siteIds) {
        await tx.siteAssignment.deleteMany({ where: { userId: id, tenantId } });
        await tx.siteAssignment.createMany({
          data: siteIds.map((siteId) => ({ userId: id, siteId, tenantId })),
        });
      }
      await writeAudit(
        tx,
        auditAs(actor, {
          action: input.active === false ? 'user.deactivate' : 'user.update',
          entityType: 'User',
          entityId: id,
          data: {
            ...(input.active !== undefined ? { active: input.active } : {}),
            ...(siteIds ? { siteIds } : {}),
          },
        }),
      );
      const fresh = await tx.user.findFirst({
        where: { id, tenantId },
        include: { assignments: { select: { siteId: true } } },
      });
      if (!fresh) throw notFound();
      return toSummary(fresh);
    });
  }
}
