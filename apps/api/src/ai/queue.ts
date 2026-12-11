import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG } from '../config.js';

export const AI_QUEUE = 'ai';
export const AI_MODE_KEY = 'sentinela:ai:mode';

export interface DiagnoseJob {
  tenantId: string;
  alarmId: string;
}
export interface QuestionJob {
  tenantId: string;
  questionId: string;
}
export interface HelpJob {
  tenantId: string;
  helpId: string;
}
export interface WeeklySiteJob {
  tenantId: string;
  siteId: string;
  /** Monday of the reported week, `YYYY-MM-DD` in the site's zone. */
  weekStart: string;
  /**
   * Set by the batch fallback when the batch answer was unusable: the job starts on the next model
   * up (one call). Without escalation it is the usual single call on the routed model.
   */
  escalate?: boolean;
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
  private readonly redisUrl: string;
  private redis?: Redis;

  constructor(@Inject(CONFIG) config: { redisUrl: string }) {
    this.redisUrl = config.redisUrl;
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

  /** A checkout help question (billing): a person is waiting, so it has the question priority. */
  async enqueueHelp(job: HelpJob): Promise<void> {
    await this.queue.add('answer-help', job, {
      jobId: `help-${job.helpId}`,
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

  /** The worker announces its AI mode; the platform endpoint (and the e2e suite) reads it back. */
  async publishMode(mode: string): Promise<void> {
    await this.connection().set(AI_MODE_KEY, mode);
  }

  /** The mode the worker last announced, or null when none has (worker never started). */
  async readMode(): Promise<string | null> {
    return this.connection().get(AI_MODE_KEY);
  }

  private connection(): Redis {
    if (!this.redis) {
      this.redis = new Redis(this.redisUrl, { maxRetriesPerRequest: 2 });
      this.redis.on('error', () => undefined); // surfaced through the failed command instead
    }
    return this.redis;
  }

  async onModuleDestroy(): Promise<void> {
    this.redis?.disconnect();
    await this.queue.close();
  }
}
