import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { CONFIG, type Config } from '../../config.js';
import type { HealthCheck } from './health-check.js';

@Injectable()
export class RedisCheck implements HealthCheck, OnModuleDestroy {
  readonly name = 'redis';
  private readonly client: Redis;

  constructor(@Inject(CONFIG) config: Config) {
    this.client = new Redis(config.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 1500,
      // Keep retrying in the background so the API boots while Redis is down and recovers later.
      retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
    });
    // Without a listener, connection errors would be thrown as unhandled 'error' events.
    this.client.on('error', () => undefined);
  }

  async run(): Promise<void> {
    await this.client.ping();
  }

  onModuleDestroy(): void {
    this.client.disconnect();
  }
}
