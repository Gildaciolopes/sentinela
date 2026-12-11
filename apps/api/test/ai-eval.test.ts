import { describe, expect, it } from 'vitest';
import { comparisonTable, parseEvalArgs, resolveModels, type EvalRun } from '../scripts/ai-eval.js';

const run = (over: Partial<EvalRun>): EvalRun => ({
  caseId: 'c1',
  task: 'diagnosis',
  model: 'claude-haiku-5-5',
  passed: 5,
  total: 5,
  inputTokens: 3000,
  outputTokens: 900,
  costUsd: 0.00075,
  latencyMs: 4200,
  stopReason: 'end_turn',
  ...over,
});

describe('ai:eval options', () => {
  it('resolves aliases and priced ids, and refuses anything else', () => {
    expect(resolveModels('haiku,sonnet,opus')).toEqual([
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
      'claude-opus-5-5',
    ]);
    expect(resolveModels('haiku, claude-haiku-5-5')).toEqual(['claude-haiku-5-5']);
    expect(() => resolveModels('gpt-9')).toThrow(/no entry in src\/ai\/prices/);
    expect(() => resolveModels(' , ')).toThrow(/at least one/);
  });

  it('parses --task, --models and --yes; without --yes nothing is allowed to run', () => {
    expect(parseEvalArgs([])).toEqual({ yes: false, task: null, models: null });
    expect(parseEvalArgs(['--task', 'diagnosis', '--models', 'haiku,opus', '--yes'])).toEqual({
      yes: true,
      task: 'diagnosis',
      models: ['claude-haiku-5-5', 'claude-opus-5-5'],
    });
    expect(() => parseEvalArgs(['--task', 'nope'])).toThrow(/unknown task/);
    expect(() => parseEvalArgs(['--models'])).toThrow(/needs a value/);
  });
});

describe('comparison table', () => {
  it('shows pass/fail, tokens, cost and latency per case and model, with totals', () => {
    const table = comparisonTable([
      run({}),
      run({ model: 'claude-sonnet-5-5', costUsd: 0.015, latencyMs: 7000 }),
      run({ caseId: 'c2', passed: 3 }), // haiku fails some checks
      run({ caseId: 'c2', model: 'claude-sonnet-5-5', stopReason: 'max_tokens' }),
    ]);
    const lines = table.split('\n');
    expect(lines[0]).toMatch(/case\s+claude-haiku-5-5\s+claude-sonnet-5-5/);
    expect(lines[1]).toContain('PASS 5/5 | 3000/900 tok | $0.0008 | 4.2s');
    expect(lines[1]).toContain('$0.0150 | 7.0s');
    expect(lines[2]).toContain('FAIL 3/5');
    expect(lines[2]).toContain('FAIL 5/5'); // truncated output is a fail whatever the checks say
    expect(lines[3]).toMatch(/^TOTAL\s+1\/2 pass/);
  });
});
