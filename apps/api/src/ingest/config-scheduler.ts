import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG, type WorkerConfig } from '../config.js';
import { CONFIG_QUEUE, CONFIG_SWEEP_EVERY_MS } from '../devices/config-logic.js';
import { MqttIngestService } from './mqtt-ingest.service.js';

const SCHEDULER_ID = 'device-config-sweep';

/**
 * Consumer of the `device-config` queue: `send` jobs (queued by the API after a change and by the
 * worker on a HELLO mismatch) publish CONFIG at once; the repeatable `sweep` job resends to
 * online devices that have not answered. Like the silent check, one schedule exists in Redis
 * however many workers run.
 */
@Injectable()
export class ConfigScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger('DeviceConfig');
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(MqttIngestService) private readonly mqtt: MqttIngestService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const sender = this.mqtt.configSender;
    const connection = redisConnection(this.config.redisUrl);
    this.queue = new Queue(CONFIG_QUEUE, { connection });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
    await this.queue.upsertJobScheduler(
      SCHEDULER_ID,
      { every: CONFIG_SWEEP_EVERY_MS },
      { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );
    this.worker = new Worker(
      CONFIG_QUEUE,
      async (job) => {
        if (job.name === 'sweep') {
          const sent = await sender.sweep();
          if (sent > 0) this.logger.log(`resent the configuration to ${sent} device(s)`);
        } else if (job.name === 'send') {
          const deviceId = (job.data as { deviceId?: unknown }).deviceId;
          if (typeof deviceId === 'string') await sender.trigger(deviceId);
        }
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('error', (e) => this.logger.error(`worker error: ${e.message}`));
    this.worker.on('failed', (job, e) =>
      this.logger.error(`config job ${job?.name ?? '?'} failed: ${e.message}`),
    );
    this.logger.log(`configuration resend sweep every ${CONFIG_SWEEP_EVERY_MS / 1000}s`);
  }

  /** Called by the worker on SIGTERM: lets a running job finish, then closes Redis. */
  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
