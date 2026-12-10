import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';

export type RecipientKind = 'USER' | 'EMPLOYEE';

export interface Recipient {
  kind: RecipientKind;
  id: string;
  /** As stored; compared case-insensitively. */
  email: string;
  name: string;
}

/**
 * One e-mail, one message per transition: recipients sharing an address (case-insensitive) collapse
 * to one. A user wins over an employee (it can sign in and acknowledge in the dashboard); within a
 * kind the first one listed wins, so the order of the input decides and the result is stable.
 */
export function dedupeRecipients(recipients: readonly Recipient[]): Recipient[] {
  const byEmail = new Map<string, Recipient>();
  const rank = (r: Recipient): number => (r.kind === 'USER' ? 0 : 1);
  for (const r of recipients) {
    const key = r.email.trim().toLowerCase();
    if (!key) continue;
    const existing = byEmail.get(key);
    if (!existing || rank(r) < rank(existing)) byEmail.set(key, r);
  }
  return [...byEmail.values()];
}

/**
 * Who is told about an alarm of a site, resolved when the notifications are created (not when the
 * alarm opened): the tenant's active owners, its active admins assigned to the site, and the
 * employees linked to the site. Every query carries the alarm's tenantId; a tenant's suspension
 * does not matter here (alarms never stop).
 */
@Injectable()
export class RecipientsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async forSite(tenantId: string, siteId: string): Promise<Recipient[]> {
    const [users, employees] = await Promise.all([
      this.prisma.client.user.findMany({
        where: {
          tenantId,
          active: true,
          OR: [{ role: 'OWNER' }, { role: 'ADMIN', assignments: { some: { siteId, tenantId } } }],
        },
        select: { id: true, email: true, name: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.client.employee.findMany({
        where: { tenantId, sites: { some: { siteId, tenantId } } },
        select: { id: true, email: true, name: true },
        orderBy: { id: 'asc' },
      }),
    ]);
    return dedupeRecipients([
      ...users.map((u): Recipient => ({ kind: 'USER', id: u.id, email: u.email, name: u.name })),
      ...employees.map((e): Recipient => ({
        kind: 'EMPLOYEE',
        id: e.id,
        email: e.email,
        name: e.name,
      })),
    ]);
  }
}

/**
 * The recipient as of now, or null when it no longer belongs to the site: an owner must be an
 * active OWNER of the tenant, an admin active and assigned to the site, an employee linked to it.
 * Used when an e-mail is sent and when an acknowledgement link is opened, so a person moved off a
 * site after the notification was planned neither gets the mail nor can use an older link.
 */
export async function recipientAtSite(
  prisma: Pick<PrismaService, 'client'>,
  tenantId: string,
  siteId: string,
  kind: RecipientKind,
  id: string,
): Promise<{ id: string; name: string; role: 'OWNER' | 'ADMIN' | null } | null> {
  if (kind === 'USER') {
    const u = await prisma.client.user.findFirst({
      where: {
        id,
        tenantId,
        active: true,
        OR: [{ role: 'OWNER' }, { role: 'ADMIN', assignments: { some: { siteId, tenantId } } }],
      },
      select: { id: true, name: true, role: true },
    });
    return u ? { id: u.id, name: u.name, role: u.role as 'OWNER' | 'ADMIN' } : null;
  }
  const e = await prisma.client.employee.findFirst({
    where: { id, tenantId, sites: { some: { siteId, tenantId } } },
    select: { id: true, name: true },
  });
  return e ? { id: e.id, name: e.name, role: null } : null;
}
