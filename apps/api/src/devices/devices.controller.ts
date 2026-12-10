import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  ClaimDeviceSchema,
  DeviceListSchema,
  DeviceSummarySchema,
  ProvisionDeviceSchema,
  ProvisionedDeviceSchema,
  ReadingListSchema,
  ReadingQuerySchema,
  UpdateDeviceSchema,
  type DeviceSummary,
  type ProvisionedDevice,
  type Reading,
} from '@sentinela/schemas';
import { z } from 'zod';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { ClaimService } from './claim.service.js';
import { DevicesService } from './devices.service.js';
import { ProvisioningService } from './provisioning.service.js';

const ListQuerySchema = z.object({ siteId: z.string().min(1).max(64).optional() });

@Controller('devices')
export class DevicesController {
  constructor(
    @Inject(DevicesService) private readonly devices: DevicesService,
    @Inject(ClaimService) private readonly claims: ClaimService,
  ) {}

  @Get()
  @RequirePermission('device:read')
  async list(
    @CurrentActor() actor: Actor,
    @Query() query: unknown,
  ): Promise<{ devices: DeviceSummary[] }> {
    const { siteId } = parse(ListQuerySchema, query);
    return DeviceListSchema.parse({ devices: await this.devices.list(actor, siteId) });
  }

  // Declared before `:id` routes so "claim" is never read as a device id.
  @Post('claim')
  @HttpCode(201)
  @RequirePermission('device:claim')
  async claim(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<DeviceSummary> {
    return DeviceSummarySchema.parse(
      await this.claims.claim(actor, parse(ClaimDeviceSchema, body)),
    );
  }

  @Get(':id')
  @RequirePermission('device:read')
  async get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<DeviceSummary> {
    return DeviceSummarySchema.parse(await this.devices.get(actor, id));
  }

  @Patch(':id')
  @RequirePermission('device:configure')
  async rename(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<DeviceSummary> {
    return DeviceSummarySchema.parse(
      await this.devices.rename(actor, id, parse(UpdateDeviceSchema, body)),
    );
  }

  @Get(':id/readings')
  @RequirePermission('device:read')
  async readings(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<{ readings: Reading[] }> {
    return ReadingListSchema.parse({
      readings: await this.devices.readings(actor, id, parse(ReadingQuerySchema, query)),
    });
  }
}

/** PLATFORM-only device provisioning; the secrets in the response are shown once. */
@Controller('platform/devices')
export class PlatformDevicesController {
  constructor(@Inject(ProvisioningService) private readonly provisioning: ProvisioningService) {}

  @Post()
  @HttpCode(201)
  @RequirePermission('tenant:manage')
  async provision(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<ProvisionedDevice> {
    return ProvisionedDeviceSchema.parse(
      await this.provisioning.provision(actor, parse(ProvisionDeviceSchema, body)),
    );
  }
}
