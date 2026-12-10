import { Inject, Injectable } from '@nestjs/common';
import type { CreateSite, Site, SiteDetail, UpdateSite } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';

interface SiteRow {
  id: string;
  name: string;
  timezone: string;
  createdAt: Date;
}

export const toSite = (s: SiteRow): Site => ({
  id: s.id,
  name: s.name,
  timezone: s.timezone,
  createdAt: s.createdAt.toISOString(),
});

function tenantOf(actor: Actor): string {
  if (!actor.tenantId) throw notFound();
  return actor.tenantId;
}

@Injectable()
export class SitesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
  ) {}

  async list(actor: Actor): Promise<Site[]> {
    const sites = await this.prisma.client.site.findMany({
      where: this.policy.scopeSites(actor),
      orderBy: { name: 'asc' },
    });
    return sites.map(toSite);
  }

  async create(actor: Actor, input: CreateSite): Promise<Site> {
    const tenantId = tenantOf(actor);
    return this.prisma.client.$transaction(async (tx) => {
      const site = await tx.site.create({
        data: {
          tenantId,
          name: input.name,
          ...(input.timezone ? { timezone: input.timezone } : {}),
        },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'site.create',
          entityType: 'Site',
          entityId: site.id,
          data: { name: site.name },
        }),
      );
      return toSite(site);
    });
  }

  async get(actor: Actor, id: string): Promise<SiteDetail> {
    const site = await this.policy.assertSiteAccess(actor, id);
    const tenantId = tenantOf(actor);
    const links = await this.prisma.client.employeeSite.findMany({
      where: { tenantId, siteId: site.id },
      select: { employee: { select: { id: true, name: true, email: true } } },
    });
    const admins =
      actor.role === 'OWNER'
        ? await this.prisma.client.siteAssignment.findMany({
            where: { tenantId, siteId: site.id },
            select: { user: { select: { id: true, name: true, email: true, active: true } } },
          })
        : [];
    return {
      ...toSite(site),
      employees: links.map((l) => l.employee).sort((a, b) => a.name.localeCompare(b.name)),
      admins: admins
        .map((a) => ({ id: a.user.id, name: a.user.name, email: a.user.email }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async update(actor: Actor, id: string, input: UpdateSite): Promise<Site> {
    const site = await this.policy.assertSiteAccess(actor, id);
    const tenantId = tenantOf(actor);
    return this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.site.update({
        where: { id: site.id, tenantId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'site.update',
          entityType: 'Site',
          entityId: site.id,
          data: { fields: Object.keys(input) },
        }),
      );
      return toSite(updated);
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const site = await this.policy.assertSiteAccess(actor, id);
    const tenantId = tenantOf(actor);
    await this.prisma.client.$transaction(async (tx) => {
      await tx.site.delete({ where: { id: site.id, tenantId } });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'site.delete',
          entityType: 'Site',
          entityId: site.id,
          data: { name: site.name },
        }),
      );
    });
  }
}
