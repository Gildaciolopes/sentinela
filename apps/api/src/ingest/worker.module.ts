import { Global, Module } from '@nestjs/common';
import { AiRuntime } from '../ai/ai.runtime.js';
import { AiBatchDirectory } from '../ai/ai-batch-directory.js';
import {
  AI_BATCH_CLIENT,
  AI_CLIENT,
  createAiBatchClient,
  createAiClient,
} from '../ai/client-factory.js';
import { PrismaAiStore } from '../ai/prisma-ai-store.js';
import { AiQueueProducer } from '../ai/queue.js';
import { PrismaWeeklyMail } from '../ai/weekly-mail.js';
import { AlarmBus } from '../alerts/alarm-bus.js';
import { AlarmChangeSink, AlertsRuntime, MailQueue } from '../alerts/alerts.runtime.js';
import { DigestPlanner, PrismaDigestStore } from '../alerts/digest.js';
import { RedisMailBudget } from '../alerts/mail-budget.js';
import { AlertPlanner } from '../alerts/planner.js';
import { BillingPlatformStore } from '../billing/billing-platform.store.js';
import { BillingRuntime } from '../billing/billing.runtime.js';
import { BillingEventProcessor } from '../billing/event-processor.js';
import { PricingService } from '../billing/pricing.service.js';
import { paymentProviderProviders } from '../billing/provider.factory.js';
import { PrismaPlannerStore } from '../alerts/prisma-planner-store.js';
import { PrismaMailSenderStore, PrismaMessageLoader } from '../alerts/prisma-mail.js';
import { RecipientsService } from '../alerts/recipients.js';
import { SweepDirectory } from '../alerts/sweep-directory.js';
import { CONFIG, loadWorkerConfig, type WorkerConfig } from '../config.js';
import { DbModule } from '../db/db.module.js';
import { MailerService } from '../notifications/mailer.service.js';
import { LeadRetentionScheduler } from '../leads/lead-retention.scheduler.js';
import { LeadsStore } from '../leads/leads.store.js';
import { BullConfigJobs } from '../devices/config-jobs.js';
import { ConfigScheduler } from './config-scheduler.js';
import { DeviceDirectory } from './device-directory.js';
import { MqttIngestService } from './mqtt-ingest.service.js';
import { PrismaConfigStore } from './prisma-config-store.js';
import { PrismaIngestStore } from './prisma-ingest-store.js';
import { SilentScheduler } from './silent-scheduler.js';

@Global()
@Module({
  providers: [{ provide: CONFIG, useFactory: () => loadWorkerConfig() }],
  exports: [CONFIG],
})
class WorkerConfigModule {}

/** The worker process: device ingestion, the alert pipeline and the mail sender. No HTTP, no auth. */
@Module({
  imports: [WorkerConfigModule, DbModule],
  providers: [
    DeviceDirectory,
    AlarmBus,
    AlarmChangeSink,
    PrismaIngestStore,
    PrismaConfigStore,
    BullConfigJobs,
    MqttIngestService,
    SilentScheduler,
    ConfigScheduler,
    LeadsStore,
    LeadRetentionScheduler,
    // Alert pipeline
    RecipientsService,
    SweepDirectory,
    PrismaPlannerStore,
    PrismaDigestStore,
    PrismaMailSenderStore,
    MailerService,
    RedisMailBudget,
    MailQueue,
    {
      provide: AlertPlanner,
      inject: [PrismaPlannerStore, MailQueue, CONFIG],
      useFactory: (store: PrismaPlannerStore, queue: MailQueue, config: WorkerConfig) =>
        new AlertPlanner(store, queue, {
          reminderIntervalMin: config.reminderIntervalMin,
          reminderMax: config.reminderMax,
        }),
    },
    {
      provide: DigestPlanner,
      inject: [PrismaDigestStore, MailQueue],
      useFactory: (store: PrismaDigestStore, queue: MailQueue) => new DigestPlanner(store, queue),
    },
    PrismaMessageLoader,
    AlertsRuntime,
    // AI (F9): the only place the model is called from
    AiQueueProducer,
    PrismaAiStore,
    PrismaWeeklyMail,
    {
      provide: AI_CLIENT,
      inject: [CONFIG],
      useFactory: (config: WorkerConfig) => createAiClient(config.aiMode),
    },
    AiBatchDirectory,
    {
      provide: AI_BATCH_CLIENT,
      inject: [CONFIG],
      useFactory: (config: WorkerConfig) => createAiBatchClient(config.aiMode),
    },
    AiRuntime,
    // Billing (F10): applies stored payment events, turns cycles
    BillingPlatformStore,
    PricingService,
    ...paymentProviderProviders,
    BillingEventProcessor,
    BillingRuntime,
  ],
})
export class WorkerModule {}
