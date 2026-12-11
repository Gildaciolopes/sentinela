/**
 * On-demand evaluation of the AI worker (FR-006). NOT run in CI: it needs ANTHROPIC_API_KEY and
 * costs money.
 *
 *   pnpm --filter @sentinela/api ai:eval          prints the estimate per case and in total, exits
 *   pnpm --filter @sentinela/api ai:eval --yes    runs the cases live, checks them, prints the
 *                                                 measured cost, writes eval/results/<date>.md
 *
 * Options (the estimate and the `--yes` gate always apply):
 *   --task <name>          only the cases of one task (diagnosis, weekly_report, question, help)
 *   --models <list>        run the same cases on several models, e.g. `haiku,sonnet,opus` (aliases
 *                          or priced model ids), and print a comparison table; without it each case
 *                          runs once on the model routed to its task (`AI_MODEL_*`). No escalation.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AI_TASKS, type Urgency } from '@sentinela/schemas';
import { AnthropicAiClient } from '../src/ai/anthropic-client.js';
import { estimateTokens } from '../src/ai/fixture-client.js';
import { estimateCostUsd, estimateRunCostUsd, priceOf } from '../src/ai/prices.js';
import { TASK_INPUT_BUDGET, type AiTask } from '../src/ai/client.js';
import { routingFromEnv } from '../src/ai/routing.js';
import { ASSUMED_OUTPUT_TOKENS, loadCases, requestOf, type EvalCase } from './ai-cases.js';

/** A rough pt-BR check: more Portuguese than English function words, and some Portuguese signs. */
export function looksPortuguese(text: string): boolean {
  const words = text.toLowerCase().match(/[a-zà-ú]+/g) ?? [];
  const pt = new Set(['de', 'do', 'da', 'que', 'não', 'para', 'com', 'em', 'uma', 'os', 'as', 'é']);
  const en = new Set(['the', 'and', 'of', 'to', 'is', 'with', 'for', 'that', 'this', 'are']);
  const p = words.filter((w) => pt.has(w)).length;
  const e = words.filter((w) => en.has(w)).length;
  return p >= 2 && p > e;
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

/** Structural and rubric checks of one output. Pure, so it is unit-testable without a key. */
export function checkOutput(c: EvalCase, out: unknown): Check[] {
  const o = out as Record<string, unknown> | null;
  if (!o) return [{ name: 'parsed output', ok: false }];
  const checks: Check[] = [{ name: 'parsed output', ok: true }];
  if (c.task === 'diagnosis') {
    const urgency = o['urgency'] as Urgency;
    checks.push({
      name: 'urgency consistent with severity',
      ok: c.expect.urgency.includes(urgency),
      detail: `got ${String(urgency)}, expected one of ${c.expect.urgency.join('/')}`,
    });
    const text = `${String(o['likelyCause'])} ${String(o['recommendedAction'])}`.toLowerCase();
    const needles = c.expect.mentionsAny.length ? c.expect.mentionsAny : [c.device.name, 'sonda'];
    checks.push({
      name: 'action or cause names the equipment/probe',
      ok: needles.some((n) => text.includes(n.toLowerCase())),
      detail: `looked for ${needles.join(' | ')}`,
    });
    const conf = o['confidence'];
    checks.push({
      name: 'confidence in [0, 1]',
      ok: typeof conf === 'number' && conf >= 0 && conf <= 1,
    });
    if (c.expect.causeCategories) {
      checks.push({
        name: 'cause category plausible',
        ok: c.expect.causeCategories.includes(String(o['causeCategory'])),
        detail: `got ${String(o['causeCategory'])}`,
      });
    }
    checks.push({
      name: 'pt-BR',
      ok: looksPortuguese(`${String(o['likelyCause'])} ${String(o['recommendedAction'])}`),
    });
  } else if (c.task === 'question') {
    checks.push({ name: 'answer present', ok: String(o['answer'] ?? '').length > 10 });
    checks.push({
      name: 'states the data window used',
      ok: Array.isArray(o['usedData']) && o['usedData'].length > 0,
    });
    checks.push({ name: 'pt-BR', ok: looksPortuguese(String(o['answer'])) });
  } else {
    checks.push({ name: 'summary present', ok: String(o['summary'] ?? '').length > 20 });
    checks.push({
      name: 'one line per equipment',
      ok: Array.isArray(o['equipment']) && o['equipment'].length >= 1,
    });
    checks.push({ name: 'pt-BR', ok: looksPortuguese(String(o['summary'])) });
  }
  return checks;
}

const money = (n: number): string => `$${n.toFixed(4)}`;

export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
};

