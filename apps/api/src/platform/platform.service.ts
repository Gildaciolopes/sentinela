import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AiUsageReport, CreateTenant, TenantStatus, TenantSummary } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { Prisma } from '../generated/prisma/client.js';
import { conflict, mailNotSent, notFound, validation } from '../common/api-error.js';
import { CONFIG, type Config } from '../config.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { EmailRegistry } from '../invitations/email-registry.js';
import { CANNOT_INVITE } from '../invitations/invitations.service.js';
import {
  generateToken,
  invitationExpiry,
  invitationLink,
} from '../invitations/invitation-token.js';
import { MailerService } from '../notifications/mailer.service.js';

/** Cross-tenant by design (PLATFORM): one row per tenant and task. */
export function aiUsageSql(from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT u."tenantId" AS "tenantId",
           t."name" AS "tenantName",
           u."task" AS "task",
           count(*)::int AS "calls",
           sum(u."inputTokens")::float8 AS "inputTokens",
           sum(u."outputTokens")::float8 AS "outputTokens",
           sum(u."cacheReadTokens")::float8 AS "cacheReadTokens",
           sum(u."cacheWriteTokens")::float8 AS "cacheWriteTokens",
           sum(u."costUsd")::float8 AS "estimatedCostUsd",
           (count(*) FILTER (WHERE u."escalated"))::int AS "escalatedCalls",
           (count(*) FILTER (WHERE u."batch"))::int AS "batchCalls"
    FROM "AiUsage" u
    JOIN "Tenant" t ON t."id" = u."tenantId"
    WHERE u."createdAt" >= ${from.toISOString()}::timestamp
      AND u."createdAt" < ${to.toISOString()}::timestamp
    GROUP BY u."tenantId", t."name", u."task"
    ORDER BY t."name", u."task"`;
}

/** Cross-tenant by design (PLATFORM): totals per model, no tenant in the result. */
export function aiUsageByModelSql(from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT u."model" AS "model",
           count(*)::int AS "calls",
           sum(u."inputTokens")::float8 AS "inputTokens",
           sum(u."outputTokens")::float8 AS "outputTokens",
           sum(u."cacheReadTokens")::float8 AS "cacheReadTokens",
           sum(u."cacheWriteTokens")::float8 AS "cacheWriteTokens",
           sum(u."costUsd")::float8 AS "estimatedCostUsd",
           (count(*) FILTER (WHERE u."escalated"))::int AS "escalatedCalls",
           (count(*) FILTER (WHERE u."batch"))::int AS "batchCalls"
    FROM "AiUsage" u
    WHERE u."createdAt" >= ${from.toISOString()}::timestamp
      AND u."createdAt" < ${to.toISOString()}::timestamp
    GROUP BY u."model"
    ORDER BY u."model"`;
}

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

  /**
   * AI usage per tenant and task for one calendar month (UTC), plus totals per model and the
   * escalation count: calls, tokens and the estimated cost from the price table. Aggregates only; no content of any diagnosis or question.
   */
  async aiUsage(actor: Actor, month: string): Promise<AiUsageReport> {
    const db = this.system.client;
    const [y, m] = month.split('-').map(Number) as [number, number];
    const from = new Date(Date.UTC(y, m - 1, 1));
    const to = new Date(Date.UTC(y, m, 1));
    const rows = await db.$queryRaw<
      {
        tenantId: string;
        tenantName: string;
        task: AiUsageReport['rows'][number]['task'];
        calls: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        estimatedCostUsd: number;
        escalatedCalls: number;
        batchCalls: number;
      }[]
    >(aiUsageSql(from, to));
    const byModel = await db.$queryRaw<AiUsageReport['byModel']>(aiUsageByModelSql(from, to));
    await writeAudit(
      db,
      auditAs(actor, {
        action: 'ai.usage.read',
        entityType: 'Tenant',
        entityId: '*',
        data: { month },
      }),
    );
    return {
      rows: rows.map((r) => ({ ...r, month })),
      byModel,
      escalations: byModel.reduce((n, m) => n + m.escalatedCalls, 0),
      batchCalls: byModel.reduce((n, m) => n + m.batchCalls, 0),
    };
  }

  async create(actor: Actor, input: CreateTenant): Promise<TenantSummary> {
    const db = this.system.client;
    if (await db.tenant.findUnique({ where: { slug: input.slug }, select: { id: true } })) {
      throw conflict('That slug is already taken');
    }
    if (await this.emails.isTaken(input.ownerEmail)) throw conflict(CANNOT_INVITE);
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

    await this.deliver(input.name, input.ownerEmail, token, expiresAt);
    return toSummary(tenant.created);
  }

  /**
   * Creates or re-sends the owner invitation of a tenant that has no OWNER user yet (the first
   * e-mail failed, or the link expired). Older unaccepted owner invitations are revoked first.
   * 409 when the tenant already has an owner.
   */
  async ownerInvitation(
    actor: Actor,
    tenantId: string,
    ownerEmail?: string,
  ): Promise<{ invitationId: string }> {
    const db = this.system.client;
    const { token, tokenHash } = generateToken();
    const expiresAt = invitationExpiry();
    const result = await db.$transaction(async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true, name: true },
      });
      if (!tenant) throw notFound();
      if (await tx.user.findFirst({ where: { tenantId, role: 'OWNER' }, select: { id: true } })) {
        throw conflict('This tenant already has an owner');
      }
      const previous = await tx.invitation.findFirst({
        where: { tenantId, role: 'OWNER', acceptedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { email: true },
      });
      const email = ownerEmail ?? previous?.email;
      if (!email) throw validation('ownerEmail: required, the tenant has no owner invitation yet');
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw conflict(CANNOT_INVITE);
      }
      await tx.invitation.updateMany({
        where: { tenantId, role: 'OWNER', acceptedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      const invitation = await tx.invitation.create({
        data: {
          tenantId,
          email,
          role: 'OWNER',
          siteIds: [],
          tokenHash,
          invitedById: actor.userId,
          expiresAt,
        },
      });
      await writeAudit(tx, {
        ...auditAs(actor, {
          action: 'tenant.owner-invitation',
          entityType: 'Tenant',
          entityId: tenantId,
          data: { ownerEmail: email, invitationId: invitation.id },
        }),
        tenantId,
      });
      return { invitationId: invitation.id, tenantName: tenant.name, email };
    });
    await this.deliver(result.tenantName, result.email, token, expiresAt);
    return { invitationId: result.invitationId };
  }

  /** The invitation stays pending when the e-mail fails, so the PLATFORM user can retry. */
  private async deliver(
    tenantName: string,
    to: string,
    token: string,
    expiresAt: Date,
  ): Promise<void> {
    try {
      await this.mailer.sendInvitation({
        to,
        tenantName,
        role: 'OWNER',
        link: invitationLink(this.config.webUrl, token),
        expiresAt,
      });
    } catch (error) {
      this.logger.error(
        `owner invitation e-mail failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      throw mailNotSent();
    }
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
