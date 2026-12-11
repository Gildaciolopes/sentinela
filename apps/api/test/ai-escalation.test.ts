import { describe, expect, it } from 'vitest';
import { AiUsageReportSchema } from '@sentinela/schemas';
import { z } from 'zod';
import { AiFatalError, AiRetryableError, type AiRequest } from '../src/ai/client.js';
import { PRICES } from '../src/ai/prices.js';
import {
  DEFAULT_ROUTING,
  DEFAULT_TASK_MODELS,
  ESCALATION_STEPS,
  escalationOf,
  routingFromEnv,
} from '../src/ai/routing.js';
import { AiRunner } from '../src/ai/runner.js';
import { MemoryUsage, okResult, ScriptedClient, usage } from './ai-fakes.js';

const Out = z.object({ answer: z.string() });
const quiet = { log: () => undefined, warn: () => undefined };
const NOW = new Date('2026-12-10T12:00:00Z');
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

const factory = (level: number): AiRequest<{ answer: string }> | null =>
  level < 1 ? { system: 's', user: 'u', schema: Out, contextSummary: 'ctx' } : null;

const bad = (model: string, over = {}) => okResult(null, { model, ...over });
const good = (model: string, over = {}) => okResult({ answer: 'x' }, { model, ...over });

function setup(routing = DEFAULT_ROUTING, budget = 5) {
  const client = new ScriptedClient();
  const store = new MemoryUsage();
  return { client, store, runner: new AiRunner(client, store, budget, quiet, routing) };
}

describe('routing table', () => {
  it('routes each task to the smallest model that fits', () => {
    expect(DEFAULT_TASK_MODELS).toEqual({
      diagnosis: HAIKU,
      question: HAIKU,
      help: HAIKU,
      weekly_report: SONNET,
    });
    expect(DEFAULT_ROUTING.escalation).toBe(true);
  });

  it('escalates haiku -> sonnet -> opus and opus has nowhere to go', () => {
    expect(escalationOf(HAIKU)).toBe(SONNET);
    expect(escalationOf(SONNET)).toBe(OPUS);
    expect(escalationOf(OPUS)).toBeNull();
    expect(escalationOf('claude-haiku-5-5-20261201')).toBe(SONNET); // dated alias of the family
    expect(escalationOf('fixture')).toBeNull();
  });

  it('every routed and escalation model is in the price table', () => {
    for (const m of [...Object.values(DEFAULT_TASK_MODELS), ...Object.values(ESCALATION_STEPS)]) {
      expect(PRICES[m]).toBeDefined();
    }
  });

  it('scripts read the same routing from the environment, refusing unpriced models', () => {
    expect(routingFromEnv({}).models).toEqual(DEFAULT_TASK_MODELS);
    expect(routingFromEnv({ AI_ESCALATION: 'off' }).escalation).toBe(false);
    expect(() => routingFromEnv({ AI_MODEL_DIAGNOSIS: 'nope' })).toThrow(/AI_MODEL_DIAGNOSIS/);
  });
});

