import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  deriveOverall,
  SystemStatusSchema,
  type ServiceStatus,
  type SystemStatus,
} from '@sentinela/schemas';
import { HEALTH_CHECKS, type HealthCheck } from './checks/health-check.js';
import { describeError, sanitizeError } from './sanitize-error.js';

export const HEALTH_OPTIONS = Symbol('HEALTH_OPTIONS');
export const APP_VERSION = Symbol('APP_VERSION');

export interface HealthOptions {
  readonly timeoutMs: number;
}

export const DEFAULT_HEALTH_OPTIONS: HealthOptions = { timeoutMs: 1500 };

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);
  /** Last reported state per service, so the log records transitions instead of every poll. */
  private readonly lastState = new Map<string, ServiceStatus['state']>();

  constructor(
    @Inject(HEALTH_CHECKS) private readonly checks: readonly HealthCheck[],
    @Inject(HEALTH_OPTIONS) private readonly options: HealthOptions,
    @Inject(APP_VERSION) private readonly version: string,
  ) {}

  async getStatus(): Promise<SystemStatus> {
    const services = await Promise.all(this.checks.map((check) => this.probe(check)));
    return SystemStatusSchema.parse({
      status: deriveOverall(services),
      version: this.version,
      timestamp: new Date().toISOString(),
      services,
    });
  }

  private async probe(check: HealthCheck): Promise<ServiceStatus> {
    const started = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${this.options.timeoutMs} ms`)),
        this.options.timeoutMs,
      );
    });
    try {
      // A check that outlives the timeout keeps running; its late rejection is swallowed here.
      const run = check.run();
      run.catch(() => undefined);
      await Promise.race([run, timeout]);
      this.transition(check.name, 'up');
      return {
        name: check.name,
        state: 'up',
        latencyMs: Math.round(performance.now() - started),
      };
    } catch (error) {
      this.transition(check.name, 'down', describeError(error));
      return { name: check.name, state: 'down', latencyMs: null, error: sanitizeError(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  private transition(name: string, state: ServiceStatus['state'], detail?: string): void {
    const previous = this.lastState.get(name);
    this.lastState.set(name, state);
    if (previous === state) return;
    if (state === 'down') this.logger.warn(`${name} is down: ${detail ?? 'unknown error'}`);
    else if (previous === 'down') this.logger.log(`${name} is up again`);
  }
}
