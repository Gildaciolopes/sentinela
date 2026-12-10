import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG, type WorkerConfig } from '../config.js';
import { LeadsStore } from './leads.store.js';

const QUEUE = 'lead-retention';
const SCHEDULER_ID = 'lead-retention-daily';
/** Every day at 03:17 server time. */
const DAILY = '17 3 * * *';

/**
 * The privacy page's retention promise, enforced: leads older than 24 months and waitlist entries
 * nobody confirmed within 30 days are deleted. A BullMQ repeatable job (one schedule in Redis
 * however many workers start); every run is idempotent.
 */
@Injectable()
export class LeadRetentionScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger('LeadRetention');
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    @Inject(CONFIG) private readonly config: Pick<WorkerConfig, 'redisUrl'>,
    @Inject(LeadsStore) private readonly store: LeadsStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const connection = redisConnection(this.config.redisUrl);
    this.queue = new Queue(QUEUE, { connection });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
    await this.queue.upsertJobScheduler(
      SCHEDULER_ID,
      { pattern: DAILY },
      { name: 'purge', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );
    this.worker = new Worker(
      QUEUE,
      async () => {
        const deleted = await this.store.purgeExpired();
        if (deleted > 0) this.logger.log(`deleted ${deleted} expired lead(s)`);
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('error', (e) => this.logger.error(`worker error: ${e.message}`));
    this.worker.on('failed', (_job, e) => this.logger.error(`lead retention failed: ${e.message}`));
    this.logger.log(`lead retention daily (${DAILY})`);
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
