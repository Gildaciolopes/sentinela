import type { z } from 'zod';

/** What every model call goes through. The real client and the fixture client implement it. */
export type AiTask = 'diagnosis' | 'weekly_report' | 'question' | 'help';

export type AiMode = 'live' | 'fixture' | 'off';

export type AiEffort = 'low' | 'medium' | 'high';

/** Effort per task (FR-001). Thinking is always on for the model; only its depth is steered. */
export const TASK_EFFORT: Readonly<Record<AiTask, AiEffort>> = {
  diagnosis: 'medium',
  weekly_report: 'medium',
  question: 'low',
  help: 'low',
};

/** Input-token budgets per task (the count_tokens check shrinks the context to fit). */
export const TASK_INPUT_BUDGET: Readonly<Record<AiTask, number>> = {
  diagnosis: 6000,
  weekly_report: 12_000,
  question: 6000,
  help: 6000,
};

export const MAX_OUTPUT_TOKENS = 16_000;

export interface AiTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AiRequest<T> {
  /** The stable instructions (cache_control goes here). Never contains dates, ids or device data. */
  system: string;
  /** Everything volatile: device data, timestamps, the question. */
  user: string;
  schema: z.ZodType<T>;
  /** Small deterministic description of the context; the fixture client keys on it. */
  contextSummary: string;
}

export type AiStopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'other';

export interface AiResult<T> {
  /** null when the response could not be parsed or the model refused / was cut off. */
  output: T | null;
  usage: AiTokenUsage;
  model: string;
  stopReason: AiStopReason;
  /** True when a fixture client answered with its generic fallback for an unknown context. */
  fixtureFallback?: boolean;
}

/**
 * The model is chosen per call by the runner (routing and escalation), not by the client. The
 * tokenizers differ between models, so the token count is always asked for the model that will run.
 */
export interface AiClient {
  readonly mode: AiMode;
  /** Input tokens the request would use on `model` (count_tokens). */
  countTokens(request: AiRequest<unknown>, model: string): Promise<number>;
  parseStructured<T>(task: AiTask, request: AiRequest<T>, model: string): Promise<AiResult<T>>;
}

/** A failure worth retrying with backoff (rate limit, connection, 5xx). */
export class AiRetryableError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'AiRetryableError';
  }
}

/** A failure retrying cannot fix (bad request, authentication, parse problems). */
export class AiFatalError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'AiFatalError';
  }
}

/** One request of a Message Batch: `customId` is opaque (never a name or other personal data). */
export interface BatchRequestItem {
  customId: string;
  request: AiRequest<unknown>;
}

export type BatchProviderStatus = 'in_progress' | 'canceling' | 'ended';

/**
 * One result of an ended batch. A `succeeded` result carries the model's text (the JSON of the
 * structured output) and usage; the caller parses it with the request's schema. The other kinds
 * have no answer.
 */
export type BatchResult =
  | {
      customId: string;
      type: 'succeeded';
      text: string;
      usage: AiTokenUsage;
      model: string;
      stopReason: AiStopReason;
    }
  | { customId: string; type: 'errored' | 'expired' | 'canceled' };

/** The Message Batches API (50% of the standard price, up to 24 hours): weekly reports only. */
export interface AiBatchClient {
  /** Submits all items as ONE batch on `model`. */
  submit(
    task: AiTask,
    model: string,
    items: BatchRequestItem[],
  ): Promise<{ providerBatchId: string }>;
  retrieve(providerBatchId: string): Promise<{ status: BatchProviderStatus }>;
  /** The results of an ended batch, streamed. */
  results(providerBatchId: string): AsyncIterable<BatchResult>;
  /** Asks the provider to cancel; best effort. */
  cancel(providerBatchId: string): Promise<void>;
}