/** `haiku,sonnet` -> model ids; an id must be priced (an unpriced model is never evaluated). */
export function resolveModels(list: string): string[] {
  const ids = list
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => MODEL_ALIASES[x] ?? x);
  if (ids.length === 0) throw new Error('--models needs at least one model');
  for (const id of ids) {
    if (!priceOf(id)) throw new Error(`--models: "${id}" has no entry in src/ai/prices.ts`);
  }
  return [...new Set(ids)];
}

export interface EvalArgs {
  yes: boolean;
  task: AiTask | null;
  models: string[] | null;
}

export function parseEvalArgs(argv: string[]): EvalArgs {
  const value = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    if (i === -1) return null;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  const task = value('--task');
  if (task !== null && !(AI_TASKS as readonly string[]).includes(task)) {
    throw new Error(`--task: unknown task "${task}" (one of ${AI_TASKS.join(', ')})`);
  }
  const models = value('--models');
  return {
    yes: argv.includes('--yes'),
    task: task as AiTask | null,
    models: models === null ? null : resolveModels(models),
  };
}

/** One case run on one model. */
export interface EvalRun {
  caseId: string;
  task: AiTask;
  model: string;
  passed: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  stopReason: string;
}

const runPassed = (r: EvalRun): boolean => r.passed === r.total && r.stopReason === 'end_turn';

/** Cases as rows, models as columns: pass/fail, checks, tokens in/out, cost and latency of each run. */
export function comparisonTable(runs: EvalRun[]): string {
  const models = [...new Set(runs.map((r) => r.model))];
  const cell = (r: EvalRun | undefined): string =>
    r
      ? `${runPassed(r) ? 'PASS' : 'FAIL'} ${r.passed}/${r.total} | ${r.inputTokens}/${r.outputTokens} tok | ${money(r.costUsd)} | ${(r.latencyMs / 1000).toFixed(1)}s`
      : '-';
  const caseIds = [...new Set(runs.map((r) => r.caseId))];
  const rows = caseIds.map((id) => [
    id,
    ...models.map((m) => cell(runs.find((r) => r.caseId === id && r.model === m))),
  ]);
  const totals = [
    'TOTAL',
    ...models.map((m) => {
      const mine = runs.filter((r) => r.model === m);
      const cost = mine.reduce((n, r) => n + r.costUsd, 0);
      const ms = mine.reduce((n, r) => n + r.latencyMs, 0);
      return `${mine.filter(runPassed).length}/${mine.length} pass | ${money(cost)} | ${(ms / 1000).toFixed(1)}s`;
    }),
  ];
  const table = [['case', ...models], ...rows, totals];
  const widths = table[0]!.map((_, c) => Math.max(...table.map((row) => (row[c] ?? '').length)));
  return table.map((row) => row.map((v, c) => v.padEnd(widths[c]!)).join('  ')).join('\n');
}

