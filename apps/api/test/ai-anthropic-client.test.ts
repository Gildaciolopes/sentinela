import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AnthropicAiClient,
  buildParams,
  classifyAiError,
  FALLBACK_BETA,
  supportsFallback,
  type ParsedLike,
  type SdkLike,
} from '../src/ai/anthropic-client.js';
import { AiFatalError, AiRetryableError, type AiRequest } from '../src/ai/client.js';

const Out = z.object({ answer: z.string() });
const req: AiRequest<{ answer: string }> = {
  system: 'STABLE INSTRUCTIONS',
  user: 'volatile data',
  schema: Out,
  contextSummary: 'x',
};

const message = (over: Partial<ParsedLike> = {}): ParsedLike => ({
  parsed_output: { answer: 'ok' },
  stop_reason: 'end_turn',
  model: 'claude-opus-5-5',
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 20,
  },
  ...over,
});

function fakeSdk(parse: (p: Record<string, unknown>) => Promise<ParsedLike>) {
  const calls: Record<string, unknown>[] = [];
  const counts: Record<string, unknown>[] = [];
  const sdk: SdkLike = {
    messages: {
      countTokens: (p) => {
        counts.push(p as Record<string, unknown>);
        return Promise.resolve({ input_tokens: 1234 });
      },
    },
    beta: {
      messages: {
        parse: (p) => {
          calls.push(p as Record<string, unknown>);
          return parse(p as Record<string, unknown>);
        },
      },
    },
  };
  return { sdk, calls, counts };
}

describe('request shape', () => {
  const p = buildParams('claude-opus-5-5', 'diagnosis', req);

  it('never sends thinking, sampling parameters, tools or an assistant turn', () => {
    for (const forbidden of ['thinking', 'temperature', 'top_p', 'top_k', 'tools', 'tool_choice']) {
      expect(p).not.toHaveProperty(forbidden);
    }
    expect(p['messages']).toEqual([{ role: 'user', content: 'volatile data' }]);
  });

  it('sets the effort per task and a structured output format', () => {
    const effort = (task: 'diagnosis' | 'weekly_report' | 'question') =>
      (buildParams('claude-opus-5-5', task, req)['output_config'] as { effort: string }).effort;
    expect(effort('diagnosis')).toBe('medium');
    expect(effort('weekly_report')).toBe('medium');
    expect(effort('question')).toBe('low');
    const cfg = p['output_config'] as { format: { type: string; schema: unknown } };
    expect(cfg.format.type).toBe('json_schema');
    expect(cfg.format.schema).toBeDefined();
    expect(p['max_tokens']).toBe(16_000);
  });

  it('puts the stable instructions alone in a cached system block; volatile data is in the user turn', () => {
    expect(p['system']).toEqual([
      { type: 'text', text: 'STABLE INSTRUCTIONS', cache_control: { type: 'ephemeral' } },
    ]);
    expect(JSON.stringify(p['system'])).not.toContain('volatile');
  });

  it('enables server-side fallbacks on opus 5 models only', () => {
    expect(p['betas']).toEqual([FALLBACK_BETA]);
    expect(p['fallbacks']).toBe('default');
    const sonnet = buildParams('claude-sonnet-5-5', 'diagnosis', req);
    expect(sonnet).not.toHaveProperty('betas');
    expect(sonnet).not.toHaveProperty('fallbacks');
    expect(supportsFallback('claude-opus-5-5')).toBe(true);
    expect(supportsFallback('claude-haiku-5-5')).toBe(false);
  });
});

