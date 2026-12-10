import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  AckAlarmSchema,
  AlarmAckSchema,
  AlarmCountSchema,
  AlarmDetailSchema,
  AlarmQuerySchema,
  AlarmWithAckSchema,
  DiagnosisViewSchema,
  can,
  type AlarmCount,
  type AlarmWithAck,
} from '@sentinela/schemas';
import { fromNodeHeaders } from 'better-auth/node';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AlarmBus } from '../alerts/alarm-bus.js';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { ActorResolver } from '../auth/session.guard.js';
import { parse } from '../common/parse.js';
import { parseRows } from '../common/parse-rows.js';
import { serveAlarmStream } from './alarm-stream.js';
import { AlarmsService, type AlarmDetailWithAck } from './alarms.service.js';

const AlarmCountQuerySchema = z.object({ state: z.enum(['open', 'OPEN']) });

const AlarmDetailWithAckSchema = AlarmDetailSchema.extend({
  ack: AlarmAckSchema.nullable(),
  diagnosis: DiagnosisViewSchema.nullable(),
});

@Controller('alarms')
export class AlarmsController {
  constructor(
    @Inject(AlarmsService) private readonly alarms: AlarmsService,
    @Inject(AlarmBus) private readonly bus: AlarmBus,
    @Inject(ActorResolver) private readonly actors: ActorResolver,
  ) {}

  @Get()
  @RequirePermission('alarm:read')
  async list(
    @CurrentActor() actor: Actor,
    @Query() query: unknown,
  ): Promise<{ alarms: AlarmWithAck[] }> {
    const rows = await this.alarms.list(actor, parse(AlarmQuerySchema, query));
    return { alarms: parseRows(AlarmWithAckSchema, rows, 'alarm') };
  }

  /** Open alarms in scope, for the nav badge. Declared before `:id`. */
  @Get('count')
  @RequirePermission('alarm:read')
  async count(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<AlarmCount> {
    parse(AlarmCountQuerySchema, query);
    return AlarmCountSchema.parse({ open: await this.alarms.countOpen(actor) });
  }

  /**
   * Live alarm changes of the actor's tenant as Server-Sent Events, filtered by the actor's scope.
   * Declared before `:id` so `stream` is not read as an alarm id.
   */
  @Get('stream')
  @RequirePermission('alarm:read')
  stream(@CurrentActor() actor: Actor, @Req() req: Request, @Res() res: Response): void {
    const headers = fromNodeHeaders(req.headers);
    serveAlarmStream(actor, req, res, {
      bus: this.bus,
      // The connection outlives the guard's check: the session and the actor are read again with
      // the cookie of the original request.
      authorize: async () => {
        const fresh = await this.actors.resolve(headers);
        return fresh && can(fresh.role, 'alarm:read') ? fresh : null;
      },
      load: (a, id) => this.alarms.forStream(a, id),
    });
  }

  @Get(':id')
  @RequirePermission('alarm:read')
  async get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<AlarmDetailWithAck> {
    return AlarmDetailWithAckSchema.parse(await this.alarms.get(actor, id));
  }

  /** Idempotent: acknowledging again keeps the first acknowledgement and answers 200 too. */
  @Post(':id/ack')
  @HttpCode(200)
  @RequirePermission('alarm:ack')
  async ack(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<AlarmWithAck> {
    return AlarmWithAckSchema.parse(
      await this.alarms.acknowledge(actor, id, parse(AckAlarmSchema, body ?? {})),
    );
  }
}
