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
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.1, cacheWriteFactor: 1.25 },
};

/** Estimated cost in USD of one call; 0 for a model without a price (fixtures, unknown models). */
export function estimateCostUsd(model: string, usage: AiTokenUsage): number {
  const p = PRICES[model];
  if (!p) return 0;
  const perToken = (usdPerMTok: number): number => usdPerMTok / 1_000_000;
  return (
    usage.inputTokens * perToken(p.input) +
    usage.outputTokens * perToken(p.output) +
    usage.cacheReadTokens * perToken(p.cacheRead) +
    usage.cacheWriteTokens * perToken(p.input * p.cacheWriteFactor)
  );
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
