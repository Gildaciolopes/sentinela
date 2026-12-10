import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG } from '../config.js';
import { CONFIG_QUEUE } from './config-logic.js';

/** Asks the worker to send a device its desired configuration. */
export interface ConfigJobs {
  enqueue(deviceId: string): Promise<void>;
}

/**
 * Producer of `device-config` jobs (used by the API after a change and by the worker on HELLO).
 * The job carries only the device id: the consumer loads the desired configuration itself, so a
 * job that waits in the queue always sends the latest version. A lost job is recovered by the
 * worker's 30 s sweep, so a failure to enqueue is logged and never fails the request.
 */
@Injectable()
export class BullConfigJobs implements ConfigJobs, OnModuleDestroy {
  private readonly logger = new Logger('ConfigJobs');
  readonly queue: Queue;

  constructor(@Inject(CONFIG) config: { redisUrl: string }) {
    this.queue = new Queue(CONFIG_QUEUE, { connection: redisConnection(config.redisUrl) });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
  }

  async enqueue(deviceId: string): Promise<void> {
    try {
      await this.queue.add(
        'send',
        { deviceId },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: { age: 600 },
          removeOnFail: { age: 86_400 },
        },
      );
    } catch (error) {
      this.logger.warn(
        `could not queue a config send for ${deviceId}: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
