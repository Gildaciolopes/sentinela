import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { InvitationsModule } from '../invitations/invitations.module.js';
import { PlatformAiController, PlatformAiModeController } from './platform-ai.controller.js';
import { PlatformController } from './platform.controller.js';
import { PlatformService } from './platform.service.js';

@Module({
  imports: [InvitationsModule, AiModule],
  controllers: [PlatformController, PlatformAiController, PlatformAiModeController],
  providers: [PlatformService],
})
export class PlatformModule {}
