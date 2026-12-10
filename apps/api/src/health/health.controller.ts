import { Controller, Get, HttpException, HttpStatus, Inject } from '@nestjs/common';
import type { SystemStatus } from '@sentinela/schemas';
import { Public } from '../auth/actor.js';
import { HealthService } from './health.service.js';

@Public()
@Controller('health')
export class HealthController {
  constructor(@Inject(HealthService) private readonly health: HealthService) {}

  /** 200 when every dependency is up, 503 otherwise; the body is the status in both cases. */
  @Get()
  async get(): Promise<SystemStatus> {
    const status = await this.health.getStatus();
    if (status.status !== 'ok') {
      throw new HttpException(status, HttpStatus.SERVICE_UNAVAILABLE);
    }
    return status;
  }
}
