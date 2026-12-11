import { describe, expect, it } from 'vitest';
import {
  DiagnosisOutputSchema,
  QuestionOutputSchema,
  WeeklyReportOutputSchema,
} from '@sentinela/schemas';
import type { AiTask } from '../src/ai/client.js';
import {
  DIAGNOSIS_EXAMPLES,
  HELP_EXAMPLES,
  QUESTION_EXAMPLES,
  WEEKLY_EXAMPLES,
} from '../src/ai/prompt-examples.js';
import { systemPrompt } from '../src/ai/prompts.js';

const TASKS: AiTask[] = ['diagnosis', 'weekly_report', 'question', 'help'];
/** The rough estimate the fixture client uses: about 3.5 characters per token. */
const roughTokens = (text: string): number => Math.ceil(text.length / 3.5);

describe('system prompts with worked examples', () => {
  it('are at least 512 tokens each, so the cache breakpoint works on haiku and sonnet', () => {
    for (const task of TASKS) {
      expect(roughTokens(systemPrompt(task)), task).toBeGreaterThanOrEqual(512);
    }
  });

  it('are byte-stable: two builds of a task are identical', () => {
    for (const task of TASKS) expect(systemPrompt(task)).toBe(systemPrompt(task));
  });

  it('carry no dates, years, ids or randomness', () => {
    for (const task of TASKS) {
      const p = systemPrompt(task);
      expect(p, task).not.toMatch(/\b20\d{2}\b/);
      expect(p, task).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{2,4}/);
      expect(p, task).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
      expect(p, task).not.toMatch(/c[a-z0-9]{24}/); // cuid
    }
  });

  it('include the examples of their task, and say they are synthetic', () => {
    expect(systemPrompt('diagnosis')).toContain('Exemplo 3');
    expect(systemPrompt('weekly_report')).toContain('Exemplo 2');
    expect(systemPrompt('question')).toContain('Exemplo 1');
    expect(systemPrompt('help')).toContain('Exemplo 1');
    for (const task of TASKS) expect(systemPrompt(task)).toContain('sintéticos');
  });

  it('diagnosis and weekly report have 2 to 3 examples', () => {
    expect(DIAGNOSIS_EXAMPLES.length).toBeGreaterThanOrEqual(2);
    expect(DIAGNOSIS_EXAMPLES.length).toBeLessThanOrEqual(3);
    expect(WEEKLY_EXAMPLES.length).toBeGreaterThanOrEqual(2);
    expect(WEEKLY_EXAMPLES.length).toBeLessThanOrEqual(3);
  });
});

describe('the examples follow the output schema of their task', () => {
  it('diagnosis', () => {
    for (const e of DIAGNOSIS_EXAMPLES) {
      expect(DiagnosisOutputSchema.safeParse(e.output).success).toBe(true);
    }
  });
  it('weekly report', () => {
    for (const e of WEEKLY_EXAMPLES) {
      expect(WeeklyReportOutputSchema.safeParse(e.output).success).toBe(true);
    }
  });
  it('question and help', () => {
    for (const e of [...QUESTION_EXAMPLES, ...HELP_EXAMPLES]) {
      expect(QuestionOutputSchema.safeParse(e.output).success).toBe(true);
    }
  });
  it('weekly examples list one line per equipment, and diagnosis ones cite their evidence', () => {
    for (const e of WEEKLY_EXAMPLES) expect(e.output.equipment.length).toBeGreaterThanOrEqual(1);
    for (const e of DIAGNOSIS_EXAMPLES) expect(e.output.evidence.length).toBeGreaterThanOrEqual(1);
  });
});
