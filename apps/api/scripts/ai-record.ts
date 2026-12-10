/**
 * Re-records the AI fixtures with a real key (the owner runs this; it is NOT run in CI and costs
 * money, one call per eval case that names a `fixtureCase`).
 *
 *   ANTHROPIC_API_KEY=... pnpm --filter @sentinela/api ai:record
 *
 * Writes `test/fixtures/ai/<task>-<fixtureCase>.json` with `"recorded": true`, the model and the
 * measured usage. The `generic-*` fallbacks are never overwritten.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AnthropicAiClient } from '../src/ai/anthropic-client.js';
import type { AiTask } from '../src/ai/client.js';
import { defaultFixturesDir, type AiFixture } from '../src/ai/fixture-client.js';
import { estimateCostUsd } from '../src/ai/prices.js';
import { loadCases, requestOf } from './ai-cases.js';

async function main(): Promise<void> {
  if (!process.env['ANTHROPIC_API_KEY']) throw new Error('ANTHROPIC_API_KEY is required');
  const model = process.env['AI_MODEL'] ?? 'claude-opus-5-5';
  const client = new AnthropicAiClient(model);
  let spent = 0;
  for (const c of loadCases().filter((x) => x.fixtureCase)) {
    const req = requestOf(c);
    const r = await client.parseStructured(c.task as AiTask, req);
    spent += estimateCostUsd(r.model, r.usage);
    if (!r.output) {
      console.warn(`${c.id}: no usable output (stop ${r.stopReason}), fixture left as it was`);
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
    const file = join(defaultFixturesDir(), `${c.task}-${c.fixtureCase}.json`);
    writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`recorded ${file}`);
  }
  console.log(`estimated cost of this recording ~$${spent.toFixed(4)}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
