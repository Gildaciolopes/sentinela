import {
  AiFatalError,
  TASK_INPUT_BUDGET,
  type AiClient,
  type AiRequest,
  type AiTask,
  type AiTokenUsage,
} from './client.js';
import { estimateCostUsd } from './prices.js';

export interface UsageRecord extends AiTokenUsage {
  tenantId: string;
  task: AiTask;
  model: string;
  costUsd: number;
  /** The queue job's id: recording the same job twice stores one row. Absent for manual runs. */
  jobKey?: string;
}

/** Usage storage; the Prisma implementation scopes every call to the tenant. */
export interface UsageStore {
  /** Sum of `costUsd` of the tenant in the calendar month (UTC) of `now`. */
  monthSpendUsd(tenantId: string, now: Date): Promise<number>;
  /** Idempotent per `jobKey`: a second record of the same job is ignored. */
  record(row: UsageRecord): Promise<void>;
}

export type RunOutcome<T> =
  | { status: 'ok'; output: T; model: string; fixtureFallback: boolean }
  | { status: 'failed'; reason: string }
  | { status: 'refused'; reason: string }
  | { status: 'budget_exceeded' };

/** Builds the request for a shrink level (0 = fullest); null once there is nothing left to drop. */
export type RequestFactory<T> = (level: number) => AiRequest<T> | null;

/**
 * One AI call, end to end: budget gate, token budget (count_tokens, shrinking the context until it
 * fits), the call, usage and cost recorded. A transient provider error propagates as
 * AiRetryableError (BullMQ retries); everything else becomes an outcome the caller stores.
 *
 * The budget gate reads the month's recorded spend before the call, so calls running at the same
 * time (worker concurrency) can each pass it: the budget may be overshot by up to `concurrency`
 * calls (a few cents to a few dollars at most), never more.
 */
export class AiRunner {
  constructor(
    private readonly client: AiClient,
    private readonly usage: UsageStore,
    private readonly monthlyBudgetUsd: number,
    private readonly log: { log(m: string): void; warn(m: string): void } = console,
  ) {}

  async run<T>(
    tenantId: string,
    task: AiTask,
    factory: RequestFactory<T>,
    now: Date = new Date(),
    jobKey?: string,
  ): Promise<RunOutcome<T>> {
    if ((await this.usage.monthSpendUsd(tenantId, now)) >= this.monthlyBudgetUsd) {
      return { status: 'budget_exceeded' };
    }

    const request = await this.fit(task, factory);
    if (!request) return { status: 'failed', reason: 'context_too_large' };

    const result = await this.client.parseStructured(task, request);
    const costUsd = estimateCostUsd(result.model, result.usage, (m) => this.log.warn(m));
    await this.usage.record({
      tenantId,
      task,
      model: result.model,
      ...result.usage,
      costUsd,
      ...(jobKey ? { jobKey } : {}),
    });
    this.log.log(
      `${task}: ${result.model} in=${result.usage.inputTokens} out=${result.usage.outputTokens} ` +
        `cache_read=${result.usage.cacheReadTokens} cache_write=${result.usage.cacheWriteTokens} ` +
        `cost~$${costUsd.toFixed(4)} stop=${result.stopReason}`,
    );

    if (result.stopReason === 'refusal') return { status: 'refused', reason: 'model_refused' };
    if (result.stopReason === 'max_tokens') return { status: 'failed', reason: 'max_tokens' };
    if (result.output === null) return { status: 'failed', reason: 'unparseable_output' };
    return {
      status: 'ok',
      output: result.output,
      model: result.model,
      fixtureFallback: result.fixtureFallback === true,
    };
  }

  /** The fullest request that fits the task's input budget, or null when none does. */
  private async fit<T>(task: AiTask, factory: RequestFactory<T>): Promise<AiRequest<T> | null> {
    const limit = TASK_INPUT_BUDGET[task];
    for (let level = 0; ; level += 1) {
      const candidate = factory(level);
      if (!candidate) return null;
      const tokens = await this.client.countTokens(candidate);
      if (tokens <= limit) {
        if (level > 0) this.log.log(`${task}: context shrunk to level ${level} (${tokens} tokens)`);
        return candidate;
      }
    }
  }
}

/** Failure reason stored for an error retrying cannot fix. */
export const fatalReason = (error: unknown): string =>
  error instanceof AiFatalError ? `api_error${error.status ? `_${error.status}` : ''}` : 'error';
