import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SystemStatusSchema } from '@sentinela/schemas';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { HEALTH_CHECKS, type HealthCheck } from '../src/health/checks/health-check.js';
import { HealthController } from '../src/health/health.controller.js';
import { APP_VERSION, HEALTH_OPTIONS, HealthService } from '../src/health/health.service.js';
import { down, up } from './fakes.js';

let app: INestApplication | undefined;

async function start(checks: HealthCheck[]): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [
      HealthService,
      { provide: HEALTH_CHECKS, useValue: checks },
      { provide: HEALTH_OPTIONS, useValue: { timeoutMs: 50 } },
      { provide: APP_VERSION, useValue: '0.1.0' },
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /health', () => {
  it('returns 200 with the status when everything is up', async () => {
    const server = await start([up('postgres'), up('redis'), up('mqtt')]);

    const res = await request(server.getHttpServer()).get('/health');

    expect(res.status).toBe(200);
    const body = SystemStatusSchema.parse(res.body);
    expect(body.status).toBe('ok');
  });

  it('returns 503 with the status when a dependency is down', async () => {
    const server = await start([up('postgres'), down('redis', 'ECONNREFUSED'), up('mqtt')]);

    const res = await request(server.getHttpServer()).get('/health');

    expect(res.status).toBe(503);
    const body = SystemStatusSchema.parse(res.body);
    expect(body.status).toBe('degraded');
    expect(body.services[1]).toMatchObject({ name: 'redis', state: 'down', latencyMs: null });
  });

  it('returns 503 with three down services when nothing is reachable', async () => {
    const server = await start([down('postgres', 'a'), down('redis', 'b'), down('mqtt', 'c')]);

    const res = await request(server.getHttpServer()).get('/health');

    expect(res.status).toBe(503);
    expect(SystemStatusSchema.parse(res.body).services.every((s) => s.state === 'down')).toBe(true);
  });
});
