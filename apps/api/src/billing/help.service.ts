import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ConfiguratorRequestSchema,
  QuestionOutputSchema,
  QuestionStatusSchema,
  type QuestionOutput,
} from '@sentinela/schemas';
import { z } from 'zod';
import { AiQueueProducer } from '../ai/queue.js';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { Throttle } from '../common/throttle.js';
import { PrismaService } from '../db/prisma.service.js';

/** The help assistant of the checkout: one question, optionally with the configurator state. */
export const HelpRequestSchema = z.object({
  question: z.string().trim().min(5).max(500),
  quote: ConfiguratorRequestSchema.optional(),
});
export type HelpRequest = z.infer<typeof HelpRequestSchema>;

export const HelpViewSchema = z.object({
  id: z.string(),
  question: z.string(),
  status: QuestionStatusSchema,
  answer: QuestionOutputSchema.nullable(),
  createdAt: z.iso.datetime(),
  answeredAt: z.iso.datetime().nullable(),
});
export type HelpView = z.infer<typeof HelpViewSchema>;

export const HELP_PER_USER_HOUR = 10;
const HOUR_MS = 3_600_000;

@Injectable()
export class HelpService {
  private readonly logger = new Logger('HelpService');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(AiQueueProducer) private readonly queue: AiQueueProducer,
  ) {}

  /** Stores the question as pending and queues the job; the answer is read by polling. */
  async ask(actor: Actor, input: HelpRequest): Promise<{ id: string }> {
    const tenantId = actor.tenantId;
    if (!tenantId || actor.role === 'PLATFORM') throw notFound();
    this.throttle.hit(`billing-help:${actor.userId}`, HELP_PER_USER_HOUR, HOUR_MS);
    const row = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.billingHelp.create({
        data: {
          tenantId,
          userId: actor.userId,
          question: input.question,
          ...(input.quote ? { quote: input.quote } : {}),
        },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'billing.help',
          entityType: 'BillingHelp',
          entityId: created.id,
        }),
      );
      return created;
    });
    try {
      await this.queue.enqueueHelp({ tenantId, helpId: row.id });
    } catch (error) {
      this.logger.warn(
        `could not queue help ${row.id}: ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.prisma.client.billingHelp.updateMany({
        where: { id: row.id, tenantId },
        data: { status: 'failed', failureReason: 'queue_unavailable', answeredAt: new Date() },
      });
    }
    return { id: row.id };
  }

  async get(actor: Actor, id: string): Promise<HelpView> {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const row = await this.prisma.client.billingHelp.findFirst({
      where: { id, tenantId: actor.tenantId },
    });
    if (!row) throw notFound();
    const answer = QuestionOutputSchema.safeParse(row.answer);
    return {
      id: row.id,
      question: row.question,
      status: row.status,
      answer: row.status === 'answered' && answer.success ? (answer.data as QuestionOutput) : null,
      createdAt: row.createdAt.toISOString(),
      answeredAt: row.answeredAt?.toISOString() ?? null,
    };
  }
}
