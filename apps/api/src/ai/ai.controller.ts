import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  AskQuestionSchema,
  QuestionSchema,
  WeeklyReportListSchema,
  WeeklyReportSchema,
  type Question,
  type WeeklyReport,
} from '@sentinela/schemas';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { AiService } from './ai.service.js';

@Controller()
export class AiController {
  constructor(@Inject(AiService) private readonly ai: AiService) {}

  @Get('sites/:id/weekly-reports')
  @RequirePermission('report:read')
  async reports(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return WeeklyReportListSchema.parse(await this.ai.listReports(actor, id));
  }

  @Get('weekly-reports/:id')
  @RequirePermission('report:read')
  async report(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<WeeklyReport> {
    return WeeklyReportSchema.parse(await this.ai.getReport(actor, id));
  }

  @Post('devices/:id/questions')
  @HttpCode(202)
  @RequirePermission('device:read')
  async ask(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ id: string }> {
    return this.ai.ask(actor, id, parse(AskQuestionSchema, body));
  }

  @Get('questions/:id')
  @RequirePermission('device:read')
  async question(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Question> {
    return QuestionSchema.parse(await this.ai.getQuestion(actor, id));
  }
}
