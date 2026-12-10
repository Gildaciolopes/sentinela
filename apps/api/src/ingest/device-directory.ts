import { Inject, Injectable } from '@nestjs/common';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import type { IngestDevice } from './types.js';

const SELECT = { id: true, tenantId: true, siteId: true, deviceId: true, bootId: true } as const;

/**
 * Finds devices across tenants for the ingestion worker.
 *
 * SYSTEM CLIENT: the device id in an MQTT topic is not tenant-scoped until it is mapped to a
 * Device row, and the silent check sweeps every tenant's devices. Both reads return only the ids
 * needed to scope what follows; every write after them goes through the tenant-scoped client with
 * the device's own tenantId (see PrismaIngestStore).
 */
@Injectable()
export class DeviceDirectory {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  async findByDeviceId(deviceId: string): Promise<IngestDevice | null> {
    return this.system.client.device.findUnique({ where: { deviceId }, select: SELECT });
  }

  /** Devices whose last sign of life (or claim time, if never heard) is older than `cutoff`. */
  async findSilent(cutoff: Date, limit: number): Promise<IngestDevice[]> {
    return this.system.client.device.findMany({
      where: {
        OR: [{ lastSeenAt: { lt: cutoff } }, { lastSeenAt: null, createdAt: { lt: cutoff } }],
        alarms: { none: { code: 'DEVICE_SILENT', state: 'OPEN' } },
      },
      select: SELECT,
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  }
}
