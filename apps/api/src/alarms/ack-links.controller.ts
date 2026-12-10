import { Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { AckLinkViewSchema, type AckLinkView } from '@sentinela/schemas';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from '../auth/actor.js';
import { clientIp } from '../common/client-ip.js';
import { parse } from '../common/parse.js';
import { Throttle } from '../common/throttle.js';
import { CONFIG, type Config } from '../config.js';
import { AckLinksService } from './ack-links.service.js';

const TokenSchema = z.string().min(16).max(128);

/** Public, token-authenticated acknowledgement (`/api/ack/:token`). Throttled per client address. */
@Controller('ack')
export class AckLinksController {
  constructor(
    @Inject(AckLinksService) private readonly links: AckLinksService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Shows the alarm. Never acknowledges: mail scanners and link previews issue GETs. */
  @Get(':token')
  @Public()
  async view(@Req() req: Request, @Param('token') token: string): Promise<AckLinkView> {
    this.throttle.hit(`ack-public:${clientIp(req)}`, this.config.invitePublicRateLimit);
    return AckLinkViewSchema.parse(await this.links.lookup(parse(TokenSchema, token)));
  }

  @Post(':token')
  @Public()
  @HttpCode(200)
  async acknowledge(@Req() req: Request, @Param('token') token: string): Promise<AckLinkView> {
    this.throttle.hit(`ack-public:${clientIp(req)}`, this.config.invitePublicRateLimit);
    return AckLinkViewSchema.parse(await this.links.acknowledge(parse(TokenSchema, token)));
  }
}
