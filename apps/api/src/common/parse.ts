import type { ApiErrorIssue } from '@sentinela/schemas';
import type { z } from 'zod';
import { validation } from './api-error.js';

/** Validates a request body or query against a shared zod schema; failure is 422 VALIDATION. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw validation(summarize(result.error), issuesOf(result.error));
  return result.data;
}

/** Issue paths and messages only, never the submitted values. */
export function summarize(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
    .join('; ');
}

/** The `issues` of a 422 body: dotted path plus zod's generic message, at most 20, no values. */
export function issuesOf(error: z.ZodError): ApiErrorIssue[] {
  return error.issues
    .slice(0, 20)
    .map((i) => ({ path: i.path.map(String).join('.') || '(body)', message: i.message }));
}
