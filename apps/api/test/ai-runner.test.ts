import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AiFatalError,
  AiRetryableError,
  TASK_INPUT_BUDGET,
  type AiRequest,
} from '../src/ai/client.js';
import { estimateCostUsd, estimateRunCostUsd, PRICES } from '../src/ai/prices.js';
import { AiRunner } from '../src/ai/runner.js';
import { MemoryUsage, okResult, ScriptedClient, usage } from './ai-fakes.js';

const Out = z.object({ answer: z.string() });
const quiet = { log: () => undefined, warn: () => undefined };
const NOW = new Date('2026-12-10T12:00:00Z');

const factory =
  (levels: number) =>
  (level: number): AiRequest<{ answer: string }> | null =>
    level < levels
      ? { system: 's', user: `level ${level}`, schema: Out, contextSummary: `lvl${level}` }
      : null;

describe('price table and cost math', () => {
  it('prices opus 5.5 at $4/$20 with cache read $0.20 and cache write 1.25x input', () => {
    expect(PRICES['claude-opus-5-5']).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
    const cost = estimateCostUsd('claude-opus-5-5', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(4 + 20 + 0.2 + 5, 9);
  });

  it('prices each model per its own card, cache reads at 0.1x input on haiku', () => {
    expect(PRICES['claude-haiku-5-5']).toMatchObject({ input: 0.1, output: 0.5, cacheRead: 0.01 });
    expect(PRICES['claude-sonnet-5-5']).toMatchObject({ input: 2, output: 10, cacheRead: 0.2 });
    const cacheRead = usage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 });
    expect(estimateCostUsd('claude-haiku-5-5', cacheRead)).toBeCloseTo(0.01, 9);
    expect(estimateCostUsd('claude-sonnet-5-5', cacheRead)).toBeCloseTo(0.2, 9);
    expect(estimateCostUsd('claude-opus-5-5', cacheRead)).toBeCloseTo(0.2, 9);
  });

  it('haiku base rate applies: every task budget is far below its 100K-token surcharge line', () => {
    // Haiku 5.5 is $0.50/$2.50 above 100K-token prompts; the table holds the base rate only.
    for (const limit of Object.values(TASK_INPUT_BUDGET)) expect(limit).toBeLessThanOrEqual(12_000);
    expect(Math.max(...Object.values(TASK_INPUT_BUDGET))).toBeLessThan(100_000);
  });

  it('prices sonnet and haiku; only the fixture replay is free', () => {
    expect(estimateRunCostUsd('claude-sonnet-5-5', 1_000_000, 1_000_000)).toBeCloseTo(12, 9);
    expect(estimateRunCostUsd('claude-haiku-5-5', 1_000_000, 1_000_000)).toBeCloseTo(0.6, 9);
    expect(estimateRunCostUsd('fixture', 1_000_000, 1_000_000)).toBe(0);
  });

  it('an unknown model is billed at the most expensive entry, with a warning', () => {
    const warnings: string[] = [];
    const cost = estimateCostUsd(
      'claude-mystery-9',
      usage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }),
      (m) => warnings.push(m),
    );
    expect(cost).toBeCloseTo(24, 9); // opus: 4 + 20
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('claude-mystery-9');
    // once per model
    estimateCostUsd('claude-mystery-9', usage(), (m) => warnings.push(m));
    expect(warnings).toHaveLength(1);
  });

  it('a dated alias matches its table entry by prefix, without a warning', () => {
    const warnings: string[] = [];
    const u = usage({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
    expect(estimateCostUsd('claude-sonnet-5-5-20261201', u, (m) => warnings.push(m))).toBeCloseTo(
      12,
      9,
    );
    expect(estimateCostUsd('claude-opus-5-5-20261201', u, (m) => warnings.push(m))).toBeCloseTo(
      24,
      9,
    );
    expect(warnings).toHaveLength(0);
  });

  it('records the job key and records a job once', async () => {
    const client = new ScriptedClient();
    client.results = [okResult({ answer: 'x' }), okResult({ answer: 'y' })];
    const store = new MemoryUsage();
    const runner = new AiRunner(client, store, 5, quiet);
    await runner.run('t1', 'question', factory(1), NOW, 'question-q1');
    await runner.run('t1', 'question', factory(1), NOW, 'question-q1');
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]!.jobKey).toBe('question-q1#0');
  });

  it('an unpriced model cannot bypass the budget', async () => {
    const client = new ScriptedClient();
    client.results = [
      okResult(
        { answer: 'x' },
        { model: 'claude-unlisted-1', usage: usage({ inputTokens: 1_000_000 }) },
      ),
    ];
    const store = new MemoryUsage();
    await new AiRunner(client, store, 5, quiet).run('t1', 'question', factory(1), NOW);
    expect(store.rows[0]!.costUsd).toBeGreaterThan(0);
  });

  it('a typical diagnosis costs cents, not dollars', () => {
    const c = estimateCostUsd('claude-opus-5-5', usage({ inputTokens: 3000, outputTokens: 2500 }));
    expect(c).toBeCloseTo(0.012 + 0.05, 6);
  });
});

