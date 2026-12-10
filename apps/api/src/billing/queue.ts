import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG } from '../config.js';

export const BILLING_QUEUE = 'billing-events';

export interface BillingEventJob {
  /** The id of our BillingEvent row (not the provider's). */
  eventId: string;
}

/** Retried with backoff: a transient database or gateway error must not lose a payment event. */
export const BILLING_JOB_OPTIONS = {
  attempts: 6,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: { age: 86_400 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

/** The API side: it only enqueues. The worker process consumes (src/billing/billing.runtime.ts). */
@Injectable()
export class BillingQueueProducer implements OnModuleDestroy {
  private readonly logger = new Logger('BillingQueue');
  readonly queue: Queue;

  constructor(@Inject(CONFIG) config: { redisUrl: string }) {
    this.queue = new Queue(BILLING_QUEUE, { connection: redisConnection(config.redisUrl) });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
  }

  /** The job id is the event id: queueing the same event twice is a no-op. */
  async enqueue(eventId: string): Promise<void> {
    await this.queue.add('process-event', { eventId } satisfies BillingEventJob, {
      jobId: eventId,
      ...BILLING_JOB_OPTIONS,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
