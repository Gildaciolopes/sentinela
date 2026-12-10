import { Module } from '@nestjs/common';
import { InvitationsModule } from '../invitations/invitations.module.js';
import { PlatformAiController } from './platform-ai.controller.js';
import { PlatformController } from './platform.controller.js';
import { PlatformService } from './platform.service.js';

@Module({
  imports: [InvitationsModule],
  controllers: [PlatformController, PlatformAiController],
  providers: [PlatformService],
})
export class PlatformModule {}
