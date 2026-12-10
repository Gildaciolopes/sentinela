import type { ServiceName } from '@sentinela/schemas';
import type { HealthCheck } from '../src/health/checks/health-check.js';

export function fakeCheck(name: ServiceName, run: () => Promise<void>): HealthCheck {
  return { name, run };
}

export const up = (name: ServiceName): HealthCheck => fakeCheck(name, () => Promise.resolve());

export const down = (name: ServiceName, message: string): HealthCheck =>
  fakeCheck(name, () => Promise.reject(new Error(message)));

export const hanging = (name: ServiceName): HealthCheck =>
  fakeCheck(name, () => new Promise<void>(() => undefined));
