import { Module } from '@nestjs/common';
import { readVersion } from '../version.js';
import { HEALTH_CHECKS, type HealthCheck } from './checks/health-check.js';
import { MqttCheck } from './checks/mqtt.check.js';
import { PostgresCheck } from './checks/postgres.check.js';
import { RedisCheck } from './checks/redis.check.js';
import { HealthController } from './health.controller.js';
import {
  APP_VERSION,
  DEFAULT_HEALTH_OPTIONS,
  HEALTH_OPTIONS,
  HealthService,
} from './health.service.js';

@Module({
  controllers: [HealthController],
  providers: [
    PostgresCheck,
    RedisCheck,
    MqttCheck,
    {
      provide: HEALTH_CHECKS,
      // Order matches SERVICE_NAMES in @sentinela/schemas.
      useFactory: (postgres: PostgresCheck, redis: RedisCheck, mqtt: MqttCheck): HealthCheck[] => [
        postgres,
        redis,
        mqtt,
      ],
      inject: [PostgresCheck, RedisCheck, MqttCheck],
    },
    { provide: HEALTH_OPTIONS, useValue: DEFAULT_HEALTH_OPTIONS },
    { provide: APP_VERSION, useFactory: readVersion },
    HealthService,
  ],
})
export class HealthModule {}
