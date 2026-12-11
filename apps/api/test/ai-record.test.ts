import { describe, expect, it } from 'vitest';
import type { AiFixture } from '../src/ai/fixture-client.js';
import { loadCases } from '../scripts/ai-cases.js';
import { runRecord } from '../scripts/ai-record.js';
import { DEFAULT_TASK_MODELS } from '../src/ai/routing.js';
import { okResult, ScriptedClient } from './ai-fakes.js';

const cases = loadCases().filter((c) => c.fixtureCase);

describe('ai:record gate', () => {
  it('has cases to record', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  it('without --yes it counts tokens and prints the estimate, then makes no model call', async () => {
    const client = new ScriptedClient();
    client.tokens = () => 2000;
    const lines: string[] = [];
    const written: string[] = [];
    const ran = await runRecord(
      client,
      DEFAULT_TASK_MODELS,
      cases,
      false,
      (file) => written.push(file),
      '/nowhere',
      (l) => lines.push(l),
    );
    expect(ran).toBe(false);
    expect(client.counted).toHaveLength(cases.length);
    expect(client.calls).toHaveLength(0);
    expect(written).toHaveLength(0);
    expect(lines.filter((l) => l.includes('est. $'))).toHaveLength(cases.length);
    expect(lines.some((l) => l.startsWith('estimated total $'))).toBe(true);
    expect(lines.some((l) => l.includes('Pass --yes'))).toBe(true);
  });

  it('with --yes it makes one call per case and writes the fixtures', async () => {
    const client = new ScriptedClient();
    client.results = cases.map(() => okResult({ answer: 'x' }));
    const written: { file: string; fixture: AiFixture }[] = [];
    const ran = await runRecord(
      client,
      DEFAULT_TASK_MODELS,
      cases,
      true,
      (file, fixture) => written.push({ file, fixture }),
      '/out',
      () => undefined,
    );
    expect(ran).toBe(true);
    expect(client.calls).toHaveLength(cases.length);
    expect(written).toHaveLength(cases.length);
    expect(written[0]!.fixture.recorded).toBe(true);
    expect(written[0]!.file.startsWith('/out/')).toBe(true);
  });
});
