import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import { CONFIG, type Config } from '../../config.js';
import type { HealthCheck } from './health-check.js';

@Injectable()
export class PostgresCheck implements HealthCheck, OnModuleDestroy {
  readonly name = 'postgres';
  private readonly pool: pg.Pool;

  constructor(@Inject(CONFIG) config: Config) {
    this.pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 2,
      connectionTimeoutMillis: 1500,
      // A hung query (half-open TCP) must release its client instead of pinning the pool.
      query_timeout: 1500,
      keepAlive: true,
      idleTimeoutMillis: 10_000,
    });
    // Idle clients can emit errors when the server goes away; they must not crash the process.
    this.pool.on('error', () => undefined);
  }

  async run(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
