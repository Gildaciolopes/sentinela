import { Module } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import { BrokerAdminService } from './broker-admin.service.js';
import { ClaimService } from './claim.service.js';
import { DevicesController, PlatformDevicesController } from './devices.controller.js';
import { DevicesService } from './devices.service.js';
import { ProvisionedInventory } from './provisioned-inventory.js';
import { ProvisioningService } from './provisioning.service.js';

@Module({
  controllers: [DevicesController, PlatformDevicesController],
  providers: [
    {
      provide: BrokerAdminService,
      useFactory: (config: Config) =>
        new BrokerAdminService({
          url: config.mqttUrl,
          username: config.mqttAdminUsername,
          password: config.mqttAdminPassword,
        }),
      inject: [CONFIG],
    },
    ProvisionedInventory,
    DevicesService,
    ClaimService,
    ProvisioningService,
  ],
  exports: [DevicesService],
})
export class DevicesModule {}
