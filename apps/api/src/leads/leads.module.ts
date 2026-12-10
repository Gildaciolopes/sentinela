import { Module } from '@nestjs/common';
import { PlatformLeadsController, PublicLeadsController } from './leads.controller.js';
import { LeadsService } from './leads.service.js';
import { LeadsStore } from './leads.store.js';

@Module({
  controllers: [PublicLeadsController, PlatformLeadsController],
  providers: [LeadsService, LeadsStore],
})
export class LeadsModule {}
