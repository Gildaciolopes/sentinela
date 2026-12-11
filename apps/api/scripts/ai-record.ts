/**
 * Re-records the AI fixtures with a real key (the owner runs this; it is NOT run in CI and costs
 * money, one call per eval case that names a `fixtureCase`).
 *
 *   ANTHROPIC_API_KEY=... pnpm --filter @sentinela/api ai:record          prints the token count and
 *                                                                          estimated cost per case and
 *                                                                          in total, then exits
 *   ANTHROPIC_API_KEY=... pnpm --filter @sentinela/api ai:record --yes    makes the calls and writes
 *
 * Every case is recorded with the model routed to its task (`AI_MODEL_DIAGNOSIS` and the others;
 * no escalation). Writes `test/fixtures/ai/<task>-<fixtureCase>.json` with `"recorded": true`, the
 * model and the measured usage. The `generic-*` fallbacks are never overwritten.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AnthropicAiClient } from '../src/ai/anthropic-client.js';
import type { AiClient, AiTask } from '../src/ai/client.js';
import { defaultFixturesDir, type AiFixture } from '../src/ai/fixture-client.js';
import { estimateCostUsd, estimateRunCostUsd } from '../src/ai/prices.js';
import { routingFromEnv } from '../src/ai/routing.js';
import { ASSUMED_OUTPUT_TOKENS, loadCases, requestOf, type EvalCase } from './ai-cases.js';

const money = (n: number): string => `$${n.toFixed(4)}`;

/** Counts the tokens of every recordable case and prices them; nothing is generated. */
export async function estimateRecording(
  client: Pick<AiClient, 'countTokens'>,
  models: Readonly<Record<AiTask, string>>,
  cases: EvalCase[],
  log: (line: string) => void = console.log,
): Promise<number> {
  let total = 0;
  for (const c of cases) {
    const model = models[c.task as AiTask];
    const tokens = await client.countTokens(requestOf(c), model);
    const cost = estimateRunCostUsd(model, tokens, ASSUMED_OUTPUT_TOKENS[c.task as AiTask]);
    total += cost;
    log(
      `  ${c.id.padEnd(34)} ${c.task.padEnd(14)} ${model.padEnd(18)} input ${String(tokens).padStart(5)}  est. ${money(cost)}`,
    );
  }
  log(
    `estimated total ${money(total)} (no cache hits; output assumed ${JSON.stringify(ASSUMED_OUTPUT_TOKENS)} tokens)`,
  );
  return total;
}

/** Calls the model for every case and hands each fixture to `write`; returns the measured cost. */
export async function recordFixtures(
  client: AiClient,
  models: Readonly<Record<AiTask, string>>,
  cases: EvalCase[],
  write: (file: string, fixture: AiFixture) => void,
  dir: string,
  log: (line: string) => void = console.log,
): Promise<number> {
  let spent = 0;
  for (const c of cases) {
    const req = requestOf(c);
    const r = await client.parseStructured(c.task as AiTask, req, models[c.task as AiTask]);
    spent += estimateCostUsd(r.model, r.usage);
    if (!r.output) {
      log(`${c.id}: no usable output (stop ${r.stopReason}), fixture left as it was`);
      continue;
    }
    const fixture: AiFixture = {
      recorded: true,
      task: c.task as AiTask,
      case: c.fixtureCase!,
      contextSummary: req.contextSummary,
      model: r.model,
      usage: r.usage,
      response: r.output,
    };
    const file = join(dir, `${c.task}-${c.fixtureCase}.json`);
    write(file, fixture);
    log(`recorded ${file}`);
  }
  return spent;
}

/**
 * The whole command over an injected client: estimate first, and only with `yes` make the calls.
 * Returns whether any call was made.
 */
export async function runRecord(
  client: AiClient,
  models: Readonly<Record<AiTask, string>>,
  cases: EvalCase[],
  yes: boolean,
  write: (file: string, fixture: AiFixture) => void,
  dir: string,
  log: (line: string) => void = console.log,
): Promise<boolean> {
  log(
    `ai:record, models ${Object.entries(models)
      .map(([task, model]) => `${task}=${model}`)
      .join(' ')}, ${cases.length} case(s)`,
  );
  await estimateRecording(client, models, cases, log);
  if (!yes) {
    log('Nothing was run. Pass --yes to make these calls and spend the money above.');
    return false;
  }
  const spent = await recordFixtures(client, models, cases, write, dir, log);
  log(`measured cost of this recording ~${money(spent)}`);
  return true;
}

async function main(): Promise<void> {
  if (!process.env['ANTHROPIC_API_KEY']) throw new Error('ANTHROPIC_API_KEY is required');
  await runRecord(
    new AnthropicAiClient(),
    routingFromEnv().models,
    loadCases().filter((x) => x.fixtureCase),
    process.argv.includes('--yes'),
    (file, fixture) => writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`),
    defaultFixturesDir(),
  );
}

if (process.argv[1]?.endsWith('ai-record.ts')) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
