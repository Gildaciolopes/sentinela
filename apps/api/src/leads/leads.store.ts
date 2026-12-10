import { Inject, Injectable } from '@nestjs/common';
import type { Lead } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';

export interface NewLead {
  kind: 'WAITLIST' | 'CONTACT';
  name: string;
  email: string;
  businessType: string | null;
  units: number | null;
  city: string | null;
  message: string | null;
  locale: string;
  consentVersion: string;
  ipHash: string;
  userAgentFamily: string;
}

/**
 * The only place that touches the Lead table.
 * SYSTEM CLIENT: Lead is platform data (no tenantId), and listing it writes an AuditLog row with a
 * null tenantId, which the tenant-scoped client refuses. Nothing here reads tenant data.
 */
@Injectable()
export class LeadsStore {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  /** Stores a lead. A repeated WAITLIST e-mail updates the row. Returns whether it was new. */
  async save(lead: NewLead): Promise<{ created: boolean }> {
    const db = this.system.client;
    if (lead.kind === 'CONTACT') {
      await db.lead.create({ data: lead });
      return { created: true };
    }
    const update = async (): Promise<void> => {
      await db.lead.updateMany({
        where: { kind: 'WAITLIST', email: lead.email },
        data: {
          name: lead.name,
          businessType: lead.businessType,
          units: lead.units,
          city: lead.city,
          locale: lead.locale,
          consentVersion: lead.consentVersion,
          ipHash: lead.ipHash,
          userAgentFamily: lead.userAgentFamily,
        },
      });
    };
    const existing = await db.lead.findFirst({
      where: { kind: 'WAITLIST', email: lead.email },
      select: { id: true },
    });
    if (existing) {
      await update();
      return { created: false };
    }
    try {
      await db.lead.create({ data: lead });
      return { created: true };
    } catch (error) {
      // Lost a race with the partial unique index: the other request created it, update instead.
      if ((error as { code?: string }).code !== 'P2002') throw error;
      await update();
      return { created: false };
    }
  }

  /** Newest first; audited as `lead.list` (`lead.export` for the CSV). */
  async list(
    actor: Actor,
    options: { kind?: 'WAITLIST' | 'CONTACT'; limit: number; action: 'lead.list' | 'lead.export' },
  ): Promise<Lead[]> {
    const db = this.system.client;
    const rows = await db.lead.findMany({
      ...(options.kind ? { where: { kind: options.kind } } : {}),
      orderBy: { createdAt: 'desc' },
      take: options.limit,
    });
    await writeAudit(
      db,
      auditAs(actor, {
        action: options.action,
        entityType: 'Lead',
        entityId: '*',
        data: { count: rows.length, kind: options.kind ?? null },
      }),
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      email: r.email,
      businessType: r.businessType as Lead['businessType'],
      units: r.units,
      city: r.city,
      message: r.message,
      locale: r.locale as Lead['locale'],
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
