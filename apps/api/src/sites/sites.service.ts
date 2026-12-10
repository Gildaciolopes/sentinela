import { Inject, Injectable } from '@nestjs/common';
import type { CreateSite, DeviceSummary, Site, SiteDetail, UpdateSite } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { DevicesService } from '../devices/devices.service.js';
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

/** True when any id in `ids` appears exactly once in `links` (its only link is the one at stake). */
export function onlyLink(ids: string[], links: string[]): boolean {
  const counts = new Map<string, number>();
  for (const l of links) counts.set(l, (counts.get(l) ?? 0) + 1);
  return ids.some((id) => (counts.get(id) ?? 0) <= 1);
}

@Injectable()
export class SitesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(DevicesService) private readonly devices: DevicesService,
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

  async get(actor: Actor, id: string): Promise<SiteDetail & { devices: DeviceSummary[] }> {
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
    const devices = await this.devices.listForSite(tenantId, site.id);
    return {
      ...toSite(site),
      devices,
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
      // Deleting must not leave an employee or an ADMIN with no site at all: reassign them first.
      const employeeIds = (
        await tx.employeeSite.findMany({
          where: { tenantId, siteId: site.id },
          select: { employeeId: true },
        })
      ).map((l) => l.employeeId);
      const adminIds = (
        await tx.siteAssignment.findMany({
          where: { tenantId, siteId: site.id },
          select: { userId: true },
        })
      ).map((a) => a.userId);
      const employeeLinks = await tx.employeeSite.findMany({
        where: { tenantId, employeeId: { in: employeeIds } },
        select: { employeeId: true },
      });
      const adminLinks = await tx.siteAssignment.findMany({
        where: { tenantId, userId: { in: adminIds } },
        select: { userId: true },
      });
      if (
        onlyLink(
          employeeIds,
          employeeLinks.map((l) => l.employeeId),
        ) ||
        onlyLink(
          adminIds,
          adminLinks.map((l) => l.userId),
        )
      ) {
        throw conflict(
          'This site is the only one of some employees or admins: reassign them to another site first',
        );
      }
      // Devices and their history belong to the site; they are never deleted by accident.
      if ((await tx.device.count({ where: { tenantId, siteId: site.id } })) > 0) {
        throw conflict('This site has devices: remove or move them first');
      }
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
