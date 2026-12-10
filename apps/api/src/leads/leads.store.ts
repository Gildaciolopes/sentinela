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
  /** WAITLIST only: SHA-256 of the confirmation token sent with the first e-mail. */
  confirmationTokenHash?: string;
  confirmationExpiresAt?: Date;
  lastConfirmationSentAt?: Date;
}

export const DAY_MS = 86_400_000;
/** Retention: leads are kept 24 months; a waitlist entry nobody confirmed, 30 days. */
export const LEAD_RETENTION_MS = 730 * DAY_MS;
export const UNCONFIRMED_RETENTION_MS = 30 * DAY_MS;
/** One confirmation e-mail per address per 24 hours. */
export const CONFIRMATION_INTERVAL_MS = DAY_MS;
export const CONFIRMATION_TTL_MS = 7 * DAY_MS;

/** Prisma `where` of the rows the retention job deletes. Pure, so the selection is unit-tested. */
export function retentionWhere(now: Date) {
  return {
    OR: [
      { createdAt: { lt: new Date(now.getTime() - LEAD_RETENTION_MS) } },
      {
        kind: 'WAITLIST' as const,
        confirmedAt: null,
        createdAt: { lt: new Date(now.getTime() - UNCONFIRMED_RETENTION_MS) },
      },
    ],
  };
}

/** The same rule as `retentionWhere`, for one row (documents the policy; used by tests). */
export function isPurgeable(
  lead: { kind: 'WAITLIST' | 'CONTACT'; createdAt: Date; confirmedAt: Date | null },
  now: Date,
): boolean {
  const age = now.getTime() - lead.createdAt.getTime();
  if (age > LEAD_RETENTION_MS) return true;
  return lead.kind === 'WAITLIST' && lead.confirmedAt === null && age > UNCONFIRMED_RETENTION_MS;
}

/**
 * The only place that touches the Lead table.
 * SYSTEM CLIENT: Lead is platform data (no tenantId), and listing it writes an AuditLog row with a
 * null tenantId, which the tenant-scoped client refuses. Nothing here reads tenant data.
 */
@Injectable()
export class LeadsStore {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  /**
   * Stores a lead. A WAITLIST address that already exists is left untouched (a repeat submission
   * never overwrites the identifying fields of the row), and `created` is false.
   */
  async save(lead: NewLead): Promise<{ created: boolean }> {
    const db = this.system.client;
    try {
      await db.lead.create({ data: lead });
      return { created: true };
    } catch (error) {
      // The partial unique index (one waitlist row per address) rejected a repeat.
      if (lead.kind === 'WAITLIST' && (error as { code?: string }).code === 'P2002') {
        return { created: false };
      }
      throw error;
    }
  }

  /**
   * For a repeat sign-up of a still pending address: takes a new confirmation token, atomically,
   * only when the last e-mail to this address is older than 24 hours. True means "send the mail".
   */
  async claimConfirmation(
    email: string,
    tokenHash: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const { count } = await this.system.client.lead.updateMany({
      where: {
        kind: 'WAITLIST',
        email,
        confirmedAt: null,
        OR: [
          { lastConfirmationSentAt: null },
          { lastConfirmationSentAt: { lt: new Date(now.getTime() - CONFIRMATION_INTERVAL_MS) } },
        ],
      },
      data: {
        confirmationTokenHash: tokenHash,
        confirmationExpiresAt: new Date(now.getTime() + CONFIRMATION_TTL_MS),
        lastConfirmationSentAt: now,
      },
    });
    return count > 0;
  }

  /** Leads stored from this pseudonymised address since `since` (the daily per-address cap). */
  countByIpHashSince(ipHash: string, since: Date): Promise<number> {
    return this.system.client.lead.count({ where: { ipHash, createdAt: { gte: since } } });
  }

  /**
   * Confirms the address behind a token. False when the token is unknown or expired. Confirming
   * twice is fine (the confirmed row keeps its token hash, so a double click still succeeds).
   */
  async confirm(tokenHash: string, now: Date = new Date()): Promise<boolean> {
    const db = this.system.client;
    const lead = await db.lead.findUnique({
      where: { confirmationTokenHash: tokenHash },
      select: { id: true, confirmedAt: true, confirmationExpiresAt: true },
    });
    if (!lead) return false;
    if (lead.confirmedAt) return true;
    if (!lead.confirmationExpiresAt || lead.confirmationExpiresAt <= now) return false;
    await db.lead.updateMany({
      where: { id: lead.id, confirmedAt: null },
      data: { confirmedAt: now },
    });
    return true;
  }

  /** Deletes expired leads (see `retentionWhere`). Audited with counts only. */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const db = this.system.client;
    const { count } = await db.lead.deleteMany({ where: retentionWhere(now) });
    if (count > 0) {
      await writeAudit(db, {
        tenantId: null,
        actorUserId: null,
        actorRole: null,
        action: 'lead.retention',
        entityType: 'Lead',
        entityId: '*',
        data: { count },
      });
    }
    return count;
  }

  /** Privacy request: every lead of this address (waitlist and contact). Audited as `lead.delete`. */
  async deleteByEmail(actor: Actor, email: string): Promise<number> {
    const db = this.system.client;
    const { count } = await db.lead.deleteMany({ where: { email } });
    // Count only: the audit log must not keep the address we were asked to forget.
    await writeAudit(
      db,
      auditAs(actor, { action: 'lead.delete', entityType: 'Lead', entityId: '*', data: { count } }),
    );
    return count;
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
      confirmedAt: r.confirmedAt ? r.confirmedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
