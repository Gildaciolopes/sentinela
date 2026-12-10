import { Inject, Injectable } from '@nestjs/common';
import type { CreateEmployee, Employee, UpdateEmployee } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, forbidden, notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';

interface EmployeeRow {
  id: string;
  name: string;
  email: string;
  sites: { siteId: string }[];
}

/** An ADMIN only ever sees the links to the sites they are assigned to. */
export function visibleSiteIds(
  actor: Pick<Actor, 'role' | 'siteIds'>,
  links: { siteId: string }[],
): string[] {
  const ids = links.map((l) => l.siteId);
  return actor.role === 'OWNER' ? ids : ids.filter((id) => actor.siteIds.includes(id));
}

/**
 * Splits an employee's links for a PATCH. An ADMIN replaces only the links inside their scope;
 * links to other sites are kept. An OWNER replaces everything.
 */
export function mergeSiteLinks(
  actor: Pick<Actor, 'role' | 'siteIds'>,
  existing: string[],
  requested: string[],
): { toAdd: string[]; toRemove: string[] } {
  const inScope = (id: string) => actor.role === 'OWNER' || actor.siteIds.includes(id);
  const want = new Set(requested);
  return {
    toAdd: [...want].filter((id) => !existing.includes(id)),
    toRemove: existing.filter((id) => inScope(id) && !want.has(id)),
  };
}

/** OWNER always; an ADMIN only when every link of the employee is inside their sites. */
export function canEditIdentity(
  actor: Pick<Actor, 'role' | 'siteIds'>,
  links: { siteId: string }[],
): boolean {
  return actor.role === 'OWNER' || links.every((l) => actor.siteIds.includes(l.siteId));
}

@Injectable()
export class EmployeesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
  ) {}

  private toEmployee(actor: Actor, e: EmployeeRow): Employee {
    return { id: e.id, name: e.name, email: e.email, siteIds: visibleSiteIds(actor, e.sites) };
  }

  async list(actor: Actor): Promise<Employee[]> {
    const rows = await this.prisma.client.employee.findMany({
      where: this.policy.scopeEmployees(actor),
      orderBy: { name: 'asc' },
      include: { sites: { select: { siteId: true } } },
    });
    return rows.map((e) => this.toEmployee(actor, e));
  }

  async create(actor: Actor, input: CreateEmployee): Promise<Employee> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    const siteIds = await this.policy.assertSitesInScope(actor, input.siteIds);
    await this.assertEmailFree(tenantId, input.email);
    return this.prisma.client.$transaction(async (tx) => {
      const created = await tx.employee.create({
        data: { tenantId, name: input.name, email: input.email },
      });
      await tx.employeeSite.createMany({
        data: siteIds.map((siteId) => ({ tenantId, employeeId: created.id, siteId })),
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'employee.create',
          entityType: 'Employee',
          entityId: created.id,
          data: { email: created.email, siteIds },
        }),
      );
      return { id: created.id, name: created.name, email: created.email, siteIds };
    });
  }

  async update(actor: Actor, id: string, input: UpdateEmployee): Promise<Employee> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    const existing = await this.loadManageable(actor, id);
    if (
      (input.name !== undefined || input.email !== undefined) &&
      !canEditIdentity(actor, existing.sites)
    ) {
      // Name and e-mail are shared by every site the employee is linked to.
      throw forbidden('This employee is also linked to sites outside your scope');
    }
    if (input.email && input.email !== existing.email) {
      await this.assertEmailFree(tenantId, input.email, id);
    }
    const requested = input.siteIds
      ? await this.policy.assertSitesInScope(actor, input.siteIds)
      : null;
    const links = requested
      ? mergeSiteLinks(
          actor,
          existing.sites.map((s) => s.siteId),
          requested,
        )
      : null;
    if (links && existing.sites.length - links.toRemove.length + links.toAdd.length === 0) {
      // An employee must keep at least one site; delete the employee instead.
      throw conflict('An employee needs at least one site');
    }

    return this.prisma.client.$transaction(async (tx) => {
      if (input.name !== undefined || input.email !== undefined) {
        await tx.employee.update({
          where: { id, tenantId },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.email !== undefined ? { email: input.email } : {}),
          },
        });
      }
      if (links) {
        const { toAdd, toRemove } = links;
        if (toRemove.length > 0) {
          await tx.employeeSite.deleteMany({
            where: { tenantId, employeeId: id, siteId: { in: toRemove } },
          });
        }
        if (toAdd.length > 0) {
          await tx.employeeSite.createMany({
            data: toAdd.map((siteId) => ({ tenantId, employeeId: id, siteId })),
          });
        }
      }
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'employee.update',
          entityType: 'Employee',
          entityId: id,
          data: { fields: Object.keys(input) },
        }),
      );
      const fresh = await tx.employee.findFirst({
        where: { id, tenantId },
        include: { sites: { select: { siteId: true } } },
      });
      if (!fresh) throw notFound();
      return this.toEmployee(actor, fresh);
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    const existing = await this.loadManageable(actor, id);
    if (!canEditIdentity(actor, existing.sites)) {
      throw forbidden('This employee is also linked to sites outside your scope');
    }
    await this.prisma.client.$transaction(async (tx) => {
      // Alarms keep the name of whoever acknowledged them; only the link to the row goes.
      await tx.alarm.updateMany({
        where: { tenantId, ackedByEmployeeId: id },
        data: { ackedByEmployeeId: null },
      });
      await tx.employee.delete({ where: { id, tenantId } });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'employee.delete',
          entityType: 'Employee',
          entityId: id,
          data: { email: existing.email },
        }),
      );
    });
  }

  /** 404 for another tenant or unknown id; 403 for an ADMIN when no link of the employee is in scope. */
  private async loadManageable(actor: Actor, id: string) {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    const employee = await this.prisma.client.employee.findFirst({
      where: { id, tenantId },
      include: { sites: { select: { siteId: true } } },
    });
    if (!employee) throw notFound();
    if (actor.role !== 'OWNER' && !employee.sites.some((s) => actor.siteIds.includes(s.siteId))) {
      throw forbidden('This employee is outside your scope');
    }
    return employee;
  }

  private async assertEmailFree(tenantId: string, email: string, exceptId?: string): Promise<void> {
    const same = await this.prisma.client.employee.findFirst({ where: { tenantId, email } });
    if (same && same.id !== exceptId) throw conflict('An employee with that e-mail already exists');
  }
}
