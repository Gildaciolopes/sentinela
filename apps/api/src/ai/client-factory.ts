import { AnthropicAiClient } from './anthropic-client.js';
import type { AiClient, AiMode } from './client.js';
import { FixtureAiClient } from './fixture-client.js';

export const AI_CLIENT = Symbol('AI_CLIENT');

/**
 * `live` calls the API (ANTHROPIC_API_KEY, worker only), `fixture` replays recorded fixtures (CI
 * and e2e: never a network call), `off` has no client. The default mode, chosen in the config,
 * is `off` without a key and `live` with one.
 */
export function createAiClient(mode: AiMode, model: string): AiClient | null {
  if (mode === 'live') return new AnthropicAiClient(model);
  if (mode === 'fixture') return new FixtureAiClient();
  return null;
}
