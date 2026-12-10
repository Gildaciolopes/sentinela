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
  Req,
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
import type { Request } from 'express';
import { z } from 'zod';
import { type Actor, CurrentActor, Public, RequirePermission } from '../auth/actor.js';
import { clientIp } from '../common/client-ip.js';
import { CONFIG, type Config } from '../config.js';
import { parse } from '../common/parse.js';
import { Throttle } from '../common/throttle.js';
import { InvitationAcceptService } from './invitation-accept.service.js';
import { InvitationsService } from './invitations.service.js';

const TokenQuerySchema = z.object({ token: z.string().min(16).max(128) });

/** Invitation sends per user per minute (the public token routes use the configured limit). */
const INVITE_PER_MINUTE = 30;

@Controller('invitations')
export class InvitationsController {
  constructor(
    @Inject(InvitationsService) private readonly invitations: InvitationsService,
    @Inject(InvitationAcceptService) private readonly accept: InvitationAcceptService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(CONFIG) private readonly config: Config,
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
    this.throttle.hit(`invite:${actor.userId}`, INVITE_PER_MINUTE);
    return InvitationSchema.parse(
      await this.invitations.create(actor, parse(CreateInvitationSchema, body)),
    );
  }

  @Post(':id/resend')
  @HttpCode(200)
  @RequirePermission('user:invite')
  async resend(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Invitation> {
    this.throttle.hit(`invite:${actor.userId}`, INVITE_PER_MINUTE);
    return InvitationSchema.parse(await this.invitations.resend(actor, id));
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('user:invite')
  async revoke(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    await this.invitations.revoke(actor, id);
  }

  @Get('lookup')
  @Public()
  async lookup(@Req() req: Request, @Query() query: unknown): Promise<InvitationLookup> {
    this.throttle.hit(`invite-public:${clientIp(req)}`, this.config.invitePublicRateLimit);
    const { token } = parse(TokenQuerySchema, query);
    return InvitationLookupSchema.parse(await this.accept.lookup(token));
  }

  @Post('accept')
  @Public()
  @HttpCode(201)
  async acceptInvitation(@Req() req: Request, @Body() body: unknown): Promise<{ email: string }> {
    this.throttle.hit(`invite-public:${clientIp(req)}`, this.config.invitePublicRateLimit);
    return this.accept.accept(parse(AcceptInvitationSchema, body));
  }
}
