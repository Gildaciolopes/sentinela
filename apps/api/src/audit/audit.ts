import type { Role } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import type { Prisma } from '../generated/prisma/client.js';

export interface AuditEntry {
  /** null only for PLATFORM actions that touch no single tenant (e.g. listing tenants). */
  tenantId: string | null;
  actorUserId: string | null;
  /** null for a signed-link acknowledgement by an employee (no account, no role). */
  actorRole: Role | null;
  action: string;
  entityType: string;
  entityId: string;
  data?: Record<string, string | number | boolean | null | string[]>;
}

/** Anything that can create an AuditLog row: the app client, the system client or a transaction of either. */
export interface AuditWriter {
  auditLog: { create(args: { data: Prisma.AuditLogUncheckedCreateInput }): PromiseLike<unknown> };
}

/**
 * Writes one audit row. Call it inside the same transaction as the mutation so both commit or
 * neither does.
 */
export async function writeAudit(db: AuditWriter, entry: AuditEntry): Promise<void> {
  await db.auditLog.create({ data: { ...entry, data: entry.data ?? {} } });
}

export function auditAs(
  actor: Actor,
  entry: Pick<AuditEntry, 'action' | 'entityType' | 'entityId' | 'data'>,
): AuditEntry {
  return { tenantId: actor.tenantId, actorUserId: actor.userId, actorRole: actor.role, ...entry };
}
