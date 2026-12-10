import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { CONFIG, type DbConfig } from '../config.js';
import { createAppClient, type AppClient } from './clients.js';

/**
 * The application database client. Queries on tenant-owned models without a `tenantId` condition
 * throw `TenantScopeError`. Use `prisma.client`; transactions via `prisma.client.$transaction`.
 */
@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client: AppClient;

  constructor(@Inject(CONFIG) config: DbConfig) {
    this.client = createAppClient(config.databaseUrl);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
