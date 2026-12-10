import { signedIn, users } from './accounts';

/** The AI mode the worker announced, read as the platform user (null: not announced yet). */
export async function workerAiMode(): Promise<string | null> {
  const platform = await signedIn(users.platform);
  try {
    const res = await platform.get('/api/platform/ai-mode');
    if (!res.ok()) throw new Error(`ai-mode: ${res.status()}`);
    return ((await res.json()) as { mode: string | null }).mode;
  } finally {
    await platform.dispose();
  }
}

/** Fail fast, before anything else runs, unless the stack replays fixtures: never the paid API. */
export async function assertFixtureMode(): Promise<void> {
  const mode = await workerAiMode();
  if (mode !== 'fixture') {
    throw new Error(
      `The e2e suite needs the stack in AI_MODE=fixture (the worker reports ${String(mode)}). ` +
        'Use `make e2e` (it sets it) or start the stack with AI_MODE=fixture.',
    );
  }
}
