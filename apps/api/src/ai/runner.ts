import {
  AiFatalError,
  AiRetryableError,
  TASK_INPUT_BUDGET,
  type AiClient,
  type AiRequest,
  type AiResult,
  type AiTask,
  type AiTokenUsage,
} from './client.js';
import { FACT_CHECK_REASON, type FactCheck } from './fact-checks.js';
import { estimateCostUsd } from './prices.js';
import { DEFAULT_ROUTING, escalationOf, type ModelRouting } from './routing.js';

export interface UsageRecord extends AiTokenUsage {
  tenantId: string;
  task: AiTask;
  model: string;
  costUsd: number;
  /** True for the second call of a task, made on the next model up after the first was unusable. */
  escalated: boolean;
  /** True for a call made through the Message Batches API (billed at 50%; `costUsd` is discounted). */
  batch?: boolean;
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

/**
 * `model` is the model that produced the final answer (or the last one that was called when there
 * is none); `escalated` says whether that was the second call of the task.
 */
export type RunOutcome<T> =
  | {
      status: 'ok';
      output: T;
      model: string;
      escalated: boolean;
      fixtureFallback: boolean;
      /**
       * Set when the answer failed a deterministic fact check on the FINAL model (no bigger one to
       * try): the schema-valid answer is kept, the reason is for the stored row and the log.
       */
      factCheckWarning?: string;
    }
  | { status: 'failed'; reason: string; model: string; escalated: boolean }
  | { status: 'refused'; reason: string; model: string; escalated: boolean }
  | { status: 'budget_exceeded' };

export interface RunOptions {
  /**
   * The BullMQ attempt number (`attemptsMade`, 0 for the first). Usage rows are keyed by job and
   * attempt: a retry after a 5xx records the repeated billed call, an exact replay of the same
   * attempt (a crash after recording) records nothing twice.
   */
  attempt?: number;
  /**
   * Start on the next model up (one call, no further escalation): a batch answer was unusable, so
   * the primary model would only repeat it. Without escalation (off, or no bigger model) it is
   * today's single normal call on the primary model.
   */
  startEscalated?: boolean;
}

/** Builds the request for a shrink level (0 = fullest); null once there is nothing left to drop. */
export type RequestFactory<T> = (level: number) => AiRequest<T> | null;

type CallResult<T> =
  | { kind: 'result'; result: AiResult<T>; factFailure: string | null }
  | { kind: 'provider_error'; error: AiRetryableError }
  | { kind: 'too_large' };

/**
 * An answer worth a second, bigger model: cut off, not parseable, or contradicting the facts it
 * was given (`factFailure`). A refusal is final.
 */
const unusable = <T>(r: AiResult<T>, factFailure: string | null): boolean =>
  r.stopReason === 'max_tokens' ||
  (r.stopReason !== 'refusal' && r.output === null) ||
  factFailure !== null;

/** A provider failure that persisted after the client's retries and that another model may avoid. */
const isServerError = (e: AiRetryableError): boolean => e.status !== undefined && e.status >= 500;

/**
 * One AI call, end to end: budget gate, token budget (count_tokens, shrinking the context until it
 * fits), the call, usage and cost recorded. The model is the task's routed model; when its answer
 * is unusable (schema parse failure, `max_tokens`) or the provider keeps failing with a 5xx, ONE
 * more call goes to the next model up (haiku -> sonnet -> opus) with the same request, after the
 * token count and the budget gate are run again for that model. A refusal and an exhausted budget
 * never escalate. A fact check that fails on the final model (nothing bigger to try) is advisory:
 * the answer is kept with a `factCheckWarning`. Both calls are recorded, each with its own model, tokens and cost. A transient
 * provider error that is not escalated propagates as AiRetryableError (BullMQ retries); everything
 * else becomes an outcome the caller stores.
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
    private readonly routing: ModelRouting = DEFAULT_ROUTING,
  ) {}

  async run<T>(
    tenantId: string,
    task: AiTask,
    factory: RequestFactory<T>,
    now: Date = new Date(),
    jobKey?: string,
    check?: FactCheck<T>,
    options: RunOptions = {},
  ): Promise<RunOutcome<T>> {
    if (await this.overBudget(tenantId, now)) return { status: 'budget_exceeded' };

    const primary = this.routing.models[task];
    const key = jobKey ? `${jobKey}#${options.attempt ?? 0}` : undefined;
    const direct = options.startEscalated && this.routing.escalation ? escalationOf(primary) : null;
    if (direct) {
      // The batch answer on the primary was unusable: ONE call on the next model, which is final.
      const only = await this.call(tenantId, task, factory, direct, true, key, check);
      if (only.kind === 'too_large') {
        return { status: 'failed', reason: 'context_too_large', model: direct, escalated: true };
      }
      return this.finish(only, true);
    }
    const first = await this.call(tenantId, task, factory, primary, false, key, check);
    if (first.kind === 'too_large') {
      return { status: 'failed', reason: 'context_too_large', model: primary, escalated: false };
    }

    const next = this.routing.escalation ? escalationOf(primary) : null;
    const wantsMore =
      first.kind === 'provider_error'
        ? isServerError(first.error)
        : unusable(first.result, first.factFailure);
    if (!next || !wantsMore) return this.finish(first, false);

    // The second call: its own budget gate and its own token count (the tokenizers differ).
    if (await this.overBudget(tenantId, now)) {
      return first.kind === 'result' ? { status: 'budget_exceeded' } : this.finish(first, false);
    }
    this.log.warn(
      `${task}: ${primary} ${
        first.kind === 'result'
          ? `gave an unusable answer (stop=${first.result.stopReason}${first.factFailure ? `, fact check: ${first.factFailure}` : ''})`
          : `failed (${first.error.message})`
      }; escalating once to ${next}`,
    );
    const second = await this.call(tenantId, task, factory, next, true, key, check);
    // No room for the request on the bigger model: report what the first call gave.
    if (second.kind === 'too_large') return this.finish(first, false);
    return this.finish(second, true);
  }

  private async overBudget(tenantId: string, now: Date): Promise<boolean> {
    return (await this.usage.monthSpendUsd(tenantId, now)) >= this.monthlyBudgetUsd;
  }

  /**
   * Fits the request to `model`, calls it and records the usage. A 5xx on the first call is
   * returned, not thrown, so the caller may escalate it; every other failure propagates.
   */
  private async call<T>(
    tenantId: string,
    task: AiTask,
    factory: RequestFactory<T>,
    model: string,
    escalated: boolean,
    jobKey: string | undefined,
    check: FactCheck<T> | undefined,
  ): Promise<CallResult<T>> {
    const request = await this.fit(task, factory, model);
    if (!request) return { kind: 'too_large' };

    let result: AiResult<T>;
    try {
      result = await this.client.parseStructured(task, request, model);
    } catch (error) {
      if (!escalated && error instanceof AiRetryableError && isServerError(error)) {
        return { kind: 'provider_error', error };
      }
      throw error;
    }
    // The model that answered, as the API reports it; fixtures report `fixture`.
    const costUsd = estimateCostUsd(result.model, result.usage, (m) => this.log.warn(m));
    await this.usage.record({
      tenantId,
      task,
      model: result.model,
      ...result.usage,
      costUsd,
      escalated,
      ...(jobKey ? { jobKey: escalated ? `${jobKey}:escalated` : jobKey } : {}),
    });
    this.log.log(
      `${task}: ${result.model}${escalated ? ' (escalated)' : ''} in=${result.usage.inputTokens} out=${result.usage.outputTokens} ` +
        `cache_read=${result.usage.cacheReadTokens} cache_write=${result.usage.cacheWriteTokens} ` +
        `cost~$${costUsd.toFixed(4)} stop=${result.stopReason}`,
    );
    const factFailure =
      check && result.stopReason === 'end_turn' && result.output !== null
        ? check(result.output)
        : null;
    if (factFailure) this.log.warn(`${task}: fact check failed (${factFailure})`);
    return { kind: 'result', result, factFailure };
  }

