import { describe, expect, it } from 'vitest';
import {
  SystemStatusSchema,
  WebStatusSchema,
  deriveOverall,
  type SystemStatus,
} from '../src/index.js';

const up = (name: 'postgres' | 'redis' | 'mqtt') => ({ name, state: 'up' as const, latencyMs: 3 });
const ok: SystemStatus = {
  status: 'ok',
  version: '0.1.0',
  timestamp: '2026-12-10T12:00:00.000Z',
  services: [up('postgres'), up('redis'), up('mqtt')],
};

describe('deriveOverall', () => {
  it('is ok only when all services are up', () => {
    expect(deriveOverall(ok.services)).toBe('ok');
    expect(deriveOverall([{ state: 'up' }, { state: 'down' }])).toBe('degraded');
    expect(deriveOverall([])).toBe('degraded');
  });
});

describe('SystemStatusSchema', () => {
  it('accepts a healthy status', () => {
    expect(SystemStatusSchema.parse(ok)).toEqual(ok);
  });

  it('accepts a degraded status with a down service', () => {
    const degraded = {
      ...ok,
      status: 'degraded',
      services: [
        { name: 'postgres', state: 'down', latencyMs: null, error: 'timeout' },
        up('redis'),
        up('mqtt'),
      ],
    };
    expect(SystemStatusSchema.safeParse(degraded).success).toBe(true);
  });

  it('rejects ok when a service is down', () => {
    const lying = {
      ...ok,
      services: [{ name: 'postgres', state: 'down', latencyMs: null }, up('redis'), up('mqtt')],
    };
    expect(SystemStatusSchema.safeParse(lying).success).toBe(false);
  });

  it('rejects missing, extra or reordered services', () => {
    expect(SystemStatusSchema.safeParse({ ...ok, services: ok.services.slice(0, 2) }).success).toBe(
      false,
    );
    expect(
      SystemStatusSchema.safeParse({ ...ok, services: [up('redis'), up('postgres'), up('mqtt')] })
        .success,
    ).toBe(false);
  });

  it('rejects latency inconsistent with state', () => {
    const bad = {
      ...ok,
      services: [{ name: 'postgres', state: 'up', latencyMs: null }, up('redis'), up('mqtt')],
    };
    expect(SystemStatusSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a non-ISO timestamp and unknown services', () => {
    expect(SystemStatusSchema.safeParse({ ...ok, timestamp: 'yesterday' }).success).toBe(false);
    expect(
      SystemStatusSchema.safeParse({
        ...ok,
        services: [up('postgres'), up('redis'), { ...up('mqtt'), name: 'kafka' }],
      }).success,
    ).toBe(false);
  });
});

describe('WebStatusSchema', () => {
  it('accepts reachable and unreachable shapes', () => {
    expect(WebStatusSchema.safeParse({ reachable: true, system: ok }).success).toBe(true);
    expect(WebStatusSchema.safeParse({ reachable: false }).success).toBe(true);
    expect(WebStatusSchema.safeParse({ reachable: true }).success).toBe(false);
  });
});
