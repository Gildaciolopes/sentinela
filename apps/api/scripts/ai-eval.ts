/**
 * On-demand evaluation of the AI worker (FR-006). NOT run in CI: it needs ANTHROPIC_API_KEY and
 * costs money.
 *
 *   pnpm --filter @sentinela/api ai:eval          prints the estimate per case and in total, exits
 *   pnpm --filter @sentinela/api ai:eval --yes    runs the cases live, checks them, prints the
 *                                                 measured cost, writes eval/results/<date>.md
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Urgency } from '@sentinela/schemas';
import { AnthropicAiClient } from '../src/ai/anthropic-client.js';
import { estimateTokens } from '../src/ai/fixture-client.js';
import { estimateCostUsd, estimateRunCostUsd } from '../src/ai/prices.js';
import { TASK_INPUT_BUDGET, type AiTask } from '../src/ai/client.js';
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

async function main(): Promise<void> {
  const yes = process.argv.includes('--yes');
  const model = process.env['AI_MODEL'] ?? 'claude-opus-5-5';
  const hasKey = Boolean(process.env['ANTHROPIC_API_KEY']);
  const cases = loadCases();
  const client = hasKey ? new AnthropicAiClient(model) : null;

  console.log(`ai:eval, model ${model}, ${cases.length} cases`);
  if (!hasKey) {
    console.log(
      'ANTHROPIC_API_KEY is not set: token counts below are local estimates, and --yes is refused.',
    );
  }
  let estimateTotal = 0;
  const requests = new Map<string, ReturnType<typeof requestOf>>();
  for (const c of cases) {
    const req = requestOf(c);
    requests.set(c.id, req);
    const tokens = client
      ? await client.countTokens(req)
      : estimateTokens(req.system) + estimateTokens(req.user);
    const limit = TASK_INPUT_BUDGET[c.task as AiTask];
    const cost = estimateRunCostUsd(model, tokens, ASSUMED_OUTPUT_TOKENS[c.task as AiTask]);
    estimateTotal += cost;
    console.log(
      `  ${c.id.padEnd(34)} ${c.task.padEnd(14)} input ${String(tokens).padStart(5)} / ${limit}  est. ${money(cost)}${tokens > limit ? '  OVER BUDGET' : ''}`,
    );
  }
  console.log(
    `estimated total ${money(estimateTotal)} (no cache hits; output assumed ${JSON.stringify(ASSUMED_OUTPUT_TOKENS)} tokens incl. thinking)`,
  );
  if (!yes) {
    console.log('Nothing was run. Pass --yes to run these calls live and spend the money above.');
    return;
  }
  if (!client) throw new Error('--yes needs ANTHROPIC_API_KEY');

  let measured = 0;
  let passed = 0;
  let total = 0;
  const lines: string[] = [];
  for (const c of cases) {
    const req = requests.get(c.id)!;
    const r = await client.parseStructured(c.task as AiTask, req);
    const cost = estimateCostUsd(r.model, r.usage);
    measured += cost;
    const checks = checkOutput(c, r.output);
    total += checks.length;
    passed += checks.filter((k) => k.ok).length;
    console.log(
      `  ${c.id.padEnd(34)} ${r.stopReason.padEnd(9)} in ${r.usage.inputTokens} out ${r.usage.outputTokens} cache r/w ${r.usage.cacheReadTokens}/${r.usage.cacheWriteTokens} ${money(cost)} checks ${checks.filter((k) => k.ok).length}/${checks.length}`,
    );
    lines.push(
      `## ${c.id}`,
      '',
      `- task: ${c.task}, stop: ${r.stopReason}, model: ${r.model}`,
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
      `Model ${model}. ${cases.length} cases. Checks passed ${passed}/${total}.`,
      `Estimated before the run ${money(estimateTotal)}; measured ${money(measured)} (from usage and the price table in src/ai/prices.ts).`,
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
