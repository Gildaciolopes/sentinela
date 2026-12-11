import { z } from 'zod';
import type { AiTask } from './client.js';
import { priceOf } from './prices.js';

/**
 * Model routing: every task goes to the smallest model that fits, and a call whose answer is
 * unusable is escalated ONCE to the next model up (haiku -> sonnet -> opus). Opus has no next step.
 */
export interface ModelRouting {
  readonly models: Readonly<Record<AiTask, string>>;
  /** `AI_ESCALATION`: false never makes a second call. */
  readonly escalation: boolean;
}

export const DEFAULT_TASK_MODELS: Readonly<Record<AiTask, string>> = {
  diagnosis: 'claude-haiku-5-5',
  question: 'claude-haiku-5-5',
  help: 'claude-haiku-5-5',
  weekly_report: 'claude-sonnet-5-5',
};

export const DEFAULT_ROUTING: ModelRouting = { models: DEFAULT_TASK_MODELS, escalation: true };

/** The one step up from a model; a dated alias of a model follows its family (`<id>-<suffix>`). */
export const ESCALATION_STEPS: Readonly<Record<string, string>> = {
  'claude-haiku-5-5': 'claude-sonnet-5-5',
  'claude-sonnet-5-5': 'claude-opus-5-5',
};

export function escalationOf(model: string): string | null {
  const key = Object.keys(ESCALATION_STEPS).find((k) => model === k || model.startsWith(`${k}-`));
  return key ? (ESCALATION_STEPS[key] ?? null) : null;
}

/** Environment variable of each task's model. */
export const TASK_MODEL_ENV: Readonly<Record<AiTask, string>> = {
  diagnosis: 'AI_MODEL_DIAGNOSIS',
  question: 'AI_MODEL_QUESTION',
  help: 'AI_MODEL_HELP',
  weekly_report: 'AI_MODEL_WEEKLY_REPORT',
};

const emptyToUndefined = (v: unknown): unknown => (v === '' ? undefined : v);

/** A model id that must be in the price table: an unpriced model must never pass the budget. */
const pricedModel = (task: AiTask) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .min(1)
      .default(DEFAULT_TASK_MODELS[task])
      .refine((m) => priceOf(m) !== null, {
        message: 'has no entry in the price table (src/ai/prices.ts); add its price first',
      }),
  );

/** Zod shape of the routing variables, shared by the worker config and the eval/record scripts. */
export const AI_ROUTING_ENV_SHAPE = {
  AI_MODEL_DIAGNOSIS: pricedModel('diagnosis'),
  AI_MODEL_QUESTION: pricedModel('question'),
  AI_MODEL_HELP: pricedModel('help'),
  AI_MODEL_WEEKLY_REPORT: pricedModel('weekly_report'),
  /** `on` (default) escalates an unusable answer once; `off` never does. */
  AI_ESCALATION: z.preprocess(emptyToUndefined, z.enum(['on', 'off']).default('on')),
};

export function routingFromParsed(d: {
  AI_MODEL_DIAGNOSIS: string;
  AI_MODEL_QUESTION: string;
  AI_MODEL_HELP: string;
  AI_MODEL_WEEKLY_REPORT: string;
  AI_ESCALATION: 'on' | 'off';
}): ModelRouting {
  return {
    models: {
      diagnosis: d.AI_MODEL_DIAGNOSIS,
      question: d.AI_MODEL_QUESTION,
      help: d.AI_MODEL_HELP,
      weekly_report: d.AI_MODEL_WEEKLY_REPORT,
    },
    escalation: d.AI_ESCALATION === 'on',
  };
}

/** Routing from an environment (scripts); throws with the variable name on a bad value. */
export function routingFromEnv(env: NodeJS.ProcessEnv = process.env): ModelRouting {
  const parsed = z.object(AI_ROUTING_ENV_SHAPE).safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `Invalid AI routing: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return routingFromParsed(parsed.data);
}
