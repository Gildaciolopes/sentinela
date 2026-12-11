import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AiFatalError,
  type AiClient,
  type AiMode,
  type AiRequest,
  type AiResult,
  type AiTask,
  type AiTokenUsage,
} from './client.js';

/** One file of `test/fixtures/ai`: a recorded (or hand-authored) request summary and response. */
export interface AiFixture {
  /** false while hand-authored; `pnpm --filter @sentinela/api ai:record` writes true. */
  recorded: boolean;
  task: AiTask;
  case: string;
  contextSummary: string;
  model: string;
  usage: AiTokenUsage;
  /** The structured output, exactly as the schema of the task expects it. */
  response: unknown;
  /** The per-task fallback used for a context without its own fixture. */
  generic?: boolean;
}

/** Stable key of a fixture: the task plus a hash of the context summary. */
export function fixtureKey(task: AiTask, contextSummary: string): string {
  return `${task}:${createHash('sha256').update(contextSummary).digest('hex').slice(0, 16)}`;
}

export const defaultFixturesDir = (): string => resolve(process.cwd(), 'test/fixtures/ai');

export function loadFixtures(dir: string): AiFixture[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as AiFixture);
}

/** Rough token estimate for the budget check in fixture mode (about 3.5 characters per token). */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.5);

/**
 * Replays fixtures: no network, deterministic. A context without its own fixture gets the generic
 * fixture of the task, flagged `fixtureFallback` so tests and logs can tell.
 */
export class FixtureAiClient implements AiClient {
  readonly mode: AiMode = 'fixture';
  /** What fixture results report as their model (priced at zero). */
  readonly model = 'fixture';
  private readonly byKey = new Map<string, AiFixture>();
  private readonly generic = new Map<AiTask, AiFixture>();

  constructor(fixtures: AiFixture[] = loadFixtures(defaultFixturesDir())) {
    for (const f of fixtures) {
      if (f.generic) this.generic.set(f.task, f);
      else this.byKey.set(fixtureKey(f.task, f.contextSummary), f);
    }
  }

  countTokens(request: AiRequest<unknown>, model?: string): Promise<number> {
    void model; // fixtures answer the same whatever the routed model
    return Promise.resolve(estimateTokens(request.system) + estimateTokens(request.user));
  }

  parseStructured<T>(task: AiTask, request: AiRequest<T>, model?: string): Promise<AiResult<T>> {
    void model;
    const exact = this.byKey.get(fixtureKey(task, request.contextSummary));
    const fixture = exact ?? this.generic.get(task);
    if (!fixture) {
      return Promise.reject(new AiFatalError(`no fixture for ${task} (${request.contextSummary})`));
    }
    const parsed = request.schema.safeParse(fixture.response);
    return Promise.resolve({
      output: parsed.success ? parsed.data : null,
      // Fixture calls cost nothing: the model name carries no price.
      usage: fixture.usage,
      model: this.model,
      stopReason: 'end_turn',
      ...(exact ? {} : { fixtureFallback: true }),
    });
  }
}
