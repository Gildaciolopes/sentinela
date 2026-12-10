import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { ConfigSendStore, DesiredConfig } from './config-sender.js';
import { toNumber } from '../devices/config-logic.js';
import { DeviceDirectory } from './device-directory.js';
import type { IngestDevice } from './types.js';

/**
 * Prisma implementation of {@link ConfigSendStore}. The device comes from the directory (the
 * unscoped lookup by the id in the topic); every read and write after that carries its tenantId.
 */
@Injectable()
export class PrismaConfigStore implements ConfigSendStore {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(DeviceDirectory) private readonly directory: DeviceDirectory,
  ) {}

  findDevice(deviceId: string): Promise<IngestDevice | null> {
    return this.directory.findByDeviceId(deviceId);
  }

  async loadDesired(device: IngestDevice): Promise<DesiredConfig | null> {
    const { tenantId } = device;
    const row = await this.prisma.client.deviceConfig.findFirst({
      where: { tenantId, deviceId: device.id },
      select: {
        version: true,
        values: true,
        appliedVersion: true,
        lastResult: true,
        lastResultVersion: true,
        lastSentAt: true,
        sendAttempts: true,
        device: {
          select: {
            online: true,
            configVersion: true,
            provisioned: { select: { probeCount: true } },
          },
        },
      },
    });
    if (!row) return null;
    const { device: d, ...rest } = row;
    return {
      ...rest,
      version: toNumber(rest.version),
      appliedVersion: rest.appliedVersion === null ? null : toNumber(rest.appliedVersion),
      lastResultVersion: rest.lastResultVersion === null ? null : toNumber(rest.lastResultVersion),
      deviceConfigVersion: toNumber(d.configVersion),
      online: d.online,
      probeCount: d.provisioned.probeCount,
    };
  }

  async markSent(device: IngestDevice, version: number, at: Date): Promise<void> {
    await this.prisma.client.deviceConfig.updateMany({
      where: { tenantId: device.tenantId, deviceId: device.id, version: BigInt(version) },
      data: { lastSentAt: at, sendAttempts: { increment: 1 } },
    });
  }

  findDue(now: Date, limit: number): Promise<IngestDevice[]> {
    return this.directory.findConfigDue(now, limit);
  }
}