describe('escalation in the runner', () => {
  it('calls the routed model first, with the token count for that model', async () => {
    const { client, runner } = setup();
    client.results = [good(HAIKU)];
    const r = await runner.run('t1', 'diagnosis', factory, NOW);
    expect(r).toMatchObject({ status: 'ok', model: HAIKU, escalated: false });
    expect(client.calls.map((c) => c.model)).toEqual([HAIKU]);
    expect(client.countedModels).toEqual([HAIKU]);
  });

  it('an unparseable answer from haiku is retried once on sonnet, recounting tokens there', async () => {
    const { client, store, runner } = setup();
    client.results = [bad(HAIKU), good(SONNET)];
    const r = await runner.run('t1', 'diagnosis', factory, NOW, 'diagnose-a1');
    expect(r).toMatchObject({ status: 'ok', model: SONNET, escalated: true });
    expect(client.calls.map((c) => c.model)).toEqual([HAIKU, SONNET]);
    expect(client.countedModels).toEqual([HAIKU, SONNET]); // tokenizers differ: count per model
    expect(client.calls[1]!.request).toEqual(client.calls[0]!.request); // the same request
    // both calls are recorded, each with its own model and the escalation flag
    expect(store.rows.map((x) => [x.model, x.escalated, x.jobKey])).toEqual([
      [HAIKU, false, 'diagnose-a1#0'],
      [SONNET, true, 'diagnose-a1#0:escalated'],
    ]);
  });

  it('sonnet escalates to opus (weekly report), and opus is the end of the line', async () => {
    const { client, runner } = setup();
    client.results = [bad(SONNET), good(OPUS)];
    expect(await runner.run('t1', 'weekly_report', factory, NOW)).toMatchObject({
      status: 'ok',
      model: OPUS,
      escalated: true,
    });
    const only = setup({ models: { ...DEFAULT_TASK_MODELS, diagnosis: OPUS }, escalation: true });
    only.client.results = [bad(OPUS)];
    expect(await only.runner.run('t1', 'diagnosis', factory, NOW)).toMatchObject({
      status: 'failed',
      reason: 'unparseable_output',
      escalated: false,
    });
    expect(only.client.calls).toHaveLength(1);
  });

  it('max_tokens escalates too', async () => {
    const { client, runner } = setup();
    client.results = [bad(HAIKU, { stopReason: 'max_tokens' }), good(SONNET)];
    expect(await runner.run('t1', 'question', factory, NOW)).toMatchObject({
      status: 'ok',
      escalated: true,
    });
  });

  it('only one escalation: a second unusable answer is a stored failure', async () => {
    const { client, store, runner } = setup();
    client.results = [bad(HAIKU), bad(SONNET), good(OPUS)];
    expect(await runner.run('t1', 'help', factory, NOW)).toMatchObject({
      status: 'failed',
      reason: 'unparseable_output',
      model: SONNET,
      escalated: true,
    });
    expect(client.calls).toHaveLength(2);
    expect(store.rows).toHaveLength(2);
  });

  it('a refusal is final: recorded as refused, never escalated', async () => {
    const { client, runner } = setup();
    client.results = [bad(HAIKU, { stopReason: 'refusal' }), good(SONNET)];
    expect(await runner.run('t1', 'diagnosis', factory, NOW)).toMatchObject({
      status: 'refused',
      model: HAIKU,
      escalated: false,
    });
    expect(client.calls).toHaveLength(1);
  });

  it('AI_ESCALATION=off never makes a second call', async () => {
    const { client, runner } = setup({ ...DEFAULT_ROUTING, escalation: false });
    client.results = [bad(HAIKU), good(SONNET)];
    expect(await runner.run('t1', 'diagnosis', factory, NOW)).toMatchObject({
      status: 'failed',
      reason: 'unparseable_output',
      escalated: false,
    });
    expect(client.calls).toHaveLength(1);
  });

  it('a 5xx that persists after the client retries escalates; other errors do not', async () => {
    const { client, runner } = setup();
    client.results = [new AiRetryableError('overloaded', 529), good(SONNET)];
    expect(await runner.run('t1', 'diagnosis', factory, NOW)).toMatchObject({
      status: 'ok',
      model: SONNET,
      escalated: true,
    });
    // rate limit and connection errors are the queue's business (retry with backoff)
    const rate = setup();
    rate.client.results = [new AiRetryableError('slow down', 429), good(SONNET)];
    await expect(rate.runner.run('t1', 'diagnosis', factory, NOW)).rejects.toBeInstanceOf(
      AiRetryableError,
    );
    expect(rate.client.calls).toHaveLength(1);
    const fatal = setup();
    fatal.client.results = [new AiFatalError('bad request', 400), good(SONNET)];
    await expect(fatal.runner.run('t1', 'diagnosis', factory, NOW)).rejects.toBeInstanceOf(
      AiFatalError,
    );
    expect(fatal.client.calls).toHaveLength(1);
  });

  it('a 5xx on the escalated call too is left to the queue', async () => {
    const { client, store, runner } = setup();
    client.results = [new AiRetryableError('overloaded', 529), new AiRetryableError('boom', 503)];
    await expect(runner.run('t1', 'diagnosis', factory, NOW)).rejects.toBeInstanceOf(
      AiRetryableError,
    );
    expect(store.rows).toHaveLength(0);
  });

  it('a 5xx on both calls, then a retried attempt: the repeated billed call is recorded', async () => {
    const { client, store, runner } = setup();
    // attempt 0: haiku answers unusably (billed), the escalated call hits a 5xx -> BullMQ retries
    client.results = [bad(HAIKU), new AiRetryableError('boom', 503)];
    await expect(runner.run('t1', 'diagnosis', factory, NOW, 'diagnose-a1')).rejects.toBeInstanceOf(
      AiRetryableError,
    );
    expect(store.rows.map((x) => x.jobKey)).toEqual(['diagnose-a1#0']);
    // attempt 1 repeats the haiku call: billed again, so recorded under its own key
    client.results = [bad(HAIKU), good(SONNET)];
    await runner.run('t1', 'diagnosis', factory, NOW, 'diagnose-a1', undefined, { attempt: 1 });
    expect(store.rows.map((x) => x.jobKey)).toEqual([
      'diagnose-a1#0',
      'diagnose-a1#1',
      'diagnose-a1#1:escalated',
    ]);
    // an exact replay of the same attempt records nothing twice
    client.results = [bad(HAIKU), good(SONNET)];
    await runner.run('t1', 'diagnosis', factory, NOW, 'diagnose-a1', undefined, { attempt: 1 });
    expect(store.rows).toHaveLength(3);
  });

  it('startEscalated calls the next model once; without a next model or escalation it is the normal call', async () => {
    const a = setup();
    a.client.results = [good(OPUS)];
    expect(
      await a.runner.run('t1', 'weekly_report', factory, NOW, 'w1', undefined, {
        startEscalated: true,
      }),
    ).toMatchObject({ status: 'ok', model: OPUS, escalated: true });
    expect(a.client.calls.map((c) => c.model)).toEqual([OPUS]);
    expect(a.store.rows[0]).toMatchObject({ escalated: true, jobKey: 'w1#0:escalated' });

    // no further escalation after it: an unusable answer is final
    const b = setup();
    b.client.results = [bad(OPUS)];
    expect(
      await b.runner.run('t1', 'weekly_report', factory, NOW, undefined, undefined, {
        startEscalated: true,
      }),
    ).toMatchObject({ status: 'failed', reason: 'unparseable_output' });
    expect(b.client.calls).toHaveLength(1);

    // escalation off: today's single normal call on the primary model
    const off = setup({ ...DEFAULT_ROUTING, escalation: false });
    off.client.results = [good(SONNET)];
    await off.runner.run('t1', 'weekly_report', factory, NOW, undefined, undefined, {
      startEscalated: true,
    });
    expect(off.client.calls.map((c) => c.model)).toEqual([SONNET]);

    // opus primary: nothing above it, the normal call
    const top = setup({
      models: { ...DEFAULT_TASK_MODELS, weekly_report: OPUS },
      escalation: true,
    });
    top.client.results = [good(OPUS)];
    await top.runner.run('t1', 'weekly_report', factory, NOW, undefined, undefined, {
      startEscalated: true,
    });
    expect(top.client.calls.map((c) => c.model)).toEqual([OPUS]);
  });

  it('the budget gate runs again before the escalated call', async () => {
    const { client, store, runner } = setup();
    // the first call alone costs more than the whole monthly budget
    client.results = [bad(HAIKU, { usage: usage({ inputTokens: 100_000_000 }) }), good(SONNET)];
    expect(await runner.run('t1', 'diagnosis', factory, NOW)).toEqual({
      status: 'budget_exceeded',
    });
    expect(client.calls).toHaveLength(1);
    expect(store.rows).toHaveLength(1); // the first call stays recorded
  });

  it('no escalation call before the first when the budget is already spent', async () => {
    const { client, store, runner } = setup();
    store.spend = 5;
    expect(await runner.run('t1', 'diagnosis', factory, NOW)).toEqual({
      status: 'budget_exceeded',
    });
    expect(client.calls).toHaveLength(0);
  });

  it('when the request does not fit the bigger model, the first failure is reported', async () => {
    const { client, runner } = setup();
    client.tokens = () => 1000;
    const realCount = client.countTokens.bind(client);
    client.countTokens = (r, model) =>
      model === SONNET ? Promise.resolve(99_999) : realCount(r, model);
    client.results = [bad(HAIKU), good(SONNET)];
    expect(await runner.run('t1', 'diagnosis', factory, NOW)).toMatchObject({
      status: 'failed',
      reason: 'unparseable_output',
      escalated: false,
    });
    expect(client.calls).toHaveLength(1);
  });

  it('costs each call at its own model price', async () => {
    const { client, store, runner } = setup();
    const u = usage({ inputTokens: 1_000_000, outputTokens: 0 });
    client.results = [bad(HAIKU, { usage: u }), good(SONNET, { usage: u })];
    await runner.run('t1', 'diagnosis', factory, NOW);
    expect(store.rows.map((x) => x.costUsd)).toEqual([0.1, 2]);
  });
});

describe('usage report schema', () => {
  it('adds per-model totals and the escalation count without breaking the old shape', () => {
    const old = AiUsageReportSchema.parse({ rows: [] });
    expect(old).toEqual({ rows: [], byModel: [], escalations: 0, batchCalls: 0 });
    const next = AiUsageReportSchema.parse({
      rows: [],
      byModel: [
        {
          model: HAIKU,
          calls: 3,
          inputTokens: 9000,
          outputTokens: 1500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0.002,
          escalatedCalls: 1,
        },
      ],
      escalations: 1,
    });
    expect(next.byModel[0]!.model).toBe(HAIKU);
  });
});
