import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CreateTenant, TenantStatus, TenantSummary } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, notFound } from '../common/api-error.js';
import { CONFIG, type Config } from '../config.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { EmailRegistry } from '../invitations/email-registry.js';
import {
  generateToken,
  invitationExpiry,
  invitationLink,
} from '../invitations/invitation-token.js';
import { MailerService } from '../notifications/mailer.service.js';

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  createdAt: Date;
  _count: { sites: number; users: number };
}

const toSummary = (t: TenantRow): TenantSummary => ({
  id: t.id,
  name: t.name,
  slug: t.slug,
  status: t.status,
  createdAt: t.createdAt.toISOString(),
  siteCount: t._count.sites,
  userCount: t._count.users,
});

/**
 * PLATFORM operations across tenants (support, tenant lifecycle). Uses the system client because
 * the whole point is to cross tenants; it touches tenant metadata only, never site or employee
 * data, and every call is audited.
 */
@Injectable()
export class PlatformService {
  private readonly logger = new Logger(PlatformService.name);

  constructor(
    // SYSTEM CLIENT: PLATFORM routes operate on all tenants by design.
    @Inject(SystemPrismaService) private readonly system: SystemPrismaService,
    @Inject(EmailRegistry) private readonly emails: EmailRegistry,
    @Inject(MailerService) private readonly mailer: MailerService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async list(actor: Actor): Promise<TenantSummary[]> {
    const db = this.system.client;
    const tenants = await db.tenant.findMany({
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { sites: true, users: true } } },
    });
    await writeAudit(
      db,
      auditAs(actor, {
        action: 'tenant.list',
        entityType: 'Tenant',
        entityId: '*',
        data: { count: tenants.length },
      }),
    );
    return tenants.map(toSummary);
  }

  async create(actor: Actor, input: CreateTenant): Promise<TenantSummary> {
    const db = this.system.client;
    if (await db.tenant.findUnique({ where: { slug: input.slug }, select: { id: true } })) {
      throw conflict('That slug is already taken');
    }
    if (await this.emails.isTaken(input.ownerEmail)) {
      throw conflict('That e-mail already has an account or a pending invitation');
    }
    const { token, tokenHash } = generateToken();
    const expiresAt = invitationExpiry();
    const tenant = await db.$transaction(async (tx) => {
      const created = await tx.tenant.create({
        data: { name: input.name, slug: input.slug },
        include: { _count: { select: { sites: true, users: true } } },
      });
      const invitation = await tx.invitation.create({
        data: {
          tenantId: created.id,
          email: input.ownerEmail,
          role: 'OWNER',
          siteIds: [],
          tokenHash,
          invitedById: actor.userId,
          expiresAt,
        },
      });
      await writeAudit(tx, {
        ...auditAs(actor, {
          action: 'tenant.create',
          entityType: 'Tenant',
          entityId: created.id,
          data: { slug: created.slug, ownerEmail: input.ownerEmail, invitationId: invitation.id },
        }),
        tenantId: created.id,
      });
      return { created, invitationId: invitation.id };
    });

    try {
      await this.mailer.sendInvitation({
        to: input.ownerEmail,
        tenantName: input.name,
        role: 'OWNER',
        link: invitationLink(this.config.webUrl, token),
        expiresAt,
      });
    } catch (error) {
      await db.invitation.update({
        where: { id: tenant.invitationId },
        data: { revokedAt: new Date() },
      });
      this.logger.error(
        `owner invitation e-mail failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      throw new Error('Tenant created but the invitation e-mail could not be sent', {
        cause: error,
      });
    }
    return toSummary(tenant.created);
  }

  async setStatus(actor: Actor, id: string, status: TenantStatus): Promise<TenantSummary> {
    const db = this.system.client;
    return db.$transaction(async (tx) => {
      const before = await tx.tenant.findUnique({ where: { id }, select: { status: true } });
      if (!before) throw notFound();
      const updated = await tx.tenant.update({
        where: { id },
        data: { status },
        include: { _count: { select: { sites: true, users: true } } },
      });
      await writeAudit(tx, {
        ...auditAs(actor, {
          action: 'tenant.status',
          entityType: 'Tenant',
          entityId: id,
          data: { from: before.status, to: status },
        }),
        tenantId: id,
      });
      return toSummary(updated);
    });
  }
}
