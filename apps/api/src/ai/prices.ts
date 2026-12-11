import type { AiTokenUsage } from './client.js';

/**
 * Price table for cost estimates, USD per million tokens. KEEP IN SYNC with docs/feasibility.md
 * (section 4) and the provider's published prices; an estimate is not an invoice. Cache write is
 * 1.25x the input price (5-minute entries); cache read is the listed price.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** Multiplier of `input` for tokens written to the cache. */
  cacheWriteFactor: number;
}

export const PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWriteFactor: 1.25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2, cacheWriteFactor: 1.25 },
  // Haiku 5.5: cache read is 0.1x input ($0.01). $0.10/$0.50 holds for prompts of 100K tokens or
  // fewer; above that it is $0.50/$2.50. Our task budgets are at most 12K (TASK_INPUT_BUDGET), so
  // the base rate always applies (asserted in test/ai-runner.test.ts).
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWriteFactor: 1.25 },
};

/** Models that cost nothing by definition: the fixture replay never reaches a provider. */
const FREE_MODELS: ReadonlySet<string> = new Set(['fixture']);

const unpricedWarned = new Set<string>();

/**
 * The Message Batches API bills all token usage (input, output, cache writes and cache reads) at
 * 50% of the standard price (claude-api skill, typescript/claude-api/batches.md: "50% cost
 * reduction on all token usage").
 */
export const BATCH_DISCOUNT = 0.5;

const costOf = (p: ModelPrice, usage: AiTokenUsage, batch: boolean): number => {
  const perToken = (usdPerMTok: number): number => usdPerMTok / 1_000_000;
  const full =
    usage.inputTokens * perToken(p.input) +
    usage.outputTokens * perToken(p.output) +
    usage.cacheReadTokens * perToken(p.cacheRead) +
    usage.cacheWriteTokens * perToken(p.input * p.cacheWriteFactor);
  return batch ? full * BATCH_DISCOUNT : full;
};

/**
 * The price of a model: an exact entry, else the longest entry the name extends with a dated or
 * versioned suffix (`claude-opus-5-5-20261201` -> `claude-opus-5-5`). Null when there is none.
 */
export function priceOf(model: string): ModelPrice | null {
  const exact = PRICES[model];
  if (exact) return exact;
  const key = Object.keys(PRICES)
    .filter((k) => model.startsWith(`${k}-`))
    .sort((x, y) => y.length - x.length)[0];
  return key ? (PRICES[key] ?? null) : null;
}

/**
 * Estimated cost in USD of one call. A model without a price is billed at the most expensive entry
 * of the table (and a warning is logged once), so an unpriced model can never slip past the budget;
 * only the fixture replay is free. `batch` applies the Message Batches discount (50%).
 */
export function estimateCostUsd(
  model: string,
  usage: AiTokenUsage,
  warn: (message: string) => void = console.warn,
  options: { batch?: boolean } = {},
): number {
  if (FREE_MODELS.has(model)) return 0;
  const batch = options.batch === true;
  const known = priceOf(model);
  if (known) return costOf(known, usage, batch);
  if (!unpricedWarned.has(model)) {
    unpricedWarned.add(model);
    warn(`ai: no price for model "${model}"; estimating at the most expensive known model`);
  }
  return Math.max(...Object.values(PRICES).map((p) => costOf(p, usage, batch)));
}

/** Cost of `inputTokens` plain input tokens and `outputTokens` output tokens, for pre-run estimates. */
export function estimateRunCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  return estimateCostUsd(model, {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
}
