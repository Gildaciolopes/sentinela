import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG, type WorkerConfig } from '../config.js';
import { PrismaIngestStore } from './prisma-ingest-store.js';
import { SilentCheck } from './silent-check.js';

const QUEUE = 'device-silent';
const SCHEDULER_ID = 'device-silent-check';

/**
 * Runs the silent check as a BullMQ repeatable job. `upsertJobScheduler` with a fixed id keeps a
 * single schedule in Redis however many workers start, and the job runs in one of them at a time.
 */
@Injectable()
export class SilentScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger('SilentCheck');
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(PrismaIngestStore) private readonly store: PrismaIngestStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const check = new SilentCheck(this.store, this.config.silentAfterS, this.logger);
    const connection = redisConnection(this.config.redisUrl);
    this.queue = new Queue(QUEUE, { connection });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
    await this.queue.upsertJobScheduler(
      SCHEDULER_ID,
      { every: this.config.silentCheckS * 1000 },
      { name: 'check', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );
    this.worker = new Worker(
      QUEUE,
      async () => {
        const opened = await check.run();
        if (opened > 0) this.logger.log(`opened ${opened} DEVICE_SILENT alarm(s)`);
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('error', (e) => this.logger.error(`worker error: ${e.message}`));
    this.worker.on('failed', (_job, e) => this.logger.error(`silent check failed: ${e.message}`));
    this.logger.log(
      `silent check every ${this.config.silentCheckS}s, limit ${this.config.silentAfterS}s`,
    );
  }

  /** Called by the worker on SIGTERM: lets a running check finish, then closes Redis. */
  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