describe('AiRunner', () => {
  it('runs the call, records usage and cost, and returns the output', async () => {
    const client = new ScriptedClient();
    client.results = [
      okResult({ answer: 'x' }, { usage: usage({ inputTokens: 2000, outputTokens: 1000 }) }),
    ];
    const store = new MemoryUsage();
    const r = await new AiRunner(client, store, 5, quiet).run('t1', 'question', factory(1), NOW);
    expect(r).toMatchObject({ status: 'ok', output: { answer: 'x' }, model: 'claude-opus-5-5' });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ tenantId: 't1', task: 'question', inputTokens: 2000 });
    expect(store.rows[0]!.costUsd).toBeCloseTo(0.008 + 0.02, 9);
  });

  it('over the monthly budget: no call, no usage, status budget_exceeded', async () => {
    const client = new ScriptedClient();
    const store = new MemoryUsage();
    store.spend = 5;
    const r = await new AiRunner(client, store, 5, quiet).run('t1', 'diagnosis', factory(1), NOW);
    expect(r).toEqual({ status: 'budget_exceeded' });
    expect(client.calls).toHaveLength(0);
    expect(client.counted).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it('a zero budget refuses everything; a budget with room does not', async () => {
    const client = new ScriptedClient();
    client.results = [okResult({ answer: 'x' })];
    const store = new MemoryUsage();
    expect(
      await new AiRunner(client, store, 0, quiet).run('t1', 'question', factory(1), NOW),
    ).toEqual({
      status: 'budget_exceeded',
    });
    store.spend = 4.99;
    expect(
      (await new AiRunner(client, store, 5, quiet).run('t1', 'question', factory(1), NOW)).status,
    ).toBe('ok');
  });

  it("another tenant's spend does not count", async () => {
    const client = new ScriptedClient();
    client.results = [okResult({ answer: 'x' })];
    const store = new MemoryUsage();
    store.rows.push({
      tenantId: 't2',
      task: 'question',
      model: 'm',
      ...usage(),
      costUsd: 100,
      escalated: false,
    });
    expect(
      (await new AiRunner(client, store, 5, quiet).run('t1', 'question', factory(1), NOW)).status,
    ).toBe('ok');
  });

  it('shrinks the context until it fits the task budget (diagnosis 6000)', async () => {
    const client = new ScriptedClient();
    client.tokens = (r) =>
      r.contextSummary === 'lvl0' ? 9000 : r.contextSummary === 'lvl1' ? 6500 : 5000;
    client.results = [okResult({ answer: 'x' })];
    const r = await new AiRunner(client, new MemoryUsage(), 5, quiet).run(
      't1',
      'diagnosis',
      factory(5),
      NOW,
    );
    expect(r.status).toBe('ok');
    expect(client.counted.map((c) => c.contextSummary)).toEqual(['lvl0', 'lvl1', 'lvl2']);
    expect(client.calls[0]!.request.contextSummary).toBe('lvl2');
  });

  it('uses the weekly (12000) and question (6000) budgets', async () => {
    const client = new ScriptedClient();
    client.tokens = () => 8000;
    client.results = [okResult({ answer: 'x' })];
    const runner = new AiRunner(client, new MemoryUsage(), 5, quiet);
    expect((await runner.run('t1', 'weekly_report', factory(1), NOW)).status).toBe('ok');
    expect(await runner.run('t1', 'question', factory(1), NOW)).toEqual({
      status: 'failed',
      reason: 'context_too_large',
      model: 'claude-haiku-5-5',
      escalated: false,
    });
  });

  it('nothing fits: failed context_too_large, no call', async () => {
    const client = new ScriptedClient();
    client.tokens = () => 99_999;
    const r = await new AiRunner(client, new MemoryUsage(), 5, quiet).run(
      't1',
      'diagnosis',
      factory(3),
      NOW,
    );
    expect(r).toEqual({
      status: 'failed',
      reason: 'context_too_large',
      model: 'claude-haiku-5-5',
      escalated: false,
    });
    expect(client.calls).toHaveLength(0);
  });

  it('maps refusal, truncation and unparseable output to stored outcomes, still recording the usage', async () => {
    const client = new ScriptedClient();
    const store = new MemoryUsage();
    const runner = new AiRunner(client, store, 5, quiet);
    client.results = [okResult(null, { stopReason: 'refusal' })];
    expect(await runner.run('t1', 'diagnosis', factory(1), NOW)).toEqual({
      status: 'refused',
      reason: 'model_refused',
      model: 'claude-opus-5-5',
      escalated: false,
    });
    // a cut-off or unparseable answer is retried once on the next model; here that fails too
    client.results = [
      okResult(null, { stopReason: 'max_tokens' }),
      okResult(null, { stopReason: 'max_tokens' }),
    ];
    expect(await runner.run('t1', 'diagnosis', factory(1), NOW)).toEqual({
      status: 'failed',
      reason: 'max_tokens',
      model: 'claude-opus-5-5',
      escalated: true,
    });
    client.results = [okResult(null), okResult(null)];
    expect(await runner.run('t1', 'diagnosis', factory(1), NOW)).toEqual({
      status: 'failed',
      reason: 'unparseable_output',
      model: 'claude-opus-5-5',
      escalated: true,
    });
    expect(store.rows).toHaveLength(5); // every call is recorded
  });

  it('lets provider errors through so the queue can classify and retry', async () => {
    const client = new ScriptedClient();
    const runner = new AiRunner(client, new MemoryUsage(), 5, quiet);
    client.results = [new AiRetryableError('rate limited', 429)];
    await expect(runner.run('t1', 'question', factory(1), NOW)).rejects.toBeInstanceOf(
      AiRetryableError,
    );
    client.results = [new AiFatalError('bad request', 400)];
    await expect(runner.run('t1', 'question', factory(1), NOW)).rejects.toBeInstanceOf(
      AiFatalError,
    );
  });
});
