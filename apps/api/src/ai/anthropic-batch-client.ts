import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import {
  MAX_OUTPUT_TOKENS,
  TASK_EFFORT,
  type AiBatchClient,
  type AiRequest,
  type AiTask,
  type BatchProviderStatus,
  type BatchRequestItem,
  type BatchResult,
} from './client.js';
import {
  classifyAiError,
  stopOf,
  systemBlocks,
  usageOf,
  type ParsedLike,
} from './anthropic-client.js';

/** The few SDK members used (`client.messages.batches`); narrow so a test can fake them. */
export interface BatchSdkLike {
  messages: {
    batches: {
      create(params: unknown): PromiseLike<{ id: string }>;
      retrieve(id: string): PromiseLike<{ processing_status: string }>;
      results(id: string): PromiseLike<AsyncIterable<unknown>>;
      cancel(id: string): PromiseLike<unknown>;
    };
  };
}

/**
 * Params of one request inside a batch: the same prompt, schema and effort as a normal call. Two
 * differences. The server-side fallback beta and `fallbacks` are left out (the API rejects the
 * parameter on batches; a refusal or unusable answer falls back to a normal call instead), and
 * the structured-output format is the plain `{type, schema}` JSON schema (the SDK's parse helper
 * does not run inside a batch: the worker parses the text of the result itself).
 *
 * Live probe (confirmed): a batch of this exact shape, with `output_config.format` as a json_schema
 * on claude-haiku-5-5, succeeded and returned valid JSON of the schema.
 */
export function buildBatchParams<T>(
  model: string,
  task: AiTask,
  request: AiRequest<T>,
): Record<string, unknown> {
  const { type, schema } = zodOutputFormat(request.schema) as { type: string; schema: unknown };
  return {
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: systemBlocks(request.system),
    messages: [{ role: 'user', content: request.user }],
    output_config: { effort: TASK_EFFORT[task], format: { type, schema } },
  };
}

interface RawResult {
  custom_id: string;
  result: {
    type: string;
    message?: { content?: { type: string; text?: string }[] } & Partial<ParsedLike>;
  };
}

function toResult(raw: RawResult): BatchResult {
  const r = raw.result;
  if (r.type === 'succeeded' && r.message?.usage && r.message.model) {
    const text = (r.message.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    return {
      customId: raw.custom_id,
      type: 'succeeded',
      text,
      usage: usageOf(r.message.usage),
      model: r.message.model,
      stopReason: stopOf(r.message.stop_reason ?? null),
    };
  }
  if (r.type === 'expired' || r.type === 'canceled') {
    return { customId: raw.custom_id, type: r.type };
  }
  return { customId: raw.custom_id, type: 'errored' };
}

/** The live batch client (worker only; reads ANTHROPIC_API_KEY from the environment). */
export class AnthropicBatchClient implements AiBatchClient {
  constructor(
    private readonly sdk: BatchSdkLike = new Anthropic({
      maxRetries: 1,
    }) as unknown as BatchSdkLike,
  ) {}

  async submit(
    task: AiTask,
    model: string,
    items: BatchRequestItem[],
  ): Promise<{ providerBatchId: string }> {
    try {
      const batch = await this.sdk.messages.batches.create({
        requests: items.map((i) => ({
          custom_id: i.customId,
          params: buildBatchParams(model, task, i.request),
        })),
      });
      return { providerBatchId: batch.id };
    } catch (error) {
      throw classifyAiError(error);
    }
  }

  async retrieve(providerBatchId: string): Promise<{ status: BatchProviderStatus }> {
    try {
      const b = await this.sdk.messages.batches.retrieve(providerBatchId);
      const s = b.processing_status;
      return { status: s === 'ended' || s === 'canceling' ? s : 'in_progress' };
    } catch (error) {
      throw classifyAiError(error);
    }
  }

  async *results(providerBatchId: string): AsyncIterable<BatchResult> {
    let stream: AsyncIterable<unknown>;
    try {
      stream = await this.sdk.messages.batches.results(providerBatchId);
    } catch (error) {
      throw classifyAiError(error);
    }
    for await (const raw of stream) yield toResult(raw as RawResult);
  }

  async cancel(providerBatchId: string): Promise<void> {
    try {
      await this.sdk.messages.batches.cancel(providerBatchId);
    } catch (error) {
      throw classifyAiError(error);
    }
  }
}
