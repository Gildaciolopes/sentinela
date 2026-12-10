import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module.js';
import { SitesController } from './sites.controller.js';
import { SitesService } from './sites.service.js';

@Module({ imports: [DevicesModule], controllers: [SitesController], providers: [SitesService] })
export class SitesModule {}
