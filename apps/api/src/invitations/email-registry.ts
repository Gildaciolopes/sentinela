import { Inject, Injectable } from '@nestjs/common';
import { SystemPrismaService } from '../db/system-prisma.service.js';

/**
 * E-mail addresses are unique across the whole installation (one login per address), so the
 * "already taken" check must look across tenants. Only the boolean leaves this class.
 */
@Injectable()
export class EmailRegistry {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  async isTaken(email: string, now: Date = new Date()): Promise<boolean> {
    // SYSTEM CLIENT: uniqueness of an e-mail spans tenants, which a tenant-scoped query cannot see.
    const [user, pending] = await Promise.all([
      this.system.client.user.findUnique({ where: { email }, select: { id: true } }),
      this.system.client.invitation.findFirst({
        where: { email, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
        select: { id: true },
      }),
    ]);
    return user !== null || pending !== null;
  }
}
