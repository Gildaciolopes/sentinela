import { describe, expect, it } from 'vitest';
import {
  DiagnosisOutputSchema,
  QuestionOutputSchema,
  WeeklyReportOutputSchema,
} from '@sentinela/schemas';
import type { AiRequest, AiTask } from '../src/ai/client.js';
import {
  defaultFixturesDir,
  FixtureAiClient,
  fixtureKey,
  loadFixtures,
} from '../src/ai/fixture-client.js';
import { createAiClient } from '../src/ai/client-factory.js';
import { AnthropicAiClient } from '../src/ai/anthropic-client.js';
import { DISCLAIMER_PT } from '../src/ai/prompts.js';
import { checkOutput, looksPortuguese } from '../scripts/ai-eval.js';
import { loadCases, requestOf } from '../scripts/ai-cases.js';

const SCHEMAS = {
  diagnosis: DiagnosisOutputSchema,
  weekly_report: WeeklyReportOutputSchema,
  question: QuestionOutputSchema,
  help: QuestionOutputSchema,
} as const;

const fixtures = loadFixtures(defaultFixturesDir());
const request = (task: AiTask, summary: string): AiRequest<unknown> => ({
  system: 's',
  user: 'u',
  schema: SCHEMAS[task],
  contextSummary: summary,
});

describe('fixture files', () => {
  it('say whether they were recorded: generic fallbacks are hand-authored, recorded ones name a real model and usage', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(9);
    for (const f of fixtures) {
      const name = `${f.task}-${f.case}`;
      if (f.generic) expect(f.recorded, name).toBe(false);
      if (f.recorded) {
        expect(f.model, name).toMatch(/^claude-/);
        expect(f.usage?.outputTokens, name).toBeGreaterThan(0);
      }
    }
  });

  it('every response is valid for the schema of its task', () => {
    for (const f of fixtures) {
      expect(SCHEMAS[f.task].safeParse(f.response).success, `${f.task}-${f.case}`).toBe(true);
    }
  });

  it('cover the required cases and a generic fallback per task', () => {
    const names = fixtures.map((f) => `${f.task}-${f.case}`);
    for (const n of [
      'diagnosis-anomaly-bearing',
      'diagnosis-temp-high-door',
      'diagnosis-power-loss',
      'weekly_report-quiet-week',
      'question-alarms-yesterday',
      'question-normal-this-week',
      'help-pricing-eight-devices',
    ]) {
      expect(names).toContain(n);
    }
    for (const task of ['diagnosis', 'weekly_report', 'question', 'help'] as const) {
      expect(fixtures.some((f) => f.task === task && f.generic)).toBe(true);
    }
  });

  it('keys are unique, and the eval cases that name a fixture produce exactly its key', () => {
    const keys = fixtures
      .filter((f) => !f.generic)
      .map((f) => fixtureKey(f.task, f.contextSummary));
    expect(new Set(keys).size).toBe(keys.length);
    for (const c of loadCases().filter((x) => x.fixtureCase)) {
      const f = fixtures.find((x) => x.task === c.task && x.case === c.fixtureCase);
      expect(f, c.id).toBeDefined();
      expect(requestOf(c).contextSummary, c.id).toBe(f!.contextSummary);
    }
  });

  it('diagnosis fixtures read as pt-BR and pass the eval rubric of their case', () => {
    for (const c of loadCases().filter((x) => x.task === 'diagnosis' && x.fixtureCase)) {
      const f = fixtures.find((x) => x.task === 'diagnosis' && x.case === c.fixtureCase)!;
      const failed = checkOutput(c, f.response).filter((k) => !k.ok);
      expect(failed, c.id).toEqual([]);
    }
    expect(DISCLAIMER_PT).toMatch(/IA/);
  });
});

