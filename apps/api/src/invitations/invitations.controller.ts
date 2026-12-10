import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  AcceptInvitationSchema,
  CreateInvitationSchema,
  InvitationListSchema,
  InvitationLookupSchema,
  InvitationSchema,
  type Invitation,
  type InvitationLookup,
} from '@sentinela/schemas';
import { z } from 'zod';
import { type Actor, CurrentActor, Public, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { InvitationAcceptService } from './invitation-accept.service.js';
import { InvitationsService } from './invitations.service.js';

const TokenQuerySchema = z.object({ token: z.string().min(16).max(128) });

@Controller('invitations')
export class InvitationsController {
  constructor(
    @Inject(InvitationsService) private readonly invitations: InvitationsService,
    @Inject(InvitationAcceptService) private readonly accept: InvitationAcceptService,
  ) {}

  @Get()
  @RequirePermission('user:read')
  async list(@CurrentActor() actor: Actor): Promise<{ invitations: Invitation[] }> {
    return InvitationListSchema.parse({ invitations: await this.invitations.list(actor) });
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('user:invite')
  async create(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<Invitation> {
    return InvitationSchema.parse(
      await this.invitations.create(actor, parse(CreateInvitationSchema, body)),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('user:invite')
  async revoke(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    await this.invitations.revoke(actor, id);
  }

  @Get('lookup')
  @Public()
  async lookup(@Query() query: unknown): Promise<InvitationLookup> {
    const { token } = parse(TokenQuerySchema, query);
    return InvitationLookupSchema.parse(await this.accept.lookup(token));
  }

  @Post('accept')
  @Public()
  @HttpCode(201)
  async acceptInvitation(@Body() body: unknown): Promise<{ email: string }> {
    return this.accept.accept(parse(AcceptInvitationSchema, body));
  }
}
