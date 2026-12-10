import { Inject, Injectable } from '@nestjs/common';
import { writeAudit, type AuditEntry } from '../audit/audit.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';

export interface ProvisionedRecord {
  id: string;
  deviceId: string;
  claimCodeHash: string;
  claimedAt: Date | null;
}

export interface NewProvisioned {
  deviceId: string;
  claimCodeHash: string;
  probeCount: number;
  hasDoor: boolean;
}

/** Prisma's unique-constraint violation (the adapter keeps the code). */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * The platform inventory of manufactured devices.
 *
 * SYSTEM CLIENT: the inventory is not tenant data. A device exists here before any tenant claims
 * it, and a claimant must be able to look it up by id and code before it belongs to them. Only
 * the id, the hash of the claim code and the claim time are read, and the caller never reveals
 * more than "not found" for a wrong code or a device claimed elsewhere.
 */
@Injectable()
export class ProvisionedInventory {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  findByDeviceId(deviceId: string): Promise<ProvisionedRecord | null> {
    return this.system.client.provisionedDevice.findUnique({
      where: { deviceId },
      select: { id: true, deviceId: true, claimCodeHash: true, claimedAt: true },
    });
  }

  /** Inserts the row and its audit entry together; false when the device id is taken. */
  async create(row: NewProvisioned, audit: AuditEntry): Promise<boolean> {
    try {
      await this.system.client.$transaction(async (tx) => {
        const created = await tx.provisionedDevice.create({ data: row, select: { id: true } });
        await writeAudit(tx, { ...audit, entityId: created.id });
      });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
}
