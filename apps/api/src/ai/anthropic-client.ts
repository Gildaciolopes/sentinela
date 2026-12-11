import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import {
  AiFatalError,
  AiRetryableError,
  MAX_OUTPUT_TOKENS,
  TASK_EFFORT,
  type AiClient,
  type AiMode,
  type AiRequest,
  type AiResult,
  type AiStopReason,
  type AiTask,
  type AiTokenUsage,
} from './client.js';

export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Models with server-side refusal fallback: the whole opus 5 family only. Others reject a fallback
 * list, and Haiku 5.5 has none (a refusal there is final: the runner records it, no escalation).
 */
export const supportsFallback = (model: string): boolean => model.startsWith('claude-opus-5');

/** The few SDK members used; narrow so a test can fake them without the network. */
export interface SdkLike {
  messages: { countTokens(params: unknown): PromiseLike<{ input_tokens: number }> };
  beta: { messages: { parse(params: unknown): PromiseLike<ParsedLike> } };
}

export interface ParsedLike {
  parsed_output: unknown;
  stop_reason: string | null;
  model: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}

export const systemBlocks = (
  text: string,
): { type: 'text'; text: string; cache_control: object }[] => [
  { type: 'text', text, cache_control: { type: 'ephemeral' } },
];

/**
 * Parameters of one call. Rules of the model family: thinking is always on, so `thinking` is
 * never sent; depth is `output_config.effort`; no sampling parameters, no assistant prefill, no
 * forced tool choice (structured output replaces tools). The stable instructions are the only
 * system block and carry the cache breakpoint; everything volatile is in the user message.
 */
export function buildParams<T>(
  model: string,
  task: AiTask,
  request: AiRequest<T>,
): Record<string, unknown> {
  return {
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: systemBlocks(request.system),
    messages: [{ role: 'user', content: request.user }],
    output_config: { effort: TASK_EFFORT[task], format: zodOutputFormat(request.schema) },
    ...(supportsFallback(model) ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {}),
  };
}

/** Typed SDK errors, most specific first: retry the transient ones, fail the rest. */
export function classifyAiError(error: unknown): AiRetryableError | AiFatalError {
  if (error instanceof AiRetryableError || error instanceof AiFatalError) return error;
  const message = error instanceof Error ? error.message : 'unknown error';
  if (error instanceof Anthropic.RateLimitError) return new AiRetryableError(message, 429);
  if (error instanceof Anthropic.APIConnectionError) return new AiRetryableError(message);
  if (error instanceof Anthropic.InternalServerError) {
    return new AiRetryableError(message, error.status);
  }
  if (error instanceof Anthropic.BadRequestError) return new AiFatalError(message, 400);
  if (error instanceof Anthropic.AuthenticationError) return new AiFatalError(message, 401);
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === 'number' ? error.status : undefined;
    return status !== undefined && status >= 500
      ? new AiRetryableError(message, status)
      : new AiFatalError(message, status);
  }
  return new AiFatalError(message);
}

export function usageOf(u: ParsedLike['usage']): AiTokenUsage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

export const stopOf = (reason: string | null): AiStopReason =>
  reason === 'end_turn' || reason === 'max_tokens' || reason === 'refusal' ? reason : 'other';

function defaultSdk(): SdkLike {
  // Reads ANTHROPIC_API_KEY from the environment (worker only).
  return new Anthropic({ maxRetries: 1 }) as unknown as SdkLike;
}

/**
 * The live client. Calls `client.beta.messages.parse` with the server-side fallback beta and
 * `fallbacks: 'default'` on opus-5 models: a refused request is retried by the server on the
 * default fallback model. The usage reported is the final message's (a declined hop is billed
 * by the API but not counted here, so the estimate can undershoot after a refusal).
 */
export class AnthropicAiClient implements AiClient {
  readonly mode: AiMode = 'live';

  constructor(private readonly sdk: SdkLike = defaultSdk()) {}

  async countTokens(request: AiRequest<unknown>, model: string): Promise<number> {
    try {
      const r = await this.sdk.messages.countTokens({
        model,
        system: systemBlocks(request.system),
        messages: [{ role: 'user', content: request.user }],
      });
      return r.input_tokens;
    } catch (error) {
      throw classifyAiError(error);
    }
  }

  async parseStructured<T>(
    task: AiTask,
    request: AiRequest<T>,
    model: string,
  ): Promise<AiResult<T>> {
    let response: ParsedLike;
    try {
      response = await this.sdk.beta.messages.parse(buildParams(model, task, request));
    } catch (error) {
      throw classifyAiError(error);
    }
    const stopReason = stopOf(response.stop_reason);
    const usage = usageOf(response.usage);
    if (stopReason !== 'end_turn' || response.parsed_output == null) {
      return { output: null, usage, model: response.model, stopReason };
    }
    // The SDK helper already parsed; validate again so a bad shape can never reach storage.
    const checked = request.schema.safeParse(response.parsed_output);
    return {
      output: checked.success ? checked.data : null,
      usage,
      model: response.model,
      stopReason,
    };
  }
}
