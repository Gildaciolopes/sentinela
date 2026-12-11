import { AnthropicBatchClient } from './anthropic-batch-client.js';
import { AnthropicAiClient } from './anthropic-client.js';
import type { AiBatchClient, AiClient, AiMode } from './client.js';
import { FixtureAiClient } from './fixture-client.js';

export const AI_CLIENT = Symbol('AI_CLIENT');
export const AI_BATCH_CLIENT = Symbol('AI_BATCH_CLIENT');

/**
 * `live` calls the API (ANTHROPIC_API_KEY, worker only), `fixture` replays recorded fixtures (CI
 * and e2e: never a network call), `off` has no client. The default mode, chosen in the config,
 * is `off`: a key alone never means `live`.
 */
export function createAiClient(mode: AiMode): AiClient | null {
  if (mode === 'live') return new AnthropicAiClient();
  if (mode === 'fixture') return new FixtureAiClient();
  return null;
}

/** The Message Batches client: live mode only. Fixture replay never uses batches (CI and e2e keep the per-site path). */
export function createAiBatchClient(mode: AiMode): AiBatchClient | null {
  return mode === 'live' ? new AnthropicBatchClient() : null;
}
