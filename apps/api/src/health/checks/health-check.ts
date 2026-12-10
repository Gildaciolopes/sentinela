import type { ServiceName } from '@sentinela/schemas';

/**
 * One dependency probe. `run` resolves when the dependency is healthy and rejects (or never
 * settles) otherwise; the health service measures latency and enforces the timeout.
 */
export interface HealthCheck {
  readonly name: ServiceName;
  run(): Promise<void>;
}

export const HEALTH_CHECKS = Symbol('HEALTH_CHECKS');
