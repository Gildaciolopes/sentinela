import { Inject, Injectable } from '@nestjs/common';
import {
  defaultDeviceConfig,
  type DeviceConfigView,
  type UpdateDeviceConfig,
} from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, notFound, validation } from '../common/api-error.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { BullConfigJobs, type ConfigJobs } from './config-jobs.js';
import {
  MAX_CONFIG_VERSION,
  nextConfigVersion,
  toConfigRow,
  toConfigView,
  toNumber,
} from './config-logic.js';

/** Prisma's unique-constraint violation: a concurrent first save created the row first. */
const isUniqueViolation = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'P2002';

const ROW_ARGS = { include: { updatedBy: { select: { name: true } } } } as const;

/** Remote threshold configuration of one device: read, and change (version++, audit, queue a send). */
@Injectable()
export class DeviceConfigService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(BullConfigJobs) private readonly jobs: ConfigJobs,
  ) {}

  /** The device row with its probe count; 404 / 403 through the policy service. */
  private async load(actor: Actor, id: string) {
    const access = await this.policy.assertDeviceAccess(actor, id);
    const device = await this.prisma.client.device.findFirst({
      where: { id: access.id, tenantId: access.tenantId },
      include: { provisioned: { select: { probeCount: true, hasDoor: true } } },
    });
    if (!device) throw notFound();
    return device;
  }

  async get(actor: Actor, id: string): Promise<DeviceConfigView> {
    const device = await this.load(actor, id);
    return this.view(device.tenantId, device.id, device.configVersion, device.provisioned);
  }

  async update(actor: Actor, id: string, input: UpdateDeviceConfig): Promise<DeviceConfigView> {
    const device = await this.load(actor, id);
    const probeCount = Math.min(4, Math.max(1, device.provisioned.probeCount));
    if (input.probes.length > probeCount) {
      throw validation(`probes: this device has ${probeCount} probe(s)`);
    }
    // Probes the body leaves out keep the factory defaults, so what is stored is what is sent.
    const defaults = defaultDeviceConfig(probeCount);
    const { expectedVersion, ...rest } = input;
    const values = {
      ...rest,
      probes: [...input.probes, ...defaults.probes.slice(input.probes.length)],
    };
    const { tenantId } = device;

    try {
      await this.prisma.client.$transaction(async (tx) => {
        const current = await tx.deviceConfig.findFirst({
          where: { tenantId, deviceId: device.id },
          select: { id: true, version: true },
        });
        const currentVersion = current ? toNumber(current.version) : 0;
        // The form saw another version than the one stored: someone else saved in between.
        if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
          throw conflict('The configuration changed meanwhile; reload and retry');
        }
        const next = nextConfigVersion(
          current ? currentVersion : null,
          toNumber(device.configVersion),
        );
        if (next > MAX_CONFIG_VERSION) throw conflict('version space exhausted');
        // A new version restarts the delivery: nothing sent for it yet, no answer, backoff reset.
        const change = {
          version: BigInt(next),
          values,
          updatedById: actor.userId,
          updatedAt: new Date(),
          lastSentAt: null,
          sendAttempts: 0,
        };
        if (current) {
          // Optimistic: two concurrent saves must not share a version number.
          const { count } = await tx.deviceConfig.updateMany({
            where: { id: current.id, tenantId, version: current.version },
            data: change,
          });
          if (count === 0) throw conflict('The configuration changed meanwhile; reload and retry');
        } else {
          await tx.deviceConfig.create({
            data: { tenantId, deviceId: device.id, ...change },
          });
        }
        await writeAudit(
          tx,
          auditAs(actor, {
            action: 'device.config.update',
            entityType: 'Device',
            entityId: device.id,
            data: { version: next, probes: values.probes.length },
          }),
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw conflict('The configuration changed meanwhile; reload and retry');
      }
      throw error;
    }
    await this.jobs.enqueue(device.deviceId);
    return this.view(tenantId, device.id, device.configVersion, {
      ...device.provisioned,
      probeCount,
    });
  }

  private async view(
    tenantId: string,
    deviceId: string,
    deviceConfigVersion: bigint | number,
    hardware: { probeCount: number; hasDoor: boolean },
  ) {
    const row = await this.prisma.client.deviceConfig.findFirst({
      where: { tenantId, deviceId },
      ...ROW_ARGS,
    });
    return toConfigView(
      row ? toConfigRow(row, deviceConfigVersion) : null,
      hardware.probeCount,
      hardware.hasDoor,
    );
  }
}
