import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AiRuntime } from './ai/ai.runtime.js';
import { AlertsRuntime } from './alerts/alerts.runtime.js';
import { BillingRuntime } from './billing/billing.runtime.js';
import { loadWorkerConfig } from './config.js';
import { LeadRetentionScheduler } from './leads/lead-retention.scheduler.js';
import { ConfigScheduler } from './ingest/config-scheduler.js';
import { MqttIngestService } from './ingest/mqtt-ingest.service.js';
import { SilentScheduler } from './ingest/silent-scheduler.js';
import { WorkerModule } from './ingest/worker.module.js';

/** Device ingestion worker: `node dist/worker.js` (same image as the API, no HTTP server). */
async function bootstrap(): Promise<void> {
  const logger = new Logger('Worker');
  try {
    loadWorkerConfig(process.env, (message) => logger.warn(message)); // fail fast before anything connects
  } catch (error) {
    logger.error(error instanceof Error ? error.message : 'Invalid configuration');
    process.exit(1);
  }
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // Graceful shutdown in order: stop taking messages (finishing the current one and its ACK),
  // stop the silent check, and only then close the database.
  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.log(`${signal} received, shutting down`);
    try {
      await app.get(MqttIngestService).stop();
      await app.get(SilentScheduler).stop();
      await app.get(ConfigScheduler).stop();
      await app.get(LeadRetentionScheduler).stop();
      await app.get(AlertsRuntime).stop();
      await app.get(AiRuntime).stop();
      await app.get(BillingRuntime).stop();
      await app.close();
    } catch (error) {
      logger.error(error instanceof Error ? error.message : 'shutdown failed');
      process.exitCode = 1;
    }
    process.exit();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  logger.log('worker running (ingestion, alerts, mail, ai, billing)');
}

void bootstrap();
