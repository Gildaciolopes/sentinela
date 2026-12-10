import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CreateInvitation, Invitation } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, mailNotSent, notFound } from '../common/api-error.js';
import { CONFIG, type Config } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import { MailerService } from '../notifications/mailer.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { EmailRegistry } from './email-registry.js';
import { generateToken, invitationExpiry, invitationLink, isPending } from './invitation-token.js';

interface InvitationRow {
  id: string;
  email: string;
  role: 'OWNER' | 'ADMIN' | 'PLATFORM';
  siteIds: string[];
  expiresAt: Date;
}

/** Same text whether the address has an account or a pending invitation (no hint which). */
export const CANNOT_INVITE = 'This address cannot be invited';

export const toInvitation = (i: InvitationRow): Invitation => ({
  id: i.id,
  email: i.email,
  role: i.role === 'OWNER' ? 'OWNER' : 'ADMIN',
  siteIds: i.siteIds,
  expiresAt: i.expiresAt.toISOString(),
});

@Injectable()
export class InvitationsService {
  private readonly logger = new Logger(InvitationsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(EmailRegistry) private readonly emails: EmailRegistry,
    @Inject(MailerService) private readonly mailer: MailerService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async list(actor: Actor): Promise<Invitation[]> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    const rows = await this.prisma.client.invitation.findMany({
      where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toInvitation);
  }

  async create(actor: Actor, input: CreateInvitation): Promise<Invitation> {
    const tenantId = actor.tenantId;
    const tenant = actor.tenant;
    if (!tenantId || !tenant) throw notFound();
    // ADMIN invitations need sites inside the inviter's tenant; OWNER ignores the list.
    const siteIds =
      input.role === 'ADMIN' ? await this.policy.assertSitesInScope(actor, input.siteIds) : [];
    if (await this.emails.isTaken(input.email, tenantId)) throw conflict(CANNOT_INVITE);

    const { token, tokenHash } = generateToken();
    const expiresAt = invitationExpiry();
    const invitation = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.invitation.create({
        data: {
          tenantId,
          email: input.email,
          role: input.role,
          siteIds,
          tokenHash,
          invitedById: actor.userId,
          expiresAt,
        },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'invitation.create',
          entityType: 'Invitation',
          entityId: created.id,
          data: { email: input.email, role: input.role, siteIds },
        }),
      );
      return created;
    });

    await this.deliver(tenant.name, invitation.email, input.role, token, expiresAt);
    return toInvitation(invitation);
  }

  /**
   * New token and expiry for a pending invitation of the caller's tenant; the old link stops
   * working. Anything not pending (accepted, revoked, expired, other tenant) is a 404.
   */
  async resend(actor: Actor, id: string): Promise<Invitation> {
    const tenantId = actor.tenantId;
    const tenant = actor.tenant;
    if (!tenantId || !tenant) throw notFound();
    const { token, tokenHash } = generateToken();
    const expiresAt = invitationExpiry();
    const updated = await this.prisma.client.$transaction(async (tx) => {
      const found = await tx.invitation.findFirst({ where: { id, tenantId } });
      if (!found || !isPending(found)) throw notFound();
      if (await this.emails.isTaken(found.email)) throw conflict(CANNOT_INVITE);
      const row = await tx.invitation.update({
        where: { id, tenantId },
        data: { tokenHash, expiresAt },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'invitation.resend',
          entityType: 'Invitation',
          entityId: id,
          data: { email: found.email },
        }),
      );
      return row;
    });
    await this.deliver(
      tenant.name,
      updated.email,
      updated.role === 'OWNER' ? 'OWNER' : 'ADMIN',
      token,
      expiresAt,
    );
    return toInvitation(updated);
  }

  /** Sends the e-mail. On failure the invitation stays pending so it can be re-sent. */
  private async deliver(
    tenantName: string,
    to: string,
    role: 'OWNER' | 'ADMIN',
    token: string,
    expiresAt: Date,
  ): Promise<void> {
    try {
      await this.mailer.sendInvitation({
        to,
        tenantName,
        role,
        link: invitationLink(this.config.webUrl, token),
        expiresAt,
      });
    } catch (error) {
      this.logger.error(
        `invitation e-mail failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      throw mailNotSent();
    }
  }

  async revoke(actor: Actor, id: string): Promise<void> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    await this.prisma.client.$transaction(async (tx) => {
      const found = await tx.invitation.findFirst({
        where: { id, tenantId, acceptedAt: null, revokedAt: null },
      });
      if (!found) throw notFound();
      await tx.invitation.update({ where: { id, tenantId }, data: { revokedAt: new Date() } });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'invitation.revoke',
          entityType: 'Invitation',
          entityId: id,
          data: { email: found.email },
        }),
      );
    });
  }
}
