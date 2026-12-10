import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG, type WorkerConfig } from '../config.js';
import { BillingPlatformStore } from './billing-platform.store.js';
import { BillingEventProcessor } from './event-processor.js';
import { BILLING_QUEUE, type BillingEventJob } from './queue.js';

/**
 * The worker side of billing: consumes `billing-events` one job at a time (so events of one
 * subscription are applied in the order the queue hands them over, and the processor itself is
 * order-tolerant for the rest) and runs a periodic sweep that turns billing cycles and replays
 * events whose queue job was lost.
 */
@Injectable()
export class BillingRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Billing');
  private worker?: Worker;
  private queue?: Queue;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(BillingEventProcessor) private readonly processor: BillingEventProcessor,
    @Inject(BillingPlatformStore) private readonly store: BillingPlatformStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const connection = redisConnection(this.config.redisUrl);
    this.queue = new Queue(BILLING_QUEUE, { connection });
    this.queue.on('error', (e) => this.logger.error(`billing queue error: ${e.message}`));
    await this.queue.upsertJobScheduler(
      'billing-sweep',
      { pattern: '*/10 * * * *' },
      { name: 'billing-sweep', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );

    this.worker = new Worker(
      BILLING_QUEUE,
      async (job) => {
        if (job.name === 'billing-sweep') {
          const r = await this.processor.sweep(new Date());
          if (r.cycles > 0 || r.replayed > 0 || r.reconciled > 0 || r.flagged > 0) {
            this.logger.log(
              `sweep: ${r.cycles} cycle(s) turned, ${r.replayed} event(s) replayed, ${r.reconciled} change(s) reconciled, ${r.flagged} flagged`,
            );
          }
          return;
        }
        const { eventId } = job.data as BillingEventJob;
        this.logger.log(`event ${eventId}: ${await this.processor.process(eventId)}`);
      },
      { connection: redisConnection(this.config.redisUrl), concurrency: 1 },
    );
    this.worker.on('error', (e) => this.logger.error(`billing worker error: ${e.message}`));
    this.worker.on('failed', (job, e) => {
      this.logger.warn(
        `billing job ${job?.name ?? '?'} failed (attempt ${job?.attemptsMade ?? 0}): ${e.message}`,
      );
      const last = job && job.attemptsMade >= (job.opts.attempts ?? 1);
      if (job?.name === 'process-event' && last) {
        // Retries are over: record why, so the event does not stay "pending" forever.
        const { eventId } = job.data as BillingEventJob;
        void this.store.finishEvent(eventId, { error: 'processing_failed' }).catch(() => undefined);
      }
    });
    this.logger.log(`billing: provider ${this.config.billing.provider}`);
  }

  async stop(): Promise<void> {
    await this.worker?.close();
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
