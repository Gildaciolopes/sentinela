import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Worker } from 'bullmq';
import { redisConnection } from '../common/redis-connection.js';
import { CONFIG, type WorkerConfig } from '../config.js';
import { AiBatchDirectory } from './ai-batch-directory.js';
import { AI_BATCH_CLIENT, AI_CLIENT } from './client-factory.js';
import type { AiBatchClient, AiClient, AiTask } from './client.js';
import { AiJobs } from './jobs.js';
import { PrismaAiStore } from './prisma-ai-store.js';
import {
  AI_QUEUE,
  AiQueueProducer,
  type DiagnoseJob,
  type HelpJob,
  type QuestionJob,
  type WeeklySiteJob,
} from './queue.js';
import { AiRunner } from './runner.js';
import type { ModelRouting } from './routing.js';
import { PrismaWeeklyMail } from './weekly-mail.js';
import { WeeklyBatch } from './weekly-batch.js';

const FIXTURE_MODELS: Record<AiTask, string> = {
  diagnosis: 'fixture',
  question: 'fixture',
  help: 'fixture',
  weekly_report: 'fixture',
};

const describeRouting = (r: ModelRouting): string =>
  `models ${Object.entries(r.models)
    .map(([task, model]) => `${task}=${model}`)
    .join(' ')}, escalation ${r.escalation ? 'on' : 'off'}`;

/**
 * The only place the model is called from: a BullMQ consumer of the `ai` queue in the worker
 * process. Low priority, concurrency 2. Alarms and notifications never wait for it: the alarm
 * announcement only enqueues a job, and a failing or disabled AI changes nothing else.
 */
@Injectable()
export class AiRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Ai');
  private worker?: Worker;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(AI_CLIENT) private readonly client: AiClient | null,
    @Inject(PrismaAiStore) private readonly store: PrismaAiStore,
    @Inject(PrismaWeeklyMail) private readonly weeklyMail: PrismaWeeklyMail,
    @Inject(AiQueueProducer) private readonly producer: AiQueueProducer,
    @Inject(AiBatchDirectory) private readonly batchDirectory: AiBatchDirectory,
    @Inject(AI_BATCH_CLIENT) private readonly batchClient: AiBatchClient | null,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const client = this.client;
    // Fixture replay is not routed: it answers as `fixture` and never escalates.
    const routing: ModelRouting =
      client?.mode === 'fixture'
        ? { models: FIXTURE_MODELS, escalation: false }
        : { models: this.config.aiModels, escalation: this.config.aiEscalation };
    const runner = client
      ? new AiRunner(client, this.store, this.config.aiTenantMonthlyBudgetUsd, this.logger, routing)
      : null;
    // Live only: fixture replay never batches (CI and e2e keep the per-site path), and the checks
    // compare against live facts, which recorded answers were not written for.
    const live = client?.mode === 'live';
    const batch =
      runner && live && this.batchClient
        ? new WeeklyBatch(
            this.store,
            this.store,
            this.batchDirectory,
            this.batchClient,
            runner,
            this.store,
            this.weeklyMail,
            this.producer,
            routing.models.weekly_report,
            { factChecks: true, log: this.logger },
          )
        : undefined;
    const jobs =
      client && runner
        ? new AiJobs(this.store, runner, routing.models, this.weeklyMail, this.producer, {
            factChecks: live,
            ...(batch ? { batch, batchSubmit: this.config.aiWeeklyBatch } : {}),
          })
        : null;

    try {
      await this.producer.publishMode(this.config.aiMode);
    } catch (error) {
      this.logger.warn(`could not announce the AI mode: ${(error as Error).message}`);
    }

    await this.producer.queue.upsertJobScheduler(
      'weekly-sweep',
      { pattern: '5 * * * *' },
      { name: 'weekly-sweep', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );

    if (batch) {
      await this.producer.queue.upsertJobScheduler(
        'batch-poll',
        { pattern: '*/10 * * * *' },
        { name: 'batch-poll', opts: { removeOnComplete: true, removeOnFail: 20 } },
      );
    }

    this.worker = new Worker(
      AI_QUEUE,
      async (job) => {
        const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        if (!jobs) {
          // AI_MODE=off: nothing is called. A question must not stay pending forever.
          if (job.name === 'answer-help') {
            const d = job.data as HelpJob;
            await this.store.finishHelp(
              d.tenantId,
              d.helpId,
              'failed',
              null,
              'ai_disabled',
              new Date(),
            );
          }
          if (job.name === 'answer-question') {
            const d = job.data as QuestionJob;
            await this.store.finishQuestion(
              d.tenantId,
              d.questionId,
              'failed',
              null,
              'ai_disabled',
              new Date(),
            );
          }
          return;
        }
        if (job.name === 'diagnose') {
          this.logger.log(
            `diagnose ${await jobs.diagnose(job.data as DiagnoseJob, final, job.attemptsMade)}`,
          );
        } else if (job.name === 'answer-question') {
          this.logger.log(
            `question ${await jobs.answer(job.data as QuestionJob, final, new Date(), job.attemptsMade)}`,
          );
        } else if (job.name === 'answer-help') {
          this.logger.log(
            `help ${await jobs.help(job.data as HelpJob, final, new Date(), job.attemptsMade)}`,
          );
        } else if (job.name === 'weekly-site') {
          this.logger.log(
            `weekly report ${await jobs.weeklySite(job.data as WeeklySiteJob, final, job.attemptsMade)}`,
          );
        } else if (job.name === 'weekly-sweep') {
          const queued = await jobs.weeklySweep(new Date());
          if (queued > 0) this.logger.log(`queued ${queued} weekly report(s)`);
        } else if (job.name === 'batch-poll') {
          const done = await jobs.pollBatches(new Date());
          if (done > 0) this.logger.log(`weekly batch: finished ${done} batch(es)`);
        }
      },
      { connection: redisConnection(this.config.redisUrl), concurrency: 2 },
    );
    this.worker.on('error', (e) => this.logger.error(`ai worker error: ${e.message}`));
    this.worker.on('failed', (job, e) =>
      this.logger.warn(
        `ai job ${job?.name ?? '?'} ${job?.id ?? '?'} failed (attempt ${job?.attemptsMade ?? 0}): ${e.message}`,
      ),
    );
    this.logger.log(
      `ai: mode ${this.config.aiMode}${client ? `, ${describeRouting(routing)}` : ''}, tenant budget $${this.config.aiTenantMonthlyBudgetUsd}/month${batch ? `, weekly batch ${this.config.aiWeeklyBatch ? 'on' : 'off'}` : ''}`,
    );
  }

  /** Called by the worker on SIGTERM: lets the running job finish. */
  async stop(): Promise<void> {
    await this.worker?.close();
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}
