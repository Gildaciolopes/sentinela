import { assertFixtureMode } from './support/ai-mode';

/**
 * Refuses to run against a stack whose worker could call the paid model API. When the stack has no
 * seeded platform user yet (stack checks run before `make seed`), the check is skipped here and
 * `ai.spec.ts` still asserts it before it does anything.
 */
export default async function globalSetup(): Promise<void> {
  try {
    await assertFixtureMode();
  } catch (error) {
    if (error instanceof Error && /^The e2e suite needs/.test(error.message)) throw error;
  }
}
