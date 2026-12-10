import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { CONFIG, type DbConfig } from '../config.js';
import { createSystemClient, type PrismaClient } from './clients.js';

/**
 * UNSCOPED database client: it bypasses the tenant safety net. Importing this file is restricted
 * to an allow-list (test/system-client-usage.test.ts): the Better Auth adapter, the session guard
 * (the actor is unknown until the user row is read), platform routes, token-based invitation
 * lookup/accept, and the seed. Every use must say why it needs to be unscoped.
 */
@Injectable()
export class SystemPrismaService implements OnModuleDestroy {
  readonly client: PrismaClient;

  constructor(@Inject(CONFIG) config: DbConfig) {
    this.client = createSystemClient(config.databaseUrl);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
