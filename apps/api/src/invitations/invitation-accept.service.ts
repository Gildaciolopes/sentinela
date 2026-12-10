import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { AcceptInvitation, InvitationLookup } from '@sentinela/schemas';
import { hashPassword } from 'better-auth/crypto';
import { conflict, notFound } from '../common/api-error.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { hashToken, isPending } from './invitation-token.js';

class EmailTaken extends Error {
  constructor(readonly invitationId: string) {
    super('e-mail already has an account');
  }
}

type Tx = Parameters<Parameters<SystemPrismaService['client']['$transaction']>[0]>[0];

/**
 * Public, token-based invitation lookup and acceptance. The caller has no session and the tenant
 * is derived from the invitation itself, so these queries use the system client. A token that is
 * unknown, expired, revoked, used or whose tenant is not ACTIVE is always the same 404.
 */
@Injectable()
export class InvitationAcceptService {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  async lookup(token: string): Promise<InvitationLookup> {
    // SYSTEM CLIENT: public token lookup, no actor and no tenant yet.
    const invitation = await this.system.client.invitation.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { tenant: { select: { name: true, status: true } } },
    });
    if (!invitation || !isPending(invitation) || invitation.tenant.status !== 'ACTIVE') {
      throw notFound();
    }
    return {
      email: invitation.email,
      tenantName: invitation.tenant.name,
      role: invitation.role === 'OWNER' ? 'OWNER' : 'ADMIN',
    };
  }

  /**
   * Creates the user with a Better Auth credential account (same scrypt hash Better Auth verifies at
   * sign-in), the site assignments, and burns the invitation, in one transaction. The conditional
   * `updateMany` makes the token single-use even under concurrent requests.
   */
  async accept(input: AcceptInvitation): Promise<{ email: string }> {
    const tokenHash = hashToken(input.token);
    const now = new Date();

    // Cheap checks first: an unknown, used, revoked or expired token must not cost a scrypt hash.
    // SYSTEM CLIENT: public token lookup, no actor and no tenant yet.
    const probe = await this.system.client.invitation.findUnique({
      where: { tokenHash },
      include: { tenant: { select: { status: true } } },
    });
    if (!probe || !isPending(probe, now) || probe.tenant.status !== 'ACTIVE') throw notFound();
    const passwordHash = await hashPassword(input.password);

    // SYSTEM CLIENT: creates the user (and its credential) for a tenant derived from the invitation.
    try {
      return await this.system.client.$transaction((tx) =>
        this.burnAndCreate(tx, input, tokenHash, passwordHash, now),
      );
    } catch (error) {
      if (error instanceof EmailTaken) {
        // First to accept won: this invitation can never succeed, so it is revoked.
        await this.system.client.invitation.updateMany({
          where: { id: error.invitationId, acceptedAt: null, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        throw conflict('This address cannot be invited');
      }
      throw error;
    }
  }

  private async burnAndCreate(
    tx: Tx,
    input: AcceptInvitation,
    tokenHash: string,
    passwordHash: string,
    now: Date,
  ): Promise<{ email: string }> {
    {
      const invitation = await tx.invitation.findUnique({
        where: { tokenHash },
        include: { tenant: { select: { status: true } } },
      });
      if (!invitation || !isPending(invitation, now) || invitation.tenant.status !== 'ACTIVE') {
        throw notFound();
      }
      if (await tx.user.findUnique({ where: { email: invitation.email }, select: { id: true } })) {
        throw new EmailTaken(invitation.id);
      }
      const burned = await tx.invitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, revokedAt: null },
        data: { acceptedAt: now },
      });
      if (burned.count !== 1) throw notFound();

      const userId = randomBytes(16).toString('hex');
      await tx.user.create({
        data: {
          id: userId,
          name: input.name,
          email: invitation.email,
          emailVerified: true, // the invitation e-mail proved the address
          tenantId: invitation.tenantId,
          role: invitation.role,
          active: true,
        },
      });
      await tx.account.create({
        data: {
          id: randomBytes(16).toString('hex'),
          accountId: userId,
          providerId: 'credential',
          userId,
          password: passwordHash,
        },
      });

      let siteIds: string[] = [];
      if (invitation.role === 'ADMIN') {
        // Sites deleted since the invitation was sent are skipped; the others must still be this tenant's.
        const sites = await tx.site.findMany({
          where: { tenantId: invitation.tenantId, id: { in: invitation.siteIds } },
          select: { id: true },
        });
        siteIds = sites.map((s) => s.id);
        await tx.siteAssignment.createMany({
          data: siteIds.map((siteId) => ({ userId, siteId, tenantId: invitation.tenantId })),
        });
      }
      await tx.auditLog.create({
        data: {
          tenantId: invitation.tenantId,
          actorUserId: userId,
          actorRole: invitation.role,
          action: 'invitation.accept',
          entityType: 'Invitation',
          entityId: invitation.id,
          data: { email: invitation.email, role: invitation.role, siteIds },
        },
      });
      return { email: invitation.email };
    }
  }
}
