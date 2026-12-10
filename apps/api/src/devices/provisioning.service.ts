import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type { ProvisionDevice, ProvisionedDevice } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs } from '../audit/audit.js';
import { conflict } from '../common/api-error.js';
import { BrokerAdminError, BrokerAdminService } from './broker-admin.service.js';
import {
  generateClaimCode,
  generateDeviceId,
  generateMqttPassword,
  hashClaimCode,
} from './credentials.js';
import { ProvisionedInventory } from './provisioned-inventory.js';

const brokerUnavailable = (): HttpException =>
  new HttpException(
    { statusCode: 502, code: 'INTERNAL', message: 'Broker unavailable, nothing was created' },
    502,
  );

/**
 * PLATFORM provisioning of a device: broker credentials first, then the inventory row. If the row
 * cannot be written the broker client is removed again, so a failure never leaves a credential
 * that nothing knows about. The secrets are returned once; only the claim code's hash is stored
 * and the MQTT password lives in the broker (hashed there).
 */
@Injectable()
export class ProvisioningService {
  private readonly logger = new Logger(ProvisioningService.name);

  constructor(
    @Inject(BrokerAdminService) private readonly broker: BrokerAdminService,
    @Inject(ProvisionedInventory) private readonly inventory: ProvisionedInventory,
  ) {}

  async provision(actor: Actor, input: ProvisionDevice): Promise<ProvisionedDevice> {
    const deviceId = input.deviceId ?? generateDeviceId();
    if (input.deviceId && (await this.inventory.findByDeviceId(deviceId))) {
      throw conflict('That device id is already provisioned');
    }
    const mqttPassword = generateMqttPassword();
    const claimCode = generateClaimCode();

    try {
      await this.broker.createDeviceClient(deviceId, mqttPassword);
    } catch (error) {
      if (error instanceof BrokerAdminError && error.alreadyExists) {
        throw conflict('A broker client with that device id already exists');
      }
      this.logger.error(error instanceof Error ? error.message : 'broker error');
      throw brokerUnavailable();
    }

    let created: boolean;
    try {
      created = await this.inventory.create(
        {
          deviceId,
          claimCodeHash: hashClaimCode(claimCode),
          probeCount: input.probeCount,
          hasDoor: input.hasDoor,
        },
        auditAs(actor, {
          action: 'device.provision',
          entityType: 'ProvisionedDevice',
          entityId: deviceId, // replaced by the row id inside the transaction
          data: { deviceId, probeCount: input.probeCount, hasDoor: input.hasDoor },
        }),
      );
    } catch (error) {
      await this.removeBrokerClient(deviceId);
      throw error;
    }
    if (!created) {
      await this.removeBrokerClient(deviceId);
      throw conflict('That device id is already provisioned');
    }
    return { deviceId, mqttPassword, claimCode };
  }

  /** Best effort: delete the client, or at least disable it so it cannot connect. */
  private async removeBrokerClient(deviceId: string): Promise<void> {
    try {
      await this.broker.deleteClient(deviceId);
    } catch {
      try {
        await this.broker.disableClient(deviceId);
      } catch (error) {
        this.logger.error(
          `could not remove broker client ${deviceId}: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
  }
}
