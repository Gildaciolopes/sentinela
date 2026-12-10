import { SystemStatusSchema } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import type { HealthCheck } from '../src/health/checks/health-check.js';
import { HealthService } from '../src/health/health.service.js';
import { down, fakeCheck, hanging, up } from './fakes.js';

const service = (checks: HealthCheck[], timeoutMs = 50): HealthService =>
  new HealthService(checks, { timeoutMs }, '1.2.3');

describe('HealthService', () => {
  it('reports ok when every check is up', async () => {
    const status = await service([up('postgres'), up('redis'), up('mqtt')]).getStatus();

    expect(status.status).toBe('ok');
    expect(status.version).toBe('1.2.3');
    expect(status.services.map((s) => [s.name, s.state])).toEqual([
      ['postgres', 'up'],
      ['redis', 'up'],
      ['mqtt', 'up'],
    ]);
    for (const s of status.services) {
      expect(s.latencyMs).toBeGreaterThanOrEqual(0);
      expect(s.error).toBeUndefined();
    }
    expect(SystemStatusSchema.safeParse(status).success).toBe(true);
  });

  it('reports degraded when one check is down', async () => {
    const status = await service([
      up('postgres'),
      down('redis', 'connection refused'),
      up('mqtt'),
    ]).getStatus();

    expect(status.status).toBe('degraded');
    expect(status.services[0]?.state).toBe('up');
    expect(status.services[1]).toEqual({
      name: 'redis',
      state: 'down',
      latencyMs: null,
      error: 'connection refused',
    });
    expect(status.services[2]?.state).toBe('up');
  });

  it('cuts a hanging check at the timeout and reports it down', async () => {
    const started = performance.now();
    const status = await service([up('postgres'), up('redis'), hanging('mqtt')], 40).getStatus();
    const elapsed = performance.now() - started;

    expect(status.status).toBe('degraded');
    expect(status.services[2]).toMatchObject({ name: 'mqtt', state: 'down', latencyMs: null });
    expect(status.services[2]?.error).toMatch(/timed out after 40 ms/);
    expect(elapsed).toBeLessThan(1000);
  });

  it('runs checks in parallel', async () => {
    const slow = (name: 'postgres' | 'redis' | 'mqtt'): HealthCheck =>
      fakeCheck(name, () => new Promise<void>((resolve) => setTimeout(resolve, 80)));
    const started = performance.now();
    const status = await service([slow('postgres'), slow('redis'), slow('mqtt')], 500).getStatus();

    expect(status.status).toBe('ok');
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('reports a throwing check down with a sanitized error', async () => {
    const secret = 'postgresql://sentinela:hunter2@db:5432/sentinela';
    const throwing = fakeCheck('postgres', () => {
      throw new Error(`connect failed for ${secret}\n    at stack line ${'x'.repeat(400)}`);
    });
    const status = await service([throwing, up('redis'), up('mqtt')]).getStatus();

    const postgres = status.services[0];
    expect(postgres?.state).toBe('down');
    expect(postgres?.latencyMs).toBeNull();
    expect(postgres?.error).toBeDefined();
    expect(postgres?.error?.length).toBeLessThanOrEqual(200);
    expect(postgres?.error).not.toContain('hunter2');
    expect(postgres?.error).not.toContain('\n');
  });

  it('copes with non-Error rejections', async () => {
    const odd = fakeCheck('redis', () => Promise.reject(undefined));
    const status = await service([up('postgres'), odd, up('mqtt')]).getStatus();

    expect(status.services[1]).toMatchObject({ state: 'down', error: 'unknown error' });
  });
});