describe('FixtureAiClient', () => {
  const client = new FixtureAiClient(fixtures);

  it('replays the fixture whose key matches, deterministically and for free', async () => {
    const a = await client.parseStructured(
      'diagnosis',
      request('diagnosis', 'code=ANOMALY;channel=1'),
    );
    const b = await client.parseStructured(
      'diagnosis',
      request('diagnosis', 'code=ANOMALY;channel=1'),
    );
    expect(a).toEqual(b);
    const file = fixtures.find((f) => f.task === 'diagnosis' && f.case === 'anomaly-bearing')!;
    expect(a.output).toEqual(file.response);
    expect(a.model).toBe('fixture');
    expect(a.stopReason).toBe('end_turn');
    expect(a.fixtureFallback).toBeUndefined();
  });

  it('an unknown context gets the generic fixture of the task, flagged', async () => {
    const r = await client.parseStructured(
      'diagnosis',
      request('diagnosis', 'code=TEMP_LOW;channel=2'),
    );
    expect(r.fixtureFallback).toBe(true);
    expect(r.output).toMatchObject({ causeCategory: 'unknown' });
    const q = await client.parseStructured(
      'question',
      request('question', 'question=qualquer coisa?'),
    );
    expect(q.fixtureFallback).toBe(true);
  });

  it('matches questions by their normalized text', async () => {
    const r = await client.parseStructured(
      'question',
      request('question', 'question=por que o freezer alarmou tanto ontem?'),
    );
    expect(r.fixtureFallback).toBeUndefined();
    const file = fixtures.find((f) => f.task === 'question' && f.case === 'alarms-yesterday')!;
    expect(r.output).toEqual(file.response);
  });

  it('the key depends on the task and on the summary', () => {
    expect(fixtureKey('diagnosis', 'x')).not.toBe(fixtureKey('question', 'x'));
    expect(fixtureKey('diagnosis', 'x')).not.toBe(fixtureKey('diagnosis', 'y'));
    expect(fixtureKey('diagnosis', 'x')).toBe(fixtureKey('diagnosis', 'x'));
  });

  it('counts tokens locally and never touches the network', async () => {
    expect(
      await client.countTokens({ ...request('diagnosis', 'x'), system: 'a'.repeat(350) }),
    ).toBeGreaterThan(90);
  });
});

describe('client selection by AI_MODE', () => {
  it('off has no client, fixture replays, live needs the SDK client', () => {
    expect(createAiClient('off')).toBeNull();
    expect(createAiClient('fixture')?.mode).toBe('fixture');
    process.env['ANTHROPIC_API_KEY'] = 'sk-test-not-real';
    try {
      expect(createAiClient('live')).toBeInstanceOf(AnthropicAiClient);
    } finally {
      delete process.env['ANTHROPIC_API_KEY'];
    }
  });
});

describe('eval rubric', () => {
  const diag = loadCases().find((c) => c.id === '02-temp-high-door-left-open')!;

  it('flags an urgency that does not fit the severity', () => {
    const out = {
      causeCategory: 'door_or_usage',
      likelyCause: 'A porta da Câmara fria ficou aberta e a temperatura subiu.',
      urgency: 'low',
      recommendedAction: 'Fechar a porta da Câmara fria e conferir a Sonda 1.',
      confidence: 0.7,
      evidence: [],
    };
    const bad = checkOutput(diag, out).filter((k) => !k.ok);
    expect(bad.map((k) => k.name)).toEqual(['urgency consistent with severity']);
  });

  it('flags an action that names neither equipment nor probe, and out-of-range confidence', () => {
    const out = {
      causeCategory: 'door_or_usage',
      likelyCause: 'Algo aconteceu com o que é de uso.',
      urgency: 'high',
      recommendedAction: 'Verificar o que é preciso para o caso.',
      confidence: 1.4,
      evidence: [],
    };
    const bad = checkOutput(diag, out)
      .filter((k) => !k.ok)
      .map((k) => k.name);
    expect(bad).toContain('action or cause names the equipment/probe');
    expect(bad).toContain('confidence in [0, 1]');
  });

  it('recognises Portuguese and rejects English', () => {
    expect(looksPortuguese('A temperatura não voltou para a faixa, chame um técnico.')).toBe(true);
    expect(looksPortuguese('The temperature is out of range and the door is open.')).toBe(false);
  });

  it('has the eight scenario cases', () => {
    expect(loadCases()).toHaveLength(8);
  });
});