  /**
   * The first half of a call, for a request that will be sent later (a Message Batch): the budget
   * gate and the token budget on the task's routed model. The batch caller records the usage.
   */
  async prepare<T>(
    tenantId: string,
    task: AiTask,
    factory: RequestFactory<T>,
    now: Date = new Date(),
  ): Promise<
    | { status: 'ready'; request: AiRequest<T>; model: string }
    | { status: 'budget_exceeded' }
    | { status: 'too_large'; model: string }
  > {
    if (await this.overBudget(tenantId, now)) return { status: 'budget_exceeded' };
    const model = this.routing.models[task];
    const request = await this.fit(task, factory, model);
    return request ? { status: 'ready', request, model } : { status: 'too_large', model };
  }

  private finish<T>(call: CallResult<T>, escalated: boolean): RunOutcome<T> {
    if (call.kind === 'provider_error') throw call.error; // BullMQ retries with backoff
    if (call.kind === 'too_large') throw new Error('unreachable: too_large is handled by run()');
    const result = call.result;
    const base = { model: result.model, escalated };
    if (result.stopReason === 'refusal') {
      return { status: 'refused', reason: 'model_refused', ...base };
    }
    if (result.stopReason === 'max_tokens') {
      return { status: 'failed', reason: 'max_tokens', ...base };
    }
    if (result.output === null) return { status: 'failed', reason: 'unparseable_output', ...base };
    // A fact check that still fails on the final model is advisory: never fail a valid answer.
    if (call.factFailure) {
      this.log.warn(`fact check failed on the final answer (${call.factFailure}); keeping it`);
    }
    return {
      status: 'ok',
      output: result.output,
      fixtureFallback: result.fixtureFallback === true,
      ...(call.factFailure ? { factCheckWarning: `${FACT_CHECK_REASON}:${call.factFailure}` } : {}),
      ...base,
    };
  }

  /** The fullest request that fits the task's input budget on `model`, or null when none does. */
  private async fit<T>(
    task: AiTask,
    factory: RequestFactory<T>,
    model: string,
  ): Promise<AiRequest<T> | null> {
    const limit = TASK_INPUT_BUDGET[task];
    for (let level = 0; ; level += 1) {
      const candidate = factory(level);
      if (!candidate) return null;
      const tokens = await this.client.countTokens(candidate, model);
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
