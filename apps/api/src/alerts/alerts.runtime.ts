import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { AiQueueProducer } from '../ai/queue.js';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG, type WorkerConfig } from '../config.js';
import { MailerService } from '../notifications/mailer.service.js';
import { AlarmBus } from './alarm-bus.js';
import { DigestPlanner } from './digest.js';
import { RedisMailBudget } from './mail-budget.js';
import { MailSender } from './mail-sender.js';
import {
  alarmEventJobId,
  AlertPlanner,
  type AlarmEventJob,
  type AlarmEventType,
  type MailQueuePort,
  type QueuedNotification,
} from './planner.js';
import { PrismaMailSenderStore, PrismaMessageLoader } from './prisma-mail.js';
import { MAIL_PRIORITY } from './schedule.js';
import { SweepDirectory } from './sweep-directory.js';
import { ReminderSweep } from './sweeps.js';

const EVENTS = 'alarm-events';
const MAIL = 'mail';
const SWEEPS = 'alert-sweeps';

/** Producer of `mail` jobs: the job id is the notification id, so a second add is a no-op. */
@Injectable()
export class MailQueue implements MailQueuePort, OnModuleDestroy {
  private readonly logger = new Logger('MailQueue');
  readonly queue: Queue;

  constructor(@Inject(CONFIG) config: WorkerConfig) {
    this.queue = new Queue(MAIL, { connection: redisConnection(config.redisUrl) });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
  }

  async enqueue(n: QueuedNotification): Promise<void> {
    await this.queue.add(
      n.kind,
      { tenantId: n.tenantId, notificationId: n.id },
      {
        jobId: n.id,
        priority: MAIL_PRIORITY[n.kind],
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 86_400 },
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}

/**
 * What the ingestion store calls after it commits an alarm transition: queue the notification
 * planning (`alarm-events`, deterministic job id) and tell dashboards (Redis pub/sub). It never
 * throws: the alarm is already stored, and the 5-minute sweep recovers a transition whose job was lost.
 */
@Injectable()
export class AlarmChangeSink implements OnModuleDestroy {
  private readonly logger = new Logger('AlarmEvents');
  private readonly queue: Queue;
  private readonly aiEnabled: boolean;

  constructor(
    @Inject(CONFIG) config: WorkerConfig,
    @Inject(AlarmBus) private readonly bus: AlarmBus,
    @Inject(AiQueueProducer) private readonly ai: AiQueueProducer,
  ) {
    this.aiEnabled = config.aiMode !== 'off';
    this.queue = new Queue(EVENTS, { connection: redisConnection(config.redisUrl) });
    this.queue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
  }

  async changed(type: AlarmEventType, tenantId: string, alarmId: string): Promise<void> {
    const job: AlarmEventJob = { type, tenantId, alarmId };
    try {
      await this.queue.add(type, job, {
        jobId: alarmEventJobId(type, alarmId),
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { age: 86_400 },
        removeOnFail: { age: 86_400 },
      });
    } catch (error) {
      this.logger.error(
        `could not queue ${type} event of alarm ${alarmId}: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
    await this.bus.publish(tenantId, { type, alarmId });
    // The diagnosis is asked for after everything the people need was queued, in its own
    // low-priority queue; whatever happens here never touches the alarm or its notifications.
    if (type === 'opened' && this.aiEnabled) {
      await this.ai.enqueueDiagnose({ tenantId, alarmId }).catch((error: unknown) => {
        this.logger.warn(
          `could not queue the diagnosis of alarm ${alarmId}: ${error instanceof Error ? error.message : 'error'}`,
        );
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}

/** The consumers: `alarm-events`, `mail` (rate limited) and the repeatable sweeps. */
@Injectable()
export class AlertsRuntime implements OnApplicationBootstrap {
  private readonly logger = new Logger('Alerts');
  private readonly workers: Worker[] = [];
  private sweepQueue?: Queue;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(AlertPlanner) private readonly planner: AlertPlanner,
    @Inject(DigestPlanner) private readonly digest: DigestPlanner,
    @Inject(SweepDirectory) private readonly directory: SweepDirectory,
    @Inject(MailQueue) private readonly mailQueue: MailQueue,
    @Inject(PrismaMailSenderStore) private readonly senderStore: PrismaMailSenderStore,
    @Inject(PrismaMessageLoader) private readonly loader: PrismaMessageLoader,
    @Inject(MailerService) private readonly mailer: MailerService,
    @Inject(RedisMailBudget) private readonly budget: RedisMailBudget,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const connection = redisConnection(this.config.redisUrl);
    const watch = (w: Worker, name: string): Worker => {
      w.on('error', (e) => this.logger.error(`${name} worker error: ${e.message}`));
      w.on('failed', (job, e) =>
        this.logger.warn(
          `${name} job ${job?.id ?? '?'} failed (attempt ${job?.attemptsMade ?? 0}): ${e.message}`,
        ),
      );
      this.workers.push(w);
      return w;
    };

    watch(
      new Worker<AlarmEventJob>(
        EVENTS,
        async (job) => void (await this.planner.handleEvent(job.data)),
        {
          connection,
          concurrency: 4,
        },
      ),
      EVENTS,
    );

    const sender = new MailSender(
      this.senderStore,
      this.loader,
      this.mailer,
      this.budget,
      this.logger,
    );
    watch(
      new Worker<{ tenantId: string; notificationId: string }>(
        MAIL,
        async (job) => {
          const attempts = job.opts.attempts ?? 1;
          await sender.process(
            job.data.tenantId,
            job.data.notificationId,
            job.attemptsMade + 1 >= attempts,
          );
        },
        {
          connection,
          concurrency: 2,
          // The global send rate. BullMQ applies it across all workers of the queue.
          limiter: { max: this.config.mailRatePerMinute, duration: 60_000 },
        },
      ),
      MAIL,
    );

    const sweep = new ReminderSweep(this.directory, this.planner, this.mailQueue, this.logger);
    this.sweepQueue = new Queue(SWEEPS, { connection });
    this.sweepQueue.on('error', (e) => this.logger.error(`queue error: ${e.message}`));
    const jobOpts = { removeOnComplete: true, removeOnFail: 20 };
    await this.sweepQueue.upsertJobScheduler(
      'reminder-sweep',
      { every: 5 * 60_000 },
      { name: 'reminders', opts: jobOpts },
    );
    await this.sweepQueue.upsertJobScheduler(
      'digest-sweep',
      { pattern: '0 * * * *' },
      { name: 'digest', opts: jobOpts },
    );
    watch(
      new Worker(
        SWEEPS,
        async (job) => {
          if (job.name === 'reminders') await sweep.run();
          else if (job.name === 'digest') {
            const created = await this.digest.plan(new Date());
            if (created > 0) this.logger.log(`planned ${created} digest(s)`);
          }
        },
        { connection, concurrency: 1 },
      ),
      SWEEPS,
    );
    this.logger.log(
      `alerts: reminders every ${this.config.reminderIntervalMin} min (max ${this.config.reminderMax}), ` +
        `mail ${this.config.mailRatePerMinute}/min, daily cap ${this.config.mailDailyCap}`,
    );
  }

  /** Called by the worker on SIGTERM: lets running jobs finish, then closes Redis. */
  async stop(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close()));
    await this.sweepQueue?.close();
  }
}
