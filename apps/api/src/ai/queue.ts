import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG } from '../config.js';

export const AI_QUEUE = 'ai';

export interface DiagnoseJob {
  tenantId: string;
  alarmId: string;
}
export interface QuestionJob {
  tenantId: string;
  questionId: string;
}
export interface WeeklySiteJob {
  tenantId: string;
  siteId: string;
  /** Monday of the reported week, `YYYY-MM-DD` in the site's zone. */
  weekStart: string;
}

/** Alarm codes that get a diagnosis. */
export const DIAGNOSED_CODES: readonly string[] = [
  'ANOMALY',
  'TEMP_HIGH',
  'TEMP_LOW',
  'POWER_LOSS',
];

/** BullMQ priorities (lower first): a person waiting beats background work. */
export const AI_PRIORITY = { question: 5, diagnose: 10, weekly: 20 } as const;

const retry = { attempts: 3, backoff: { type: 'exponential', delay: 30_000 } } as const;
const keep = { removeOnComplete: { age: 86_400 }, removeOnFail: { age: 7 * 86_400 } } as const;

/**
 * Producer of `ai` jobs, for the worker (alarm announcements, the weekly sweep) and the API
 * (questions). The model is never called from here: only the worker consumes the queue.
 * Deterministic job ids make a repeated enqueue a no-op.
 */
@Injectable()
export class AiQueueProducer implements OnModuleDestroy {
  private readonly logger = new Logger('AiQueue');
  readonly queue: Queue;

  constructor(@Inject(CONFIG) config: { redisUrl: string }) {
    this.queue = new Queue(AI_QUEUE, { connection: redisConnection(config.redisUrl) });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
  }

  async enqueueDiagnose(job: DiagnoseJob): Promise<void> {
    await this.queue.add('diagnose', job, {
      jobId: `diagnose-${job.alarmId}`,
      priority: AI_PRIORITY.diagnose,
      ...retry,
      ...keep,
    });
  }

  async enqueueQuestion(job: QuestionJob): Promise<void> {
    await this.queue.add('answer-question', job, {
      jobId: `question-${job.questionId}`,
      priority: AI_PRIORITY.question,
      ...retry,
      ...keep,
    });
  }

  async enqueueWeekly(job: WeeklySiteJob): Promise<void> {
    await this.queue.add('weekly-site', job, {
      jobId: `weekly-${job.siteId}-${job.weekStart}`,
      priority: AI_PRIORITY.weekly,
      ...retry,
      ...keep,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
