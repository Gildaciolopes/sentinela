import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { forbidden, notFound } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';

/** A tenant id no row has: a filter that matches nothing but still satisfies the safety net. */
export const NO_TENANT = '__none__';

export interface SiteScope {
  tenantId: string;
  id?: { in: string[] };
}
export interface EmployeeScope {
  tenantId: string;
  sites?: { some: { siteId: { in: string[] } } };
}
/** Rows that belong to a site (devices, alarms): the tenant, narrowed to an ADMIN's sites. */
export interface SiteDataScope {
  tenantId: string;
  siteId?: { in: string[] };
}
export interface UserScope {
  tenantId: string;
}

/**
 * Per-role data scope. `scope*` return Prisma `where` fragments that every query must spread;
 * `assert*` resolve a concrete id: another tenant's (or a missing) id is 404, a site of the same
 * tenant outside an ADMIN's assignments is 403. Permissions (what a role may do) are checked
 * earlier by PermissionGuard; this service decides which rows.
 */
@Injectable()
export class PolicyService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  scopeSites(actor: Actor): SiteScope {
    if (!actor.tenantId || actor.role === 'PLATFORM') return { tenantId: NO_TENANT };
    if (actor.role === 'OWNER') return { tenantId: actor.tenantId };
    return { tenantId: actor.tenantId, id: { in: [...actor.siteIds] } };
  }

  scopeEmployees(actor: Actor): EmployeeScope {
    if (!actor.tenantId || actor.role === 'PLATFORM') return { tenantId: NO_TENANT };
    if (actor.role === 'OWNER') return { tenantId: actor.tenantId };
    return { tenantId: actor.tenantId, sites: { some: { siteId: { in: [...actor.siteIds] } } } };
  }

  /** Devices, readings and alarms follow their site: same scope as the site list. */
  scopeSiteData(actor: Actor): SiteDataScope {
    if (!actor.tenantId || actor.role === 'PLATFORM') return { tenantId: NO_TENANT };
    if (actor.role === 'OWNER') return { tenantId: actor.tenantId };
    return { tenantId: actor.tenantId, siteId: { in: [...actor.siteIds] } };
  }

  /** Users are managed by the OWNER only; everyone else matches nothing. */
  scopeUsers(actor: Actor): UserScope {
    if (!actor.tenantId || actor.role !== 'OWNER') return { tenantId: NO_TENANT };
    return { tenantId: actor.tenantId };
  }

  /** True when the actor may act on this site (same tenant is assumed already established). */
  canReachSite(actor: Actor, siteId: string): boolean {
    if (actor.role === 'OWNER') return true;
    return actor.role === 'ADMIN' && actor.siteIds.includes(siteId);
  }

  /** The site, or 404 (unknown or other tenant) / 403 (same tenant, not assigned). */
  async assertSiteAccess(actor: Actor, siteId: string) {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const site = await this.prisma.client.site.findFirst({
      where: { id: siteId, tenantId: actor.tenantId },
    });
    if (!site) throw notFound();
    if (!this.canReachSite(actor, site.id)) throw forbidden('This site is outside your scope');
    return site;
  }

  /**
   * For ids that arrive in a body. Any id missing from the actor's tenant is 404 (existence of
   * other tenants' sites is never revealed); same-tenant ids outside the scope are 403.
   * Returns the de-duplicated ids.
   */
  async assertSitesInScope(actor: Actor, siteIds: readonly string[]): Promise<string[]> {
    const unique = [...new Set(siteIds)];
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    if (unique.length === 0) return [];
    const found = await this.prisma.client.site.findMany({
      where: { tenantId: actor.tenantId, id: { in: unique } },
      select: { id: true },
    });
    if (found.length !== unique.length) throw notFound('Site not found');
    if (!unique.every((id) => this.canReachSite(actor, id))) {
      throw forbidden('A site is outside your scope');
    }
    return unique;
  }

  /**
   * A device of the actor's tenant, or 404 (unknown or other tenant) / 403 (its site is outside
   * an ADMIN's assignments): device access always goes through the device's site.
   */
  async assertDeviceAccess(actor: Actor, deviceId: string) {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const device = await this.prisma.client.device.findFirst({
      where: { id: deviceId, tenantId: actor.tenantId },
    });
    if (!device) throw notFound();
    if (!this.canReachSite(actor, device.siteId))
      throw forbidden('This device is outside your scope');
    return device;
  }
}
