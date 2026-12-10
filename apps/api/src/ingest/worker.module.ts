import { Global, Module } from '@nestjs/common';
import { CONFIG, loadWorkerConfig } from '../config.js';
import { DbModule } from '../db/db.module.js';
import { DeviceDirectory } from './device-directory.js';
import { MqttIngestService } from './mqtt-ingest.service.js';
import { PrismaIngestStore } from './prisma-ingest-store.js';
import { SilentScheduler } from './silent-scheduler.js';

@Global()
@Module({
  providers: [{ provide: CONFIG, useFactory: () => loadWorkerConfig() }],
  exports: [CONFIG],
})
class WorkerConfigModule {}

/** The ingestion process: no controllers, no HTTP, no auth. */
@Module({
  imports: [WorkerConfigModule, DbModule],
  providers: [DeviceDirectory, PrismaIngestStore, MqttIngestService, SilentScheduler],
})
export class WorkerModule {}
