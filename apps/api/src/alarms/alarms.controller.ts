import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import {
  AlarmDetailSchema,
  AlarmSchema,
  AlarmQuerySchema,
  type Alarm,
  type AlarmDetail,
} from '@sentinela/schemas';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { parseRows } from '../common/parse-rows.js';
import { AlarmsService } from './alarms.service.js';

@Controller('alarms')
export class AlarmsController {
  constructor(@Inject(AlarmsService) private readonly alarms: AlarmsService) {}

  @Get()
  @RequirePermission('alarm:read')
  async list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<{ alarms: Alarm[] }> {
    const rows = await this.alarms.list(actor, parse(AlarmQuerySchema, query));
    return { alarms: parseRows(AlarmSchema, rows, 'alarm') };
  }

  @Get(':id')
  @RequirePermission('alarm:read')
  async get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<AlarmDetail> {
    return AlarmDetailSchema.parse(await this.alarms.get(actor, id));
  }
}