describe('AnthropicAiClient', () => {
  it('returns the parsed output and the usage, with cache tokens', async () => {
    const { sdk, calls } = fakeSdk(() => Promise.resolve(message()));
    const r = await new AnthropicAiClient(sdk).parseStructured('question', req, 'claude-opus-5-5');
    expect(r).toEqual({
      output: { answer: 'ok' },
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 80, cacheWriteTokens: 20 },
      model: 'claude-opus-5-5',
      stopReason: 'end_turn',
    });
    expect(calls).toHaveLength(1);
  });

  it('a null parsed_output is a failure (no output), not an exception', async () => {
    const { sdk } = fakeSdk(() => Promise.resolve(message({ parsed_output: null })));
    const r = await new AnthropicAiClient(sdk).parseStructured('question', req, 'claude-opus-5-5');
    expect(r.output).toBeNull();
    expect(r.stopReason).toBe('end_turn');
  });

  it('an output that does not match the schema is a failure', async () => {
    const { sdk } = fakeSdk(() => Promise.resolve(message({ parsed_output: { wrong: 1 } })));
    const r = await new AnthropicAiClient(sdk).parseStructured('question', req, 'claude-opus-5-5');
    expect(r.output).toBeNull();
  });

  it('reports refusals and truncation through the stop reason, without output', async () => {
    for (const stop of ['refusal', 'max_tokens'] as const) {
      const { sdk } = fakeSdk(() => Promise.resolve(message({ stop_reason: stop })));
      const r = await new AnthropicAiClient(sdk).parseStructured(
        'diagnosis',
        req,
        'claude-opus-5-5',
      );
      expect(r.output).toBeNull();
      expect(r.stopReason).toBe(stop);
    }
  });

  it('calls the model it is given per call, for every routed model', async () => {
    for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']) {
      const { sdk, calls, counts } = fakeSdk(() => Promise.resolve(message()));
      const client = new AnthropicAiClient(sdk);
      await client.parseStructured('diagnosis', req, model);
      await client.countTokens(req, model);
      expect(calls[0]).toMatchObject({ model });
      expect(counts[0]).toMatchObject({ model });
      const cfg = (calls[0] as Record<string, unknown>)['output_config'] as {
        effort: string;
        format: { type: string };
      };
      // structured output and effort are sent to every routed model
      expect(cfg).toMatchObject({ effort: 'medium', format: { type: 'json_schema' } });
    }
  });

  it('counts tokens with the same system and messages', async () => {
    const { sdk, counts } = fakeSdk(() => Promise.resolve(message()));
    expect(await new AnthropicAiClient(sdk).countTokens(req, 'claude-opus-5-5')).toBe(1234);
    expect(counts[0]).toMatchObject({
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'volatile data' }],
    });
  });
});

describe('error classification', () => {
  const h = new Headers();
  const gen = (status: number | undefined) => Anthropic.APIError.generate(status, {}, 'boom', h);

  it('retries rate limits, connection problems and 5xx', () => {
    expect(classifyAiError(gen(429))).toBeInstanceOf(AiRetryableError);
    expect(classifyAiError(gen(500))).toBeInstanceOf(AiRetryableError);
    expect(classifyAiError(gen(503))).toBeInstanceOf(AiRetryableError);
    expect(classifyAiError(gen(undefined))).toBeInstanceOf(AiRetryableError); // APIConnectionError
  });

  it('fails without retry on bad requests, authentication and other 4xx', () => {
    expect(classifyAiError(gen(400))).toBeInstanceOf(AiFatalError);
    expect(classifyAiError(gen(401))).toBeInstanceOf(AiFatalError);
    expect(classifyAiError(gen(404))).toBeInstanceOf(AiFatalError);
    expect(classifyAiError(new Error('x'))).toBeInstanceOf(AiFatalError);
  });

  it('wraps SDK errors thrown by the call', async () => {
    const { sdk } = fakeSdk(() => Promise.reject(gen(429)));
    await expect(
      new AnthropicAiClient(sdk).parseStructured('question', req, 'claude-opus-5-5'),
    ).rejects.toBeInstanceOf(AiRetryableError);
    const bad = fakeSdk(() => Promise.reject(gen(400)));
    await expect(
      new AnthropicAiClient(bad.sdk).parseStructured('question', req, 'claude-opus-5-5'),
    ).rejects.toBeInstanceOf(AiFatalError);
  });
});
