import { Module } from '@nestjs/common';
import { EmailRegistry } from './email-registry.js';
import { InvitationAcceptService } from './invitation-accept.service.js';
import { InvitationsController } from './invitations.controller.js';
import { InvitationsService } from './invitations.service.js';

@Module({
  controllers: [InvitationsController],
  providers: [InvitationsService, InvitationAcceptService, EmailRegistry],
  exports: [EmailRegistry],
})
export class InvitationsModule {}