async function main(): Promise<void> {
  const args = parseEvalArgs(process.argv.slice(2));
  const routing = routingFromEnv();
  const hasKey = Boolean(process.env['ANTHROPIC_API_KEY']);
  const cases = loadCases().filter((c) => args.task === null || c.task === args.task);
  const client = hasKey ? new AnthropicAiClient() : null;
  const modelsOf = (task: AiTask): string[] => args.models ?? [routing.models[task]];

  console.log(
    `ai:eval, ${cases.length} cases, ` +
      (args.models
        ? `models ${args.models.join(', ')}`
        : `routed models ${JSON.stringify(routing.models)}`) +
      (args.task ? `, task ${args.task}` : ''),
  );
  if (!hasKey) {
    console.log(
      'ANTHROPIC_API_KEY is not set: token counts below are local estimates, and --yes is refused.',
    );
  }
  let estimateTotal = 0;
  const requests = new Map<string, ReturnType<typeof requestOf>>();
  for (const c of cases) {
    const task = c.task as AiTask;
    const req = requestOf(c);
    requests.set(c.id, req);
    for (const model of modelsOf(task)) {
      const tokens = client
        ? await client.countTokens(req, model)
        : estimateTokens(req.system) + estimateTokens(req.user);
      const limit = TASK_INPUT_BUDGET[task];
      const cost = estimateRunCostUsd(model, tokens, ASSUMED_OUTPUT_TOKENS[task]);
      estimateTotal += cost;
      console.log(
        `  ${c.id.padEnd(34)} ${c.task.padEnd(14)} ${model.padEnd(18)} input ${String(tokens).padStart(5)} / ${limit}  est. ${money(cost)}${tokens > limit ? '  OVER BUDGET' : ''}`,
      );
    }
  }
  console.log(
    `estimated total ${money(estimateTotal)} (no cache hits; output assumed ${JSON.stringify(ASSUMED_OUTPUT_TOKENS)} tokens incl. thinking)`,
  );
  if (!args.yes) {
    console.log('Nothing was run. Pass --yes to run these calls live and spend the money above.');
    return;
  }
  if (!client) throw new Error('--yes needs ANTHROPIC_API_KEY');

  const runs: EvalRun[] = [];
  const lines: string[] = [];
  for (const c of cases) {
    const task = c.task as AiTask;
    const req = requests.get(c.id)!;
    for (const model of modelsOf(task)) {
      const started = Date.now();
      const r = await client.parseStructured(task, req, model);
      const latencyMs = Date.now() - started;
      const cost = estimateCostUsd(r.model, r.usage);
      const checks = checkOutput(c, r.output);
      const passed = checks.filter((k) => k.ok).length;
      runs.push({
        caseId: c.id,
        task,
        model,
        passed,
        total: checks.length,
        inputTokens: r.usage.inputTokens,
        outputTokens: r.usage.outputTokens,
        costUsd: cost,
        latencyMs,
        stopReason: r.stopReason,
      });
      console.log(
        `  ${c.id.padEnd(34)} ${model.padEnd(18)} ${r.stopReason.padEnd(9)} in ${r.usage.inputTokens} out ${r.usage.outputTokens} cache r/w ${r.usage.cacheReadTokens}/${r.usage.cacheWriteTokens} ${money(cost)} ${(latencyMs / 1000).toFixed(1)}s checks ${passed}/${checks.length}`,
      );
      lines.push(
        `## ${c.id} on ${model}`,
        '',
        `- task: ${c.task}, stop: ${r.stopReason}, model: ${r.model}, latency: ${(latencyMs / 1000).toFixed(1)}s`,
        `- tokens: in ${r.usage.inputTokens}, out ${r.usage.outputTokens}, cache read ${r.usage.cacheReadTokens}, cache write ${r.usage.cacheWriteTokens}`,
        `- measured cost: ${money(cost)}`,
        ...checks.map(
          (k) => `- [${k.ok ? 'x' : ' '}] ${k.name}${k.detail && !k.ok ? ` (${k.detail})` : ''}`,
        ),
        '',
        '```json',
        JSON.stringify(r.output, null, 2),
        '```',
        '',
      );
    }
  }
  const measured = runs.reduce((n, r) => n + r.costUsd, 0);
  const passed = runs.reduce((n, r) => n + r.passed, 0);
  const total = runs.reduce((n, r) => n + r.total, 0);
  const table = comparisonTable(runs);
  console.log(`\n${table}\n`);
  console.log(`measured total ${money(measured)}; checks passed ${passed}/${total}`);

  const day = new Date().toISOString().slice(0, 10);
  const dir = resolve(process.cwd(), 'eval/results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${day}.md`);
  writeFileSync(
    file,
    [
      `# AI eval ${day}`,
      '',
      `${cases.length} cases on ${[...new Set(runs.map((r) => r.model))].join(', ')}. Checks passed ${passed}/${total}.`,
      `Estimated before the run ${money(estimateTotal)}; measured ${money(measured)} (from usage and the price table in src/ai/prices.ts).`,
      '',
      '```',
      table,
      '```',
      '',
      ...lines,
    ].join('\n'),
  );
  console.log(`wrote ${file}`);
}

if (process.argv[1]?.endsWith('ai-eval.ts')) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
