import { Controller, Get, Inject, Query } from '@nestjs/common';
import { AiUsageReportSchema, type AiUsageReport } from '@sentinela/schemas';
import { z } from 'zod';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { AiQueueProducer } from '../ai/queue.js';
import { PlatformService } from './platform.service.js';

const MonthQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});

@Controller('platform/ai-usage')
export class PlatformAiController {
  constructor(@Inject(PlatformService) private readonly platform: PlatformService) {}

  /** `?month=YYYY-MM` (default: the current month, UTC). */
  @Get()
  @RequirePermission('tenant:read')
  async usage(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<AiUsageReport> {
    const { month } = parse(MonthQuerySchema, query);
    return AiUsageReportSchema.parse(
      await this.platform.aiUsage(actor, month ?? new Date().toISOString().slice(0, 7)),
    );
  }
}

/** The AI mode the worker announced (`live`, `fixture`, `off`; null before it started). */
@Controller('platform/ai-mode')
export class PlatformAiModeController {
  constructor(@Inject(AiQueueProducer) private readonly queue: AiQueueProducer) {}

  @Get()
  @RequirePermission('tenant:read')
  async mode(): Promise<{ mode: string | null }> {
    return { mode: await this.queue.readMode() };
  }
}
